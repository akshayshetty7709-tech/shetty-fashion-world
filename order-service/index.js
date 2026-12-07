const express = require('express');
const db = require('./db');

const app = express();
app.use(express.json());

const USER_URL = process.env.USER_SERVICE_URL || 'http://user-service:3001';
const PRODUCT_URL = process.env.PRODUCT_SERVICE_URL || 'http://product-service:3003';
const CART_URL = process.env.CART_SERVICE_URL || 'http://cart-service:3004';
const PAYMENT_URL = process.env.PAYMENT_SERVICE_URL || 'http://payment-service:3005';

// Allowed status changes (admin / delivery partner)
const FLOW = {
  CONFIRMED: ['SHIPPED', 'CANCELLED'],
  SHIPPED: ['OUT_FOR_DELIVERY'],
  OUT_FOR_DELIVERY: ['DELIVERED'],
};

const ah = (fn) => (req, res, next) => fn(req, res).catch(next);
const httpError = (status, message) => Object.assign(new Error(message), { status });
const intParam = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);

const SCHEMA = `
CREATE SEQUENCE IF NOT EXISTS order_seq START 100001;
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  customer JSONB NOT NULL,
  ship_to JSONB NOT NULL,
  items JSONB NOT NULL,
  coupon TEXT,
  summary JSONB NOT NULL,
  status TEXT NOT NULL,
  payment_method TEXT NOT NULL,
  payment_status TEXT NOT NULL,
  payment_id TEXT,
  timeline JSONB NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_user_idx ON orders (user_id, created_at DESC);
`;

const rowToOrder = (r) => ({
  id: r.id,
  userId: r.user_id,
  customer: r.customer,
  shipTo: r.ship_to,
  items: r.items,
  coupon: r.coupon,
  summary: r.summary,
  status: r.status,
  paymentMethod: r.payment_method,
  paymentStatus: r.payment_status,
  paymentId: r.payment_id,
  createdAt: r.created_at,
  timeline: r.timeline,
});

async function insertOrder(o) {
  await db.query(
    `INSERT INTO orders (id, user_id, customer, ship_to, items, coupon, summary, status, payment_method, payment_status, payment_id, timeline, created_at)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7::jsonb, $8, $9, $10, $11, $12::jsonb, $13)`,
    [
      o.id, o.userId, JSON.stringify(o.customer), JSON.stringify(o.shipTo), JSON.stringify(o.items), o.coupon,
      JSON.stringify(o.summary), o.status, o.paymentMethod, o.paymentStatus, o.paymentId, JSON.stringify(o.timeline), o.createdAt,
    ]
  );
}

async function saveOrder(o) {
  await db.query(
    'UPDATE orders SET status = $2, payment_status = $3, payment_id = $4, timeline = $5::jsonb WHERE id = $1',
    [o.id, o.status, o.paymentStatus, o.paymentId, JSON.stringify(o.timeline)]
  );
}

async function getOrder(id) {
  const r = await db.query('SELECT * FROM orders WHERE id = $1', [id]);
  return r.rows.length ? rowToOrder(r.rows[0]) : null;
}

// The gateway adds x-user-id for logged-in customers. A customer can only see their own orders.
const isMine = (req, order) => {
  const caller = req.get('x-user-id');
  return !caller || Number(caller) === order.userId;
};

async function call(base, path, { method = 'GET', body } = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  let data = null;
  try {
    data = await r.json();
  } catch {
    /* empty body */
  }
  return { status: r.status, ok: r.ok, data };
}

const releaseStock = (items) =>
  Promise.all(
    items.map((it) =>
      call(PRODUCT_URL, `/products/${it.productId}/release`, { method: 'POST', body: { quantity: it.quantity } }).catch(() => {})
    )
  );

function setStatus(order, status) {
  order.status = status;
  order.timeline.push({ status, at: new Date().toISOString() });
}

app.get('/health', ah(async (_req, res) => {
  await db.query('SELECT 1');
  res.json({ service: 'order-service', status: 'ok' });
}));

// Checkout: cart -> stock reservation -> payment -> confirmed order
app.post('/orders', async (req, res) => {
  const { userId, addressId, address, payment } = req.body || {};
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  const caller = req.get('x-user-id');
  if (caller && Number(caller) !== Number(userId)) return res.status(403).json({ error: 'you can only place orders for yourself' });
  if (!payment || !payment.method) {
    return res.status(400).json({ error: 'payment.method is required (CREDIT_CARD, DEBIT_CARD, UPI or COD)' });
  }

  let reserved = [];
  let order = null;
  let paymentTaken = false;
  try {
    const u = await call(USER_URL, `/users/${userId}`);
    if (u.status === 404) return res.status(400).json({ error: 'user does not exist' });
    if (!u.ok) return res.status(502).json({ error: 'user-service error' });
    const user = u.data;

    const shipTo = address || (user.addresses || []).find((a) => a.id === Number(addressId));
    if (!shipTo) return res.status(400).json({ error: 'delivery address required (send address or a valid addressId)' });

    const c = await call(CART_URL, `/cart/${userId}`);
    if (!c.ok) return res.status(502).json({ error: 'cart-service error' });
    const cart = c.data;
    if (!cart.items.length) return res.status(400).json({ error: 'cart is empty' });
    if (!cart.checkoutReady) {
      return res.status(409).json({ error: 'some cart items are unavailable', items: cart.items.filter((i) => !i.available) });
    }

    // Hold stock
    for (const it of cart.items) {
      const r = await call(PRODUCT_URL, `/products/${it.productId}/reserve`, { method: 'POST', body: { quantity: it.quantity } });
      if (!r.ok) {
        await releaseStock(reserved);
        reserved = [];
        return res.status(409).json({ error: `could not reserve ${it.name}`, detail: r.data });
      }
      reserved.push(it);
    }

    const now = new Date().toISOString();
    const idRow = await db.query("SELECT 'SFW' || nextval('order_seq')::text AS id");
    order = {
      id: idRow.rows[0].id,
      userId: Number(userId),
      customer: { name: user.name, email: user.email, phone: user.phone },
      shipTo,
      items: cart.items,
      coupon: cart.coupon,
      summary: cart.summary,
      status: 'PENDING_PAYMENT',
      paymentMethod: payment.method,
      paymentStatus: 'PENDING',
      paymentId: null,
      createdAt: now,
      timeline: [{ status: 'PENDING_PAYMENT', at: now }],
    };
    await insertOrder(order);

    const pay = await call(PAYMENT_URL, '/payments', {
      method: 'POST',
      body: { orderId: order.id, userId: order.userId, amount: cart.summary.total, method: payment.method, details: payment.details || {} },
    });

    if (pay.status === 201) {
      paymentTaken = true;
      order.paymentId = pay.data.id;
      order.paymentStatus = pay.data.status; // PAID or COD_PENDING
      setStatus(order, 'CONFIRMED');
      await saveOrder(order);
      await call(CART_URL, `/cart/${userId}`, { method: 'DELETE' }).catch(() => {});
      return res.status(201).json(order);
    }

    // Payment did not go through: give stock back
    await releaseStock(reserved);
    reserved = [];
    if (pay.status === 400) {
      // Invalid payment details (bad card number, wrong UPI ID, COD not allowed...): no order is kept
      await db.query('DELETE FROM orders WHERE id = $1', [order.id]);
      return res.status(400).json({ error: pay.data.error, details: pay.data.details });
    }
    order.paymentStatus = 'FAILED';
    setStatus(order, 'PAYMENT_FAILED');
    if (pay.status === 402) order.paymentId = pay.data.payment && pay.data.payment.id;
    await saveOrder(order);
    if (pay.status === 402) {
      return res.status(402).json({ error: 'payment failed', reason: pay.data.reason, order });
    }
    return res.status(502).json({
      error: (pay.data && pay.data.error) || 'payment service error',
      details: pay.data && pay.data.details,
      order,
    });
  } catch (e) {
    if (paymentTaken) {
      // Money was taken but saving failed: do NOT release stock; flag it for support.
      console.error(`ORDER ${order.id}: payment ${order.paymentId} taken but order save failed:`, e.message);
      return res.status(502).json({ error: 'payment received but order could not be saved; contact support', orderId: order.id, paymentId: order.paymentId });
    }
    if (reserved.length) await releaseStock(reserved);
    if (order && order.status === 'PENDING_PAYMENT') {
      order.paymentStatus = 'FAILED';
      setStatus(order, 'PAYMENT_FAILED');
      await saveOrder(order).catch(() => {});
    }
    return res.status(502).json({ error: 'checkout failed', detail: e.message });
  }
});

app.get('/orders', ah(async (req, res) => {
  const userId = intParam(req.query.userId);
  if (!userId) throw httpError(400, 'userId query parameter is required');
  const r = await db.query('SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC, id DESC', [userId]);
  res.json(r.rows.map(rowToOrder));
}));

app.get('/orders/:id', ah(async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order || !isMine(req, order)) throw httpError(404, 'order not found');
  res.json(order);
}));

// Customer cancels (only before shipping); refunds online payments
app.post('/orders/:id/cancel', async (req, res) => {
  try {
    const order = await getOrder(req.params.id);
    if (!order || !isMine(req, order)) return res.status(404).json({ error: 'order not found' });
    if (order.status !== 'CONFIRMED') {
      return res.status(409).json({ error: `order is ${order.status} and can no longer be cancelled` });
    }
    if (order.paymentStatus === 'PAID') {
      const r = await call(PAYMENT_URL, `/payments/${order.paymentId}/refund`, { method: 'POST' });
      if (!r.ok) return res.status(502).json({ error: 'refund failed', detail: r.data });
      order.paymentStatus = 'REFUNDED';
    } else if (order.paymentStatus === 'COD_PENDING') {
      await call(PAYMENT_URL, `/payments/${order.paymentId}/cancel`, { method: 'POST' });
      order.paymentStatus = 'CANCELLED';
    }
    await releaseStock(order.items);
    setStatus(order, 'CANCELLED');
    await saveOrder(order);
    res.json(order);
  } catch (e) {
    res.status(502).json({ error: 'cancel failed', detail: e.message });
  }
});

// Admin / delivery partner: move order forward
app.patch('/orders/:id/status', async (req, res) => {
  try {
    const order = await getOrder(req.params.id);
    if (!order) return res.status(404).json({ error: 'order not found' });
    const next = req.body && req.body.status;
    const allowed = FLOW[order.status] || [];
    if (!allowed.includes(next)) {
      return res.status(409).json({ error: `cannot move from ${order.status} to ${next}`, allowed });
    }
    if (next === 'CANCELLED') return res.status(400).json({ error: 'use POST /orders/:id/cancel' });
    if (next === 'DELIVERED' && order.paymentStatus === 'COD_PENDING') {
      const r = await call(PAYMENT_URL, `/payments/${order.paymentId}/collect`, { method: 'POST' });
      if (!r.ok) return res.status(502).json({ error: 'could not record cash collection', detail: r.data });
      order.paymentStatus = 'PAID';
    }
    setStatus(order, next);
    await saveOrder(order);
    res.json(order);
  } catch (e) {
    res.status(502).json({ error: 'status update failed', detail: e.message });
  }
});

app.use((err, _req, res, _next) => {
  if (!err.status) {
    console.error(err);
    return res.status(500).json({ error: 'internal server error' });
  }
  res.status(err.status).json({ error: err.message });
});

const port = process.env.PORT || 3002;
db.init(SCHEMA)
  .then(() => app.listen(port, () => console.log(`order-service listening on ${port}`)))
  .catch((e) => {
    console.error('startup failed:', e);
    process.exit(1);
  });
