const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { mockDb, mockRedis, listen, token, jpost } = require('./helpers');

const published = mockRedis();
const members = { '10': ['1', '2', '3'], '11': ['1'] };     // conversationId -> membros
let nextMsg = 100; const inserted = [];
const calls = mockDb(async (sql, p) => {
  if (/SELECT 1 FROM conversation_members/.test(sql)) return { rowCount: (members[p[0]] || []).includes(String(p[1])) ? 1 : 0, rows: [] };
  if (/SELECT user_id FROM conversation_members/.test(sql)) return { rows: (members[p[0]] || []).map(user_id => ({ user_id })), rowCount: 1 };
  if (/INSERT INTO messages/.test(sql)) { inserted.push(p); return { rows: [{ id: String(nextMsg++), created_at: new Date('2026-01-01T00:00:00Z') }], rowCount: 1 }; }
  if (/SELECT id FROM users WHERE id = ANY/.test(sql)) return { rows: p[0].filter(i => i !== '404').map(id => ({ id })), rowCount: p[0].filter(i => i !== '404').length };
  if (/INSERT INTO conversations/.test(sql) && /'group'/.test(sql)) return { rows: [{ id: '55', type: 'group', name: p[0], created_at: new Date() }], rowCount: 1 };
  if (/SELECT \* FROM \(/.test(sql)) return { rows: [{ id: '1', content: 'oi' }], rowCount: 1 };
});
const { server, setupRedis } = require(process.cwd() + '/server.js');
let base;
const T1 = token(1, 'u1'), T4 = token(4, 'u4');
const H = t => ({ authorization: 'Bearer ' + t });
before(async () => { setupRedis(); base = await listen(server); });
after(() => { server.closeAllConnections?.(); server.close(); });

describe('chat-service: criação de grupo (POST /groups)', () => {
  test('sem token -> 401', async () => assert.equal((await jpost(base + '/groups', { name: 'g', members: ['2'] })).status, 401));
  test('nome vazio/branco -> 400', async () => assert.equal((await jpost(base + '/groups', { name: '   ', members: ['2'] }, T1)).status, 400));
  test('nome > 100 chars -> 400', async () => assert.equal((await jpost(base + '/groups', { name: 'x'.repeat(101), members: ['2'] }, T1)).status, 400));
  test('members não-array -> 400', async () => assert.equal((await jpost(base + '/groups', { name: 'g', members: '2' }, T1)).status, 400));
  test('members com id inválido (SQL injection) -> 400', async () => assert.equal((await jpost(base + '/groups', { name: 'g', members: ["2; DROP TABLE users"] }, T1)).status, 400));
  test('membro inexistente -> 400', async () => assert.equal((await jpost(base + '/groups', { name: 'g', members: ['404'] }, T1)).status, 400));
  test('mais de 200 membros -> 400', async () => assert.equal((await jpost(base + '/groups', { name: 'g', members: Array.from({ length: 201 }, (_, i) => String(i + 1000)) }, T1)).status, 400));
  test('grupo válido -> 201, criador incluído e membros deduplicados', async () => {
    const r = await jpost(base + '/groups', { name: '  Estudo  ', members: ['2', '2', '3'] }, T1);
    assert.equal(r.status, 201);
    const j = await r.json();
    assert.equal(j.name, 'Estudo'); assert.deepEqual(j.members.sort(), ['1', '2', '3']);
    assert.ok(calls.some(c => /^COMMIT/.test(c.sql)));
  });
});

describe('chat-service: histórico e autorização REST', () => {
  test('conversationId inválido -> 400', async () => assert.equal((await fetch(base + '/messages?conversationId=abc', { headers: H(T1) })).status, 400));
  test('before inválido -> 400', async () => assert.equal((await fetch(base + '/messages?conversationId=10&before=x', { headers: H(T1) })).status, 400));
  test('não-membro -> 403', async () => assert.equal((await fetch(base + '/messages?conversationId=10', { headers: H(T4) })).status, 403));
  test('membro -> 200 e limit é limitado a 200', async () => {
    const r = await fetch(base + '/messages?conversationId=10&limit=99999', { headers: H(T1) });
    assert.equal(r.status, 200);
    assert.equal(calls.filter(c => /SELECT \* FROM \(/.test(c.sql)).pop().params[2], 200);
  });
  test('conversa direta consigo mesmo -> 400', async () => assert.equal((await jpost(base + '/conversations/direct', { userId: '1' }, T1)).status, 400));
});

function openWs(tok) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${tok}`); ws.inbox = [];
    ws.on('message', d => { const m = JSON.parse(d); if (m.type === 'ready') res(ws); else ws.inbox.push(m); });
    ws.on('error', rej);
  });
}
const until = async (f, ms = 2000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 10)); } };

describe('chat-service: WebSocket e persistência de mensagens', () => {
  test('token inválido é rejeitado no upgrade', async () => {
    await assert.rejects(() => openWs('lixo'));
  });
  test('membro envia: INSERT parametrizado + PUBLISH em chat:<id> com lista de membros', async () => {
    const ws = await openWs(T1);
    ws.send(JSON.stringify({ type: 'send', conversationId: '10', content: '  olá  ' }));
    await until(() => published.length);
    assert.deepEqual(inserted.pop(), ['10', '1', 'olá']);            // conteúdo trimado, sender vem do JWT
    const p = published.pop();
    assert.equal(p.ch, 'chat:10');
    assert.equal(p.data.senderName, 'u1'); assert.deepEqual(p.data.members, ['1', '2', '3']); assert.equal(p.data.content, 'olá');
    ws.close();
  });
  test('não-membro recebe erro e nada é persistido nem publicado', async () => {
    const before = inserted.length, pb = published.length;
    const ws = await openWs(T4);
    ws.send(JSON.stringify({ type: 'send', conversationId: '10', content: 'invasão' }));
    await until(() => ws.inbox.length);
    assert.equal(ws.inbox[0].type, 'error');
    assert.equal(inserted.length, before); assert.equal(published.length, pb);
    ws.close();
  });
  test('conteúdo vazio, >4000 chars, JSON inválido e tipo desconhecido -> erro', async () => {
    const ws = await openWs(T1), n = inserted.length;
    ws.send(JSON.stringify({ type: 'send', conversationId: '10', content: '   ' }));
    ws.send(JSON.stringify({ type: 'send', conversationId: '10', content: 'x'.repeat(4001) }));
    ws.send('{nao-json');
    ws.send(JSON.stringify({ type: 'foo' }));
    await until(() => ws.inbox.length === 4);
    assert.ok(ws.inbox.every(m => m.type === 'error')); assert.equal(inserted.length, n);
    ws.close();
  });
});
