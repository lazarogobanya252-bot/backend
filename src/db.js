import './config.js';
import pg from 'pg';

const { Pool } = pg;
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required. Create a Neon database and add its connection string.');

export const pool = new Pool({
  connectionString,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined,
  max: 5,
});
let transactionClient;
const query = (text, params) => (transactionClient || pool).query(text, params);

function postgresSql(sql) {
  let index = 0;
  return sql
    .replace(/COLLATE NOCASE/gi, '')
    .replace(/\?/g, () => `$${++index}`);
}

export const db = {
  prepare(sql) {
    const text = postgresSql(sql);
    return {
      async get(...params) {
        const result = await query(text, params);
        return result.rows[0];
      },
      async all(...params) {
        const result = await query(text, params);
        return result.rows;
      },
      async run(...params) {
        const isInsert = /^\s*INSERT\s/i.test(text) && !/\sRETURNING\s/i.test(text);
        const result = await query(isInsert ? `${text} RETURNING id` : text, params);
        return { changes: result.rowCount, lastInsertRowid: result.rows[0]?.id };
      },
    };
  },
  async transaction(callback) {
    const client = await pool.connect();
    transactionClient = client;
    try {
      await client.query('BEGIN');
      const result = await callback();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      transactionClient = undefined;
      client.release();
    }
  },
};

await query(`
  CREATE TABLE IF NOT EXISTS users (
    id BIGSERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    phone TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS spin_rules (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    spin_date DATE NOT NULL,
    winning_index INTEGER NOT NULL,
    result_label TEXT NOT NULL,
    amount INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, spin_date)
  );
  CREATE TABLE IF NOT EXISTS spins (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    spin_date DATE NOT NULL,
    winning_index INTEGER NOT NULL,
    result_label TEXT NOT NULL,
    amount INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, spin_date)
  );
  CREATE TABLE IF NOT EXISTS subscriptions (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan TEXT NOT NULL CHECK (plan IN ('daily', 'weekly', 'monthly')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'expired', 'failed')),
    starts_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    payment_reference TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS payments (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subscription_id BIGINT REFERENCES subscriptions(id) ON DELETE SET NULL,
    phone TEXT NOT NULL,
    amount INTEGER NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'successful', 'failed')),
    provider_reference TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

export function todayUtc() { return new Date().toISOString().slice(0, 10); }
export function publicUser(user) { return { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role }; }
