// Mocks de './db' e 'ioredis' injetados no require.cache: testes unitários sem Postgres/Redis.
const path = require('path');
process.env.JWT_SECRET = 'unit-test-secret';
const root = process.cwd(); // /app dentro do container do serviço

function mockModule(file, exports) {
  const p = require.resolve(file);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
// queryHandler(sql, params) => {rows,rowCount} | undefined
function mockDb(handler) {
  const calls = [];
  const run = async (sql, params) => {
    calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    const r = await handler(sql, params);
    return r || { rows: [], rowCount: 0 };
  };
  const pool = { query: run, connect: async () => ({ query: run, release() {} }) };
  mockModule(path.join(root, 'db.js'), { pool, initSchema: async () => {} });
  return calls;
}
function mockRedis() {
  const published = [];
  class FakeRedis {
    on() { return this; }
    psubscribe() {}
    async publish(ch, data) { published.push({ ch, data: JSON.parse(data) }); return 1; }
  }
  mockModule(require.resolve('ioredis'), FakeRedis);
  return published;
}
async function listen(server) {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
}
const jwt = require('jsonwebtoken');
const token = (id, username) => jwt.sign({ sub: String(id), username }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
const jpost = (url, body, tok) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(tok && { authorization: 'Bearer ' + tok }) }, body: JSON.stringify(body) });
module.exports = { mockDb, mockRedis, listen, token, jpost };
