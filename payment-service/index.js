const express = require('express');
const crypto = require('crypto');
const db = require('./db');

const app = express();
app.use(express.json());

/*
 * SIMULATED payment gateway.
 * Supports: CREDIT_CARD, DEBIT_CARD, UPI, COD (pay on delivery).
 * Full card numbers and CVVs are validated but NEVER stored or logged.
 * For production, replace the simulation with a real PSP (Razorpay, Cashfree, PayU, Stripe...)
 * and let the browser/app send card data straight to the PSP (tokenisation) instead of to this API.
 *
 * Test instruments:
 *   Card 4111 1111 1111 1111  -> success      Card ending 0002 -> declined by issuer
 *   Card ending 9995          -> insufficient funds
 *   UPI  anything@okaxis      -> success      UPI starting with "fail" -> declined
 */

const COD_MAX_AMOUNT = 50000;

const METHODS = [
  { code: 'CREDIT_CARD', label: 'Credit Card', fields: ['cardNumber', 'expiryMonth', 'expiryYear', 'cvv', 'nameOnCard'] },
  { code: 'DEBIT_CARD', label: 'Debit Card', fields: ['cardNumber', 'expiryMonth', 'expiryYear', 'cvv', 'nameOnCard'] },
  { code: 'UPI', label: 'UPI (GPay, PhonePe, Paytm...)', fields: ['vpa'] },
  { code: 'COD', label: 'Pay on Delivery', fields: [], maxAmount: COD_MAX_AMOUNT },
];

const ah = (fn) => (req, res, next) => fn(req, res).catch(next);
const httpError = (status, message) => Object.assign(new Error(message), { status });

const SCHEMA = `
CREATE SEQUENCE IF NOT EXISTS payment_seq START 1;
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  user_id INTEGER,
  method TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL,
  instrument JSONB,
  transaction_ref TEXT,
  failure_reason TEXT,
  refund_ref TEXT,
  collected_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payments_order_idx ON payments (order_id);
-- an order can never have two live payments, even if two requests arrive at once
CREATE UNIQUE INDEX IF NOT EXISTS payments_one_active_per_order ON payments (order_id) WHERE status IN ('PAID', 'COD_PENDING');
`;

const toApi = (r) => ({
  id: r.id,
  orderId: r.order_id,
  userId: r.user_id,
  method: r.method,
  amount: r.amount,
  currency: r.currency,
  status: r.status,
  instrument: r.instrument,
  transactionRef: r.transaction_ref,
  failureReason: r.failure_reason,
  refundRef: r.refund_ref,
  collectedAt: r.collected_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function luhn(num) {
  let sum = 0;
  let dbl = false;
  for (let i = num.length - 1; i >= 0; i--) {
    let d = Number(num[i]);
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function cardBrand(n) {
  if (/^4/.test(n)) return 'Visa';
  if (/^(5[1-5]|222[1-9]|22[3-9]|2[3-6]|27[01]|2720)/.test(n)) return 'Mastercard';
  if (/^3[47]/.test(n)) return 'Amex';
  if (/^(508|60|65|81|82)/.test(n)) return 'RuPay';
  return 'Card';
}

function validateCard(d) {
  const errors = [];
  const num = String(d.cardNumber || '').replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(num) || !luhn(num)) errors.push('invalid card number');

  const month = Number(d.expiryMonth);
  let year = Number(d.expiryYear);
  if (year < 100) year += 2000;
  if (!(month >= 1 && month <= 12) || !(year >= 2000)) {
    errors.push('invalid expiry date');
  } else {
    const now = new Date();
    if (year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth() + 1)) {
      errors.push('card has expired');
    }
  }

  const brand = cardBrand(num);
  const cvvLen = brand === 'Amex' ? 4 : 3;
  if (!new RegExp(`^\\d{${cvvLen}}$`).test(String(d.cvv || ''))) errors.push(`cvv must be ${cvvLen} digits`);
  if (!String(d.nameOnCard || '').trim()) errors.push('nameOnCard is required');
  return { errors, num, brand };
}

const maskVpa = (vpa) => {
  const [user, bank] = vpa.split('@');
  return `${user.slice(0, 2)}***@${bank}`;
};

app.get('/health', ah(async (_req, res) => {
  await db.query('SELECT 1');
  res.json({ service: 'payment-service', status: 'ok' });
}));

app.get('/payments/methods', (_req, res) => res.json(METHODS));

app.post('/payments', ah(async (req, res) => {
  const { orderId, userId, amount, method, details = {} } = req.body || {};
  const errors = [];
  if (!orderId) errors.push('orderId is required');
  if (!Number.isInteger(Number(amount)) || Number(amount) < 1) errors.push('amount must be a whole number of rupees (>= 1)');
  const m = METHODS.find((x) => x.code === method);
  if (!m) errors.push(`method must be one of ${METHODS.map((x) => x.code).join(', ')}`);
  if (errors.length) return res.status(400).json({ error: 'invalid payment request', details: errors });

  let instrument = null;
  let declineReason = null;
  let status;

  if (method === 'CREDIT_CARD' || method === 'DEBIT_CARD') {
    const v = validateCard(details);
    if (v.errors.length) return res.status(400).json({ error: 'invalid card details', details: v.errors });
    instrument = { type: 'card', brand: v.brand, last4: v.num.slice(-4) };
    if (v.num.endsWith('0002')) declineReason = 'card declined by issuing bank';
    else if (v.num.endsWith('9995')) declineReason = 'insufficient funds';
    status = declineReason ? 'FAILED' : 'PAID';
  } else if (method === 'UPI') {
    const vpa = String(details.vpa || '').trim();
    if (!/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/.test(vpa)) {
      return res.status(400).json({ error: 'invalid UPI ID', details: ['vpa must look like name@bank'] });
    }
    instrument = { type: 'upi', vpa: maskVpa(vpa) };
    if (/^fail/i.test(vpa)) declineReason = 'UPI request declined or timed out';
    status = declineReason ? 'FAILED' : 'PAID';
  } else {
    if (Number(amount) > COD_MAX_AMOUNT) {
      return res.status(400).json({
        error: 'pay on delivery not available',
        details: [`Pay on Delivery is available only for orders up to Rs ${COD_MAX_AMOUNT}`],
      });
    }
    instrument = { type: 'cod' };
    status = 'COD_PENDING';
  }

  const transactionRef = method === 'COD' ? null : `TXN${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  let row;
  try {
    const r = await db.query(
      `INSERT INTO payments (id, order_id, user_id, method, amount, status, instrument, transaction_ref, failure_reason)
       VALUES ('PAY' || lpad(nextval('payment_seq')::text, 6, '0'), $1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       RETURNING *`,
      [String(orderId), userId == null ? null : Number(userId), method, Number(amount), status, JSON.stringify(instrument), transactionRef, declineReason]
    );
    row = r.rows[0];
  } catch (e) {
    if (e.code === '23505') {
      const a = await db.query("SELECT id FROM payments WHERE order_id = $1 AND status IN ('PAID', 'COD_PENDING')", [String(orderId)]);
      return res.status(409).json({ error: 'order already has an active payment', paymentId: a.rows.length ? a.rows[0].id : null });
    }
    throw e;
  }

  const payment = toApi(row);
  if (status === 'FAILED') return res.status(402).json({ error: 'payment declined', reason: declineReason, payment });
  res.status(201).json(payment);
}));

app.get('/payments', ah(async (req, res) => {
  const where = [];
  const params = [];
  if (req.query.orderId) {
    params.push(String(req.query.orderId));
    where.push(`order_id = $${params.length}`);
  }
  if (req.query.userId) {
    if (!/^\d{1,9}$/.test(String(req.query.userId))) return res.json([]);
    params.push(Number(req.query.userId));
    where.push(`user_id = $${params.length}`);
  }
  const r = await db.query(`SELECT * FROM payments ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC`, params);
  res.json(r.rows.map(toApi));
}));

app.get('/payments/:id', ah(async (req, res) => {
  const r = await db.query('SELECT * FROM payments WHERE id = $1', [req.params.id]);
  if (!r.rows.length) throw httpError(404, 'payment not found');
  res.json(toApi(r.rows[0]));
}));

// Shared reply when a conditional UPDATE matched nothing: unknown payment, or wrong state.
async function explainNoMatch(id, expected) {
  const r = await db.query('SELECT status FROM payments WHERE id = $1', [id]);
  if (!r.rows.length) throw httpError(404, 'payment not found');
  throw httpError(409, `payment is ${r.rows[0].status}, expected ${expected}`);
}

// Full refund of an online payment (cancelled order)
app.post('/payments/:id/refund', ah(async (req, res) => {
  const refundRef = `RFD${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const r = await db.query(
    "UPDATE payments SET status = 'REFUNDED', refund_ref = $2, updated_at = now() WHERE id = $1 AND status = 'PAID' RETURNING *",
    [req.params.id, refundRef]
  );
  if (!r.rows.length) return explainNoMatch(req.params.id, 'PAID');
  res.json(toApi(r.rows[0]));
}));

// Cash collected by the delivery partner
app.post('/payments/:id/collect', ah(async (req, res) => {
  const r = await db.query(
    "UPDATE payments SET status = 'PAID', collected_at = now(), updated_at = now() WHERE id = $1 AND status = 'COD_PENDING' AND method = 'COD' RETURNING *",
    [req.params.id]
  );
  if (!r.rows.length) return explainNoMatch(req.params.id, 'COD_PENDING');
  res.json(toApi(r.rows[0]));
}));

// COD order cancelled before delivery
app.post('/payments/:id/cancel', ah(async (req, res) => {
  const r = await db.query(
    "UPDATE payments SET status = 'CANCELLED', updated_at = now() WHERE id = $1 AND status = 'COD_PENDING' RETURNING *",
    [req.params.id]
  );
  if (!r.rows.length) return explainNoMatch(req.params.id, 'COD_PENDING');
  res.json(toApi(r.rows[0]));
}));

app.use((err, _req, res, _next) => {
  if (!err.status) {
    console.error(err);
    return res.status(500).json({ error: 'internal server error' });
  }
  res.status(err.status).json({ error: err.message });
});

const port = process.env.PORT || 3005;
db.init(SCHEMA)
  .then(() => app.listen(port, () => console.log(`payment-service listening on ${port}`)))
  .catch((e) => {
    console.error('startup failed:', e);
    process.exit(1);
  });
