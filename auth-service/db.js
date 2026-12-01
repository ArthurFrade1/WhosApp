const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// Idempotente e seguro entre réplicas concorrentes (advisory lock).
async function initSchema() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect().catch(() => null);
    if (!client) { if (attempt > 20) throw new Error('postgres indisponível'); await new Promise(r => setTimeout(r, 1000)); continue; }
    try {
      await client.query('SELECT pg_advisory_lock(424242)');
      await client.query(sql);
      await client.query('SELECT pg_advisory_unlock(424242)');
      return;
    } finally { client.release(); }
  }
}
module.exports = { pool, initSchema };
