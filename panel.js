// Telegram + Web bot hosting panel (Node 24, no npm packages). Run as root on Linux.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const TOKEN = process.env.BOT_TOKEN;
const OWNER = String(process.env.OWNER_ID || '');
const PANEL_URL = process.env.PANEL_URL || '';
const PORT = Number(process.env.PANEL_PORT || 3000);
const DATA = process.env.DATA_DIR || '/root/panel-data';
const MAX_USERS = 8, MAX_RUNNING = 5, MAX_RAM_MB = 250, MAX_UPLOAD = 5 * 1024 * 1024;

if (process.getuid() !== 0) { console.error('root দিয়ে চালান'); process.exit(1); }

// ---------- storage ----------
fs.mkdirSync(path.join(DATA, 'homes'), { recursive: true });
// users may pass through /root, but cannot read anything else in it
const top = path.dirname(DATA);
if (top === '/root') {
  for (const n of fs.readdirSync(top)) {
    const p = path.join(top, n);
    try { const s = fs.lstatSync(p); if (p !== DATA && !s.isSymbolicLink()) fs.chmodSync(p, s.mode & 0o700); } catch {}
  }
  fs.chmodSync(top, 0o711);
}
fs.chmodSync(DATA, 0o711);
fs.chmodSync(path.join(DATA, 'homes'), 0o711);

const DB = path.join(DATA, 'users.json');
let users = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {};
const save = () => fs.writeFileSync(DB, JSON.stringify(users, null, 2), { mode: 0o600 });
const home = (u) => path.join(DATA, 'homes', u);

const hash = (pw, salt = crypto.randomBytes(16).toString('hex')) =>
  salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
const verify = (pw, stored) =>
  crypto.timingSafeEqual(Buffer.from(hash(pw, stored.split(':')[0])), Buffer.from(stored));

function prepareHome(name) {
  const dir = home(name), { uid } = users[name];
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chownSync(dir, uid, uid);
  fs.chmodSync(dir, 0o700);
}

// ---------- everything touching user files runs AS that user ----------
const userEnv = (name) => ({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home(name), NODE_OPTIONS: '--max-old-space-size=160' });
function asUser(name, cmd, args, input) {
  return new Promise((resolve, reject) => {
    const { uid } = users[name];
    const c = spawn(cmd, args, { cwd: home(name), uid, gid: uid, env: userEnv(name), timeout: 20000 });
    const out = []; let size = 0, err = '';
    c.stdout.on('data', (d) => { size += d.length; if (size > MAX_UPLOAD) c.kill(); else out.push(d); });
    c.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
    c.on('error', reject);
    c.stdin.on('error', () => {});
    c.on('close', (code) => code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err || 'ব্যর্থ')));
    c.stdin.end(input);
  });
}
const safeName = (f) => {
  if (!/^[\w.-]{1,64}$/.test(f) || f === '.' || f === '..') throw new Error('ফাইলের নাম ঠিক নেই');
  return './' + f;
};

// ---------- processes ----------
const procs = {}; // name -> { child, log }
const logs = {};
const addLog = (name, d) => { logs[name] = ((logs[name] || '') + d).slice(-20000); };
const running = () => Object.keys(procs).length;

function procsOfUid(uid) {
  const list = [];
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const s = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      if (Number(s.match(/^Uid:\s+(\d+)/m)[1]) !== uid || /^State:\s+Z/m.test(s)) continue;
      list.push({ pid: Number(pid), mb: Number((s.match(/^VmRSS:\s+(\d+)/m) || [0, 0])[1]) / 1024 });
    } catch {}
  }
  return list;
}
function stop(name) {
  if (!users[name]) return;
  for (const p of procsOfUid(users[name].uid)) { try { process.kill(p.pid, 'SIGKILL'); } catch {} }
  delete procs[name];
}
function start(name, cmd, args) {
  if (procs[name]) throw new Error('আগে Stop করুন');
  if (running() >= MAX_RUNNING) throw new Error('সার্ভার ভর্তি, পরে চেষ্টা করুন');
  const { uid } = users[name];
  logs[name] = '';
  const child = spawn('prlimit', ['--nproc=64', '--fsize=104857600', '--', cmd, ...args],
    { cwd: home(name), uid, gid: uid, env: userEnv(name) });
  procs[name] = { child };
  child.stdout.on('data', (d) => addLog(name, d));
  child.stderr.on('data', (d) => addLog(name, d));
  const done = (msg) => { addLog(name, msg); if (procs[name]?.child === child) stop(name); };
  child.on('error', (e) => done('\n' + e.message));
  child.on('exit', (code) => done(`\n[বন্ধ হয়েছে, code ${code}]\n`));
}
setInterval(() => {
  for (const name of Object.keys(procs)) {
    const mb = procsOfUid(users[name].uid).reduce((a, p) => a + p.mb, 0);
    if (mb > MAX_RAM_MB) { stop(name); addLog(name, `\n[RAM সীমা ${MAX_RAM_MB}MB পার হওয়ায় বন্ধ]\n`); }
  }
}, 3000);

// ---------- web ----------
const sessions = new Map();
const fails = new Map();
const PAGE = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Bot Panel</title><style>body{font-family:sans-serif;background:#111;color:#eee;margin:12px}
input,button,textarea{font-size:16px;padding:8px;margin:3px;background:#222;color:#eee;border:1px solid #555;border-radius:6px}
textarea{width:95%;height:240px;font-family:monospace}pre{background:#000;padding:8px;height:260px;overflow:auto;white-space:pre-wrap}</style>
<div id=login><h3>লগইন</h3><input id=u placeholder=username><input id=p type=password placeholder=password><button onclick=login()>Login</button></div>
<div id=app hidden><h3 id=who></h3>
<input type=file id=up multiple><button onclick=upload()>Upload</button><div id=files></div>
<input id=fn placeholder=index.js value=index.js><button onclick=openF()>Open</button><button onclick=saveF()>Save</button><button onclick=del()>Delete</button>
<textarea id=ed spellcheck=false></textarea><br>
<button onclick="act('install')">npm install</button><button onclick="act('run')">▶ Run</button><button onclick="act('stop')">■ Stop</button>
<pre id=log></pre></div>
<script>
const $=id=>document.getElementById(id);
async function api(path,opt={}){const r=await fetch(path,{...opt,headers:{'x-panel':'1'}});const t=await r.text();if(!r.ok){alert(t);throw new Error(t)}return t}
const q=()=>'?f='+encodeURIComponent($('fn').value);
async function login(){await api('/login',{method:'POST',body:JSON.stringify({u:$('u').value,p:$('p').value})});show()}
async function show(){const s=JSON.parse(await (await fetch('/state')).text()||'null');if(!s)return;
$('login').hidden=true;$('app').hidden=false;$('who').textContent=s.name+(s.running?' 🟢':' 🔴');
$('log').textContent=s.log;$('files').replaceChildren(...s.files.map(f=>{const b=document.createElement('button');b.textContent=f;b.onclick=()=>{$('fn').value=f;openF()};return b}))}
async function openF(){$('ed').value=await api('/file'+q())}
async function saveF(){await api('/file'+q(),{method:'PUT',body:$('ed').value});show()}
async function del(){if(confirm('মুছবেন?')){await api('/file'+q(),{method:'DELETE'});show()}}
async function upload(){for(const f of $('up').files)await api('/file?f='+encodeURIComponent(f.name),{method:'PUT',body:f});show()}
async function act(a){await api('/'+a+q(),{method:'POST'});show()}
setInterval(()=>{if(!$('app').hidden)show()},3000);show();
</script>`;

const body = (req) => new Promise((res, rej) => {
  const parts = []; let n = 0;
  req.on('data', (d) => { n += d.length; if (n > MAX_UPLOAD) { rej(new Error('ফাইল 5MB-এর বেশি')); req.destroy(); } else parts.push(d); });
  req.on('end', () => res(Buffer.concat(parts)));
  req.on('error', rej);
});

http.createServer(async (req, res) => {
  const send = (code, data, type = 'text/plain; charset=utf-8', extra = {}) => {
    res.writeHead(code, { 'content-type': type, 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', ...extra });
    res.end(data);
  };
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/') return send(200, PAGE, 'text/html; charset=utf-8');
    if (req.method !== 'GET' && req.headers['x-panel'] !== '1') return send(403, 'no');
    if (url.pathname === '/login' && req.method === 'POST') {
      const { u, p } = JSON.parse(await body(req));
      const name = String(u).toLowerCase();
      const f = fails.get(name) || { n: 0, t: 0 };
      if (f.n >= 5 && Date.now() - f.t < 600000) return send(429, '১০ মিনিট পরে চেষ্টা করুন');
      const user = Object.hasOwn(users, name) ? users[name] : null;
      if (!user?.approved || !verify(String(p), user.pass)) {
        fails.set(name, { n: f.n + 1, t: Date.now() });
        return send(401, 'ভুল username/password, অথবা অনুমোদন হয়নি');
      }
      fails.delete(name);
      const sid = crypto.randomBytes(24).toString('hex');
      sessions.set(sid, name);
      return send(200, 'ok', undefined, { 'set-cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400` + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '') });
    }
    const name = sessions.get((req.headers.cookie || '').match(/(?:^|; )sid=([a-f0-9]+)/)?.[1]);
    if (!name || !users[name]) return url.pathname === '/state' ? send(200, 'null') : send(401, 'লগইন করুন');
    if (url.pathname === '/state') {
      const list = await asUser(name, 'find', ['.', '-maxdepth', '1', '-type', 'f', '-printf', '%f\\n']);
      return send(200, JSON.stringify({ name, running: !!procs[name], log: logs[name] || '', files: list.toString().split('\n').filter(Boolean).sort() }), 'application/json');
    }
    if (url.pathname === '/stop' && req.method === 'POST') { stop(name); return send(200, 'ok'); }
    if (url.pathname === '/install' && req.method === 'POST') { start(name, 'npm', ['install', '--no-audit', '--no-fund']); return send(200, 'ok'); }
    const file = safeName(url.searchParams.get('f') || '');
    if (url.pathname === '/run' && req.method === 'POST') { start(name, 'node', [file]); return send(200, 'ok'); }
    if (url.pathname === '/file') {
      if (req.method === 'GET') return send(200, await asUser(name, 'cat', [file]));
      if (req.method === 'PUT') { await asUser(name, 'sh', ['-c', 'cat > "$1"', 'sh', file], await body(req)); return send(200, 'ok'); }
      if (req.method === 'DELETE') { await asUser(name, 'rm', ['-f', file]); return send(200, 'ok'); }
    }
    send(404, 'not found');
  } catch (e) { send(400, e.message.slice(0, 500)); }
}).listen(PORT, '0.0.0.0', () => console.log('Panel: port ' + PORT));

// ---------- Telegram ----------
const tg = async (method, data) => (await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(60000),
})).json();
const say = (chat_id, text) => tg('sendMessage', { chat_id, text }).catch(() => {});

async function onMessage(m) {
  if (m.chat.type !== 'private' || !m.text) return;
  const id = String(m.from.id), chat = m.chat.id;
  const [cmd, a, b] = m.text.trim().split(/\s+/);
  const mine = Object.keys(users).find((n) => users[n].tg === id);
  if (cmd === '/create') {
    await tg('deleteMessage', { chat_id: chat, message_id: m.message_id }).catch(() => {});
    if (mine) return say(chat, `আপনার প্যানেল আগে থেকেই আছে: ${mine}`);
    const name = String(a || '').toLowerCase();
    if (!/^[a-z][a-z0-9]{2,15}$/.test(name) || !b || b.length < 8) return say(chat, 'লিখুন: /create username password\n(username ৩-১৬ অক্ষর, password কমপক্ষে ৮)');
    if (Object.hasOwn(users, name)) return say(chat, 'এই username নেওয়া হয়ে গেছে');
    if (Object.keys(users).length >= MAX_USERS) return say(chat, 'আর জায়গা নেই');
    const uid = Math.max(20000, ...Object.values(users).map((u) => u.uid)) + 1;
    users[name] = { tg: id, uid, pass: hash(b), approved: id === OWNER };
    prepareHome(name); save();
    if (id === OWNER) return say(chat, `তৈরি হয়েছে ✅\n${PANEL_URL}`);
    await say(OWNER, `নতুন অনুরোধ: ${name} (ID ${id}, ${m.from.first_name})\n/approve ${name}\n/remove ${name}`);
    return say(chat, 'অনুরোধ পাঠানো হয়েছে, অনুমোদনের অপেক্ষা করুন');
  }
  if (cmd === '/delete') {
    if (!mine) return say(chat, 'আপনার প্যানেল নেই');
    if (a !== 'yes') return say(chat, 'সব ফাইল মুছে যাবে। নিশ্চিত হলে: /delete yes');
    return say(chat, remove(mine));
  }
  if (cmd === '/status') return say(chat, mine ? `${mine}: ${users[mine].approved ? (procs[mine] ? '🟢 চলছে' : '🔴 বন্ধ') : 'অনুমোদনের অপেক্ষায়'}\n${PANEL_URL}` : 'আপনার প্যানেল নেই');
  if (id === OWNER) {
    if (cmd === '/approve' && Object.hasOwn(users, a)) {
      users[a].approved = true; save();
      await say(users[a].tg, `অনুমোদন হয়েছে ✅\n${PANEL_URL}`);
      return say(chat, 'হয়েছে');
    }
    if (cmd === '/remove' && Object.hasOwn(users, a)) return say(chat, remove(a));
    if (cmd === '/users') return say(chat, Object.entries(users).map(([n, u]) => `${n} ${u.approved ? '✅' : '⏳'} ${procs[n] ? '🟢' : ''}`).join('\n') || 'কেউ নেই');
  }
  return say(chat, `/create username password\n/status\n/delete\nআপনার ID: ${id}`);
}
function remove(name) {
  stop(name);
  fs.rmSync(home(name), { recursive: true, force: true });
  delete users[name]; delete logs[name]; save();
  for (const [sid, n] of sessions) if (n === name) sessions.delete(sid);
  return 'মুছে ফেলা হয়েছে';
}

(async () => {
  if (!TOKEN) return console.log('BOT_TOKEN নেই, শুধু ওয়েব চলছে');
  let offset = 0;
  for (;;) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 30 });
      if (!r.ok) throw new Error(r.description);
      for (const up of r.result) {
        offset = up.update_id + 1;
        if (up.message) await onMessage(up.message).catch((e) => console.error(e.message));
      }
    } catch (e) { console.error('Telegram:', e.message); await new Promise((s) => setTimeout(s, 5000)); }
  }
})();
