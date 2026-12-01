// Carga: N usuários simultâneos, G grupos. Roda via nginx. Uso: node load.test.js  (env: BASE USERS GROUPS MSGS)
const WebSocket = require('ws');
const BASE = process.env.BASE || 'http://nginx';
const WSB = BASE.replace(/^http/, 'ws');
const USERS = +process.env.USERS || 100, GROUPS = +process.env.GROUPS || 20, MSGS = +process.env.MSGS || 5;
const PER = USERS / GROUPS;           // membros por grupo
const S = Date.now().toString(36);

const stats = {}; const upstreams = {}; const wsInstances = {};
const rec = (k, ms, ok) => { (stats[k] ||= { ok: 0, fail: 0, lat: [] }); ok ? (stats[k].ok++, stats[k].lat.push(ms)) : stats[k].fail++; };
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function http(k, method, path, { body, token } = {}) {
  const t0 = performance.now();
  try {
    const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) }, body: body && JSON.stringify(body) });
    const up = r.headers.get('x-upstream'); if (up) upstreams[up] = (upstreams[up] || 0) + 1;
    const json = await r.json().catch(() => null);
    rec(k, performance.now() - t0, r.status < 300); return { status: r.status, json };
  } catch (e) { rec(k, 0, false); return { status: 0, json: null }; }
}

const users = Array.from({ length: USERS }, (_, i) => ({ i, username: `load${i}_${S}`, group: Math.floor(i / PER), convs: new Set(), got: 0, dups: 0, seen: new Set(), leaks: 0, sent: 0 }));
let tDelivery = [], direct = {};

function connect(u) {
  return new Promise(res => {
    const t0 = performance.now();
    const ws = new WebSocket(`${WSB}/ws?token=${u.token}`); u.ws = ws;
    ws.on('message', d => {
      const m = JSON.parse(d);
      if (m.type === 'ready') { rec('ws-connect', performance.now() - t0, true); wsInstances[m.instance] = (wsInstances[m.instance] || 0) + 1; return res(true); }
      if (m.type === 'error') return rec('ws-error', 0, false);
      if (m.type !== 'message') return;
      if (!u.convs.has(m.conversationId)) u.leaks++;                       // recebeu de conversa da qual não é membro
      if (u.seen.has(m.id)) { u.dups++; return; } u.seen.add(m.id);
      u.got++; const ts = +m.content.split(':')[1]; if (ts) tDelivery.push(Date.now() - ts);
      if (m.senderId === u.id) tEcho.push(Date.now() - ts);
    });
    ws.on('error', () => { rec('ws-connect', 0, false); res(false); });
    ws.on('close', () => {});
  });
}
const tEcho = [];

(async () => {
  console.log(`== Carga: ${USERS} usuários, ${GROUPS} grupos (${PER}/grupo), ${MSGS} msgs de grupo + 1 direta por usuário -> ${BASE}`);
  const T0 = Date.now();

  // 1) cadastro + login concorrentes
  await Promise.all(users.map(async u => {
    await http('register', 'POST', '/api/auth/register', { body: { username: u.username, password: 'senha123' } });
    const l = await http('login', 'POST', '/api/auth/login', { body: { username: u.username, password: 'senha123' } });
    if (l.json?.token) { u.token = l.json.token; u.id = l.json.user.id; }
  }));
  const ok = users.filter(u => u.token); console.log(`fase 1 cadastro/login: ${ok.length}/${USERS} autenticados em ${Date.now() - T0} ms`);

  // 2) criação de grupos (um criador por grupo) + conversas 1:1 (pares i, i^1)
  await Promise.all(Array.from({ length: GROUPS }, async (_, g) => {
    const m = users.filter(u => u.group === g && u.token); if (!m.length) return;
    const r = await http('create-group', 'POST', '/api/chat/groups', { token: m[0].token, body: { name: `grupo${g}_${S}`, members: m.slice(1).map(u => u.id) } });
    if (r.json?.id) m.forEach(u => { u.gid = r.json.id; u.convs.add(r.json.id); });
  }));
  await Promise.all(users.filter(u => u.token && u.i % 2 === 0).map(async u => {
    const p = users[u.i + 1]; if (!p?.token) return;
    const r = await http('create-direct', 'POST', '/api/chat/conversations/direct', { token: u.token, body: { userId: p.id } });
    if (r.json?.id) { u.did = p.did = r.json.id; u.convs.add(r.json.id); p.convs.add(r.json.id); }
  }));
  console.log(`fase 2 grupos: ${users.filter(u => u.gid).length / PER} criados com membros; conversas 1:1: ${users.filter(u => u.did).length / 2} pares`);

  // 3) conexões WebSocket simultâneas
  const conn = await Promise.all(users.filter(u => u.token).map(connect));
  console.log(`fase 3 WebSocket: ${conn.filter(Boolean).length}/${ok.length} conectados; por réplica:`, JSON.stringify(wsInstances));

  // 4) troca de mensagens (todos enviam ao mesmo tempo, em rajadas)
  const T1 = Date.now(); let sent = 0, expected = 0;
  await Promise.all(users.filter(u => u.ws?.readyState === 1 && u.gid).map(async u => {
    for (let n = 0; n < MSGS; n++) {
      u.ws.send(JSON.stringify({ type: 'send', conversationId: u.gid, content: `L:${Date.now()}:g${n}` })); sent++; expected += PER;
      await sleep(Math.random() * 100);
    }
    if (u.did) { u.ws.send(JSON.stringify({ type: 'send', conversationId: u.did, content: `L:${Date.now()}:d` })); sent++; expected += 2; }
  }));
  for (let w = 0; w < 200 && users.reduce((a, u) => a + u.got, 0) < expected; w++) await sleep(100);   // até 20 s
  const received = users.reduce((a, u) => a + u.got, 0);
  console.log(`fase 4 mensagens: enviadas=${sent} entregas esperadas=${expected} recebidas=${received} em ${Date.now() - T1} ms`);

  // 5) histórico persistido (cada usuário lê o seu grupo)
  let histOk = 0, histBad = 0;
  await Promise.all(users.filter(u => u.gid).map(async u => {
    const r = await http('history', 'GET', `/api/chat/messages?conversationId=${u.gid}&limit=200`, { token: u.token });
    r.status === 200 && r.json.length === PER * MSGS ? histOk++ : histBad++;
  }));
  const chk = await http('conversations', 'GET', '/api/chat/conversations', { token: users[0].token });
  users.forEach(u => u.ws?.close());

  // ---- relatório ----
  const leaks = users.reduce((a, u) => a + u.leaks, 0), dups = users.reduce((a, u) => a + u.dups, 0);
  console.log('\n=========== RESULTADOS ===========');
  console.log('operação            ok  falha   p50(ms)  p95(ms)  max(ms)');
  for (const [k, s] of Object.entries(stats)) console.log(`${k.padEnd(18)}${String(s.ok).padStart(4)}${String(s.fail).padStart(6)}${pct(s.lat, 50).toFixed(1).padStart(10)}${pct(s.lat, 95).toFixed(1).padStart(9)}${(Math.max(0, ...s.lat)).toFixed(1).padStart(9)}`);
  console.log(`\nlatência de entrega WS (envio->recebimento, n=${tDelivery.length}): p50=${pct(tDelivery, 50)} ms  p95=${pct(tDelivery, 95)} ms  p99=${pct(tDelivery, 99)} ms  max=${Math.max(0, ...tDelivery)} ms`);
  console.log(`mensagens enviadas=${sent}  entregas esperadas=${expected}  recebidas=${received}  (${(100 * received / expected).toFixed(2)}%)`);
  console.log(`duplicadas=${dups}  vazamentos entre conversas=${leaks}  históricos corretos=${histOk}/${histOk + histBad}`);
  console.log('requisições REST por réplica (header X-Upstream):');
  for (const [k, v] of Object.entries(upstreams).sort()) console.log(`  ${k.padEnd(18)} ${v}`);
  console.log('conexões WebSocket por réplica (hostname):', JSON.stringify(wsInstances));
  const failures = Object.values(stats).reduce((a, s) => a + s.fail, 0);
  const pass = failures === 0 && received === expected && leaks === 0 && dups === 0 && histBad === 0 && conn.every(Boolean);
  console.log(`\nDuração total: ${((Date.now() - T0) / 1000).toFixed(1)} s   =>  ${pass ? 'PASSOU' : 'FALHOU'}`);
  process.exit(pass ? 0 : 1);
})().catch(e => { console.error('ERRO FATAL', e); process.exit(2); });
