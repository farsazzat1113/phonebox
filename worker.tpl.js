// PhoneBox - Marvin's personal storage. Cloudflare Worker.
// Files go to his own Telegram bot chat (unlimited); Cloudflare KV is the fallback.
const IDX = 'i/';                 // index entries
const BLOB = 'f/';                // KV-stored file bodies (fallback path)
const CFG = 'cfg/telegram';
const MAX_KV = 26214400;          // 25 MiB, KV per-value limit
const TG_UP = 52428800;           // 50 MiB, Bot API multipart document limit
const TG_DOWN = 20971520;         // 20 MiB, Bot API getFile download limit
const QUOTA = 1073741824;         // 1 GiB KV free plan
const TG = 'https://api.telegram.org/bot';
const TGF = 'https://api.telegram.org/file/bot';
const AUTH = 'cfg/auth';          // legacy single-account record, migrated on first request
const USERS = 'cfg/users';        // [{id,name,salt,hash,iter,created}]
const OWNER = 'cfg/owner';
const TGCFG = 'tg/';              // per-account telegram config
const SESS = 's/';
const SESS_DAYS = 90;
const HASH_ITER = 500;

const ICONS = {
  '/icon-192.png': '__ICON192__',
  '/icon-512.png': '__ICON512__',
  '/apple-touch-icon.png': '__ICON180__',
  '/favicon.ico': '__ICON192__',
};

const MANIFEST = JSON.stringify({
  name: 'My Storage', short_name: 'Storage', description: 'Save photos off your phone.',
  start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
  background_color: '#0f1115', theme_color: '#2f7cf6',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
  ],
});

const json = (o, s = 200) => new Response(JSON.stringify(o), {
  status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const html = (body, s = 200) => new Response(body, {
  status: s, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
});

function safeName(n) {
  n = String(n || 'file').split('/').pop().split('\\').pop();
  n = n.replace(/\s+/g, '_').replace(/[^\w.\-()+]/g, '_').trim();
  return (n || 'file').slice(0, 100);
}
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function cleanName(n) {
  return String(n || 'file').split('/').pop().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200).trim() || 'file';
}
function fmtSize(b) {
  b = Number(b) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1048576) return Math.round(b / 1024) + ' KB';
  if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
  return (b / 1073741824).toFixed(2) + ' GB';
}
const b64url = (u8) => btoa(String.fromCharCode.apply(null, u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function cookieGet(request, name) {
  const c = request.headers.get('cookie') || '';
  for (const part of c.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
async function hashPw(pw, salt, iter) {
  const enc = new TextEncoder();
  let d = enc.encode(salt + '|' + pw);
  for (let i = 0; i < iter; i++) d = new Uint8Array(await crypto.subtle.digest('SHA-256', d));
  return b64url(d);
}
async function getUsers(env) {
  try { const u = await env.BUCKET.get(USERS, { type: 'json' }); if (u && u.length) return u; } catch (e) {}
  return null;
}
async function saveUsers(env, arr) { await env.BUCKET.put(USERS, JSON.stringify(arr)); }
async function ensureOwner(env) {
  const have = await getUsers(env);
  if (have) return have;
  let legacy = null;
  try { legacy = await env.BUCKET.get(AUTH, { type: 'json' }); } catch (e) {}
  if (!legacy) return null;
  const u = { id: 'u1', name: 'Marvin', salt: legacy.salt, hash: legacy.hash, iter: legacy.iter || HASH_ITER, created: legacy.setAt || Date.now() };
  await saveUsers(env, [u]);
  await env.BUCKET.put(OWNER, 'u1');
  return [u];
}
async function ownerId(env) { return (await env.BUCKET.get(OWNER)) || 'u1'; }
async function currentUser(request, env) {
  const t = cookieGet(request, 'pb_sess');
  if (!t || t.length < 20) return null;
  const r = await env.BUCKET.getWithMetadata(SESS + t);
  if (!r || !r.metadata) return null;
  if (r.metadata.exp && r.metadata.exp < Date.now()) return null;
  const users = await ensureOwner(env);
  if (!users) return null;
  const uid = r.metadata.uid || (await ownerId(env));
  return users.find((x) => x.id === uid) || null;
}
async function makeSession(env, uid) {
  const t = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.BUCKET.put(SESS + t, '1', { metadata: { exp: Date.now() + SESS_DAYS * 86400000, uid } });
  return t;
}
const sessCookie = (t) => 'pb_sess=' + t + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + (SESS_DAYS * 86400);
const clearCookie = () => 'pb_sess=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0';
const jsonCookie = (o, cookie, st = 200) => new Response(JSON.stringify(o), {
  status: st, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'set-cookie': cookie },
});
async function triesBlocked(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'x';
  return Number((await env.BUCKET.get('rl/' + ip)) || 0) >= 10;
}
async function noteFail(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'x';
  const n = Number((await env.BUCKET.get('rl/' + ip)) || 0) + 1;
  await env.BUCKET.put('rl/' + ip, String(n), { expirationTtl: 3600 });
}
async function tgCfg(env, uid) {
  try { return await env.BUCKET.get(TGCFG + uid, { type: 'json' }); } catch (e) { return null; }
}
function tgReady(cfg) { return !!(cfg && cfg.token && cfg.chatId); }
async function tgCall(cfg, method, params) {
  const r = await fetch(TG + cfg.token + '/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params || {}),
  });
  try { return await r.json(); } catch (e) { return { ok: false, description: 'bad response' }; }
}
async function tgFindChat(cfg) {
  const r = await fetch(TG + cfg.token + '/getUpdates?limit=100&allowed_updates=%5B%22message%22%5D');
  const j = await r.json().catch(() => null);
  if (!j || !j.ok) return null;
  let chat = null;
  for (const u of j.result || []) {
    const m = u.message || u.edited_message || u.channel_post;
    if (m && m.chat && (m.chat.type === 'private' || m.chat.type === 'group' || m.chat.type === 'supergroup')) chat = m.chat;
  }
  return chat;
}
async function tgSendFile(cfg, buf, name, type, ts) {
  const fd = new FormData();
  fd.append('chat_id', String(cfg.chatId));
  fd.append('caption', (name + '  -  ' + new Date(ts).toISOString().slice(0, 10) + '  -  ' + fmtSize(buf.byteLength)).slice(0, 900));
  fd.append('document', new Blob([buf], { type: type || 'application/octet-stream' }), name);
  const r = await fetch(TG + cfg.token + '/sendDocument', { method: 'POST', body: fd });
  const j = await r.json().catch(() => null);
  if (!j || !j.ok) return null;
  const m = j.result || {};
  const d = m.document || (m.photo ? m.photo[m.photo.length - 1] : null) || m.video || m.audio || m.animation || {};
  return { fid: d.file_id || '', mid: m.message_id, chat: String((m.chat && m.chat.id) || cfg.chatId), size: d.file_size || buf.byteLength };
}

async function listAll(env, uid, legacy) {
  const out = [];
  const used = new Set();
  const push = (k) => {
    const m = k.metadata || {};
    if (m.kvk) used.add(m.kvk);
    out.push({ key: k.name, name: m.name || 'file', size: m.size || 0, type: m.type || '', ts: m.ts || 0, backend: m.backend || 'kv', fid: m.fid || '', over: (m.size || 0) > TG_DOWN });
  };
  let cursor;
  for (;;) {
    const page = await env.BUCKET.list({ prefix: IDX + uid + '/', cursor });
    for (const k of page.keys) push(k);
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  if (legacy) {
    let c0;
    for (;;) {
      const page = await env.BUCKET.list({ prefix: IDX, cursor: c0 });
      for (const k of page.keys) if (k.name.split('/').length === 2) push(k);
      if (page.list_complete) break;
      c0 = page.cursor;
    }
  }
  let c2;
  for (;;) {
    const page = await env.BUCKET.list({ prefix: BLOB + uid + '/', cursor: c2 });
    for (const k of page.keys) {
      if (used.has(k.name)) continue;
      const m = k.metadata || {};
      out.push({ key: k.name, name: m.name || 'file', size: m.size || 0, type: m.type || '', ts: m.ts || 0, backend: 'kv', fid: '', over: false });
    }
    if (page.list_complete) break;
    c2 = page.cursor;
  }
  out.sort((a, b) => b.ts - a.ts);
  return out;
}

const ownKey = (uid, key) => key.startsWith(IDX + uid + '/') || key.startsWith(BLOB + uid + '/');
const legacyKey = (key) => { const p = key.split('/'); return p.length === 2 && (p[0] === 'i' || p[0] === 'f'); };

const HEAD = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#2f7cf6">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Storage">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="icon" href="/icon-192.png">`;

const BASE_CSS = `:root{color-scheme:dark}
body{font:17px -apple-system,system-ui,sans-serif;margin:0;padding:calc(16px + env(safe-area-inset-top)) 16px calc(40px + env(safe-area-inset-bottom));background:#0f1115;color:#eee;-webkit-text-size-adjust:100%}
h1{font-size:22px;margin:4px 0 10px}
.small{font-size:14px;color:#9aa0aa}
input{width:100%;padding:14px;font-size:16px;border-radius:10px;border:1px solid #444;background:#1a1d23;color:#eee;box-sizing:border-box}`;

const LOGIN = `<!doctype html><html><head>${HEAD}<title>My Storage</title>
<style>${BASE_CSS}
form{margin-top:10px}
button{width:100%;margin-top:12px;padding:16px;font-size:18px;border:0;border-radius:12px;background:#2f7cf6;color:#fff;font-weight:600}
#msg{margin-top:12px;font-size:15px;color:#e06666}</style>
</head><body><h1>My Storage</h1>
<form id="f">
<input type="password" id="p" name="password" autocomplete="current-password" inputmode="numeric" placeholder="Password">
<button type="submit">Open</button>
</form>
<div id="msg"></div>
<script>
document.getElementById('f').onsubmit = function(e){
  e.preventDefault();
  var p = document.getElementById('p').value;
  document.getElementById('msg').textContent = '';
  fetch('/api/login', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({password: p})})
    .then(function(r){ return r.json(); })
    .then(function(d){ if (d.ok) location.href = '/'; else document.getElementById('msg').textContent = d.error || 'Wrong password'; })
    .catch(function(){ document.getElementById('msg').textContent = 'Network error'; });
};
</script></body></html>`;

const BOOTSTRAP = `<!doctype html><html><head>${HEAD}<title>My Storage</title>
<style>${BASE_CSS}
button{width:100%;margin-top:12px;padding:16px;font-size:18px;border:0;border-radius:12px;background:#2f7cf6;color:#fff;font-weight:600}
#msg{margin-top:12px;font-size:15px;color:#e06666}</style>
</head><body><h1>Set up My Storage</h1>
<p class="small">One time only. Setup key, then choose the password you will use to open the app.</p>
<input id="k" autocomplete="off" autocapitalize="off" placeholder="Setup key">
<input id="p" type="password" autocomplete="new-password" placeholder="New password" style="margin-top:10px">
<input id="p2" type="password" autocomplete="new-password" placeholder="Repeat password" style="margin-top:10px">
<button id="go">Save</button>
<div id="msg"></div>
<script>
document.getElementById('go').onclick = function(){
  var k = document.getElementById('k').value.trim();
  var p = document.getElementById('p').value;
  var p2 = document.getElementById('p2').value;
  var m = document.getElementById('msg');
  if (p !== p2) { m.textContent = 'The two passwords are different.'; return; }
  if (p.length < 10) { m.textContent = 'Use at least 10 characters.'; return; }
  m.textContent = '';
  fetch('/api/setup-password', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({setupKey: k, password: p})})
    .then(function(r){ return r.json(); })
    .then(function(d){ if (d.ok) location.href = '/'; else m.textContent = d.error || 'Could not save'; })
    .catch(function(){ m.textContent = 'Network error'; });
};
</script></body></html>`;

function appPage(who) {
  return `<!doctype html><html><head>${HEAD}<title>My Storage</title>
<style>${BASE_CSS}
.bar{height:10px;border-radius:6px;background:#23262d;overflow:hidden;margin:6px 0 4px}
.bar>i{display:block;height:100%;background:#2f7cf6;width:0}
.big{display:block;width:100%;box-sizing:border-box;text-align:center;padding:20px;font-size:20px;font-weight:700;border:0;border-radius:14px;background:#2f7cf6;color:#fff;margin:16px 0 8px}
.ghost{background:#23262d;color:#eee;font-size:16px;padding:14px;font-weight:600}
#st{min-height:22px;font-size:15px;color:#7fd1a0;margin:6px 0 14px;word-break:break-word}
.row{display:flex;align-items:center;gap:10px;padding:12px 0;border-bottom:1px solid #23262d}
.row .n{flex:1;min-width:0}
.row .n b{display:block;font-weight:600;font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
a.dl{padding:10px 14px;border-radius:10px;background:#2f7cf6;color:#fff;text-decoration:none;font-size:15px;font-weight:600}
span.tg{padding:8px 10px;border-radius:10px;background:#23262d;color:#9aa0aa;font-size:13px}
button.del{background:none;border:0;color:#e06666;font-size:15px;padding:8px}
a.link{color:#2f7cf6;font-size:14px;text-decoration:none}
</style></head><body>
<h1>My Storage</h1>
<div class="small" id="who" style="margin:-6px 0 8px"></div>
<div class="small" id="used">loading...</div>
<div class="bar" id="barwrap"><i id="fill"></i></div>
<div class="small" id="cap"></div>
<input id="pick" type="file" accept="image/*,video/*,.pdf,.zip,.txt,.doc,.docx,.xls,.xlsx" multiple hidden>
<button class="big" id="add">+ Add photos</button>
<button class="big ghost" id="refresh">Refresh list</button>
<div id="st"></div>
<div id="list"></div>
<p><a class="link" id="setup" href="/setup">Storage settings</a> &nbsp;·&nbsp; <a class="link" id="out" href="#">Log out</a></p>
<script>
document.getElementById('who').textContent = ${JSON.stringify(who)};
var MODE = 'kv', MAX = ${MAX_KV}, QUOTA = ${QUOTA}, TG_DOWN = ${TG_DOWN};
var pick = document.getElementById('pick');
var st = document.getElementById('st');
var STATE = { files: [], used: 0, count: 0 };
var PENDING = {};
function say(t){ st.textContent = t || ''; }
function kb(b){ return b ? (b < 1048576 ? Math.round(b/1024)+' KB' : (b < 1073741824 ? (b/1048576).toFixed(1)+' MB' : (b/1073741824).toFixed(2)+' GB')) : '0 KB'; }
function dateOf(ts){ try { return new Date(ts).toLocaleDateString(); } catch(e){ return ''; } }
function render(d){
  MODE = d.mode || 'kv'; MAX = d.maxFile || MAX;
  var used = d.used || 0;
  if (MODE === 'tg') {
    document.getElementById('used').textContent = (d.count||0) + ' files in your Telegram';
    document.getElementById('barwrap').style.display = 'none';
    document.getElementById('cap').textContent = 'Unlimited space  ·  max one file: 50 MB  ·  files over 20 MB open from Telegram';
  } else {
    document.getElementById('used').textContent = kb(used) + ' used of ' + kb(QUOTA) + '  ·  ' + (d.count||0) + ' files';
    document.getElementById('barwrap').style.display = 'block';
    document.getElementById('fill').style.width = Math.min(100, used/QUOTA*100).toFixed(2) + '%';
    document.getElementById('cap').textContent = 'Max one file: 25 MB';
  }
  var list = document.getElementById('list');
  list.innerHTML = '';
  if (!d.files || !d.files.length) { list.innerHTML = '<p class="small">Nothing stored yet.</p>'; return; }
  d.files.forEach(function(f){
    var row = document.createElement('div'); row.className = 'row';
    var n = document.createElement('div'); n.className = 'n';
    var b = document.createElement('b'); b.textContent = f.name;
    var s = document.createElement('span'); s.className = 'small'; s.textContent = kb(f.size) + '  ·  ' + dateOf(f.ts);
    n.appendChild(b); n.appendChild(s);
    row.appendChild(n);
    if (f.backend === 'tg' && f.over) {
      var t = document.createElement('span'); t.className = 'tg'; t.textContent = 'In Telegram'; row.appendChild(t);
    } else {
      var a = document.createElement('a'); a.className = 'dl'; a.textContent = 'Download';
      a.href = '/api/download?key=' + encodeURIComponent(f.key);
      a.setAttribute('download', f.name);
      row.appendChild(a);
    }
    var del = document.createElement('button'); del.className = 'del'; del.textContent = 'Delete';
    del.onclick = function(){
      if (!confirm('Delete ' + f.name + '?')) return;
      fetch('/api/delete?key=' + encodeURIComponent(f.key), {method:'POST'})
        .then(function(){ say('Deleted ' + f.name); load(); });
    };
    row.appendChild(del);
    list.appendChild(row);
  });
}
function load(){
  return fetch('/api/list')
    .then(function(r){ if (r.status === 401) { location.href = '/'; throw new Error('auth'); } return r.json(); })
    .then(function(d){
      var have = {};
      (d.files || []).forEach(function(f){ have[f.key] = 1; });
      var extra = [];
      Object.keys(PENDING).forEach(function(k){ if (have[k]) delete PENDING[k]; else extra.push(PENDING[k]); });
      if (extra.length) {
        d.files = extra.concat(d.files || []);
        d.count = (d.count || 0) + extra.length;
        d.used = (d.used || 0) + extra.reduce(function(s2, f){ return s2 + (f.size || 0); }, 0);
      }
      STATE = d; render(d);
    })
    .catch(function(){ say('Could not load list. Check internet.'); });
}
function uploadOne(file, i, n){
  return new Promise(function(res){
    if (file.size > MAX) { say('Too big (max ' + Math.round(MAX/1048576) + ' MB): ' + file.name); return res(); }
    var x = new XMLHttpRequest();
    x.open('POST', '/api/upload?name=' + encodeURIComponent(file.name) + '&type=' + encodeURIComponent(file.type || ''));
    x.upload.onprogress = function(e){
      if (e.lengthComputable) say('Uploading ' + i + '/' + n + ' - ' + file.name + ' - ' + Math.round(e.loaded/e.total*100) + '%');
    };
    x.onload = function(){
      if (x.status === 200) {
        say('Saved: ' + file.name);
        try {
          var d = JSON.parse(x.responseText);
          if (d && d.file) {
            PENDING[d.file.key] = d.file;
            STATE.files = STATE.files || []; STATE.files.unshift(d.file);
            STATE.used = (STATE.used || 0) + (d.file.size || 0);
            STATE.count = (STATE.count || 0) + 1;
            render(STATE);
          }
        } catch (e) {}
      } else say('Failed (' + x.status + '): ' + file.name);
      res();
    };
    x.onerror = function(){ say('Failed (network): ' + file.name); res(); };
    x.send(file);
  });
}
pick.onchange = async function(e){
  var fs = Array.prototype.slice.call(e.target.files || []);
  for (var i = 0; i < fs.length; i++) await uploadOne(fs[i], i+1, fs.length);
  e.target.value = '';
  say('Done. ' + fs.length + ' file(s) handled.');
  setTimeout(load, 5000);
};
document.getElementById('add').onclick = function(){ pick.click(); };
document.getElementById('refresh').onclick = function(){ say(''); load(); };
document.getElementById('out').onclick = function(e){
  e.preventDefault();
  fetch('/api/logout', {method:'POST'}).then(function(){ location.href = '/'; });
};
load();
</script></body></html>`;
}

function setupPage(me, isOwner, users) {
  return `<!doctype html><html><head>${HEAD}<title>Storage settings</title>
<style>${BASE_CSS}
button{width:100%;margin-top:12px;padding:16px;font-size:17px;border:0;border-radius:12px;background:#2f7cf6;color:#fff;font-weight:600}
button.ghost{background:#23262d}
#msg{margin-top:14px;font-size:15px;color:#7fd1a0;white-space:pre-wrap}
a{color:#2f7cf6}
</style></head><body>
<h1>Storage settings</h1>
<div class="small" id="status">checking...</div>
<p class="small">Paste the bot token from @BotFather:</p>
<input id="tok" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="123456789:AA...">
<button id="save">Save token</button>
<button class="ghost" id="check">Check connection</button>
<div id="msg"></div>
<h2 style="font-size:18px;margin-top:28px">Accounts</h2>
${isOwner
? '<div class="small">' + users.map(function(u){ return '<div style="padding:6px 0">' + esc(u.name) + (u.id === me.id ? ' (you)' : ' <button class="rm" data-id="' + esc(u.id) + '" style="background:none;border:0;color:#e06666;font-size:14px;width:auto;margin:0;padding:0 0 0 8px">Remove</button>') + '</div>'; }).join('') + '</div>'
+ '<p class="small" style="margin-top:12px">Add an account: give it a name and the 6-digit code that account will use.</p>'
+ '<input id="aname" placeholder="Name" autocomplete="off">'
+ '<input id="acode" placeholder="6-digit code" inputmode="numeric" autocomplete="off" style="margin-top:10px">'
+ '<button class="ghost" id="aadd">Add account</button>'
+ '<div class="small" id="amsg" style="margin-top:10px"></div>'
: '<div class="small">You are signed in as ' + esc(me.name) + '.</div>'}

<h2 style="font-size:18px;margin-top:28px">Change password</h2>
<input id="cur" type="password" autocomplete="current-password" placeholder="Current password">
<input id="new" type="password" autocomplete="new-password" placeholder="New password" style="margin-top:10px">
<button class="ghost" id="pw">Save new password</button>
<div id="msg2" class="small" style="margin-top:10px"></div>
<p><a href="/">Back to My Storage</a> &nbsp;·&nbsp; <a href="#" id="out">Log out</a></p>
<script>
document.getElementById('pw').onclick = function(){
  var cur = document.getElementById('cur').value, nw = document.getElementById('new').value;
  var m2 = document.getElementById('msg2');
  if (nw.length < 6) { m2.textContent = 'Use at least 6 characters.'; return; }
  fetch('/api/change-password', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({current: cur, next: nw})})
    .then(function(r){ return r.json(); })
    .then(function(d){ m2.textContent = d.ok ? 'Password changed.' : (d.error || 'Could not change'); if (d.ok) { document.getElementById('cur').value=''; document.getElementById('new').value=''; } })
    .catch(function(){ m2.textContent = 'Network error'; });
};
document.getElementById('out').onclick = function(e){
  e.preventDefault();
  fetch('/api/logout', {method:'POST'}).then(function(){ location.href = '/'; });
};
Array.prototype.forEach.call(document.querySelectorAll('.rm'), function(b){
  b.onclick = function(){
    if (!confirm('Remove this account and delete its files?')) return;
    fetch('/api/remove-account', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({id: b.getAttribute('data-id')})})
      .then(function(r){ return r.json(); })
      .then(function(d){ if (d.ok) location.reload(); else document.getElementById('amsg').textContent = d.error || 'Could not remove'; });
  };
});
var aadd = document.getElementById('aadd');
if (aadd) aadd.onclick = function(){
  var n = document.getElementById('aname').value.trim();
  var c = document.getElementById('acode').value.trim();
  var m = document.getElementById('amsg');
  if (!n || !c) { m.textContent = 'Name and code are both needed.'; return; }
  m.textContent = 'Adding...';
  fetch('/api/add-account', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({name: n, code: c})})
    .then(function(r){ return r.json(); })
    .then(function(d){ if (d.ok) location.reload(); else m.textContent = d.error || 'Could not add'; })
    .catch(function(){ m.textContent = 'Network error'; });
};
</script>
<script>
var msg = document.getElementById('msg');
function say(t){ msg.textContent = t || ''; }
function status(d){
  var s = document.getElementById('status');
  if (d.configured) s.textContent = 'Telegram: connected to @' + (d.bot||'?') + (d.chat ? '  ·  chat: ' + (d.chatTitle || d.chat) : '  ·  chat not found yet');
  else s.textContent = 'Telegram: not connected. Files are going to the 1 GB Cloudflare store.';
}
function loadStatus(){
  return fetch('/api/tg-status').then(function(r){return r.json();}).then(status).catch(function(){});
}
document.getElementById('save').onclick = function(){
  var t = document.getElementById('tok').value.trim();
  if (!t) { say('Paste the token first.'); return; }
  say('Saving...');
  fetch('/api/setup-token', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({token: t})})
    .then(function(r){ return r.json(); })
    .then(function(d){
      if (d.ok) { say('Saved. Bot: @' + d.bot + (d.chat ? '\\nChat found: ' + (d.chatTitle || d.chat) : '\\nNow open your bot in Telegram and tap Start, then press Check connection.')); document.getElementById('tok').value=''; loadStatus(); }
      else say('Not saved: ' + (d.error || 'unknown error'));
    })
    .catch(function(){ say('Network error.'); });
};
document.getElementById('check').onclick = function(){
  say('Checking...');
  fetch('/api/tg-check', {method:'POST'})
    .then(function(r){ return r.json(); })
    .then(function(d){
      if (d.ok) say('Bot: @' + d.bot + (d.chat ? '\\nChat: ' + (d.chatTitle || d.chat) + '\\nReady. New uploads go to Telegram.' : '\\nNo chat yet. Open the bot in Telegram and tap Start, then check again.'));
      else say(d.error || 'Not connected.');
      loadStatus();
    })
    .catch(function(){ say('Network error.'); });
};
loadStatus();
</script></body></html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const users = await ensureOwner(env);
    const me = await currentUser(request, env);
    const ok = !!me;

    if (url.pathname === '/manifest.webmanifest') {
      return new Response(MANIFEST, { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'public, max-age=3600' } });
    }
    if (ICONS[url.pathname]) {
      const bin = Uint8Array.from(atob(ICONS[url.pathname]), (c) => c.charCodeAt(0));
      return new Response(bin, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
    }
    if (url.pathname === '/' || url.pathname === '/index.html') return html(ok ? appPage(me.name) : (users ? LOGIN : BOOTSTRAP));

    if (url.pathname === '/api/login' && request.method === 'POST') {
      if (!users) return json({ ok: false, error: 'not set up yet' }, 400);
      if (await triesBlocked(request, env)) return json({ ok: false, error: 'Too many tries. Wait an hour.' }, 429);
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const code = String(body.password || '');
      let match = null;
      for (const u of users) {
        const h = await hashPw(code, u.salt, u.iter || HASH_ITER);
        if (h === u.hash) { match = u; break; }
      }
      if (!match) { await noteFail(request, env); return json({ ok: false, error: 'Wrong code' }, 401); }
      const t = await makeSession(env, match.id);
      return jsonCookie({ ok: true, name: match.name }, sessCookie(t));
    }

    if (url.pathname === '/api/setup-password' && request.method === 'POST') {
      if (users) return json({ ok: false, error: 'already set up' }, 403);
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const want = env.SETUP_KEY || '';
      if (!want || String(body.setupKey || '') !== want) return json({ ok: false, error: 'wrong setup key' }, 403);
      const pw = String(body.password || '');
      if (pw.length < 10) return json({ ok: false, error: 'use at least 10 characters' }, 400);
      const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
      const hash = await hashPw(pw, salt, HASH_ITER);
      const u = { id: 'u1', name: 'Marvin', salt, hash, iter: HASH_ITER, created: Date.now() };
      await saveUsers(env, [u]);
      await env.BUCKET.put(OWNER, 'u1');
      const t = await makeSession(env, 'u1');
      return jsonCookie({ ok: true }, sessCookie(t));
    }

    if (!ok) return json({ ok: false, error: 'login required' }, 401);

    const ownerUid = await ownerId(env);
    const cfg = await tgCfg(env, me.id);
    const ready = tgReady(cfg);

    if (url.pathname === '/api/logout' && request.method === 'POST') {
      const t = cookieGet(request, 'pb_sess');
      if (t) await env.BUCKET.delete(SESS + t);
      return jsonCookie({ ok: true }, clearCookie());
    }

    if (url.pathname === '/api/change-password' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const cur = String(body.current || ''), nxt = String(body.next || '');
      const h = await hashPw(cur, me.salt, me.iter || HASH_ITER);
      if (h !== me.hash) return json({ ok: false, error: 'current code is wrong' }, 403);
      if (nxt.length < 6) return json({ ok: false, error: 'use at least 6 characters' }, 400);
      const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
      const hash = await hashPw(nxt, salt, HASH_ITER);
      const all = await getUsers(env) || [];
      await saveUsers(env, all.map((x) => (x.id === me.id ? { ...x, salt, hash, iter: HASH_ITER } : x)));
      return json({ ok: true });
    }

    if (url.pathname === '/setup') return html(setupPage(me, me.id === ownerUid, users));

    if (url.pathname === '/api/tg-status') {
      return json({ ok: true, configured: ready, bot: cfg && cfg.bot || '', chat: cfg && cfg.chatId || '', chatTitle: cfg && cfg.chatTitle || '' });
    }

    if (url.pathname === '/api/setup-token' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const token = String(body.token || '').trim();
      if (!/^\d{6,}:[A-Za-z0-9_-]{20,}$/.test(token)) return json({ ok: false, error: 'that does not look like a bot token' }, 400);
      const info = await fetch(TG + token + '/getMe').then((r) => r.json()).catch(() => null);
      if (!info || !info.ok) return json({ ok: false, error: 'Telegram rejected the token' }, 400);
      const next = { token, bot: info.result.username || '', chatId: (cfg && cfg.chatId) || '', chatTitle: (cfg && cfg.chatTitle) || '' };
      const chat = await tgFindChat(next);
      if (chat) { next.chatId = String(chat.id); next.chatTitle = chat.title || chat.first_name || chat.username || ''; }
      await env.BUCKET.put(TGCFG + me.id, JSON.stringify(next));
      return json({ ok: true, bot: next.bot, chat: next.chatId, chatTitle: next.chatTitle });
    }

    if (url.pathname === '/api/tg-check' && request.method === 'POST') {
      if (!cfg || !cfg.token) return json({ ok: false, error: 'No token saved yet.' }, 400);
      const info = await fetch(TG + cfg.token + '/getMe').then((r) => r.json()).catch(() => null);
      if (!info || !info.ok) return json({ ok: false, error: 'Telegram rejected the saved token.' }, 400);
      const chat = await tgFindChat(cfg);
      const next = { ...cfg, bot: info.result.username || cfg.bot || '' };
      if (chat) { next.chatId = String(chat.id); next.chatTitle = chat.title || chat.first_name || chat.username || ''; }
      await env.BUCKET.put(TGCFG + me.id, JSON.stringify(next));
      return json({ ok: true, bot: next.bot, chat: next.chatId, chatTitle: next.chatTitle });
    }

    if (url.pathname === '/api/accounts') {
      return json({ ok: true, me: me.name, owner: me.id === ownerUid, accounts: users.map((u) => ({ id: u.id, name: u.name, created: u.created })) });
    }

    if (url.pathname === '/api/add-account' && request.method === 'POST') {
      if (me.id !== ownerUid) return json({ ok: false, error: 'only the owner can add accounts' }, 403);
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const nm = String(body.name || '').trim().slice(0, 40);
      const code = String(body.code || '').trim();
      if (nm.length < 2) return json({ ok: false, error: 'give the account a name' }, 400);
      if (!/^[0-9]{6,12}$/.test(code)) return json({ ok: false, error: 'the code must be 6 to 12 digits' }, 400);
      if (users.some((x) => x.name.toLowerCase() === nm.toLowerCase())) return json({ ok: false, error: 'that name is taken' }, 409);
      const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
      const hash = await hashPw(code, salt, HASH_ITER);
      const u = { id: 'u' + b64url(crypto.getRandomValues(new Uint8Array(6))), name: nm, salt, hash, iter: HASH_ITER, created: Date.now() };
      await saveUsers(env, users.concat([u]));
      return json({ ok: true, name: u.name });
    }

    if (url.pathname === '/api/remove-account' && request.method === 'POST') {
      if (me.id !== ownerUid) return json({ ok: false, error: 'only the owner can remove accounts' }, 403);
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const id = String(body.id || '');
      if (!id || id === ownerUid) return json({ ok: false, error: 'cannot remove that' }, 400);
      const target = users.find((x) => x.id === id);
      if (!target) return json({ ok: false, error: 'not found' }, 404);
      const files = await listAll(env, id, false);
      const tcfg = await tgCfg(env, id);
      for (const f of files) {
        if (f.backend === 'tg' && tcfg && tcfg.token) {
          const r = await env.BUCKET.getWithMetadata(f.key);
          const m = r.metadata || {};
          if (m.mid) await tgCall(tcfg, 'deleteMessage', { chat_id: m.chat || tcfg.chatId, message_id: m.mid }).catch(() => null);
        }
        await env.BUCKET.delete(f.key);
      }
      let cur;
      for (;;) {
        const page = await env.BUCKET.list({ prefix: BLOB + id + '/', cursor: cur });
        for (const k of page.keys) await env.BUCKET.delete(k.name);
        if (page.list_complete) break;
        cur = page.cursor;
      }
      await saveUsers(env, users.filter((x) => x.id !== id));
      await env.BUCKET.delete(TGCFG + id);
      return json({ ok: true, removed: target.name, files: files.length });
    }

    if (url.pathname === '/api/list') {
      const files = await listAll(env, me.id, me.id === ownerUid);
      const used = files.reduce((s, f) => s + (f.size || 0), 0);
      return json({
        ok: true, files, count: files.length, used,
        mode: ready ? 'tg' : 'kv',
        quota: ready ? 0 : QUOTA,
        maxFile: ready ? TG_UP : MAX_KV,
      });
    }

    if (url.pathname === '/api/upload' && request.method === 'POST') {
      const len = Number(request.headers.get('content-length') || 0);
      const name = cleanName(url.searchParams.get('name'));
      const type = (url.searchParams.get('type') || 'application/octet-stream').slice(0, 120);
      const ts = Date.now();
      const id = ts.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      let saved = null;

      if (ready && len > 0 && len <= TG_UP) {
        const buf = await request.arrayBuffer();
        const sent = await tgSendFile(cfg, buf, name, type, ts);
        if (sent && sent.fid) {
          const ikey = IDX + me.id + '/' + id;
          await env.BUCKET.put(ikey, '1', {
            metadata: { name, size: sent.size || buf.byteLength, type, ts, backend: 'tg', fid: sent.fid, mid: sent.mid, chat: sent.chat },
          });
          saved = { key: ikey, name, size: sent.size || buf.byteLength, type, ts, backend: 'tg' };
        } else if (len > MAX_KV) {
          return json({ ok: false, error: 'Telegram upload failed and the file is too big for the backup store' }, 502);
        } else {
          const bkey = BLOB + me.id + '/' + id + '-' + safeName(name);
          await env.BUCKET.put(bkey, buf, { metadata: { name, type, size: buf.byteLength, ts } });
          const ikey = IDX + me.id + '/' + id;
          await env.BUCKET.put(ikey, '1', { metadata: { name, size: buf.byteLength, type, ts, backend: 'kv', kvk: bkey } });
          saved = { key: ikey, name, size: buf.byteLength, type, ts, backend: 'kv' };
        }
      } else {
        if (len > MAX_KV) return json({ ok: false, error: 'file too large, max 25 MB' }, 413);
        const bkey = BLOB + me.id + '/' + id + '-' + safeName(name);
        await env.BUCKET.put(bkey, request.body, { metadata: { name, type, size: len, ts } });
        const ikey = IDX + me.id + '/' + id;
        await env.BUCKET.put(ikey, '1', { metadata: { name, size: len, type, ts, backend: 'kv', kvk: bkey } });
        saved = { key: ikey, name, size: len, type, ts, backend: 'kv' };
      }
      return json({ ok: true, file: saved });
    }

    if (url.pathname === '/api/download') {
      const key = url.searchParams.get('key') || '';
      if (!ownKey(me.id, key) && !(me.id === ownerUid && legacyKey(key))) return new Response('not found', { status: 404 });
      let meta = null, blobKey = null;
      if (key.startsWith(IDX)) {
        const r = await env.BUCKET.getWithMetadata(key);
        meta = r.metadata || {};
        if (meta.backend === 'kv') blobKey = meta.kvk;
      } else if (key.startsWith(BLOB)) {
        blobKey = key;
      } else {
        return new Response('not found', { status: 404 });
      }
      const fn = String((meta && meta.name) || 'file').replace(/[\r\n]/g, ' ').slice(0, 200);
      const ascii = fn.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      const headers = {
        'content-type': (meta && meta.type) || 'application/octet-stream',
        'content-disposition': 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(fn),
        'cache-control': 'private, max-age=0',
      };
      if (meta && meta.size) headers['content-length'] = String(meta.size);

      if (meta && meta.backend === 'tg') {
        if ((meta.size || 0) > TG_DOWN) {
          return new Response('This file is over 20 MB. Open Telegram, chat with your bot and tap the file to get it.', { status: 413, headers: { 'content-type': 'text/plain; charset=utf-8' } });
        }
        const g = await tgCall(cfg, 'getFile', { file_id: meta.fid });
        if (!g || !g.ok || !g.result || !g.result.file_path) {
          return new Response('Telegram could not give this file back. Open Telegram and tap it there.', { status: 502, headers: { 'content-type': 'text/plain; charset=utf-8' } });
        }
        const fr = await fetch(TGF + cfg.token + '/' + g.result.file_path);
        if (!fr.ok) return new Response('Telegram download failed.', { status: 502 });
        return new Response(fr.body, { headers });
      }

      if (!blobKey) return new Response('not found', { status: 404 });
      const obj = await env.BUCKET.getWithMetadata(blobKey, { type: 'stream' });
      if (!obj || !obj.value) return new Response('not found', { status: 404 });
      const bm = obj.metadata || {};
      if (!meta) {
        const f2 = String(bm.name || 'file').replace(/[\r\n]/g, ' ').slice(0, 200);
        const a2 = f2.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        headers['content-type'] = bm.type || 'application/octet-stream';
        headers['content-disposition'] = 'attachment; filename="' + a2 + '"; filename*=UTF-8\'\'' + encodeURIComponent(f2);
        if (bm.size) headers['content-length'] = String(bm.size);
      }
      return new Response(obj.value, { headers });
    }

    if (url.pathname === '/api/delete' && request.method === 'POST') {
      const key = url.searchParams.get('key') || '';
      if (!ownKey(me.id, key) && !(me.id === ownerUid && legacyKey(key))) return json({ ok: false }, 404);
      if (key.startsWith(IDX)) {
        const r = await env.BUCKET.getWithMetadata(key);
        const m = r.metadata || {};
        if (m.backend === 'tg' && m.fid && cfg && cfg.token) {
          await tgCall(cfg, 'deleteMessage', { chat_id: m.chat || cfg.chatId, message_id: m.mid }).catch(() => null);
        }
        if (m.kvk) await env.BUCKET.delete(m.kvk);
        await env.BUCKET.delete(key);
        return json({ ok: true });
      }
      if (key.startsWith(BLOB)) { await env.BUCKET.delete(key); return json({ ok: true }); }
      return json({ ok: false }, 400);
    }

    return new Response('not found', { status: 404 });
  },
};
