import './config.js';
import pg from 'pg';

const { Pool } = pg;
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes('sslmode=disable') ? false : { rejectUnauthorized: false },
  max: Number(process.env.DB_POOL_MAX || 10),
});

function postgresSql(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

let queryExecutor = (sql, params) => pool.query(postgresSql(sql), params);

export const db = {
  query(sql, params = []) { return queryExecutor(sql, params); },
  prepare(sql) {
    return {
      async get(...params) { return (await db.query(sql, params)).rows[0]; },
      async all(...params) { return (await db.query(sql, params)).rows; },
      async run(...params) {
        const statement = /^\s*INSERT\s/i.test(sql) && !/\bRETURNING\b/i.test(sql) ? `${sql} RETURNING id` : sql;
        const result = await db.query(statement, params);
        return { lastInsertRowid: result.rows[0]?.id, changes: result.rowCount };
      },
    };
  },
  async transaction(callback) {
    const client = await pool.connect();
    const originalExecutor = queryExecutor;
    queryExecutor = (sql, params) => client.query(postgresSql(sql), params);
    try { await client.query('BEGIN'); await callback(); await client.query('COMMIT'); }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { queryExecutor = originalExecutor; client.release(); }
  },
};

await db.query(`
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    phone TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS spin_rules (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    spin_date DATE NOT NULL,
    winning_index INTEGER NOT NULL,
    result_label TEXT NOT NULL,
    amount INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, spin_date)
  );
  CREATE TABLE IF NOT EXISTS spins (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    spin_date DATE NOT NULL,
    winning_index INTEGER NOT NULL,
    result_label TEXT NOT NULL,
    amount INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, spin_date)
  );
  CREATE TABLE IF NOT EXISTS subscriptions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan TEXT NOT NULL CHECK (plan IN ('daily', 'weekly', 'monthly')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'expired', 'failed')),
    starts_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    payment_reference TEXT,
    transaction_message TEXT,
    screenshot_data TEXT,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS payments (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE SET NULL,
    phone TEXT NOT NULL,
    amount INTEGER NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'successful', 'failed')),
    provider_reference TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

// Keep databases created by an earlier version compatible with screenshot proofs.
await db.query(`
  ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS transaction_message TEXT;
  ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS screenshot_data TEXT;
  ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
`);

export function todayUtc() { return new Date().toISOString().slice(0, 10); }
export function publicUser(user) { return { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role }; }
