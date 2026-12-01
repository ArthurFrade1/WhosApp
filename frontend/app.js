(() => {
'use strict';
const $ = id => document.getElementById(id);
const S = { token: null, user: null, ws: null, convs: [], active: null, retry: 0, unread: {}, loadSeq: 0, closing: false, mode: 'login' };

// ---------- helpers ----------
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (S.token) headers.Authorization = 'Bearer ' + S.token;
  const r = await fetch(path, { ...opts, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  let data = null; try { data = await r.json(); } catch {}
  if (r.status === 401 && S.token) { logout(); throw new Error('Sessão expirada'); }
  if (!r.ok) throw new Error((data && data.error) || 'Erro ' + r.status);
  return data;
}
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k === 'class' ? e.className = v : e[k] = v;   // textContent only: no HTML injection
  e.append(...kids); return e;
};
const fmt = iso => new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const convName = c => c.type === 'group' ? c.name : (c.peer ? c.peer.username : 'Conversa');

// ---------- auth ----------
function setMode(m) {
  S.mode = m;
  $('tab-login').classList.toggle('active', m === 'login');
  $('tab-register').classList.toggle('active', m === 'register');
  $('auth-submit').textContent = m === 'login' ? 'Entrar' : 'Cadastrar';
  $('auth-password').autocomplete = m === 'login' ? 'current-password' : 'new-password';
  $('auth-msg').textContent = '';
}
$('tab-login').onclick = () => setMode('login');
$('tab-register').onclick = () => setMode('register');

async function doLogin(username, password) {
  const d = await api('/api/auth/login', { method: 'POST', body: { username, password } });
  S.token = d.token; S.user = d.user;
  localStorage.setItem('token', d.token);
  startApp();
}
$('auth-form').onsubmit = async e => {
  e.preventDefault();
  const msg = $('auth-msg'); msg.className = 'msg'; msg.textContent = '';
  const u = $('auth-username').value.trim(), p = $('auth-password').value;
  try {
    if (S.mode === 'register') {
      await api('/api/auth/register', { method: 'POST', body: { username: u, password: p } });
    }
    await doLogin(u, p);
    $('auth-password').value = '';
  } catch (err) { msg.textContent = err.message; }
};

function logout() {
  S.closing = true;
  if (S.ws) S.ws.close();
  S.token = S.user = S.ws = S.active = null; S.convs = []; S.unread = {};
  localStorage.removeItem('token');
  $('chat-view').classList.add('hidden'); $('chat-view').classList.remove('open');
  $('auth-view').classList.remove('hidden');
}
$('logout').onclick = logout;

async function restore() {
  const t = localStorage.getItem('token');
  if (!t) return;
  S.token = t;
  try { S.user = await api('/api/auth/me'); startApp(); }
  catch { S.token = null; localStorage.removeItem('token'); }
}

// ---------- app ----------
function startApp() {
  $('auth-view').classList.add('hidden');
  $('chat-view').classList.remove('hidden');
  $('me-name').textContent = S.user.username;
  $('messages').replaceChildren(); $('conv-title').textContent = 'Selecione uma conversa';
  $('send-form').classList.add('hidden');
  S.closing = false; S.retry = 0;
  connectWS(); loadConvs(); loadContacts('');
}

async function loadConvs() {
  try { S.convs = await api('/api/chat/conversations'); renderConvs(); } catch (e) { console.error(e); }
}
function renderConvs() {
  const ul = $('conv-list'); ul.replaceChildren();
  if (!S.convs.length) ul.append(el('li', { class: 'sub', textContent: 'Nenhuma conversa ainda' }));
  for (const c of S.convs) {
    const last = c.last_message ? c.last_message.content : 'Sem mensagens';
    const title = el('span', {}, convName(c), c.type === 'group' ? el('span', { class: 'tag', textContent: 'grupo' }) : '');
    const li = el('li', { class: String(c.id) === S.active ? 'active' : '', onclick: () => openConv(c) },
      el('div', { style: 'min-width:0' }, title, el('span', { class: 'sub', textContent: last })));
    if (S.unread[c.id]) li.append(el('span', { class: 'badge', textContent: S.unread[c.id] }));
    ul.append(li);
  }
}

let searchTimer;
$('contact-search').oninput = e => { clearTimeout(searchTimer); searchTimer = setTimeout(() => loadContacts(e.target.value.trim()), 250); };
async function loadContacts(q) {
  try {
    const users = await api('/api/auth/users?q=' + encodeURIComponent(q));
    const ul = $('contact-list'); ul.replaceChildren();
    if (!users.length) ul.append(el('li', { class: 'sub', textContent: 'Nenhum usuário encontrado' }));
    for (const u of users) ul.append(el('li', { onclick: () => startDirect(u) }, el('span', { textContent: u.username }), el('span', { class: 'sub', textContent: 'conversar' })));
  } catch (e) { console.error(e); }
}
async function startDirect(u) {
  try {
    const d = await api('/api/chat/conversations/direct', { method: 'POST', body: { userId: u.id } });
    await loadConvs();
    openConv(S.convs.find(c => String(c.id) === String(d.id)) || { id: d.id, type: 'direct', peer: u });
  } catch (e) { alert(e.message); }
}

async function openConv(c) {
  const id = String(c.id), seq = ++S.loadSeq;
  S.active = id; delete S.unread[id];
  $('conv-title').textContent = convName(c);
  $('send-form').classList.remove('hidden');
  $('chat-view').classList.add('open');
  const box = $('messages'); box.replaceChildren(el('div', { class: 'empty', textContent: 'Carregando…' }));
  renderConvs();
  try {
    const msgs = await api('/api/chat/messages?limit=100&conversationId=' + encodeURIComponent(id));
    if (seq !== S.loadSeq || S.active !== id) return;       // user switched meanwhile
    box.replaceChildren();
    if (!msgs.length) box.append(el('div', { class: 'empty', textContent: 'Nenhuma mensagem. Diga olá!' }));
    msgs.forEach(addBubble);
    box.scrollTop = box.scrollHeight;
    $('msg-input').focus();
  } catch (e) { if (seq === S.loadSeq) box.replaceChildren(el('div', { class: 'empty', textContent: e.message })); }
}
$('back').onclick = () => { $('chat-view').classList.remove('open'); S.active = null; renderConvs(); };

function addBubble(m) {
  const box = $('messages');
  if (box.querySelector('.empty')) box.replaceChildren();
  if (box.querySelector(`[data-id="${CSS.escape(String(m.id))}"]`)) return;   // dedupe
  const mine = String(m.senderId) === String(S.user.id);
  const b = el('div', { class: 'bubble' + (mine ? ' mine' : '') });
  b.dataset.id = m.id;
  if (!mine) b.append(el('span', { class: 'who', textContent: m.senderName }));
  b.append(document.createTextNode(m.content), el('time', { textContent: fmt(m.createdAt) }));
  box.append(b);
}

$('send-form').onsubmit = e => {
  e.preventDefault();
  const inp = $('msg-input'), content = inp.value.trim();
  if (!content || !S.active) return;
  if (!S.ws || S.ws.readyState !== 1) return alert('Sem conexão com o servidor. Aguarde a reconexão.');
  S.ws.send(JSON.stringify({ type: 'send', conversationId: S.active, content }));
  inp.value = '';
};

// ---------- websocket ----------
function setConn(on) { const c = $('conn'); c.className = 'conn ' + (on ? 'on' : 'off'); c.title = on ? 'Conectado' : 'Reconectando…'; }
function connectWS() {
  if (!S.token) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(S.token)}`);
  S.ws = ws;
  ws.onopen = () => { S.retry = 0; setConn(true); loadConvs(); if (S.active) refreshActive(); };
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'message') onMessage(m);
    else if (m.type === 'error') console.warn('ws error:', m.error);
  };
  ws.onclose = () => {
    setConn(false);
    if (S.ws !== ws || S.closing || !S.token) return;
    const delay = Math.min(1000 * 2 ** S.retry++, 15000);
    setTimeout(() => { if (S.token && !S.closing && S.ws === ws) connectWS(); }, delay);
  };
  ws.onerror = () => {};
}
// Re-sync history after reconnect (messages may have arrived while offline).
async function refreshActive() {
  const id = S.active, seq = ++S.loadSeq;
  try {
    const msgs = await api('/api/chat/messages?limit=100&conversationId=' + encodeURIComponent(id));
    if (seq !== S.loadSeq || S.active !== id) return;
    msgs.forEach(addBubble);
    $('messages').scrollTop = $('messages').scrollHeight;
  } catch {}
}
function onMessage(m) {
  const cid = String(m.conversationId);
  const known = S.convs.find(c => String(c.id) === cid);
  if (known) {
    known.last_message = { id: m.id, senderId: m.senderId, content: m.content, createdAt: m.createdAt };
    S.convs = [known, ...S.convs.filter(c => c !== known)];
  }
  if (cid === S.active) {
    const box = $('messages');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80 || String(m.senderId) === String(S.user.id);
    addBubble(m);
    if (atBottom) box.scrollTop = box.scrollHeight;
  } else {
    S.unread[cid] = (S.unread[cid] || 0) + 1;
  }
  if (known) renderConvs(); else loadConvs();   // new conversation/group we don't know yet
}

// ---------- group modal ----------
$('new-group-btn').onclick = async () => {
  $('group-name').value = ''; $('group-msg').textContent = '';
  const ul = $('group-members'); ul.replaceChildren();
  try {
    const users = await api('/api/auth/users?q=');
    if (!users.length) ul.append(el('li', { class: 'sub', textContent: 'Nenhum outro usuário cadastrado' }));
    for (const u of users) {
      const cb = el('input', { type: 'checkbox', value: u.id });
      ul.append(el('li', {}, el('label', {}, cb, u.username)));
    }
    $('group-modal').classList.remove('hidden');
  } catch (e) { alert(e.message); }
};
$('group-cancel').onclick = () => $('group-modal').classList.add('hidden');
$('group-form').onsubmit = async e => {
  e.preventDefault();
  const members = [...$('group-members').querySelectorAll('input:checked')].map(i => i.value);
  const msg = $('group-msg');
  if (!members.length) { msg.textContent = 'Selecione ao menos um participante'; return; }
  try {
    const g = await api('/api/chat/groups', { method: 'POST', body: { name: $('group-name').value.trim(), members } });
    $('group-modal').classList.add('hidden');
    await loadConvs();
    openConv(S.convs.find(c => String(c.id) === String(g.id)) || g);
  } catch (err) { msg.textContent = err.message; }
};

restore();
})();
