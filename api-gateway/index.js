const express = require('express');
const crypto = require('crypto');
const { verify } = require('./jwt');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('JWT_SECRET is required');
  process.exit(1);
}
const ADMIN_KEY = process.env.ADMIN_API_KEY || '';

const app = express();
app.use(express.json());

const STORE = 'Shetty Fashion World';

const URLS = {
  'user-service': process.env.USER_SERVICE_URL || 'http://user-service:3001',
  'order-service': process.env.ORDER_SERVICE_URL || 'http://order-service:3002',
  'product-service': process.env.PRODUCT_SERVICE_URL || 'http://product-service:3003',
  'cart-service': process.env.CART_SERVICE_URL || 'http://cart-service:3004',
  'payment-service': process.env.PAYMENT_SERVICE_URL || 'http://payment-service:3005',
};

const ROUTES = {
  '/auth': URLS['user-service'],
  '/users': URLS['user-service'],
  '/products': URLS['product-service'],
  '/categories': URLS['product-service'],
  '/cart': URLS['cart-service'],
  '/orders': URLS['order-service'],
  '/payments': URLS['payment-service'],
};

// Anyone can call these without logging in.
const PUBLIC = [
  ['GET', /^\/$/],
  ['GET', /^\/health(\/all)?$/],
  ['GET', /^\/categories\/?$/],
  ['GET', /^\/products(\/\d+)?\/?$/],
  ['GET', /^\/payments\/methods\/?$/],
  ['POST', /^\/auth\/(request-otp|verify-otp)\/?$/],
];

// Store team only: send header  x-admin-key: <ADMIN_API_KEY>
const ADMIN_ONLY = [
  { methods: ['GET', 'POST'], re: /^\/users\/?$/ },
  { methods: ['POST', 'PUT', 'PATCH', 'DELETE'], re: /^\/products(\/.*)?$/ },
  { methods: ['PATCH'], re: /^\/orders\/[^/]+\/status\/?$/ },
  { methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], re: /^\/payments(?!\/methods\/?$)(\/.*)?$/ },
];

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-key',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Who is calling? A customer (Bearer token from OTP login) or the store team (admin key).
app.use((req, res, next) => {
  req.isAdmin = Boolean(ADMIN_KEY) && safeEqual(req.get('x-admin-key'), ADMIN_KEY);
  req.userId = null;
  const auth = req.get('authorization') || '';
  if (auth.startsWith('Bearer ')) {
    const payload = verify(auth.slice(7), JWT_SECRET);
    if (payload && payload.sub) req.userId = String(payload.sub);
  }

  if (PUBLIC.some(([m, re]) => m === req.method && re.test(req.path))) return next();

  if (!req.isAdmin && !req.userId) {
    return res.status(401).json({
      error: 'login required',
      hint: 'POST /auth/request-otp then POST /auth/verify-otp, and send the token as "Authorization: Bearer <token>"',
    });
  }

  if (!req.isAdmin) {
    if (ADMIN_ONLY.some((r) => r.methods.includes(req.method) && r.re.test(req.path))) {
      return res.status(403).json({ error: 'forbidden: admin access required' });
    }
    // Customers can only touch their own cart and profile
    const m = req.path.match(/^\/(cart|users)\/([^/]+)/);
    if (m && m[2] !== req.userId) {
      return res.status(403).json({ error: 'you can only access your own data' });
    }
  }
  next();
});

async function proxy(req, res, base) {
  try {
    const url = new URL(req.originalUrl, 'http://gateway');
    const path = url.pathname.replace(/\/$/, '');
    const asCustomer = req.userId && !req.isAdmin;
    let body = req.body;
    const headers = { 'Content-Type': 'application/json' };

    if (asCustomer) {
      headers['x-user-id'] = req.userId; // downstream services trust this header; clients cannot set it
      if (path === '/orders' && req.method === 'GET') url.searchParams.set('userId', req.userId);
      if (path === '/orders' && req.method === 'POST') body = { ...body, userId: Number(req.userId) };
    }

    const r = await fetch(base + url.pathname + url.search, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    res.status(r.status).json(await r.json());
  } catch (e) {
    res.status(502).json({ error: 'upstream unavailable', detail: e.message });
  }
}

app.get('/', (_req, res) =>
  res.json({
    store: STORE,
    tagline: 'Clothes, accessories & footwear for the whole family',
    login: 'POST /auth/request-otp  ->  POST /auth/verify-otp',
    endpoints: Object.keys(ROUTES),
    paymentMethods: ['CREDIT_CARD', 'DEBIT_CARD', 'UPI', 'COD'],
  })
);

app.get('/health', (_req, res) => res.json({ service: 'api-gateway', status: 'ok' }));

app.get('/health/all', async (_req, res) => {
  const results = await Promise.all(
    Object.entries(URLS).map(async ([name, url]) => {
      try {
        const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) });
        return [name, r.ok ? 'ok' : `error ${r.status}`];
      } catch {
        return [name, 'unreachable'];
      }
    })
  );
  const healthy = results.every(([, s]) => s === 'ok');
  res.status(healthy ? 200 : 503).json({
    store: STORE,
    gateway: 'ok',
    status: healthy ? 'ok' : 'degraded',
    services: Object.fromEntries(results),
  });
});

for (const [prefix, base] of Object.entries(ROUTES)) {
  app.use(prefix, (req, res) => proxy(req, res, base));
}

app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`${STORE} api-gateway listening on ${port}`));
