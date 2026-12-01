// Integração ponta a ponta via nginx (BASE=http://nginx dentro da rede do compose).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const BASE = process.env.BASE || 'http://nginx';
const WSB = BASE.replace(/^http/, 'ws');
const S = Date.now().toString(36);

const call = async (method, path, { body, token } = {}) => {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) }, body: body && JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json, headers: r.headers };
};
async function signup(name) {
  const u = `${name}_${S}`;
  assert.equal((await call('POST', '/api/auth/register', { body: { username: u, password: 'senha123' } })).status, 201);
  const l = await call('POST', '/api/auth/login', { body: { username: u, password: 'senha123' } });
  assert.equal(l.status, 200);
  return { username: u, id: l.json.user.id, token: l.json.token };
}
const sockets = [];
function openWs(token) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${WSB}/ws?token=${token}`); ws.inbox = []; sockets.push(ws);
    ws.on('message', d => { const m = JSON.parse(d); if (m.type === 'ready') { ws.instance = m.instance; res(ws); } else ws.inbox.push(m); });
    ws.on('error', rej);
  });
}
const waitFor = async (ws, pred, ms = 4000) => { const t = Date.now(); for (;;) { const m = ws.inbox.find(pred); if (m) return m; if (Date.now() - t > ms) throw new Error('timeout aguardando mensagem'); await new Promise(r => setTimeout(r, 15)); } };
const send = (ws, conversationId, content) => ws.send(JSON.stringify({ type: 'send', conversationId, content }));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let A, B, C, D;
before(async () => { [A, B, C, D] = await Promise.all(['alice', 'bob', 'carol', 'dave'].map(signup)); });
after(() => { sockets.forEach(s => s.terminate()); });

describe('Nginx: roteamento e estáticos', () => {
  test('GET / serve o frontend (text/html)', async () => {
    const r = await fetch(BASE + '/'); assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/html/);
    assert.match(await r.text(), /Chat Distribu/);
  });
  test('style.css é servido como text/css e app.js como javascript (regressão do bug de MIME)', async () => {
    assert.match((await fetch(BASE + '/style.css')).headers.get('content-type'), /text\/css/);
    assert.match((await fetch(BASE + '/app.js')).headers.get('content-type'), /javascript/);
  });
  test('/health do nginx e /api/*/health das réplicas, com header X-Upstream', async () => {
    assert.equal((await call('GET', '/health')).json.service, 'nginx');
    for (const s of ['auth', 'chat']) {
      const r = await call('GET', `/api/${s}/health`);
      assert.equal(r.status, 200); assert.equal(r.json.service, `${s}-service`); assert.match(r.headers.get('x-upstream'), /^\d+\.\d+\.\d+\.\d+:3000$/);
    }
  });
  test('round-robin: 20 requisições atingem mais de uma réplica de cada serviço', async () => {
    for (const s of ['auth', 'chat']) {
      const inst = new Set(); for (let i = 0; i < 20; i++) inst.add((await call('GET', `/api/${s}/health`)).json.instance);
      assert.ok(inst.size >= 2, `${s}: apenas ${inst.size} réplica(s)`);
    }
  });
});

describe('Auth via nginx: cadastro -> login -> token', () => {
  test('duplicado -> 409, senha errada -> 401', async () => {
    assert.equal((await call('POST', '/api/auth/register', { body: { username: A.username, password: 'senha123' } })).status, 409);
    assert.equal((await call('POST', '/api/auth/login', { body: { username: A.username, password: 'errada!!' } })).status, 401);
  });
  test('/me com o token devolve o usuário; sem token 401', async () => {
    assert.deepEqual((await call('GET', '/api/auth/me', { token: A.token })).json, { id: A.id, username: A.username });
    assert.equal((await call('GET', '/api/auth/me')).status, 401);
  });
  test('token emitido pelo auth-service é aceito pelo chat-service (segredo compartilhado)', async () => {
    assert.equal((await call('GET', '/api/chat/conversations', { token: A.token })).status, 200);
    assert.equal((await call('GET', '/api/chat/conversations')).status, 401);
    assert.equal((await call('GET', '/api/chat/conversations', { token: 'lixo' })).status, 401);
  });
  test('/users?q= encontra por prefixo e não lista o próprio usuário', async () => {
    const r = await call('GET', `/api/auth/users?q=bob_${S}`, { token: A.token });
    assert.deepEqual(r.json.map(u => u.username), [B.username]);
    assert.ok(!(await call('GET', `/api/auth/users?q=alice_${S}`, { token: A.token })).json.length);
  });
});

describe('Chat 1:1: criação sob demanda, tempo real e histórico', () => {
  let conv, wa, wb, wc;
  before(async () => { [wa, wb, wc] = await Promise.all([openWs(A.token), openWs(B.token), openWs(C.token)]); });
  test('POST /conversations/direct é idempotente (201 depois 200, mesmo id, simétrico)', async () => {
    const r1 = await call('POST', '/api/chat/conversations/direct', { token: A.token, body: { userId: B.id } });
    const r2 = await call('POST', '/api/chat/conversations/direct', { token: A.token, body: { userId: B.id } });
    const r3 = await call('POST', '/api/chat/conversations/direct', { token: B.token, body: { userId: A.id } });
    assert.equal(r1.status, 201); assert.equal(r2.status, 200); assert.equal(r1.json.id, r2.json.id); assert.equal(r3.json.id, r1.json.id);
    conv = r1.json.id;
  });
  test('mensagem de A chega em B (e eco em A) e NÃO chega em C', async () => {
    send(wa, conv, 'oi bob 1:1');
    const mb = await waitFor(wb, m => m.content === 'oi bob 1:1');
    await waitFor(wa, m => m.content === 'oi bob 1:1');
    assert.equal(mb.conversationId, conv); assert.equal(mb.senderId, A.id); assert.equal(mb.senderName, A.username);
    assert.ok(!('members' in mb), 'lista interna de membros não deve vazar ao cliente');
    await sleep(300); assert.equal(wc.inbox.filter(m => m.type === 'message').length, 0);
  });
  test('histórico persistido via REST (ordem cronológica) e acessível só a membros', async () => {
    send(wb, conv, 'resposta do bob'); await waitFor(wa, m => m.content === 'resposta do bob');
    const h = await call('GET', `/api/chat/messages?conversationId=${conv}`, { token: A.token });
    assert.deepEqual(h.json.map(m => m.content), ['oi bob 1:1', 'resposta do bob']);
    assert.equal((await call('GET', `/api/chat/messages?conversationId=${conv}`, { token: C.token })).status, 403);
  });
  test('paginação: limit e before', async () => {
    const all = (await call('GET', `/api/chat/messages?conversationId=${conv}`, { token: A.token })).json;
    const p = await call('GET', `/api/chat/messages?conversationId=${conv}&before=${all[1].id}&limit=1`, { token: A.token });
    assert.deepEqual(p.json.map(m => m.id), [all[0].id]);
  });
  test('terceiro não consegue enviar na conversa alheia', async () => {
    send(wc, conv, 'intruso'); const e = await waitFor(wc, m => m.type === 'error');
    assert.match(e.error, /acesso/);
    assert.ok(!(await call('GET', `/api/chat/messages?conversationId=${conv}`, { token: A.token })).json.some(m => m.content === 'intruso'));
  });
  test('conversa aparece em /conversations com peer e última mensagem', async () => {
    const l = (await call('GET', '/api/chat/conversations', { token: A.token })).json.find(c => c.id === conv);
    assert.equal(l.type, 'direct'); assert.equal(l.peer.username, B.username); assert.equal(l.last_message.content, 'resposta do bob');
  });
});

describe('Chat em grupo', () => {
  let gid, wa, wb, wc, wd;
  before(async () => { [wa, wb, wc, wd] = await Promise.all([openWs(A.token), openWs(B.token), openWs(C.token), openWs(D.token)]); });
  test('criar grupo (A + B + C), detalhes com membros', async () => {
    const r = await call('POST', '/api/chat/groups', { token: A.token, body: { name: 'Estudos ' + S, members: [B.id, C.id] } });
    assert.equal(r.status, 201); gid = r.json.id;
    const d = await call('GET', `/api/chat/groups/${gid}`, { token: B.token });
    assert.deepEqual(d.json.members.map(m => m.username).sort(), [A.username, B.username, C.username].sort());
    assert.equal((await call('GET', `/api/chat/groups/${gid}`, { token: D.token })).status, 404);
  });
  test('mensagem do grupo chega a A, B e C e não a D (não-membro)', async () => {
    send(wb, gid, 'olá grupo');
    for (const w of [wa, wb, wc]) assert.equal((await waitFor(w, m => m.content === 'olá grupo')).conversationId, gid);
    await sleep(300); assert.equal(wd.inbox.filter(m => m.type === 'message').length, 0);
  });
  test('sem vazamento entre conversas: mensagem do grupo não aparece no histórico 1:1 e vice-versa', async () => {
    const direct = (await call('POST', '/api/chat/conversations/direct', { token: A.token, body: { userId: B.id } })).json.id;
    send(wa, direct, 'só 1:1'); await waitFor(wb, m => m.content === 'só 1:1');
    assert.ok(!wc.inbox.some(m => m.content === 'só 1:1'));
    const gh = (await call('GET', `/api/chat/messages?conversationId=${gid}`, { token: A.token })).json.map(m => m.content);
    assert.deepEqual(gh, ['olá grupo']);
  });
  test('D não lê histórico nem envia no grupo', async () => {
    assert.equal((await call('GET', `/api/chat/messages?conversationId=${gid}`, { token: D.token })).status, 403);
    send(wd, gid, 'invasão'); assert.match((await waitFor(wd, m => m.type === 'error')).error, /acesso/);
  });
  test('validações via nginx: nome vazio, membro inexistente, sem token', async () => {
    assert.equal((await call('POST', '/api/chat/groups', { token: A.token, body: { name: '', members: [B.id] } })).status, 400);
    assert.equal((await call('POST', '/api/chat/groups', { token: A.token, body: { name: 'x', members: ['99999999'] } })).status, 400);
    assert.equal((await call('POST', '/api/chat/groups', { body: { name: 'x', members: [B.id] } })).status, 401);
  });
});

describe('Entrega cross-réplica (Redis Pub/Sub) e reconexão', () => {
  test('sockets em réplicas diferentes do chat-service trocam mensagens', async () => {
    // abre sockets de A e B até que estejam em réplicas distintas (round-robin do nginx)
    let wa, wb;
    for (let i = 0; i < 8; i++) {
      wa = await openWs(A.token); wb = await openWs(B.token);
      if (wa.instance !== wb.instance) break;
      wa.terminate(); wb.terminate();
    }
    assert.notEqual(wa.instance, wb.instance, 'não consegui sockets em réplicas distintas');
    const conv = (await call('POST', '/api/chat/conversations/direct', { token: A.token, body: { userId: B.id } })).json.id;
    send(wa, conv, 'cross-replica'); const m = await waitFor(wb, x => x.content === 'cross-replica');
    assert.equal(m.senderId, A.id);
    console.log(`    réplicas: A em ${wa.instance} -> B em ${wb.instance}`);
  });
  test('após reconectar, o histórico preserva mensagens enviadas enquanto offline', async () => {
    const conv = (await call('POST', '/api/chat/conversations/direct', { token: A.token, body: { userId: B.id } })).json.id;
    const wa = await openWs(A.token); send(wa, conv, 'enquanto B offline'); await waitFor(wa, m => m.content === 'enquanto B offline');
    const h = (await call('GET', `/api/chat/messages?conversationId=${conv}`, { token: B.token })).json;
    assert.ok(h.some(m => m.content === 'enquanto B offline'));
  });
  test('WebSocket com token inválido -> upgrade recusado (401)', async () => {
    await assert.rejects(() => openWs('token-invalido'), /401|Unexpected/);
  });
});
