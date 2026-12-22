const { spawnSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');
const { deployLocalChain } = require('./chain');

const RUN_ID = randomUUID();
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-e2e-'));
const STELLAR_CONTAINER = `orbit-e2e-stellar-${RUN_ID}`;
const POSTGRES_CONTAINER = `orbit-e2e-postgres-${RUN_ID}`;
const ownedContainers = new Set();
const STELLAR_DOCKER_IMAGE = 'stellar/quickstart:latest';
const DB_NAME = 'orbit_e2e_test';
const DB_USER = 'postgres';
const DB_PASSWORD = 'postgres';
const DB_HOST = 'localhost';
let dbPort;
let stellarPort;

function publishedPort(container, containerPort) {
    const result = spawnSync('docker', ['port', container, `${containerPort}/tcp`], { encoding: 'utf8' });
    const match = result.stdout?.trim().match(/^127\.0\.0\.1:(\d+)$/);
    if (result.error || result.status !== 0 || !match) throw new Error(`Unable to discover ${container} port: ${result.stderr || result.error || result.stdout}`);
    return Number(match[1]);
}

async function ensureDirectories() {
    if (!fs.existsSync(TEMP_DIR)) {
        fs.mkdirSync(TEMP_DIR, { recursive: true });
    }
}

async function startStellarQuickstart() {
    console.log('Starting Stellar quickstart container...');

    return new Promise((resolve, reject) => {
        const container = spawn('docker', [
            'run',
            '-d',
            '--name', STELLAR_CONTAINER,
            '-p', '127.0.0.1::8000',
            STELLAR_DOCKER_IMAGE,
            '--local',
        ]);

        container.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(`Failed to start Stellar container: ${code}`));
            } else {
                ownedContainers.add(STELLAR_CONTAINER);
                try { stellarPort = publishedPort(STELLAR_CONTAINER, 8000); resolve(); } catch (error) { reject(error); }
            }
        });

        container.on('error', reject);
    });
}

async function startPostgres() {
    console.log('Starting Postgres container...');

    return new Promise((resolve, reject) => {
        const container = spawn('docker', [
            'run',
            '-d',
            '--name', POSTGRES_CONTAINER,
            '-p', '127.0.0.1::5432',
            '-e', `POSTGRES_PASSWORD=${DB_PASSWORD}`,
            '-e', `POSTGRES_USER=${DB_USER}`,
            'postgres:16-alpine',
        ]);

        container.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(`Failed to start Postgres container: ${code}`));
            } else {
                ownedContainers.add(POSTGRES_CONTAINER);
                try { dbPort = publishedPort(POSTGRES_CONTAINER, 5432); resolve(); } catch (error) { reject(error); }
            }
        });

        container.on('error', reject);
    });
}

async function createDatabase() {
    console.log('Creating test database...');

    const env = {
        ...process.env,
        PGPASSWORD: DB_PASSWORD,
    };

    // Wait for postgres to be ready
    let ready = false;
    for (let i = 0; i < 30; i++) {
        try {
            const result = spawnSync('psql', [
                '-h', DB_HOST,
                '-p', String(dbPort),
                '-U', DB_USER,
                '-tc',
                'SELECT 1',
            ], { env, stdio: 'pipe' });

            if (result.status === 0) {
                ready = true;
                break;
            }
        } catch (e) {
            // ignore
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
    }

    if (!ready) {
        throw new Error('Postgres did not become ready in time');
    }

    // Create database
    const result = spawnSync('psql', ['-h', DB_HOST, '-p', String(dbPort), '-U', DB_USER, '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE ${DB_NAME};`], { env, encoding: 'utf8' });
    if (result.error || result.status !== 0) throw new Error(`Database creation failed: ${result.stderr || result.error}`);
}

// The checked-in schema starts with the original database objects, followed by
// copies of the numbered migrations. Apply only that base section before the
// actual migration files; applying the complete snapshot and then migrations
// can create duplicate objects. This database belongs to this run only.
async function applyBaseline() {
    const schemaFile = path.join(__dirname, '..', 'apps', 'backend', 'schema.sql');
    const schema = fs.readFileSync(schemaFile, 'utf8');
    const marker = '\n-- 101-ledger-checkpoints.sql';
    const boundary = schema.indexOf(marker);
    if (boundary < 0 || schema.indexOf(marker, boundary + marker.length) !== -1) {
        throw new Error('Cannot identify the base schema in apps/backend/schema.sql');
    }
    const roles = 'CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;';
    const args = ['-h', DB_HOST, '-p', String(dbPort), '-U', DB_USER, '-d', DB_NAME, '-v', 'ON_ERROR_STOP=1', '--single-transaction'];
    for (const [label, sql] of [['local roles', roles], ['base schema', schema.slice(0, boundary)]]) {
        const result = spawnSync('psql', args, { input: sql, env: { ...process.env, PGPASSWORD: DB_PASSWORD }, encoding: 'utf8' });
        if (result.error || result.status !== 0) throw new Error(`Applying ${label} failed: ${result.stderr || result.error}`);
    }
}

async function runMigrations() {
    console.log('Running database migrations...');

    const env = {
        ...process.env,
        DATABASE_URL: `postgres://${DB_USER}:${DB_PASSWORD}@${DB_HOST}:${dbPort}/${DB_NAME}`,
    };

    const migrationsDir = path.join(__dirname, '..', 'apps', 'backend', 'migrations');

    // Apply all SQL migrations in order
    const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();

    for (const file of files) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        // Older migrations contain only an up script and have no section markers.
        const upSection = sql.includes('-- migrate:up')
            ? sql.split('-- migrate:up')[1].split('-- migrate:down')[0]
            : sql.split('-- migrate:down')[0];

        if (upSection) {
            const result = spawnSync('psql', ['-h', DB_HOST, '-p', String(dbPort), '-U', DB_USER, '-d', DB_NAME, '-v', 'ON_ERROR_STOP=1', '-c', upSection], { env: { ...env, PGPASSWORD: DB_PASSWORD }, encoding: 'utf8' });
            if (result.error || result.status !== 0) throw new Error(`Migration ${file} failed: ${result.stderr || result.error}`);
        }
    }
}

async function cleanup() {
    console.log('Cleaning up containers...');

    for (const name of ownedContainers) {
        const result = spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8' });
        if (result.error || result.status !== 0) console.error(`Could not remove E2E container ${name}: ${result.stderr || result.error}`);
        else ownedContainers.delete(name);
    }

    if (fs.existsSync(TEMP_DIR)) {
        fs.rmSync(TEMP_DIR, { recursive: true });
    }
}

async function setup() {
    try {
        await ensureDirectories();
        await startPostgres();
        await createDatabase();
        await applyBaseline();
        await runMigrations();
        await startStellarQuickstart();
        let rpcReady = false;
        for (let i = 0; i < 90; i++) {
            try {
                const response = await fetch(`http://127.0.0.1:${stellarPort}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }) });
                const body = await response.json();
                if (response.ok && body.result?.status === 'healthy') { rpcReady = true; break; }
            } catch (_) { /* service is still starting */ }
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (!rpcReady) throw new Error('Stellar RPC did not become ready');
        const chain = await deployLocalChain({
            rpcUrl: `http://127.0.0.1:${stellarPort}/rpc`,
            horizonUrl: `http://127.0.0.1:${stellarPort}`,
            wasmPath: path.join(__dirname, '..', 'contracts', 'soroban', 'target', 'wasm32v1-none', 'release', 'orbit_contract.wasm'),
        });

        console.log('E2E test environment ready!');
        console.log(`Database: postgres://${DB_USER}:${DB_PASSWORD}@${DB_HOST}:${dbPort}/${DB_NAME}`);
        console.log(`Horizon: http://127.0.0.1:${stellarPort}`);
        console.log(`RPC: http://127.0.0.1:${stellarPort}/rpc`);

        return {
            database: {
                host: DB_HOST,
                port: dbPort,
                user: DB_USER,
                password: DB_PASSWORD,
                database: DB_NAME,
            },
            stellar: {
                horizonUrl: `http://127.0.0.1:${stellarPort}`,
                rpcUrl: `http://127.0.0.1:${stellarPort}/rpc`,
                contractId: chain.contractId,
                tokenId: chain.tokenId,
                networkPassphrase: chain.networkPassphrase,
                deployer: chain.deployer,
            },
        };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

module.exports = { setup, cleanup, TEMP_DIR };
