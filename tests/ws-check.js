// Executado dentro de um container chat-service (usa 'ws'), conectando via nginx (upgrade).
// Uso: node - <base-ws> <tokenA> <tokenB> <tokenC> <direct> <group>  < ws-check.js
const WebSocket = require('ws');
const [base, tA, tB, tC, direct, group] = process.argv.slice(2);
function open(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base}/ws?token=${token}`); ws.inbox = [];
    ws.on('message', d => { const m = JSON.parse(d); if (m.type === 'ready') { ws.instance = m.instance; resolve(ws); } else ws.inbox.push(m); });
    ws.on('error', reject);
  });
}
const wait = (ws, pred, ms = 3000) => new Promise((res, rej) => {
  const t0 = Date.now();
  (function poll() { const m = ws.inbox.find(pred); if (m) return res(m); if (Date.now() - t0 > ms) return rej(new Error('timeout')); setTimeout(poll, 20); })();
});
const fail = m => { console.log('FAIL', m); process.exit(1); };
(async () => {
  // várias conexões para espalhar entre réplicas (round-robin do nginx)
  const a = await open(tA), b = await open(tB), c = await open(tC);
  console.log('instâncias WS: A=%s B=%s C=%s', a.instance, b.instance, c.instance);
  a.send(JSON.stringify({ type: 'send', conversationId: direct, content: 'oi 1:1' }));
  await wait(b, m => m.content === 'oi 1:1' && m.conversationId === direct);
  await wait(a, m => m.content === 'oi 1:1');
  if (c.inbox.some(m => m.content === 'oi 1:1')) fail('C recebeu mensagem 1:1 alheia');
  console.log('OK 1:1 entregue a B (e eco a A), não vazou para C');
  b.send(JSON.stringify({ type: 'send', conversationId: group, content: 'oi grupo' }));
  await wait(a, m => m.content === 'oi grupo'); await wait(c, m => m.content === 'oi grupo'); await wait(b, m => m.content === 'oi grupo');
  console.log('OK grupo entregue a A, B e C');
  c.send(JSON.stringify({ type: 'send', conversationId: direct, content: 'intruso' }));
  await wait(c, m => m.type === 'error');
  console.log('OK não-membro rejeitado');
  await new Promise((resolve) => { const w = new WebSocket(`${base}/ws?token=invalido`); w.on('error', resolve); w.on('unexpected-response', (_q, r) => { console.log('OK token inválido -> HTTP', r.statusCode); resolve(); }); });
  process.exit(0);
})().catch(e => fail(e.message));
