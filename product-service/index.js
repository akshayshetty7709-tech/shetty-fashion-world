const express = require('express');
const db = require('./db');

const app = express();
app.use(express.json());

const ah = (fn) => (req, res, next) => fn(req, res).catch(next);
const httpError = (status, message) => Object.assign(new Error(message), { status });
const intParam = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);

const CATEGORIES = ['clothing', 'accessories', 'footwear'];

const CLOTH = ['S', 'M', 'L', 'XL', 'XXL'];
const KIDS = ['2-3Y', '4-5Y', '6-7Y', '8-9Y'];
const FREE = ['FREE SIZE'];
const ONE = ['ONE SIZE'];
const SHOE = ['6', '7', '8', '9', '10'];

// name, category, type, gender, brand, mrp, price, sizes, stock
const SEED = [
  // ---- Men's clothing ----
  ['Cotton Formal Shirt', 'clothing', 'shirts', 'men', 'Shetty Classics', 1799, 899, CLOTH, 80],
  ['Graphic Print T-Shirt', 'clothing', 't-shirts', 'men', 'UrbanStreet', 999, 499, CLOTH, 120],
  ['Slim Fit Stretch Jeans', 'clothing', 'jeans', 'men', 'DenimCo', 2499, 1299, ['28', '30', '32', '34', '36'], 60],
  ['Embroidered Cotton Kurta Set', 'clothing', 'ethnic-wear', 'men', 'Ethnic Roots', 3299, 1799, CLOTH, 40],
  ['Denim Trucker Jacket', 'clothing', 'jackets', 'men', 'DenimCo', 3499, 2199, CLOTH, 35],
  ['Two-Piece Formal Suit', 'clothing', 'suits', 'men', 'Shetty Classics', 9999, 5999, ['38', '40', '42', '44'], 15],
  ['Dri-Fit Track Pants', 'clothing', 'activewear', 'men', 'ActiveFit', 1499, 799, CLOTH, 90],
  ['Wedding Sherwani', 'clothing', 'ethnic-wear', 'men', 'Royal Weaves', 14999, 9499, CLOTH, 10],
  // ---- Women's clothing ----
  ['Kanjivaram Silk Saree', 'clothing', 'sarees', 'women', 'Royal Weaves', 12999, 7999, FREE, 20],
  ['Anarkali Kurti', 'clothing', 'kurtis', 'women', 'Ethnic Roots', 1999, 999, CLOTH, 100],
  ['Bridal Lehenga Choli', 'clothing', 'lehengas', 'women', 'Royal Weaves', 29999, 18999, CLOTH, 8],
  ['Floral Maxi Dress', 'clothing', 'dresses', 'women', 'Bloom', 2499, 1399, CLOTH, 55],
  ['High-Waist Mom Jeans', 'clothing', 'jeans', 'women', 'DenimCo', 2299, 1199, ['26', '28', '30', '32'], 65],
  ['Cotton Palazzo Set', 'clothing', 'ethnic-wear', 'women', 'Ethnic Roots', 1899, 1099, CLOTH, 50],
  ['Ribbed Crop Top', 'clothing', 'tops', 'women', 'Bloom', 799, 399, CLOTH, 110],
  ['Printed Salwar Suit Set', 'clothing', 'ethnic-wear', 'women', 'Ethnic Roots', 2799, 1599, CLOTH, 45],
  ['Yoga Leggings', 'clothing', 'activewear', 'women', 'ActiveFit', 1299, 699, CLOTH, 100],
  // ---- Kids ----
  ['Boys Party Wear Kurta Set', 'clothing', 'ethnic-wear', 'kids', 'Little Shetty', 1799, 999, KIDS, 40],
  ['Girls Princess Frock', 'clothing', 'dresses', 'kids', 'Little Shetty', 1599, 849, KIDS, 50],
  ['Kids Cotton T-Shirt (Pack of 3)', 'clothing', 't-shirts', 'kids', 'Little Shetty', 999, 599, KIDS, 90],
  ['Kids Denim Dungaree', 'clothing', 'dungarees', 'kids', 'Little Shetty', 1399, 799, KIDS, 45],
  // ---- Winter / unisex ----
  ['Woolen Cable-Knit Sweater', 'clothing', 'sweaters', 'unisex', 'WinterWear', 2199, 1199, CLOTH, 60],
  ['Fleece Zip Hoodie', 'clothing', 'hoodies', 'unisex', 'UrbanStreet', 1999, 1099, CLOTH, 75],
  // ---- Accessories ----
  ['Analog Chronograph Watch', 'accessories', 'watches', 'men', 'Timeless', 5999, 2999, ONE, 30],
  ["Rose Gold Women's Watch", 'accessories', 'watches', 'women', 'Timeless', 4999, 2499, ONE, 30],
  ['Leather Handbag', 'accessories', 'bags', 'women', 'Luxe Lane', 4499, 2399, ONE, 40],
  ['Laptop Backpack', 'accessories', 'bags', 'unisex', 'Trek&Co', 2499, 1299, ONE, 70],
  ['Genuine Leather Belt', 'accessories', 'belts', 'men', 'Shetty Classics', 1299, 699, ['30', '32', '34', '36', '38'], 80],
  ['Aviator Sunglasses', 'accessories', 'sunglasses', 'unisex', 'ShadeX', 2999, 1499, ONE, 60],
  ['Gold-Plated Temple Necklace Set', 'accessories', 'jewellery', 'women', 'Aabharan', 3999, 1999, ONE, 35],
  ['Oxidised Silver Jhumka Earrings', 'accessories', 'jewellery', 'women', 'Aabharan', 799, 399, ONE, 100],
  ['Kundan Bangles (Set of 4)', 'accessories', 'jewellery', 'women', 'Aabharan', 1599, 899, ['2.4', '2.6', '2.8'], 50],
  ['Leather Bi-Fold Wallet', 'accessories', 'wallets', 'men', 'Shetty Classics', 1199, 599, ONE, 90],
  ['Cotton Baseball Cap', 'accessories', 'caps', 'unisex', 'UrbanStreet', 599, 299, ONE, 120],
  ['Printed Silk Scarf', 'accessories', 'scarves', 'women', 'Luxe Lane', 999, 549, ONE, 60],
  ['Pashmina-Blend Muffler', 'accessories', 'scarves', 'unisex', 'WinterWear', 1499, 799, ONE, 50],
  ['Tie & Cufflink Gift Set', 'accessories', 'formal-accessories', 'men', 'Shetty Classics', 1499, 799, ONE, 45],
  ['Embellished Hair Accessory Set', 'accessories', 'hair-accessories', 'women', 'Bloom', 599, 299, ONE, 100],
  // ---- Footwear ----
  ['Classic White Sneakers', 'footwear', 'sneakers', 'unisex', 'StepUp', 2999, 1599, SHOE, 70],
  ['Kolhapuri Leather Sandals', 'footwear', 'sandals', 'women', 'Ethnic Roots', 1499, 849, ['6', '7', '8', '9'], 60],
  ['Leather Formal Oxfords', 'footwear', 'formal-shoes', 'men', 'Shetty Classics', 3999, 2299, ['7', '8', '9', '10', '11'], 40],
  ['Block Heel Sandals', 'footwear', 'heels', 'women', 'StepUp', 2299, 1199, SHOE, 45],
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  type TEXT NOT NULL,
  gender TEXT NOT NULL,
  brand TEXT NOT NULL,
  mrp INTEGER NOT NULL CHECK (mrp >= 0),
  price INTEGER NOT NULL CHECK (price > 0),
  sizes TEXT[] NOT NULL,
  stock INTEGER NOT NULL CHECK (stock >= 0),
  rating DOUBLE PRECISION NOT NULL DEFAULT 4.0,
  description TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS products_category_type_idx ON products (category, type);
`;

async function seed() {
  const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM products');
  if (rows[0].n > 0) return;
  for (let i = 0; i < SEED.length; i++) {
    const [name, category, type, gender, brand, mrp, price, sizes, stock] = SEED[i];
    await db.query(
      `INSERT INTO products (name, category, type, gender, brand, mrp, price, sizes, stock, rating, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        name, category, type, gender, brand, mrp, price, sizes, stock,
        Number((3.6 + ((i + 1) % 13) / 10).toFixed(1)),
        `${brand} ${name.toLowerCase()} - quality ${type.replace('-', ' ')} from Shetty Fashion World.`,
      ]
    );
  }
}

const view = (p) => ({
  ...p,
  discountPercent: p.mrp > 0 ? Math.round(((p.mrp - p.price) / p.mrp) * 100) : 0,
  inStock: p.stock > 0,
});

app.get('/health', ah(async (_req, res) => {
  await db.query('SELECT 1');
  res.json({ service: 'product-service', status: 'ok' });
}));

// category -> list of product types, e.g. { clothing: ['shirts', ...], accessories: [...] }
app.get('/categories', ah(async (_req, res) => {
  const r = await db.query('SELECT category, array_agg(DISTINCT type ORDER BY type) AS types FROM products GROUP BY category ORDER BY category');
  res.json(Object.fromEntries(r.rows.map((row) => [row.category, row.types])));
}));

app.get('/products', ah(async (req, res) => {
  const { q, category, type, gender, brand, minPrice, maxPrice, sort } = req.query;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 12));

  const where = [];
  const params = [];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (category) add('category = ?', String(category));
  if (type) add('type = ?', String(type));
  if (gender) add("(gender = ? OR gender = 'unisex')", String(gender));
  if (brand) add('LOWER(brand) = LOWER(?)', String(brand));
  if (minPrice && Number.isFinite(Number(minPrice))) add('price >= ?', Number(minPrice));
  if (maxPrice && Number.isFinite(Number(maxPrice))) add('price <= ?', Number(maxPrice));
  if (q) add("(name || ' ' || brand || ' ' || type || ' ' || description) ILIKE ?", `%${String(q)}%`);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const orderBy = {
    price_asc: 'price ASC, id',
    price_desc: 'price DESC, id',
    discount: '(mrp - price)::float / NULLIF(mrp, 0) DESC, id',
    rating: 'rating DESC, id',
  }[sort] || 'id';

  const total = await db.query(`SELECT COUNT(*)::int AS n FROM products ${whereSql}`, params);
  const rows = await db.query(
    `SELECT * FROM products ${whereSql} ORDER BY ${orderBy} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit]
  );
  res.json({ total: total.rows[0].n, page, limit, items: rows.rows.map(view) });
}));

app.get('/products/:id', ah(async (req, res) => {
  const id = intParam(req.params.id);
  const r = id ? await db.query('SELECT * FROM products WHERE id = $1', [id]) : { rows: [] };
  if (!r.rows.length) throw httpError(404, 'product not found');
  res.json(view(r.rows[0]));
}));

// Admin: add a product
app.post('/products', ah(async (req, res) => {
  const { name, category, type, gender = 'unisex', brand = 'Shetty Fashion World', mrp, price, sizes = ONE, stock = 0 } = req.body || {};
  const errors = [];
  if (!name) errors.push('name is required');
  if (!CATEGORIES.includes(category)) errors.push(`category must be one of ${CATEGORIES.join(', ')}`);
  if (!type) errors.push('type is required');
  if (!(Number(price) > 0)) errors.push('price must be positive');
  if (!(Number(mrp) >= Number(price))) errors.push('mrp must be >= price');
  if (!Array.isArray(sizes) || !sizes.length) errors.push('sizes must be a non-empty array');
  if (!Number.isInteger(stock) || stock < 0) errors.push('stock must be a non-negative integer');
  if (errors.length) return res.status(400).json({ error: 'invalid product', details: errors });
  const r = await db.query(
    `INSERT INTO products (name, category, type, gender, brand, mrp, price, sizes, stock, rating, description)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 4.0, $10) RETURNING *`,
    [name, category, type, gender, brand, Math.round(Number(mrp)), Math.round(Number(price)), sizes.map(String), stock, `${brand} ${name}`]
  );
  res.status(201).json(view(r.rows[0]));
}));

// Internal: used by order-service to hold / give back stock.
// The UPDATE is atomic, so two customers can never buy the last item at the same time.
app.post('/products/:id/reserve', ah(async (req, res) => {
  const id = intParam(req.params.id);
  const qty = Number(req.body && req.body.quantity);
  if (!Number.isInteger(qty) || qty < 1) throw httpError(400, 'quantity must be a positive integer');
  const r = id ? await db.query('UPDATE products SET stock = stock - $2 WHERE id = $1 AND stock >= $2 RETURNING id, stock', [id, qty]) : { rows: [] };
  if (r.rows.length) return res.json(r.rows[0]);
  const p = id ? await db.query('SELECT stock FROM products WHERE id = $1', [id]) : { rows: [] };
  if (!p.rows.length) throw httpError(404, 'product not found');
  res.status(409).json({ error: 'insufficient stock', available: p.rows[0].stock });
}));

app.post('/products/:id/release', ah(async (req, res) => {
  const id = intParam(req.params.id);
  const qty = Number(req.body && req.body.quantity);
  if (!Number.isInteger(qty) || qty < 1) throw httpError(400, 'quantity must be a positive integer');
  const r = id ? await db.query('UPDATE products SET stock = stock + $2 WHERE id = $1 RETURNING id, stock', [id, qty]) : { rows: [] };
  if (!r.rows.length) throw httpError(404, 'product not found');
  res.json(r.rows[0]);
}));

app.use((err, _req, res, _next) => {
  if (!err.status) {
    console.error(err);
    return res.status(500).json({ error: 'internal server error' });
  }
  res.status(err.status).json({ error: err.message });
});

const port = process.env.PORT || 3003;
db.init(SCHEMA, seed)
  .then(() => app.listen(port, () => console.log(`product-service listening on ${port}`)))
  .catch((e) => {
    console.error('startup failed:', e);
    process.exit(1);
  });
