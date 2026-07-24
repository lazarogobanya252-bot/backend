import crypto from 'node:crypto';
import './config.js';
import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { db, publicUser, todayUtc } from './db.js';
import { requestUssdPush } from './payment-provider.js';

const app = express();
const port = Number(process.env.PORT || 3000);
const jwtSecret = process.env.JWT_SECRET || 'development-only-change-this-secret';
const spinSegments = [
  { label: '10,000 TSh', amount: 10000 }, { label: 'You Lose', amount: null },
  { label: '5,000 TSh', amount: 5000 }, { label: 'Oops!', amount: null },
  { label: '2,000 TSh', amount: 2000 }, { label: 'Nope!', amount: null },
  { label: '1,000 TSh', amount: 1000 }, { label: 'Sorry!', amount: null },
];
const losingSegmentIndexes = [1, 3, 5, 7];
const plans = { daily: { amount: 3000, days: 1 }, weekly: { amount: 18000, days: 7 }, monthly: { amount: 35000, days: 30 } };

app.use(cors());
app.use(express.json({ limit: '1mb' }));

function tokenFor(user) { return jwt.sign({ sub: user.id, role: user.role }, jwtSecret, { expiresIn: '30d' }); }
function required(body, fields) { return fields.find((field) => typeof body[field] !== 'string' || body[field].trim() === ''); }
async function auth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) return res.status(401).json({ message: 'Authentication required.' });
    const payload = jwt.verify(header.slice(7), jwtSecret);
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
    if (!user) return res.status(401).json({ message: 'Account not found.' });
    req.user = user; next();
  } catch { return res.status(401).json({ message: 'Invalid or expired session.' }); }
}
function admin(req, res, next) { if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin access required.' }); next(); }
async function subscriptionStatus(userId) {
  const sub = await db.prepare("SELECT * FROM subscriptions WHERE user_id = ? AND status = 'active' ORDER BY expires_at DESC LIMIT 1").get(userId);
  if (!sub) return null;
  if (new Date(sub.expires_at) <= new Date()) { await db.prepare("UPDATE subscriptions SET status = 'expired' WHERE id = ?").run(sub.id); return null; }
  return sub;
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'virgo-signal-api' }));

app.post('/api/auth/register', async (req, res) => {
  const missing = required(req.body, ['name', 'email', 'phone', 'password']);
  if (missing) return res.status(400).json({ message: `${missing} is required.` });
  if (req.body.password.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters.' });
  try {
    const hash = await bcrypt.hash(req.body.password, 12);
    const result = await db.prepare('INSERT INTO users (name, email, phone, password_hash) VALUES (?, ?, ?, ?)').run(req.body.name.trim(), req.body.email.trim().toLowerCase(), req.body.phone.trim(), hash);
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json({ token: tokenFor(user), user: publicUser(user), subscription: null });
  } catch (error) { res.status(error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 409 : 500).json({ message: error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 'Email is already registered.' : 'Could not create account.' }); }
});

app.post('/api/auth/login', async (req, res) => {
  const missing = required(req.body, ['email', 'password']);
  if (missing) return res.status(400).json({ message: `${missing} is required.` });
  const user = await db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(req.body.email.trim());
  if (!user || !(await bcrypt.compare(req.body.password, user.password_hash))) return res.status(401).json({ message: 'Email or password is incorrect.' });
  res.json({ token: tokenFor(user), user: publicUser(user), subscription: await subscriptionStatus(user.id) });
});

app.get('/api/me', auth, async (req, res) => res.json({ user: publicUser(req.user), subscription: await subscriptionStatus(req.user.id) }));

app.get('/api/spins/segments', (_req, res) => res.json({ segments: spinSegments }));
app.post('/api/spins/play', auth, async (req, res) => {
  const existing = await db.prepare('SELECT * FROM spins WHERE user_id = ? AND spin_date = ?').get(req.user.id, todayUtc());
  if (existing) return res.status(409).json({ message: 'You have already spun today.', spin: existing });
  const rule = await db.prepare('SELECT * FROM spin_rules WHERE user_id = ? AND spin_date = ?').get(req.user.id, todayUtc());
  const winningIndex = rule
    ? rule.winning_index
    : losingSegmentIndexes[crypto.randomInt(losingSegmentIndexes.length)];
  const result = rule ? { label: rule.result_label, amount: rule.amount } : spinSegments[winningIndex];
  const insert = await db.prepare('INSERT INTO spins (user_id, spin_date, winning_index, result_label, amount) VALUES (?, ?, ?, ?, ?)').run(req.user.id, todayUtc(), winningIndex, result.label, result.amount);
  res.status(201).json({ spin: { id: insert.lastInsertRowid, spinDate: todayUtc(), winningIndex, resultLabel: result.label, amount: result.amount } });
});

app.get('/api/subscriptions/plans', (_req, res) => res.json({ plans }));
app.post('/api/payments/ussd-push', auth, async (req, res) => {
  const missing = required(req.body, ['plan', 'phone']);
  if (missing || !plans[req.body.plan]) return res.status(400).json({ message: 'A valid plan and phone are required.' });
  const selectedPlan = plans[req.body.plan];
  const paymentReference = `VIRGO-${crypto.randomUUID()}`;
  const sub = await db.prepare('INSERT INTO subscriptions (user_id, plan, status) VALUES (?, ?, ?)').run(req.user.id, req.body.plan, 'pending');
  const payment = await db.prepare('INSERT INTO payments (user_id, subscription_id, phone, amount, provider) VALUES (?, ?, ?, ?, ?)').run(req.user.id, sub.lastInsertRowid, req.body.phone.trim(), selectedPlan.amount, process.env.PAYMENT_PROVIDER || 'MOCK');
  try {
    const result = await requestUssdPush({ phone: req.body.phone.trim(), amount: selectedPlan.amount, reference: paymentReference });
    await db.prepare('UPDATE payments SET status = ?, provider_reference = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(result.status, result.providerReference, payment.lastInsertRowid);
    if (result.status === 'successful') await activateSubscription(sub.lastInsertRowid, req.body.plan, result.providerReference);
    res.status(202).json({ paymentId: payment.lastInsertRowid, reference: result.providerReference, status: result.status, message: result.message });
  } catch (error) { await db.prepare("UPDATE payments SET status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(payment.lastInsertRowid); await db.prepare("UPDATE subscriptions SET status = 'failed' WHERE id = ?").run(sub.lastInsertRowid); res.status(502).json({ message: error.message }); }
});
async function activateSubscription(subscriptionId, plan, reference) {
  const starts = new Date(); const expires = new Date(starts); expires.setDate(expires.getDate() + plans[plan].days);
  await db.prepare("UPDATE subscriptions SET status = 'active', starts_at = ?, expires_at = ?, payment_reference = ? WHERE id = ?").run(starts.toISOString(), expires.toISOString(), reference, subscriptionId);
}
app.get('/api/payments/:paymentId', auth, async (req, res) => {
  const payment = await db.prepare('SELECT * FROM payments WHERE id = ? AND user_id = ?').get(req.params.paymentId, req.user.id);
  if (!payment) return res.status(404).json({ message: 'Payment not found.' });
  res.json({ payment, subscription: await subscriptionStatus(req.user.id) });
});
app.post('/api/payments/webhook', async (req, res) => {
  const payment = await db.prepare('SELECT * FROM payments WHERE provider_reference = ?').get(req.body.reference || req.body.transactionId);
  if (!payment) return res.status(404).json({ message: 'Payment not found.' });
  const successful = req.body.status === 'successful' || req.body.status === 'success';
  await db.prepare('UPDATE payments SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(successful ? 'successful' : 'failed', payment.id);
  if (successful) { const sub = await db.prepare('SELECT plan FROM subscriptions WHERE id = ?').get(payment.subscription_id); await activateSubscription(payment.subscription_id, sub.plan, payment.provider_reference); }
  res.json({ ok: true });
});

app.get('/api/admin/users', auth, admin, async (_req, res) => res.json({ users: await db.prepare('SELECT id, name, email, phone, role, created_at FROM users ORDER BY created_at DESC').all() }));
app.get('/api/admin/spin-rules', auth, admin, async (req, res) => {
  const spinDate = req.query.date || todayUtc();
  const rules = await db.prepare(`
    SELECT spin_rules.*, users.name, users.email
    FROM spin_rules JOIN users ON users.id = spin_rules.user_id
    WHERE spin_date = ? ORDER BY users.name COLLATE NOCASE
  `).all(spinDate);
  res.json({ spinDate, rules });
});
app.put('/api/admin/spins/:userId', auth, admin, async (req, res) => {
  const { winningIndex, resultLabel, amount = null, spinDate = todayUtc() } = req.body;
  if (!Number.isInteger(winningIndex) || winningIndex < 0 || winningIndex >= spinSegments.length || typeof resultLabel !== 'string') return res.status(400).json({ message: 'winningIndex and resultLabel are required.' });
  const saveRule = async () => db.transaction(async () => {
    await db.prepare('INSERT INTO spin_rules (user_id, spin_date, winning_index, result_label, amount) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, spin_date) DO UPDATE SET winning_index=excluded.winning_index, result_label=excluded.result_label, amount=excluded.amount').run(req.params.userId, spinDate, winningIndex, resultLabel, amount);
    await db.prepare('UPDATE spins SET winning_index = ?, result_label = ?, amount = ? WHERE user_id = ? AND spin_date = ?').run(winningIndex, resultLabel, amount, req.params.userId, spinDate);
  });
  await saveRule();
  res.json({ ok: true, userId: Number(req.params.userId), spinDate, winningIndex, resultLabel, amount });
});

if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
  const adminEmail = process.env.ADMIN_EMAIL.trim().toLowerCase();
  const existing = await db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(adminEmail);
  const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
  if (existing) {
    await db.prepare("UPDATE users SET password_hash = ?, role = 'admin' WHERE id = ?").run(hash, existing.id);
  } else {
    await db.prepare("INSERT INTO users (name, email, phone, password_hash, role) VALUES (?, ?, ?, ?, 'admin')").run('Administrator', adminEmail, 'N/A', hash);
  }
  console.log(`Admin account ready: ${adminEmail}`);
} else {
  console.warn('ADMIN_EMAIL or ADMIN_PASSWORD is missing; no admin account was created.');
}
app.use((error, _req, res, _next) => res.status(500).json({ message: error.message || 'Unexpected server error.' }));
app.listen(port, () => console.log(`Virgo API listening on http://localhost:${port}`));
