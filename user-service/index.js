const express = require('express');
const crypto = require('crypto');
const db = require('./db');
const { sign } = require('./jwt');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('JWT_SECRET is required');
  process.exit(1);
}

// OTP_DEV_MODE=true: the OTP is printed in this service's log and returned as "devOtp"
// in the API response, so you can test without an SMS provider. Set it to false in production.
const OTP_DEV_MODE = process.env.OTP_DEV_MODE === 'true';
const OTP_TTL_SECONDS = 300;
const OTP_RESEND_SECONDS = 30;
const OTP_MAX_ATTEMPTS = 5;
const TOKEN_TTL_SECONDS = 24 * 60 * 60;

const PHONE_RE = /^[6-9]\d{9}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const app = express();
app.use(express.json());

const ah = (fn) => (req, res, next) => fn(req, res).catch(next);
const httpError = (status, message) => Object.assign(new Error(message), { status });
const intParam = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  phone TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS addresses (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT 'Home',
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  line1 TEXT NOT NULL,
  line2 TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  pincode TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS addresses_user_idx ON addresses (user_id);
CREATE TABLE IF NOT EXISTS otps (
  phone TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_sent TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

async function seed() {
  const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM users');
  if (rows[0].n > 0) return;
  const samples = [
    ['Ananya Rao', 'ananya@example.com', '9876543210', ['Home', '12, MG Road', 'Near City Mall', 'Mangaluru', 'Karnataka', '575001']],
    ['Rahul Shetty', 'rahul@example.com', '9123456780', ['Home', '45, Temple Street', '', 'Udupi', 'Karnataka', '576101']],
  ];
  for (const [name, email, phone, a] of samples) {
    const u = await db.query('INSERT INTO users (name, email, phone) VALUES ($1, $2, $3) RETURNING id', [name, email, phone]);
    await db.query(
      'INSERT INTO addresses (user_id, label, name, phone, line1, line2, city, state, pincode) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [u.rows[0].id, a[0], name, phone, a[1], a[2], a[3], a[4], a[5]]
    );
  }
}

const ADDRESS_COLS = 'id, label, name, phone, line1, line2, city, state, pincode';

async function loadUser(id) {
  const u = await db.query('SELECT id, name, email, phone FROM users WHERE id = $1', [id]);
  if (!u.rows.length) return null;
  const a = await db.query(`SELECT ${ADDRESS_COLS} FROM addresses WHERE user_id = $1 ORDER BY id`, [id]);
  return { ...u.rows[0], addresses: a.rows };
}

function validateAddress(a = {}) {
  const errors = [];
  if (!a.name) errors.push('name is required');
  if (!PHONE_RE.test(String(a.phone || ''))) errors.push('phone must be a 10-digit Indian mobile number');
  if (!a.line1) errors.push('line1 is required');
  if (!a.city) errors.push('city is required');
  if (!a.state) errors.push('state is required');
  if (!/^[1-9]\d{5}$/.test(String(a.pincode || ''))) errors.push('pincode must be 6 digits');
  return errors;
}

app.get('/health', ah(async (_req, res) => {
  await db.query('SELECT 1');
  res.json({ service: 'user-service', status: 'ok' });
}));

// ---------------------------------------------------------------- login (OTP -> JWT)

const hashOtp = (phone, code) =>
  crypto.createHash('sha256').update(`${phone}:${code}:${JWT_SECRET}`).digest('hex');

async function sendOtp(phone, code) {
  if (OTP_DEV_MODE) {
    console.log(`[DEV] OTP for ${phone}: ${code}`);
    return;
  }
  // Plug your SMS provider in here (MSG91, Fast2SMS, Twilio...) and send `code` to `phone`.
  throw httpError(501, 'SMS provider is not configured (set OTP_DEV_MODE=true for testing)');
}

app.post('/auth/request-otp', ah(async (req, res) => {
  const phone = String((req.body || {}).phone || '').trim();
  if (!PHONE_RE.test(phone)) throw httpError(400, 'phone must be a 10-digit Indian mobile number');

  const last = await db.query('SELECT EXTRACT(EPOCH FROM (now() - last_sent))::int AS age FROM otps WHERE phone = $1', [phone]);
  if (last.rows.length && last.rows[0].age < OTP_RESEND_SECONDS) {
    throw httpError(429, `please wait ${OTP_RESEND_SECONDS - last.rows[0].age}s before requesting another OTP`);
  }

  const code = String(crypto.randomInt(100000, 1000000));
  await sendOtp(phone, code);
  await db.query(
    `INSERT INTO otps (phone, code_hash, expires_at, attempts, last_sent)
     VALUES ($1, $2, now() + make_interval(secs => $3::int), 0, now())
     ON CONFLICT (phone) DO UPDATE
       SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, last_sent = now()`,
    [phone, hashOtp(phone, code), OTP_TTL_SECONDS]
  );
  res.json({
    message: 'OTP sent',
    expiresInSeconds: OTP_TTL_SECONDS,
    ...(OTP_DEV_MODE ? { devOtp: code } : {}),
  });
}));

app.post('/auth/verify-otp', ah(async (req, res) => {
  const { otp, name, email } = req.body || {};
  const phone = String((req.body || {}).phone || '').trim();
  if (!PHONE_RE.test(phone) || !/^\d{6}$/.test(String(otp || ''))) {
    throw httpError(400, 'phone and a 6-digit otp are required');
  }
  if (email && !EMAIL_RE.test(String(email))) throw httpError(400, 'invalid email');

  const r = await db.query('SELECT code_hash, attempts, expires_at > now() AS valid FROM otps WHERE phone = $1', [phone]);
  if (!r.rows.length || !r.rows[0].valid) throw httpError(400, 'OTP expired or not requested');
  if (r.rows[0].attempts >= OTP_MAX_ATTEMPTS) {
    await db.query('DELETE FROM otps WHERE phone = $1', [phone]);
    throw httpError(429, 'too many wrong attempts, request a new OTP');
  }

  const given = Buffer.from(hashOtp(phone, String(otp)));
  const stored = Buffer.from(r.rows[0].code_hash);
  if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
    await db.query('UPDATE otps SET attempts = attempts + 1 WHERE phone = $1', [phone]);
    throw httpError(401, 'incorrect OTP');
  }
  await db.query('DELETE FROM otps WHERE phone = $1', [phone]);

  // First login with a new number creates the account.
  let isNewUser = false;
  let found = await db.query('SELECT id FROM users WHERE phone = $1', [phone]);
  if (!found.rows.length) {
    try {
      found = await db.query('INSERT INTO users (name, email, phone) VALUES ($1, $2, $3) RETURNING id', [
        name ? String(name).trim() : 'Customer',
        email ? String(email).toLowerCase() : null,
        phone,
      ]);
    } catch (e) {
      if (e.code === '23505') throw httpError(409, 'email already used by another account');
      throw e;
    }
    isNewUser = true;
  }

  const user = await loadUser(found.rows[0].id);
  const token = sign({ sub: user.id, phone }, JWT_SECRET, TOKEN_TTL_SECONDS);
  res.json({ token, tokenType: 'Bearer', expiresIn: TOKEN_TTL_SECONDS, isNewUser, user });
}));

// ---------------------------------------------------------------- users

app.get('/users', ah(async (_req, res) => {
  const r = await db.query('SELECT id, name, email, phone FROM users ORDER BY id');
  res.json(r.rows);
}));

app.get('/users/:id', ah(async (req, res) => {
  const id = intParam(req.params.id);
  const user = id && (await loadUser(id));
  if (!user) throw httpError(404, 'user not found');
  res.json(user);
}));

// Admin: create a user directly (customers normally sign up by logging in with OTP)
app.post('/users', ah(async (req, res) => {
  const { name, email, phone } = req.body || {};
  const errors = [];
  if (!name) errors.push('name is required');
  if (!EMAIL_RE.test(String(email || ''))) errors.push('valid email is required');
  if (!PHONE_RE.test(String(phone || ''))) errors.push('phone must be a 10-digit Indian mobile number');
  if (errors.length) return res.status(400).json({ error: 'invalid user', details: errors });
  try {
    const r = await db.query('INSERT INTO users (name, email, phone) VALUES ($1, $2, $3) RETURNING id', [
      name, String(email).toLowerCase(), phone,
    ]);
    res.status(201).json(await loadUser(r.rows[0].id));
  } catch (e) {
    if (e.code === '23505') throw httpError(409, 'email or phone already registered');
    throw e;
  }
}));

app.patch('/users/:id', ah(async (req, res) => {
  const id = intParam(req.params.id);
  if (!id) throw httpError(404, 'user not found');
  const { name, email } = req.body || {};
  if (name !== undefined && !String(name).trim()) throw httpError(400, 'name cannot be empty');
  if (email && !EMAIL_RE.test(String(email))) throw httpError(400, 'invalid email');
  try {
    const r = await db.query('UPDATE users SET name = COALESCE($2, name), email = COALESCE($3, email) WHERE id = $1 RETURNING id', [
      id,
      name === undefined ? null : String(name).trim(),
      email ? String(email).toLowerCase() : null,
    ]);
    if (!r.rows.length) throw httpError(404, 'user not found');
  } catch (e) {
    if (e.code === '23505') throw httpError(409, 'email already used by another account');
    throw e;
  }
  res.json(await loadUser(id));
}));

// ---------------------------------------------------------------- addresses

app.get('/users/:id/addresses', ah(async (req, res) => {
  const id = intParam(req.params.id);
  const user = id && (await loadUser(id));
  if (!user) throw httpError(404, 'user not found');
  res.json(user.addresses);
}));

app.post('/users/:id/addresses', ah(async (req, res) => {
  const id = intParam(req.params.id);
  const user = id && (await loadUser(id));
  if (!user) throw httpError(404, 'user not found');
  const errors = validateAddress(req.body);
  if (errors.length) return res.status(400).json({ error: 'invalid address', details: errors });
  const { label = 'Home', name, phone, line1, line2 = '', city, state, pincode } = req.body;
  const r = await db.query(
    `INSERT INTO addresses (user_id, label, name, phone, line1, line2, city, state, pincode)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${ADDRESS_COLS}`,
    [id, label, name, phone, line1, line2, city, state, pincode]
  );
  res.status(201).json(r.rows[0]);
}));

app.delete('/users/:id/addresses/:addressId', ah(async (req, res) => {
  const id = intParam(req.params.id);
  const addressId = intParam(req.params.addressId);
  const r = id && addressId
    ? await db.query('DELETE FROM addresses WHERE id = $1 AND user_id = $2 RETURNING id', [addressId, id])
    : { rows: [] };
  if (!r.rows.length) throw httpError(404, 'address not found');
  res.json({ deleted: true });
}));

app.use((err, _req, res, _next) => {
  if (!err.status) {
    console.error(err);
    return res.status(500).json({ error: 'internal server error' });
  }
  res.status(err.status).json({ error: err.message });
});

const port = process.env.PORT || 3001;
db.init(SCHEMA, seed)
  .then(() => app.listen(port, () => console.log(`user-service listening on ${port}`)))
  .catch((e) => {
    console.error('startup failed:', e);
    process.exit(1);
  });
