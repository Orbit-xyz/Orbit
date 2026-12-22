-- Cross-instance leases prevent API replicas from running the same scheduled job.
CREATE TABLE IF NOT EXISTS background_worker_locks (
    worker_name TEXT PRIMARY KEY,
    lock_token UUID NOT NULL,
    locked_until TIMESTAMP WITH TIME ZONE NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

ALTER TABLE background_worker_locks ENABLE ROW LEVEL SECURITY;
GRANT ALL ON TABLE background_worker_locks TO service_role;

CREATE OR REPLACE FUNCTION acquire_background_worker_lock(
    p_worker_name TEXT,
    p_lock_token UUID,
    p_ttl_seconds INTEGER
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_acquired BOOLEAN;
BEGIN
    INSERT INTO background_worker_locks (worker_name, lock_token, locked_until)
    VALUES (p_worker_name, p_lock_token, NOW() + make_interval(secs => GREATEST(p_ttl_seconds, 1)))
    ON CONFLICT (worker_name) DO UPDATE
        SET lock_token = EXCLUDED.lock_token,
            locked_until = EXCLUDED.locked_until,
            updated_at = NOW()
        WHERE background_worker_locks.locked_until <= NOW()
    RETURNING TRUE INTO v_acquired;

    RETURN COALESCE(v_acquired, FALSE);
END;
$$;

CREATE OR REPLACE FUNCTION renew_background_worker_lock(
    p_worker_name TEXT,
    p_lock_token UUID,
    p_ttl_seconds INTEGER
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
    UPDATE background_worker_locks
       SET locked_until = NOW() + make_interval(secs => GREATEST(p_ttl_seconds, 1)),
           updated_at = NOW()
     WHERE worker_name = p_worker_name
       AND lock_token = p_lock_token
       AND locked_until > NOW();

    RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION release_background_worker_lock(
    p_worker_name TEXT,
    p_lock_token UUID
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
    DELETE FROM background_worker_locks
     WHERE worker_name = p_worker_name
       AND lock_token = p_lock_token;

    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION acquire_background_worker_lock(TEXT, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION renew_background_worker_lock(TEXT, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION release_background_worker_lock(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION acquire_background_worker_lock(TEXT, UUID, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION renew_background_worker_lock(TEXT, UUID, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION release_background_worker_lock(TEXT, UUID) TO service_role;

-- migrate:down
DROP FUNCTION IF EXISTS release_background_worker_lock(TEXT, UUID);
DROP FUNCTION IF EXISTS renew_background_worker_lock(TEXT, UUID, INTEGER);
DROP FUNCTION IF EXISTS acquire_background_worker_lock(TEXT, UUID, INTEGER);
DROP TABLE IF EXISTS background_worker_locks;
