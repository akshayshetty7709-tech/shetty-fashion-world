const express = require('express');
const db = require('./db');

const app = express();
app.use(express.json());

const PRODUCT_URL = process.env.PRODUCT_SERVICE_URL || 'http://product-service:3003';

const MAX_QTY_PER_ITEM = 10;
const FREE_SHIPPING_ABOVE = 999;
const SHIPPING_FEE = 79;

const COUPONS = {
  WELCOME10: { description: '10% off, up to Rs 500', percent: 10, max: 500, minSubtotal: 0 },
  FESTIVE20: { description: '20% off on orders above Rs 2999, up to Rs 1000', percent: 20, max: 1000, minSubtotal: 2999 },
};

const ah = (fn) => (req, res, next) => fn(req, res).catch(next);
const httpError = (status, message) => Object.assign(new Error(message), { status });
const intParam = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);

function uid(req) {
  const id = intParam(req.params.userId);
  if (!id) throw httpError(400, 'invalid userId');
  return id;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cart_items (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  size TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  UNIQUE (user_id, product_id, size)
);
CREATE TABLE IF NOT EXISTS cart_coupons (
  user_id INTEGER PRIMARY KEY,
  code TEXT NOT NULL
);
`;

async function fetchProduct(id) {
  let r;
  try {
    r = await fetch(`${PRODUCT_URL}/products/${id}`, { signal: AbortSignal.timeout(5000) });
  } catch {
    throw httpError(502, 'product-service unavailable');
  }
  if (r.status === 404) return null;
  if (!r.ok) throw httpError(502, `product-service responded ${r.status}`);
  return r.json();
}

async function loadCart(userId) {
  const items = await db.query(
    'SELECT id, product_id AS "productId", size, quantity FROM cart_items WHERE user_id = $1 ORDER BY id',
    [userId]
  );
  const c = await db.query('SELECT code FROM cart_coupons WHERE user_id = $1', [userId]);
  return { items: items.rows, coupon: c.rows.length ? c.rows[0].code : null };
}

// Builds the priced view of a cart using live prices from product-service
async function buildView(userId) {
  const cart = await loadCart(userId);
  const products = await Promise.all(cart.items.map((it) => fetchProduct(it.productId)));

  let subtotal = 0;
  let mrpTotal = 0;
  let itemCount = 0;
  let hasIssues = false;

  const items = cart.items.map((it, i) => {
    const p = products[i];
    if (!p) {
      hasIssues = true;
      return { ...it, available: false, issue: 'product no longer available' };
    }
    const issue = p.stock < it.quantity ? `only ${p.stock} left in stock` : null;
    if (issue) hasIssues = true;
    subtotal += p.price * it.quantity;
    mrpTotal += p.mrp * it.quantity;
    itemCount += it.quantity;
    return {
      id: it.id,
      productId: p.id,
      name: p.name,
      brand: p.brand,
      category: p.category,
      type: p.type,
      size: it.size,
      quantity: it.quantity,
      unitPrice: p.price,
      mrp: p.mrp,
      lineTotal: p.price * it.quantity,
      available: !issue,
      issue,
    };
  });

  let couponDiscount = 0;
  let couponNote = null;
  if (cart.coupon && COUPONS[cart.coupon]) {
    const c = COUPONS[cart.coupon];
    if (subtotal >= c.minSubtotal) {
      couponDiscount = Math.min(Math.floor((subtotal * c.percent) / 100), c.max);
    } else {
      couponNote = `${cart.coupon} needs a cart value of at least Rs ${c.minSubtotal}`;
    }
  }

  const shipping = items.length === 0 || subtotal >= FREE_SHIPPING_ABOVE ? 0 : SHIPPING_FEE;
  const total = subtotal - couponDiscount + shipping;

  return {
    userId,
    items,
    coupon: cart.coupon,
    summary: {
      itemCount,
      mrpTotal,
      productDiscount: mrpTotal - subtotal,
      subtotal,
      couponDiscount,
      couponNote,
      shipping,
      total,
      currency: 'INR',
      freeShippingAbove: FREE_SHIPPING_ABOVE,
    },
    checkoutReady: items.length > 0 && !hasIssues,
  };
}

app.get('/health', ah(async (_req, res) => {
  await db.query('SELECT 1');
  res.json({ service: 'cart-service', status: 'ok' });
}));

app.get('/cart/:userId', ah(async (req, res) => res.json(await buildView(uid(req)))));

app.post('/cart/:userId/items', ah(async (req, res) => {
  const userId = uid(req);
  const { productId, size, quantity = 1 } = req.body || {};
  const qty = Number(quantity);
  if (!productId) throw httpError(400, 'productId is required');
  if (!Number.isInteger(qty) || qty < 1) throw httpError(400, 'quantity must be a positive integer');

  const p = await fetchProduct(productId);
  if (!p) throw httpError(404, 'product not found');
  if (!size || !p.sizes.includes(size)) throw httpError(400, `size must be one of: ${p.sizes.join(', ')}`);

  const existing = await db.query('SELECT quantity FROM cart_items WHERE user_id = $1 AND product_id = $2 AND size = $3', [userId, p.id, size]);
  const newQty = (existing.rows.length ? existing.rows[0].quantity : 0) + qty;
  if (newQty > MAX_QTY_PER_ITEM) throw httpError(400, `max ${MAX_QTY_PER_ITEM} per item`);
  if (newQty > p.stock) throw httpError(409, `only ${p.stock} left in stock`);

  await db.query(
    `INSERT INTO cart_items (user_id, product_id, size, quantity) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, product_id, size) DO UPDATE SET quantity = EXCLUDED.quantity`,
    [userId, p.id, size, newQty]
  );
  res.status(201).json(await buildView(userId));
}));

app.patch('/cart/:userId/items/:itemId', ah(async (req, res) => {
  const userId = uid(req);
  const itemId = intParam(req.params.itemId);
  const item = itemId ? await db.query('SELECT product_id FROM cart_items WHERE id = $1 AND user_id = $2', [itemId, userId]) : { rows: [] };
  if (!item.rows.length) throw httpError(404, 'cart item not found');
  const qty = Number(req.body && req.body.quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_ITEM) {
    throw httpError(400, `quantity must be between 1 and ${MAX_QTY_PER_ITEM}`);
  }
  const p = await fetchProduct(item.rows[0].product_id);
  if (p && qty > p.stock) throw httpError(409, `only ${p.stock} left in stock`);
  await db.query('UPDATE cart_items SET quantity = $3 WHERE id = $1 AND user_id = $2', [itemId, userId, qty]);
  res.json(await buildView(userId));
}));

app.delete('/cart/:userId/items/:itemId', ah(async (req, res) => {
  const userId = uid(req);
  const itemId = intParam(req.params.itemId);
  const r = itemId ? await db.query('DELETE FROM cart_items WHERE id = $1 AND user_id = $2 RETURNING id', [itemId, userId]) : { rows: [] };
  if (!r.rows.length) throw httpError(404, 'cart item not found');
  res.json(await buildView(userId));
}));

app.delete('/cart/:userId', ah(async (req, res) => {
  const userId = uid(req);
  await db.query('DELETE FROM cart_items WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM cart_coupons WHERE user_id = $1', [userId]);
  res.json({ cleared: true });
}));

app.post('/cart/:userId/coupon', ah(async (req, res) => {
  const userId = uid(req);
  const code = String((req.body && req.body.code) || '').toUpperCase();
  if (!COUPONS[code]) {
    return res.status(400).json({ error: 'invalid coupon code', available: Object.keys(COUPONS) });
  }
  await db.query(
    'INSERT INTO cart_coupons (user_id, code) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET code = EXCLUDED.code',
    [userId, code]
  );
  res.json(await buildView(userId));
}));

app.delete('/cart/:userId/coupon', ah(async (req, res) => {
  const userId = uid(req);
  await db.query('DELETE FROM cart_coupons WHERE user_id = $1', [userId]);
  res.json(await buildView(userId));
}));

app.use((err, _req, res, _next) => {
  if (!err.status) {
    console.error(err);
    return res.status(500).json({ error: 'internal server error' });
  }
  res.status(err.status).json({ error: err.message });
});

const port = process.env.PORT || 3004;
db.init(SCHEMA)
  .then(() => app.listen(port, () => console.log(`cart-service listening on ${port}`)))
  .catch((e) => {
    console.error('startup failed:', e);
    process.exit(1);
  });
