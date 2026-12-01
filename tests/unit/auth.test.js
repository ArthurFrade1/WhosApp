const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { mockDb, listen, token, jpost } = require('./helpers');

const HASH = bcrypt.hashSync('senha123', 4);
const users = new Map();      // fake tabela users
const calls = mockDb(async (sql, p) => {
  if (/INSERT INTO users/.test(sql)) {
    if (users.has(p[0])) return { rows: [], rowCount: 0 };
    users.set(p[0], { id: String(users.size + 1), username: p[0], password_hash: p[1] });
    const u = users.get(p[0]); return { rows: [{ id: u.id, username: u.username }], rowCount: 1 };
  }
  if (/SELECT id, username, password_hash/.test(sql)) {
    const u = users.get(p[0]); return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
  }
  if (/FROM users WHERE id <> /.test(sql)) return { rows: [{ id: '9', username: 'zed' }], rowCount: 1 };
});
users.set('alice', { id: '1', username: 'alice', password_hash: HASH });
const { app } = require(process.cwd() + '/server.js');
let base, srv;
before(async () => { srv = require('http').createServer(app); base = await listen(srv); });
after(() => srv.close());

describe('auth-service: cadastro', () => {
  test('username inválido -> 400', async () => assert.equal((await jpost(base + '/register', { username: 'a!', password: 'senha123' })).status, 400));
  test('senha curta -> 400', async () => assert.equal((await jpost(base + '/register', { username: 'bobby', password: '123' })).status, 400));
  test('senha > 72 chars -> 400', async () => assert.equal((await jpost(base + '/register', { username: 'bobby', password: 'x'.repeat(73) })).status, 400));
  test('tipos não-string -> 400', async () => assert.equal((await jpost(base + '/register', { username: 123, password: ['a'] })).status, 400));
  test('cadastro válido -> 201 e senha armazenada como bcrypt (não em texto)', async () => {
    const r = await jpost(base + '/register', { username: 'bobby', password: 'senha123' });
    assert.equal(r.status, 201);
    const stored = users.get('bobby').password_hash;
    assert.notEqual(stored, 'senha123'); assert.match(stored, /^\$2[aby]\$/); assert.ok(bcrypt.compareSync('senha123', stored));
  });
  test('username duplicado -> 409', async () => assert.equal((await jpost(base + '/register', { username: 'bobby', password: 'senha123' })).status, 409));
});

describe('auth-service: login e JWT', () => {
  test('credenciais corretas -> 200 + JWT HS256 com sub/username e exp de 1h', async () => {
    const r = await jpost(base + '/login', { username: 'alice', password: 'senha123' });
    assert.equal(r.status, 200);
    const { token: t, user } = await r.json();
    assert.deepEqual(user, { id: '1', username: 'alice' });
    const dec = jwt.verify(t, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    assert.equal(dec.sub, '1'); assert.equal(dec.username, 'alice'); assert.equal(dec.exp - dec.iat, 3600);
    assert.ok(!JSON.stringify(user).includes('hash'));
  });
  test('senha errada -> 401', async () => assert.equal((await jpost(base + '/login', { username: 'alice', password: 'errada1' })).status, 401));
  test('usuário inexistente -> 401 (mesma resposta, sem enumeração)', async () => {
    const a = await jpost(base + '/login', { username: 'ghost', password: 'senha123' });
    const b = await jpost(base + '/login', { username: 'alice', password: 'errada1' });
    assert.equal(a.status, 401); assert.deepEqual(await a.json(), await b.json());
  });
  test('corpo sem campos -> 400', async () => assert.equal((await jpost(base + '/login', {})).status, 400));
});

describe('auth-service: rotas protegidas', () => {
  test('/me sem token -> 401', async () => assert.equal((await fetch(base + '/me')).status, 401));
  test('/me com token adulterado -> 401', async () => assert.equal((await fetch(base + '/me', { headers: { authorization: 'Bearer ' + token(1, 'alice') + 'x' } })).status, 401));
  test('/me com token assinado por outro segredo -> 401', async () => {
    const bad = jwt.sign({ sub: '1', username: 'alice' }, 'outro-segredo');
    assert.equal((await fetch(base + '/me', { headers: { authorization: 'Bearer ' + bad } })).status, 401);
  });
  test('/me com token expirado -> 401', async () => {
    const old = jwt.sign({ sub: '1', username: 'alice' }, process.env.JWT_SECRET, { expiresIn: -10 });
    assert.equal((await fetch(base + '/me', { headers: { authorization: 'Bearer ' + old } })).status, 401);
  });
  test('/me com token alg=none -> 401', async () => {
    const b = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    assert.equal((await fetch(base + '/me', { headers: { authorization: `Bearer ${b({ alg: 'none' })}.${b({ sub: '1', username: 'alice' })}.` } })).status, 401);
  });
  test('/me válido -> {id,username}', async () => {
    const r = await fetch(base + '/me', { headers: { authorization: 'Bearer ' + token(1, 'alice') } });
    assert.deepEqual(await r.json(), { id: '1', username: 'alice' });
  });
  test('/users escapa curingas LIKE (% e _) e exclui o próprio usuário', async () => {
    const r = await fetch(base + '/users?q=%25_', { headers: { authorization: 'Bearer ' + token(1, 'alice') } });
    assert.equal(r.status, 200);
    const c = calls.filter(x => /FROM users WHERE id <>/.test(x.sql)).pop();
    assert.equal(c.params[0], '1'); assert.equal(c.params[1], '\\%\\_%');
  });
  test('/health informa serviço e instância', async () => {
    const j = await (await fetch(base + '/health')).json();
    assert.equal(j.status, 'ok'); assert.equal(j.service, 'auth-service'); assert.ok(j.instance);
  });
});
