import fs from 'node:fs';
import path from 'node:path';
import './config.js';
import Database from 'better-sqlite3';

const databaseFile = process.env.DATABASE_FILE || './data/virgo.sqlite';
const resolvedFile = path.resolve(databaseFile);
fs.mkdirSync(path.dirname(resolvedFile), { recursive: true });

export const db = new Database(resolvedFile);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    phone TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS spin_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    spin_date TEXT NOT NULL,
    winning_index INTEGER NOT NULL,
    result_label TEXT NOT NULL,
    amount INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, spin_date)
  );
  CREATE TABLE IF NOT EXISTS spins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    spin_date TEXT NOT NULL,
    winning_index INTEGER NOT NULL,
    result_label TEXT NOT NULL,
    amount INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, spin_date)
  );
  CREATE TABLE IF NOT EXISTS subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan TEXT NOT NULL CHECK (plan IN ('daily', 'weekly', 'monthly')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'expired', 'failed')),
    starts_at TEXT,
    expires_at TEXT,
    payment_reference TEXT,
    transaction_message TEXT,
    screenshot_data TEXT,
    reviewed_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE SET NULL,
    phone TEXT NOT NULL,
    amount INTEGER NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'successful', 'failed')),
    provider_reference TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

for (const [column, type] of [['transaction_message', 'TEXT'], ['screenshot_data', 'TEXT'], ['reviewed_at', 'TEXT']]) {
  try { db.exec(`ALTER TABLE subscriptions ADD COLUMN ${column} ${type}`); } catch (error) {
    if (!String(error.message).includes('duplicate column name')) throw error;
  }
}

export function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

export function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role };
}
