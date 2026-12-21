const { spawnSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');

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
const DB_PORT = 5432;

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
            '-p', '8000:8000',
            STELLAR_DOCKER_IMAGE,
            '--local',
        ]);

        container.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(`Failed to start Stellar container: ${code}`));
            } else {
                ownedContainers.add(STELLAR_CONTAINER);
                resolve();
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
            '-p', `${DB_PORT}:5432`,
            '-e', `POSTGRES_PASSWORD=${DB_PASSWORD}`,
            '-e', `POSTGRES_USER=${DB_USER}`,
            'postgres:16-alpine',
        ]);

        container.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(`Failed to start Postgres container: ${code}`));
            } else {
                ownedContainers.add(POSTGRES_CONTAINER);
                resolve();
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
    const result = spawnSync('psql', ['-h', DB_HOST, '-U', DB_USER, '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE ${DB_NAME};`], { env, encoding: 'utf8' });
    if (result.error || result.status !== 0) throw new Error(`Database creation failed: ${result.stderr || result.error}`);
}

async function runMigrations() {
    console.log('Running database migrations...');

    const env = {
        ...process.env,
        DATABASE_URL: `postgres://${DB_USER}:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/${DB_NAME}`,
    };

    const migrationsDir = path.join(__dirname, '..', 'apps', 'backend', 'migrations');

    // Apply all SQL migrations in order
    const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();

    for (const file of files) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        const upSection = sql.split('-- migrate:up')[1]?.split('-- migrate:down')[0];

        if (upSection) {
            const result = spawnSync('psql', ['-h', DB_HOST, '-U', DB_USER, '-d', DB_NAME, '-v', 'ON_ERROR_STOP=1', '-c', upSection], { env: { ...env, PGPASSWORD: DB_PASSWORD }, encoding: 'utf8' });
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
        await runMigrations();
        await startStellarQuickstart();
        let rpcReady = false;
        for (let i = 0; i < 90; i++) {
            try {
                const response = await fetch('http://localhost:8000/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }) });
                const body = await response.json();
                if (response.ok && body.result?.status === 'healthy') { rpcReady = true; break; }
            } catch (_) { /* service is still starting */ }
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (!rpcReady) throw new Error('Stellar RPC did not become ready');

        console.log('E2E test environment ready!');
        console.log(`Database: postgres://${DB_USER}:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/${DB_NAME}`);
        console.log(`Horizon: http://localhost:8000`);
        console.log(`RPC: http://localhost:8000/rpc`);

        return {
            database: {
                host: DB_HOST,
                port: DB_PORT,
                user: DB_USER,
                password: DB_PASSWORD,
                database: DB_NAME,
            },
            stellar: {
                horizonUrl: 'http://localhost:8000',
                rpcUrl: 'http://localhost:8000/rpc',
            },
        };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

module.exports = { setup, cleanup, TEMP_DIR };
