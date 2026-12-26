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
const MAX_USERS = 8, MAX_RUNNING = 5, MAX_RAM_MB = 400, MAX_UPLOAD = 20 * 1024 * 1024;
const PLAN_DAYS = Number(process.env.PLAN_DAYS || 30), PLAN_GB = Number(process.env.PLAN_GB || 1);
const VERSIONS = ['24', '23', '22', '20'];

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
for (const u of Object.values(users)) { u.exp ||= Date.now() + PLAN_DAYS * 864e5; u.node ||= '24'; }
save();
const expired = (n) => Date.now() > users[n].exp;
const day = (t) => new Date(t).toISOString().slice(0, 10);
function nodeBin(v) {
  if (process.versions.node.split('.')[0] === v) return path.dirname(process.execPath);
  const root = '/usr/local/n/versions/node';
  const found = fs.existsSync(root) && fs.readdirSync(root).find((d) => d.startsWith(v + '.'));
  if (!found) throw new Error(`Node ${v} ইনস্টল নেই, সার্ভারে bash setup.sh চালান`);
  return path.join(root, found, 'bin');
}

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
    const c = spawn(cmd, args, { cwd: home(name), uid, gid: uid, env: userEnv(name), timeout: 60000 });
    const out = []; let size = 0, err = '';
    c.stdout.on('data', (d) => { size += d.length; if (size > MAX_UPLOAD) c.kill(); else out.push(d); });
    c.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
    c.on('error', reject);
    c.stdin.on('error', () => {});
    c.on('close', (code) => code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err || 'ব্যর্থ')));
    c.stdin.end(input);
  });
}
const safePath = (f) => {
  const parts = String(f).split('/').filter((x) => x && x !== '.');
  if (!parts.length || String(f).length > 300 || parts.some((x) => x === '..' || /[\x00-\x1f]/.test(x))) throw new Error('ফাইলের নাম ঠিক নেই');
  return './' + parts.join('/');
};
const usedMB = async (name) => parseInt(await asUser(name, 'du', ['-sm', '.']), 10);
const checkQuota = async (name) => { if (await usedMB(name) >= PLAN_GB * 1024) throw new Error(`${PLAN_GB}GB জায়গা ভরে গেছে`); };
async function unzip(name, file) {
  await checkQuota(name);
  const dir = file.slice(0, file.lastIndexOf('/')) || '.';
  // a zip holding one top folder is unpacked without that folder
  await asUser(name, 'sh', ['-c', 't=$(mktemp -d ./.unzip.XXXXXX) && prlimit --fsize=104857600 -- unzip -qq -o "$1" -d "$t" || { rm -rf "$t"; exit 1; }; s="$t"; set -- "$t" "$2"; if [ "$(ls -A "$t" | wc -l)" = 1 ]; then one="$t/$(ls -A "$t")"; [ -d "$one" ] && s="$one"; fi; cp -a "$s/." "$2/"; rm -rf "$1"', 'sh', file, dir]);
}
function launch(name, main) {
  if (expired(name)) throw new Error('মেয়াদ শেষ');
  let pkg = false, entry = main;
  const dir = home(name);
  if (fs.existsSync(path.join(dir, 'package.json'))) {
    pkg = true;
    if (!entry) { try { entry = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'))).main; } catch {} }
  }
  const file = safePath(entry || 'index.js');
  const script = (pkg ? 'npm install --no-audit --no-fund || exit 1; ' : '') + 'exec node "$1"';
  start(name, 'sh', ['-c', script, 'sh', file]);
}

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
      const t = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ');
      list.push({ pid: Number(pid), ticks: Number(t[11]) + Number(t[12]), mb: Number((s.match(/^VmRSS:\s+(\d+)/m) || [0, 0])[1]) / 1024 });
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
  const bin = nodeBin(users[name].node);
  logs[name] = `[Node ${users[name].node}]\n`;
  const env = userEnv(name);
  env.PATH = bin + ':' + env.PATH;
  const child = spawn('prlimit', ['--nproc=64', '--fsize=104857600', '--', cmd, ...args],
    { cwd: home(name), uid, gid: uid, env });
  procs[name] = { child, at: Date.now(), cpu: 0, mem: 0 };
  child.stdin.on('error', () => {});
  child.stdout.on('data', (d) => addLog(name, d));
  child.stderr.on('data', (d) => addLog(name, d));
  const done = (msg) => { addLog(name, msg); if (procs[name]?.child === child) stop(name); };
  child.on('error', (e) => done('\n' + e.message));
  child.on('exit', (code) => done(`\n[বন্ধ হয়েছে, code ${code}]\n`));
}
setInterval(() => {
  for (const name of Object.keys(procs)) {
    const list = procsOfUid(users[name].uid), r = procs[name];
    const mb = list.reduce((a, p) => a + p.mb, 0), ticks = list.reduce((a, p) => a + p.ticks, 0), now = Date.now();
    // Linux counts 100 ticks a second, so ticks per second is percent of one core
    if (r.last) r.cpu = Math.max(0, Math.round((ticks - r.ticks) * 1000 / (now - r.last)));
    Object.assign(r, { ticks, last: now, mem: Math.round(mb) });
    if (expired(name)) { stop(name); addLog(name, '\n[মেয়াদ শেষ]\n'); }
    else if (mb > MAX_RAM_MB) { stop(name); addLog(name, `\n[RAM সীমা ${MAX_RAM_MB}MB পার হওয়ায় বন্ধ]\n`); }
  }
}, 3000);

// ---------- web ----------
const sessions = new Map();
const fails = new Map();
const PAGE = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Bot Panel</title><style>
:root{color-scheme:dark;--r:#fa4244;--c:#151110}*{box-sizing:border-box}[hidden]{display:none!important}
body{font-family:system-ui,sans-serif;background:#000;color:#fff;margin:0;padding:12px 12px 100px}
input,button,select,textarea{font:inherit;color:#fff;background:var(--c);border:1px solid #3a2424;border-radius:14px;padding:11px;margin:3px 0}
button{color:var(--r);font-weight:600}textarea{width:100%;height:50vh;font-family:monospace}
.ctl{display:flex;gap:12px;margin-bottom:12px}.ctl button{flex:1;height:58px;border:0;border-radius:30px;font-size:24px;color:#fff}
pre{background:var(--c);margin:0;height:52vh;overflow:auto;white-space:pre-wrap;word-break:break-all;padding:8px;font-size:13px;border-radius:14px 14px 0 0}
#cmd{width:100%;margin:0 0 12px;border-radius:0 0 14px 14px;font-family:monospace}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.card{background:var(--c);border-radius:14px;padding:14px;color:#aaa;font-size:14px}.card b{display:block;color:#fff;font-size:21px;word-break:break-all}
#files div{display:flex;gap:12px;background:var(--c);border-radius:12px;padding:13px;margin:6px 0;word-break:break-all}#files input{width:20px;height:20px;margin:0;accent-color:var(--r)}
#menu{position:fixed;top:0;bottom:0;left:0;width:72%;max-width:300px;background:#000;border-right:1px solid #3a2424;overflow:auto;padding:12px;z-index:2}
#menu button{display:block;width:100%;text-align:left;padding:18px;margin:0 0 9px;border:0}#menu button.on{background:var(--r);color:#fff}
nav{position:fixed;bottom:16px;left:0;right:0;display:flex;justify-content:center;gap:36px}nav button{width:66px;height:58px;border-radius:30px;font-size:22px}
.wide{width:100%;border:0;border-radius:30px;padding:17px;margin:0 0 10px}.red{background:var(--r);color:#fff;flex:1;border:0;border-radius:30px;padding:17px}
h2{margin:0 0 12px;font-weight:900;color:#fff}#files div{align-items:center;color:#ffd9d9}#files span{flex:1}#files button{margin:0;padding:0 8px;border:0;background:none}
#sheet{position:fixed;left:12px;right:12px;bottom:90px;z-index:3;background:#241a19;border-radius:18px;padding:12px}#sheet button,#bar button{width:100%}
#bar{position:fixed;left:12px;right:12px;bottom:84px;display:flex;gap:10px}#bar button{background:var(--r);color:#fff}
</style>
<div id=login><h3>Login</h3><input id=u placeholder=username autocapitalize=none> <input id=p type=password placeholder=password> <button onclick=login()>Login</button></div>
<div id=app hidden>
<h2>NOLOVE <small id=dot></small></h2><div id=menu hidden></div><div id=sheet hidden></div>
<section id=Terminal><div class=ctl><button style="background:#4a1214" onclick=run()>▶</button><button style="background:#e6b10f" onclick=restart()>⟳</button><button style="background:var(--r)" onclick="act('/stop')">■</button></div>
<pre id=log></pre><input id=cmd placeholder="» Type a command..." onkeydown="if(event.key=='Enter')send()">
<div class=grid id=stats></div></section>
<section id=Files hidden><button class=wide onclick=mk()>Create Directory</button>
<div class=ctl><button class=red onclick="$('up').click()">Upload</button><button class=red onclick=newFile()>New File</button></div><input type=file id=up multiple hidden onchange=upload()>
<p><input type=checkbox onchange=selAll(this.checked) id=all> <span id=path></span></p><div id=files></div>
<div id=bar hidden><button onclick="move([...sel])">Move</button><button onclick="del([...sel])">Delete</button></div></section>
<section id=Edit hidden><p id=fn></p><textarea id=ed spellcheck=false></textarea><div class=ctl><button class=red onclick=saveF()>Save</button><button class=red onclick="go('Files')">Back</button></div></section>
<section id=Startup hidden><p>Node.js version</p><select id=ver onchange=setVer()><option>24<option>23<option>22<option>20</select><p>Main file</p><input id=main placeholder=index.js></section>
<section id=Account hidden><div class=grid id=acc></div></section>
<nav><button onclick="go('Terminal')">⌂</button><button onclick="go('Account')">👤</button><button onclick="$('menu').hidden=!$('menu').hidden">☰</button></nav></div>
<script>
const $=id=>document.getElementById(id);const sel=new Set();let last='',cwd='',all=[];
async function api(p,opt={}){const r=await fetch(p,{...opt,headers:{'x-panel':'1'}});const t=await r.text();if(!r.ok){alert(t);throw new Error(t)}return t}
const e=encodeURIComponent;
const post=(p,d)=>api(p,{method:'POST',body:JSON.stringify(d||{})});
async function act(p,d){await post(p,d);show()}
async function login(){await post('/login',{u:$('u').value.trim(),p:$('p').value});show()}
function go(n){for(const x of document.querySelectorAll('section'))x.hidden=x.id!==n;$('menu').hidden=true;$('sheet').hidden=true;
for(const b of $('menu').children)b.className=b.dataset.n===n?'on':''}
for(const [n,i] of [['Terminal','>_'],['Files','📁'],['Startup','⚙'],['Account','👤'],['Logout','↪']]){const b=document.createElement('button');b.dataset.n=n;b.textContent=i+'   '+n;b.onclick=()=>n==='Logout'?post('/logout').then(()=>location.reload()):go(n);$('menu').append(b)}
go('Terminal');
function cards(id,list){$(id).replaceChildren(...list.map(([k,v])=>{const d=document.createElement('div'),b=document.createElement('b');d.className='card';d.textContent=k;b.textContent=v;d.append(b);return d}))}
async function show(){const s=await (await fetch('/state')).json();if(!s)return;
$('login').hidden=true;$('app').hidden=false;$('dot').textContent=s.running?'🟢':'🔴';
const u=s.up,l=$('log'),end=l.scrollHeight-l.scrollTop-l.clientHeight<40;if(l.textContent!==s.log){l.textContent=s.log;if(end)l.scrollTop=l.scrollHeight}
cards('stats',[['Address',location.host],['Uptime',s.running?Math.floor(u/3600)+'h '+Math.floor(u/60)%60+'m '+u%60+'s':'Offline'],['CPU Load',s.cpu+'%'],['Memory',s.mem+' / '+s.ram+' MiB'],['Disk',s.used+' MiB / '+s.gb+' GiB']]);
cards('acc',[['Username',s.name],['Valid till',s.till],['Storage',s.gb+' GB'],['Node.js',s.node]]);
if(document.activeElement!==$('ver'))$('ver').value=s.node;
const k=JSON.stringify(s.files);if(k===last)return;last=k;all=s.files;draw()}
const join=n=>cwd?cwd+'/'+n:n;
function draw(){for(const p of sel)if(!all.some(f=>f.p===p))sel.delete(p);
$('path').textContent='/ home / '+(cwd?cwd.split('/').join(' / ')+' /':'');
const list=all.filter(f=>f.p.slice(0,Math.max(0,f.p.lastIndexOf('/')))===cwd).sort((a,b)=>b.d-a.d||a.p.localeCompare(b.p));
const rows=list.map(f=>{const d=document.createElement('div'),c=document.createElement('input'),a=document.createElement('span'),m=document.createElement('button');
c.type='checkbox';c.value=f.p;c.checked=sel.has(f.p);c.onchange=()=>{c.checked?sel.add(f.p):sel.delete(f.p);$('bar').hidden=!sel.size};
a.textContent=(f.d?'📁 ':'📄 ')+f.p.split('/').pop();a.onclick=()=>f.d?open_(f.p):openF(f.p);
m.textContent='•••';m.onclick=()=>sheet(f);d.append(c,a,m);return d});
if(cwd){const d=document.createElement('div');d.textContent='📁 ..';d.onclick=()=>open_(cwd.split('/').slice(0,-1).join('/'));rows.unshift(d)}
$('files').replaceChildren(...rows);$('bar').hidden=!sel.size}
function open_(p){cwd=p;sel.clear();$('all').checked=false;draw()}
function sheet(f){const items=[['Rename',()=>rename(f.p)],['Move',()=>move([f.p])],['Delete',()=>del([f.p])]];
if(f.p.toLowerCase().endsWith('.zip'))items.unshift(['Unzip',()=>act('/unzip?f='+e(f.p))]);
if(!f.d)items.unshift(['Edit',()=>openF(f.p)]);items.push(['Cancel',()=>{}]);
$('sheet').replaceChildren(...items.map(([t,fn])=>{const b=document.createElement('button');b.textContent=t;b.onclick=()=>{$('sheet').hidden=true;fn()};return b}));$('sheet').hidden=false}
async function send(){await post('/input',{t:$('cmd').value});$('cmd').value='';show()}
async function restart(){await post('/stop');await run()}
function selAll(on){for(const c of $('files').querySelectorAll('input')){c.checked=on;c.onchange()}}
async function move(list){const to=prompt('Move to folder (. = main folder)','.');if(to!==null){await act('/move',{list,to});sel.clear();draw()}}
async function del(list){if(confirm('Delete '+list.length+' item(s)?')){await act('/delete',{list});sel.clear();draw()}}
async function rename(p){const n=prompt('New name',p.split('/').pop());if(n)await act('/rename',{from:p,name:n})}
async function mk(){const n=prompt('Folder name');if(n)await act('/mkdir?f='+e(join(n)))}
async function openF(p){$('ed').value=await api('/file?f='+e(p));$('fn').textContent=p;go('Edit')}
function newFile(){const n=prompt('File name');if(!n)return;if(all.some(f=>f.p===join(n)))return alert('Already exists');$('fn').textContent=join(n);$('ed').value='';go('Edit')}
async function saveF(){await api('/file?f='+e($('fn').textContent),{method:'PUT',body:$('ed').value});alert('Saved');show()}
async function upload(){for(const f of $('up').files){const p=join(f.name);await api('/file?f='+e(p),{method:'PUT',body:f});if(p.toLowerCase().endsWith('.zip')&&confirm('Unzip '+f.name+'?'))await post('/unzip?f='+e(p))}
$('up').value='';show()}
async function run(){await act('/run?f='+e($('main').value))}
async function setVer(){await act('/version',{v:$('ver').value})}
setInterval(()=>{if(!$('app').hidden)show()},3000);show();
</script>`;

const body = (req) => new Promise((res, rej) => {
  const parts = []; let n = 0;
  req.on('data', (d) => { n += d.length; if (n > MAX_UPLOAD) { rej(new Error('ফাইল 20MB-এর বেশি')); req.destroy(); } else parts.push(d); });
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
      if (!user?.approved || expired(name) || !verify(String(p), user.pass)) {
        fails.set(name, { n: f.n + 1, t: Date.now() });
        return send(401, 'ভুল username/password, অথবা অনুমোদন হয়নি');
      }
      fails.delete(name);
      const sid = crypto.randomBytes(24).toString('hex');
      sessions.set(sid, name);
      return send(200, 'ok', undefined, { 'set-cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400` + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '') });
    }
    const name = sessions.get((req.headers.cookie || '').match(/(?:^|; )sid=([a-f0-9]+)/)?.[1]);
    if (!name || !users[name] || expired(name)) return url.pathname === '/state' ? send(200, 'null') : send(401, 'লগইন করুন');
    if (url.pathname === '/state') {
      const out = await asUser(name, 'find', ['.', '-mindepth', '1', '(', '(', '-name', 'node_modules', '-o', '-name', '.npm', ')', '-prune', '-printf', '%y %P\\0', ')', '-o', '-printf', '%y %P\\0']);
      const files = out.toString().split('\0').filter(Boolean).map((x) => ({ d: x[0] === 'd', p: x.slice(2) })).sort((a, b) => a.p.localeCompare(b.p));
      return send(200, JSON.stringify({ name, running: !!procs[name], up: procs[name] ? Math.floor((Date.now() - procs[name].at) / 1000) : 0, cpu: procs[name]?.cpu || 0, mem: procs[name]?.mem || 0, ram: MAX_RAM_MB, log: logs[name] || '', files, node: users[name].node, till: day(users[name].exp), used: await usedMB(name), gb: PLAN_GB }), 'application/json');
    }
    const f = url.searchParams.get('f') || '';
    if (req.method === 'POST') {
      if (url.pathname === '/stop') { stop(name); return send(200, 'ok'); }
      if (url.pathname === '/input') {
        const { t } = JSON.parse(await body(req));
        if (!procs[name]) throw new Error('আগে Start করুন');
        procs[name].child.stdin.write(String(t).slice(0, 2000) + '\n'); addLog(name, '> ' + t + '\n');
        return send(200, 'ok');
      }
      if (url.pathname === '/logout') { for (const [k, n] of sessions) if (n === name) sessions.delete(k); return send(200, 'ok'); }
      if (url.pathname === '/run') { launch(name, f); return send(200, 'ok'); }
      if (url.pathname === '/version') {
        const { v } = JSON.parse(await body(req));
        if (!VERSIONS.includes(v)) throw new Error('ভার্সন ঠিক নেই');
        nodeBin(v); users[name].node = v; save();
        return send(200, 'ok');
      }
      if (url.pathname === '/rename') {
        const { from, name: to } = JSON.parse(await body(req));
        if (String(to).includes('/')) throw new Error('ফাইলের নাম ঠিক নেই');
        const a = safePath(from), b = safePath(path.posix.join(path.posix.dirname(a), String(to)));
        await asUser(name, 'sh', ['-c', '[ ! -e "$2" ] && mv -- "$1" "$2" || { echo "name already exists" >&2; exit 1; }', 'sh', a, b]);
        return send(200, 'ok');
      }
      if (url.pathname === '/mkdir') { await asUser(name, 'mkdir', ['-p', safePath(f)]); return send(200, 'ok'); }
      if (url.pathname === '/unzip') { await unzip(name, safePath(f)); return send(200, 'ok'); }
      if (url.pathname === '/delete' || url.pathname === '/move') {
        const { list, to } = JSON.parse(await body(req));
        // drop items already inside another selected folder
        const items = list.map(safePath).filter((p, _, all) => !all.some((q) => p.startsWith(q + '/')));
        if (url.pathname === '/delete') await asUser(name, 'rm', ['-rf', '--', ...items]);
        else {
          const dest = ['.', ''].includes(String(to).trim()) ? '.' : safePath(String(to).trim());
          await asUser(name, 'mkdir', ['-p', dest]);
          const moving = items.filter((p) => p !== dest && path.posix.dirname(p) !== path.posix.normalize(dest));
          if (moving.length) await asUser(name, 'mv', ['-f', '--', ...moving, dest + '/']);
        }
        return send(200, 'ok');
      }
    }
    if (url.pathname === '/file') {
      const file = safePath(f);
      if (req.method === 'GET') return send(200, await asUser(name, 'cat', [file]));
      if (req.method === 'PUT') { await checkQuota(name); await asUser(name, 'sh', ['-c', 'cat > "$1"', 'sh', file], await body(req)); return send(200, 'ok'); }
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
    users[name] = { tg: id, uid, pass: hash(b), approved: id === OWNER, exp: Date.now() + PLAN_DAYS * 864e5, node: '24' };
    prepareHome(name); save();
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const card = await tg('sendMessage', {
      chat_id: chat, parse_mode: 'HTML',
      text: `✅ <b>Panel Created</b>\n\nUsername: <code>${name}</code>\nPassword: <code>${esc(b)}</code>\nLink: ${esc(PANEL_URL)}\nValidity: ${PLAN_DAYS} days (till ${day(users[name].exp)})\nStorage: ${PLAN_GB} GB\nRAM: ${MAX_RAM_MB} MB\nNode.js: 20, 22, 23, 24`,
      reply_markup: { inline_keyboard: [[{ text: 'Copy Username', copy_text: { text: name } }, { text: 'Copy Password', copy_text: { text: b.slice(0, 256) } }]] },
    });
    if (!card.ok) console.error('card:', card.description);
    if (id === OWNER) return;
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
