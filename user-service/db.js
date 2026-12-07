// PostgreSQL connection. Settings come from the standard PG* environment variables
// (PGHOST, PGUSER, PGPASSWORD, PGDATABASE), which docker-compose provides.
const { Pool } = require('pg');

const pool = new Pool({ max: 10 });
pool.on('error', (e) => console.error('postgres pool error:', e.message));

const query = (text, params) => pool.query(text, params);

// Waits for the database, creates tables if missing, then runs the optional seed function.
async function init(schemaSql, seedFn) {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query('SELECT 1');
      break;
    } catch (e) {
      if (attempt >= 30) throw e;
      console.log(`waiting for database (attempt ${attempt})...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await pool.query(schemaSql);
  if (seedFn) await seedFn();
}

module.exports = { pool, query, init };
