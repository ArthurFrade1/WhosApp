const express = require('express');
const os = require('os');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool, initSchema } = require('./db');

const JWT_SECRET = process.env.JWT_SECRET;
const app = express();
app.use(express.json({ limit: '10kb' }));

app.get('/health', (_req, res) =>
  res.json({ status: 'ok', service: 'auth-service', instance: os.hostname() }));

const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);

function auth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return res.status(401).json({ error: 'token ausente' });
  try {
    const p = jwt.verify(m[1], JWT_SECRET, { algorithms: ['HS256'] });
    req.user = { id: String(p.sub), username: p.username };
    next();
  } catch { res.status(401).json({ error: 'token inválido' }); }
}

app.post('/register', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || !/^[A-Za-z0-9_.-]{3,32}$/.test(username))
    return res.status(400).json({ error: 'username deve ter 3-32 caracteres [A-Za-z0-9_.-]' });
  if (typeof password !== 'string' || password.length < 6 || password.length > 72)
    return res.status(400).json({ error: 'senha deve ter 6-72 caracteres' });
  const hash = await bcrypt.hash(password, 10);
  const r = await pool.query(
    'INSERT INTO users (username, password_hash) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id, username',
    [username, hash]);
  if (!r.rowCount) return res.status(409).json({ error: 'username já existe' });
  res.status(201).json({ id: r.rows[0].id, username: r.rows[0].username });
}));

const DUMMY_HASH = bcrypt.hashSync('dummy-password', 10);
app.post('/login', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string')
    return res.status(400).json({ error: 'username e password obrigatórios' });
  const r = await pool.query('SELECT id, username, password_hash FROM users WHERE username=$1', [username]);
  const u = r.rows[0];
  const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) return res.status(401).json({ error: 'credenciais inválidas' });
  const token = jwt.sign({ sub: u.id, username: u.username }, JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  res.json({ token, user: { id: u.id, username: u.username } });
}));

app.get('/me', auth, (req, res) => res.json({ id: req.user.id, username: req.user.username }));

app.get('/users', auth, wrap(async (req, res) => {
  const q = String(req.query.q || '').replace(/[\\%_]/g, '\\$&');
  const r = await pool.query(
    `SELECT id, username FROM users WHERE id <> $1 AND username ILIKE $2 ESCAPE '\\' ORDER BY username LIMIT 100`,
    [req.user.id, q + '%']);
  res.json(r.rows);
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.type === 'entity.parse.failed' ? 400 : 500).json({ error: 'erro interno' });
});

module.exports = { app };
if (require.main === module) (async () => {
  if (!JWT_SECRET) throw new Error('JWT_SECRET ausente');
  await initSchema();
  const port = process.env.PORT || 3000;
  app.listen(port, '0.0.0.0', () => console.log('auth-service ' + os.hostname() + ' listening on ' + port));
})().catch(e => { console.error(e); process.exit(1); });
