const express = require('express');
const http = require('http');
const os = require('os');
const jwt = require('jsonwebtoken');
const Redis = require('ioredis');
const { WebSocketServer } = require('ws');
const { pool, initSchema } = require('./db');

const JWT_SECRET = process.env.JWT_SECRET;
const MAX_LEN = 4000;
const app = express();
app.use(express.json({ limit: '20kb' }));

app.get('/health', (_req, res) =>
  res.json({ status: 'ok', service: 'chat-service', instance: os.hostname() }));

const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);
const isId = v => /^\d{1,18}$/.test(String(v));

function verify(token) {
  const p = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  return { id: String(p.sub), username: p.username };
}
function auth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return res.status(401).json({ error: 'token ausente' });
  try { req.user = verify(m[1]); next(); } catch { res.status(401).json({ error: 'token inválido' }); }
}
app.use(['/conversations', '/groups', '/messages'], auth);

async function memberIds(conversationId) {
  const r = await pool.query('SELECT user_id FROM conversation_members WHERE conversation_id=$1', [conversationId]);
  return r.rows.map(x => x.user_id);
}
async function isMember(conversationId, userId) {
  const r = await pool.query('SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2', [conversationId, userId]);
  return r.rowCount > 0;
}

// Lista conversas 1:1 e grupos do usuário (com última mensagem).
app.get('/conversations', wrap(async (req, res) => {
  const r = await pool.query(`
    SELECT c.id, c.type, c.name, c.created_at,
      CASE WHEN c.type='direct' THEN (
        SELECT json_build_object('id',u.id,'username',u.username)
        FROM conversation_members m2 JOIN users u ON u.id=m2.user_id
        WHERE m2.conversation_id=c.id AND m2.user_id<>$1 LIMIT 1) END AS peer,
      (SELECT row_to_json(lm) FROM (
         SELECT id, sender_id AS "senderId", content, created_at AS "createdAt"
         FROM messages WHERE conversation_id=c.id ORDER BY created_at DESC, id DESC LIMIT 1) lm) AS last_message
    FROM conversations c JOIN conversation_members m ON m.conversation_id=c.id AND m.user_id=$1
    ORDER BY COALESCE((SELECT max(created_at) FROM messages WHERE conversation_id=c.id), c.created_at) DESC`,
    [req.user.id]);
  res.json(r.rows);
}));

// Obtém/cria conversa 1:1 sob demanda.
app.post('/conversations/direct', wrap(async (req, res) => {
  const { userId } = req.body || {};
  if (!isId(userId)) return res.status(400).json({ error: 'userId inválido' });
  if (String(userId) === req.user.id) return res.status(400).json({ error: 'não é possível conversar consigo mesmo' });
  const peer = await pool.query('SELECT id, username FROM users WHERE id=$1', [userId]);
  if (!peer.rowCount) return res.status(404).json({ error: 'usuário não encontrado' });
  const [a, b] = [BigInt(req.user.id), BigInt(userId)].sort((x, y) => (x < y ? -1 : 1));
  const key = `${a}:${b}`;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO conversations (type, direct_key, created_by) VALUES ('direct',$1,$2)
       ON CONFLICT (direct_key) DO NOTHING RETURNING id`, [key, req.user.id]);
    let id, created = false;
    if (ins.rowCount) {
      id = ins.rows[0].id; created = true;
      await client.query('INSERT INTO conversation_members (conversation_id,user_id) VALUES ($1,$2),($1,$3)', [id, req.user.id, userId]);
    } else {
      id = (await client.query('SELECT id FROM conversations WHERE direct_key=$1', [key])).rows[0].id;
    }
    await client.query('COMMIT');
    res.status(created ? 201 : 200).json({ id, type: 'direct', peer: peer.rows[0] });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}));

app.post('/groups', wrap(async (req, res) => {
  const { name, members } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || name.length > 100) return res.status(400).json({ error: 'nome inválido' });
  if (!Array.isArray(members) || !members.every(isId)) return res.status(400).json({ error: 'members deve ser lista de userId' });
  const ids = [...new Set([req.user.id, ...members.map(String)])];
  if (ids.length > 200) return res.status(400).json({ error: 'máximo de 200 membros' });
  const found = await pool.query('SELECT id FROM users WHERE id = ANY($1::bigint[])', [ids]);
  if (found.rowCount !== ids.length) return res.status(400).json({ error: 'algum membro não existe' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await client.query(`INSERT INTO conversations (type,name,created_by) VALUES ('group',$1,$2) RETURNING id, type, name, created_at`, [name.trim(), req.user.id]);
    await client.query('INSERT INTO conversation_members (conversation_id,user_id) SELECT $1, unnest($2::bigint[])', [c.rows[0].id, ids]);
    await client.query('COMMIT');
    res.status(201).json({ ...c.rows[0], members: ids });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}));

app.get('/groups/:id', wrap(async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'id inválido' });
  if (!(await isMember(req.params.id, req.user.id))) return res.status(404).json({ error: 'grupo não encontrado' });
  const c = await pool.query(`SELECT id, type, name, created_by AS "createdBy", created_at AS "createdAt" FROM conversations WHERE id=$1 AND type='group'`, [req.params.id]);
  if (!c.rowCount) return res.status(404).json({ error: 'grupo não encontrado' });
  const m = await pool.query(`SELECT u.id, u.username FROM conversation_members cm JOIN users u ON u.id=cm.user_id WHERE cm.conversation_id=$1 ORDER BY u.username`, [req.params.id]);
  res.json({ ...c.rows[0], members: m.rows });
}));

// Histórico paginado: retorna em ordem cronológica crescente. before = id da mensagem (cursor).
app.get('/messages', wrap(async (req, res) => {
  const { conversationId, before } = req.query;
  if (!isId(conversationId)) return res.status(400).json({ error: 'conversationId inválido' });
  if (before !== undefined && !isId(before)) return res.status(400).json({ error: 'before inválido' });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  if (!(await isMember(conversationId, req.user.id))) return res.status(403).json({ error: 'sem acesso à conversa' });
  const r = await pool.query(`
    SELECT * FROM (
      SELECT m.id, m.conversation_id AS "conversationId", m.sender_id AS "senderId", u.username AS "senderName", m.content, m.created_at AS "createdAt"
      FROM messages m JOIN users u ON u.id=m.sender_id
      WHERE m.conversation_id=$1 AND ($2::bigint IS NULL OR m.id < $2::bigint)
      ORDER BY m.created_at DESC, m.id DESC LIMIT $3) t
    ORDER BY "createdAt" ASC, id ASC`, [conversationId, before ?? null, limit]);
  res.json(r.rows);
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.type === 'entity.parse.failed' ? 400 : 500).json({ error: 'erro interno' });
});

// ---------- WebSocket + Redis Pub/Sub ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const sockets = new Map(); // userId -> Set<ws> (apenas desta réplica)

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws') return socket.destroy();
  let user;
  try { user = verify(url.searchParams.get('token') || ''); }
  catch { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, ws => { ws.user = user; wss.emit('connection', ws); });
});

let pub;
wss.on('connection', ws => {
  const { id } = ws.user;
  if (!sockets.has(id)) sockets.set(id, new Set());
  sockets.get(id).add(ws);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('close', () => { const s = sockets.get(id); s.delete(ws); if (!s.size) sockets.delete(id); });
  ws.on('error', () => {});
  const err = m => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'error', error: m }));
  ws.send(JSON.stringify({ type: 'ready', user: ws.user, instance: os.hostname() }));

  ws.on('message', async raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return err('JSON inválido'); }
    if (!msg || msg.type !== 'send') return err('tipo desconhecido');
    const content = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!isId(msg.conversationId)) return err('conversationId inválido');
    if (!content || content.length > MAX_LEN) return err('conteúdo inválido');
    try {
      if (!(await isMember(msg.conversationId, id))) return err('sem acesso à conversa');
      const r = await pool.query(
        'INSERT INTO messages (conversation_id, sender_id, content) VALUES ($1,$2,$3) RETURNING id, created_at',
        [msg.conversationId, id, content]);
      const members = await memberIds(msg.conversationId);
      const payload = {
        type: 'message', id: r.rows[0].id, conversationId: String(msg.conversationId), senderId: id,
        senderName: ws.user.username, content, createdAt: r.rows[0].created_at.toISOString(), members,
      };
      await pub.publish(`chat:${msg.conversationId}`, JSON.stringify(payload));
    } catch (e) { console.error(e); err('falha ao enviar'); }
  });
});

// Cada réplica assina chat:* e entrega aos sockets locais dos membros da conversa.
function setupRedis() {
  const url = process.env.REDIS_URL;
  pub = new Redis(url);
  const sub = new Redis(url);
  pub.on('error', e => console.error('redis pub', e.message));
  sub.on('error', e => console.error('redis sub', e.message));
  sub.psubscribe('chat:*');
  sub.on('pmessage', (_p, _ch, data) => {
    let m; try { m = JSON.parse(data); } catch { return; }
    const { members, ...out } = m;
    const text = JSON.stringify(out);
    for (const uid of members) for (const ws of sockets.get(String(uid)) || []) if (ws.readyState === 1) ws.send(text);
  });
}

setInterval(() => {
  for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); }
}, 30000).unref();

module.exports = { app, server, wss, setupRedis };
if (require.main === module) (async () => {
  if (!JWT_SECRET) throw new Error('JWT_SECRET ausente');
  await initSchema();
  setupRedis();
  const port = process.env.PORT || 3000;
  server.listen(port, '0.0.0.0', () => console.log('chat-service ' + os.hostname() + ' listening on ' + port));
})().catch(e => { console.error(e); process.exit(1); });
