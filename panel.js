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
const OWNER = '9269541014';
const OWNER_LINK = 'https://t.me/ApXeminibot';
const PANEL_URL = process.env.PANEL_URL || '';
const PORT = Number(process.env.PANEL_PORT || 3000);
const DATA = process.env.DATA_DIR || '/root/panel-data';
const MAX_USERS = 50, MAX_RUNNING = 5, RAM_PER_GB = Number(process.env.RAM_PER_GB || 1024), MAX_UPLOAD = 100 * 1024 * 1024;
const PLAN_DAYS = Number(process.env.PLAN_DAYS || 30), PLAN_GB = 2;
const VERSIONS = ['26', '25', '24', '23', '22', '21', '20', '19', '18', '17', '16'];
const PY_VERSIONS = ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10', '3.9', '3.8'], PY_DEFAULT = '3.12';
const NODE_DIR = process.env.NODE_DIR || '/opt/node';
const PY_DIR = process.env.PY_DIR || '/opt/pythons'; // run.sh installs them here
const MAX_PANELS = 2; // panels per Telegram user
const CHANNEL = '-1005688435332', CHANNEL_LINK = 'https://t.me/nolovepanelbot12'; // new panels are announced here
// size in GB -> price in points
const PLANS = { 1: 100, 2: 200, 3: 400, 4: 600, 5: 800, 6: 1000, 7: 1200, 8: 1400, 9: 1600, 10: 1800, 15: 3000, 20: 4000, 30: 6000 };
const VIP_GB = 15; // this size and above is a VIP server
const gbOf = (name) => users[name]?.gb || PLAN_GB;
const ramOf = (name) => gbOf(name) * RAM_PER_GB;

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
if (top !== '/root') { try { fs.chmodSync('/root', 0o700); } catch {} }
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
function pyBin(v) {
  const found = fs.existsSync(PY_DIR) && fs.readdirSync(PY_DIR).find((d) => d.startsWith(`cpython-${v}.`));
  const bin = [found && path.join(PY_DIR, found, 'bin'), '/usr/local/bin', '/usr/bin'].find((d) => d && fs.existsSync(path.join(d, 'python' + v)));
  if (!bin) throw new Error(`Python ${v} এখনো ইনস্টল হয়নি, কয়েক মিনিট পরে চেষ্টা করুন`);
  return bin;
}
const isPy = (name) => users[name]?.type === 'python';
const verOf = (name) => isPy(name) ? users[name].py || PY_DEFAULT : users[name].node;
const versionsOf = (type) => type === 'python' ? PY_VERSIONS : VERSIONS;
const have = (type, v) => { try { return !!(type === 'python' ? pyBin(v) : nodeBin(v)); } catch { return false; } };
// official Node.js build, checked against its published SHA-256 before it is unpacked
const NODE_INSTALL = `set -e
base=https://nodejs.org/dist/latest-v$1.x
t=$(mktemp -d); trap 'rm -rf "$t" "$2.tmp"' EXIT
curl -fsSL "$base/SHASUMS256.txt" -o "$t/sums"
f=$(grep -o "node-v$1[.0-9]*-linux-x64[.]tar[.]gz" "$t/sums" | head -n 1)
curl -fsSL "$base/$f" -o "$t/$f"
(cd "$t" && grep " $f" sums | sha256sum -c - >/dev/null)
rm -rf "$2.tmp"; mkdir -p "$2.tmp"
tar -xzf "$t/$f" -C "$2.tmp" --strip-components=1
chmod -R a+rX "$2.tmp"; rm -rf "$2"; mv "$2.tmp" "$2"`;
const installing = new Map();
function install(type, v) {
  const key = type + v;
  if (!installing.has(key)) {
    const [cmd, args, env] = type === 'python'
      ? ['sh', ['-c', 'uv python install "$1" && chmod -R a+rX "$UV_PYTHON_INSTALL_DIR"', 'sh', v], { ...process.env, UV_PYTHON_INSTALL_DIR: PY_DIR, UV_CACHE_DIR: '/tmp/uv-cache' }]
      : ['sh', ['-c', NODE_INSTALL, 'sh', v, path.join(NODE_DIR, v)], process.env];
    installing.set(key, new Promise((resolve, reject) => {
      const c = spawn(cmd, args, { env, stdio: ['ignore', 'ignore', 'pipe'], timeout: 600000 });
      let err = '';
      c.stderr.on('data', (d) => { err = (err + d).slice(-500); });
      c.on('error', reject);
      c.on('close', (code) => code === 0 && have(type, v) ? resolve() : reject(new Error(err || 'install failed')));
    }).finally(() => installing.delete(key)));
    installing.get(key).catch((e) => console.error('install', key, e.message));
  }
  return installing.get(key);
}
function nodeBin(v) {
  if (process.versions.node.split('.')[0] === v) return path.dirname(process.execPath);
  const root = '/usr/local/n/versions/node';
  if (fs.existsSync(path.join(NODE_DIR, v, 'bin', 'node'))) return path.join(NODE_DIR, v, 'bin');
  const found = fs.existsSync(root) && fs.readdirSync(root).find((d) => d.startsWith(v + '.'));
  if (!found) throw new Error(`Node ${v} ইনস্টল নেই`);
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

// a second, encrypted copy of each panel password so the owner can list them with /allpanel
const KEY_FILE = path.join(DATA, 'secret.key');
if (!fs.existsSync(KEY_FILE)) fs.writeFileSync(KEY_FILE, crypto.randomBytes(32), { mode: 0o600 });
const KEY = fs.readFileSync(KEY_FILE);
const seal = (text) => {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  return Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
};
const unseal = (stored) => {
  try {
    const b = Buffer.from(stored, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
    d.setAuthTag(b.subarray(-16));
    return d.update(b.subarray(12, -16), undefined, 'utf8') + d.final('utf8');
  } catch { return ''; }
};

// ---------- everything touching user files runs AS that user ----------
const userEnv = (name) => ({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home(name), NODE_OPTIONS: `--max-old-space-size=${Math.floor(ramOf(name) * 0.75)}`, PYTHONUNBUFFERED: '1', FORCE_COLOR: '1', npm_config_color: 'always', PIP_NO_CACHE_DIR: '1' });
function asUser(name, cmd, args, input, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const { uid } = users[name];
    const c = spawn(cmd, args, { cwd: home(name), uid, gid: uid, env: userEnv(name), timeout });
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
const checkQuota = async (name) => { if (await usedMB(name) >= gbOf(name) * 1024) throw new Error(`${gbOf(name)}GB জায়গা ভরে গেছে`); };
async function unzip(name, file) {
  await checkQuota(name);
  const dir = file.slice(0, file.lastIndexOf('/')) || '.';
  // a zip holding one top folder is unpacked without that folder
  await asUser(name, 'sh', ['-c', 't=$(mktemp -d ./.unzip.XXXXXX) && prlimit --fsize=104857600 -- unzip -qq -o "$1" -d "$t" || { rm -rf "$t"; exit 1; }; s="$t"; set -- "$t" "$2"; if [ "$(ls -A "$t" | wc -l)" = 1 ]; then one="$t/$(ls -A "$t")"; [ -d "$one" ] && s="$one"; fi; cp -a "$s/." "$2/"; rm -rf "$1"', 'sh', file, dir], undefined, 300000);
}
function launch(name, main) {
  if (expired(name)) throw new Error('মেয়াদ শেষ');
  const type = users[name].type, want = verOf(name);
  if (!have(type, want)) {
    install(type, want).catch(() => {});
    throw new Error(`${isPy(name) ? 'Python' : 'Node.js'} ${want} ইনস্টল হচ্ছে, ১-২ মিনিট পরে আবার ▶ চাপুন`);
  }
  if (isPy(name)) {
    const v = verOf(name), file = safePath(main || 'main.py'), venv = './.venv-' + v;
    const script = 'set -e; [ -x "$3/bin/pip" ] || "$2" -m venv "$3"; [ ! -f requirements.txt ] || "$3/bin/python" -m pip install --disable-pip-version-check -r requirements.txt; exec "$3/bin/python" "$1"';
    start(name, 'sh', ['-c', script, 'sh', file, path.join(pyBin(v), 'python' + v), venv]);
    users[name].run = file; save();
    return;
  }
  let pkg = false, entry = main;
  const dir = home(name);
  if (fs.existsSync(path.join(dir, 'package.json'))) {
    pkg = true;
    if (!entry) { try { entry = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'))).main; } catch {} }
  }
  const file = safePath(entry || 'index.js');
  const script = (pkg ? 'npm install --no-audit --no-fund || exit 1; ' : '') + 'exec node "$1"';
  start(name, 'sh', ['-c', script, 'sh', file]);
  users[name].run = file; save();
}

// ---------- processes ----------
const procs = {}; // name -> { child, log }
const logs = {};
const addLog = (name, d) => { logs[name] = ((logs[name] || '') + d).slice(-20000); };
const running = () => Object.keys(procs).length;

// the container has one network card for everyone, so this is the whole server's traffic
function netBytes() {
  try {
    return fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).reduce((sum, line) => {
      const [face, data] = line.split(':');
      if (!data || face.trim() === 'lo') return sum;
      const n = data.trim().split(/\s+/).map(Number);
      return [sum[0] + n[0], sum[1] + n[8]];
    }, [0, 0]);
  } catch { return [0, 0]; }
}
const netUse = (name) => procs[name] ? netBytes().map((n, i) => Math.max(0, n - procs[name].net[i])) : [0, 0];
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
  const bin = isPy(name) ? pyBin(verOf(name)) : nodeBin(users[name].node);
  logs[name] = `[${isPy(name) ? 'Python' : 'Node'} ${verOf(name)}]\n`;
  const env = userEnv(name);
  env.PATH = bin + ':' + env.PATH;
  const child = spawn('prlimit', ['--nproc=64', '--fsize=104857600', '--', cmd, ...args],
    { cwd: home(name), uid, gid: uid, env });
  procs[name] = { child, at: Date.now(), cpu: 0, mem: 0, net: netBytes() };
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
    else if (mb > ramOf(name)) { stop(name); addLog(name, `\n[RAM সীমা ${ramOf(name)}MB পার হওয়ায় বন্ধ]\n`); }
  }
}, 3000);

// ---------- web ----------
const sessions = new Map();
const fails = new Map();
const PAGE_JS = String.raw`
const ESC=String.fromCharCode(27);
const ANSI={30:'#777',31:'#ff6b6b',32:'#7ee787',33:'#f2d55c',34:'#6cb6ff',35:'#d2a8ff',36:'#56d4dd',37:'#ddd',90:'#8b949e',91:'#ff8e8e',92:'#a5f3a5',93:'#ffe680',94:'#9ecbff',95:'#e2c5ff',96:'#8ee8ee',97:'#fff'};
function paint(box,text){let color='',bold=false;const out=[];
text.split(ESC).forEach((part,i)=>{if(i){const m=part.match(/^\[([0-9;]*)([A-Za-z])/);if(m){part=part.slice(m[0].length);
if(m[2]==='m')for(const c of (m[1]||'0').split(';').map(Number)){if(c===0){color='';bold=false}else if(c===1)bold=true;else if(c===22)bold=false;else if(c===39)color='';else if(ANSI[c])color=ANSI[c]}}}
if(!part)return;const s=document.createElement('span');s.textContent=part;if(color)s.style.color=color;if(bold)s.style.fontWeight='bold';out.push(s)});
box.replaceChildren(...out)}
const WORDS={js:'async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield',
py:'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield',
sh:'if then else elif fi for while do done case esac function return export local echo cd'};
const LANGS={js:'JavaScript',py:'Python',json:'JSON',sh:'Shell',txt:'Plain text'};
const langOf=n=>/\.(c|m)?(j|t)sx?$/i.test(n)?'js':/\.py$/i.test(n)?'py':/\.json$/i.test(n)?'json':/(\.sh|\.env|\.ya?ml|\.toml|\.ini|^requirements\.txt|^Dockerfile)$/i.test(n.split('/').pop())?'sh':'txt';
const safe=t=>t.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
function highlight(code,lang){if(lang==='txt'||code.length>60000)return safe(code);
const comment=lang==='py'||lang==='sh'?'#[^\\n]*':lang==='js'?'\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/':'(?!)';
const str='"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|\x60(?:\\\\[\\s\\S]|[^\x60\\\\])*\x60';
const re=new RegExp('('+comment+')|('+str+')|\\b(\\d+(?:\\.\\d+)?)\\b|\\b([A-Za-z_$][\\w$]*)\\b','g');
const words=new Set((WORDS[lang]||'true false null').split(' '));let out='',last=0,m;
while((m=re.exec(code))){out+=safe(code.slice(last,m.index));last=re.lastIndex;
const cls=m[1]?'c':m[2]?'s':m[3]?'n':words.has(m[4])?'k':code[last]==='('?'f':/^[A-Z]/.test(m[4])?'t':'';
out+=cls?'<i class='+cls+'>'+safe(m[0])+'</i>':safe(m[0])}
return out+safe(code.slice(last))}
function render(){const lang=$('lang').value;
// every line becomes its own row, so its number stays beside it when the text wraps
const rows=highlight($('ed').value,lang).split('\n');let open='';
$('hl').innerHTML=rows.map(row=>{let line=open+row;for(const tag of row.match(/<i class=\w>|<\/i>/g)||[])open=tag==='</i>'?'':tag;if(open)line+='</i>';return '<div>'+(line||' ')+'</div>'}).join('')}
function setEditor(path,text){$('fn').textContent='/ home / '+path.split('/').join(' / ');$('fn').dataset.p=path;$('ed').value=text;$('lang').value=langOf(path);render();go('Edit');$('code').scrollTop=0}
function editorKeys(ev){const t=ev.target;if(ev.key!=='Tab'&&ev.key!=='Enter')return;
const before=t.value.slice(0,t.selectionStart),indent=before.slice(before.lastIndexOf('\n')+1).match(/^[ \t]*/)[0];
if(ev.key==='Enter'&&!indent)return;ev.preventDefault();t.setRangeText(ev.key==='Tab'?'  ':'\n'+indent,t.selectionStart,t.selectionEnd,'end');render()}
`;

const PAGE = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Bot Panel</title><style>
:root{color-scheme:dark;--r:#fa4244;--c:#151110}*{box-sizing:border-box}[hidden]{display:none!important}
body{font-family:system-ui,sans-serif;background:#000;color:#fff;margin:0;padding:12px 12px 100px}
input,button,select,textarea{font:inherit;color:#fff;background:var(--c);border:1px solid #3a2424;border-radius:14px;padding:11px;margin:3px 0}
button{color:var(--r);font-weight:600}
.ctl{display:flex;gap:12px;margin-bottom:12px}.ctl button{flex:1;height:44px;padding:0 8px;border:0;border-radius:22px;font-size:16px;color:#fff}
pre{background:var(--c);margin:0;height:52vh;overflow:auto;white-space:pre-wrap;word-break:break-all;padding:8px;font-size:13px;border-radius:14px 14px 0 0}
#cmd{width:100%;margin:0 0 12px;border-radius:0 0 14px 14px;font-family:monospace}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.card{background:var(--c);border-radius:14px;padding:14px;color:#aaa;font-size:14px}.card b{display:block;color:#fff;font-size:19px;word-break:break-all}
#files div{display:flex;gap:12px;background:var(--c);border-radius:12px;padding:13px;margin:6px 0;word-break:break-all}#files input{width:20px;height:20px;margin:0;accent-color:var(--r)}
#menu{position:fixed;top:0;bottom:0;left:0;width:72%;max-width:300px;background:#000;border-right:1px solid #3a2424;overflow:auto;padding:12px;z-index:2}
#menu button{display:block;width:100%;text-align:left;padding:18px;margin:0 0 9px;border:0}#menu button.on{background:var(--r);color:#fff}
nav{position:fixed;bottom:16px;left:0;right:0;display:flex;justify-content:center;gap:36px}nav button{width:66px;height:58px;border-radius:30px;font-size:22px}
.wide{width:100%;border:0;border-radius:22px;padding:10px;margin:0 0 10px}.red{background:var(--r);color:#fff;flex:1;border:0;border-radius:22px}
h2{margin:0 0 12px;font-weight:900;color:#fff}#files div{align-items:center;color:#ffd9d9}#files span{flex:1}#files button{margin:0;padding:0 8px;border:0;background:none}
#sheet{position:fixed;left:12px;right:12px;bottom:90px;z-index:3;background:#241a19;border-radius:18px;padding:12px}#sheet button,#bar button{width:100%}
#bar{position:fixed;left:12px;right:12px;bottom:84px;display:flex;gap:10px}#bar button{background:var(--r);color:#fff}
#prog{position:fixed;top:0;left:0;right:0;z-index:5;display:flex;flex-direction:column;align-items:center;gap:12px;padding:18px;background:#151110;border-bottom:1px solid #3a2424;text-align:center;word-break:break-all}
#ring{--p:0;position:relative;width:76px;height:76px;border-radius:50%;display:grid;place-items:center;background:conic-gradient(var(--r) calc(var(--p)*1%),#3a2424 0)}
#ring::before{content:'';position:absolute;inset:8px;border-radius:50%;background:#151110}#ring b{position:relative}
#ring::after{content:'';position:absolute;inset:-7px;border-radius:50%;border:3px solid transparent;border-top-color:#fff;animation:spin .9s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
#code{position:relative;height:60vh;overflow:auto;background:var(--c);border-radius:14px;margin-bottom:12px}
#wrap{position:relative;min-height:100%}
#hl,#ed{font:14px/1.7 ui-monospace,Menlo,Consolas,monospace;letter-spacing:0;tab-size:2;white-space:pre-wrap;word-break:break-all;padding:12px 10px 12px 54px;margin:0;border:0}
#hl{color:#e8e8e8;pointer-events:none;counter-reset:ln;min-height:60vh}#hl div{position:relative;counter-increment:ln}#hl div::before{content:counter(ln);position:absolute;left:-46px;width:34px;text-align:right;color:#4d5566;white-space:nowrap;word-break:normal}
#ed{position:absolute;top:0;left:0;width:100%;height:100%;resize:none;overflow:hidden;background:none;color:transparent;caret-color:#fff;border-radius:0;outline:none}
#hl i{font-style:normal}#hl .c{color:#5c6b7f;font-style:italic}#hl .s{color:#c3e88d}#hl .k{color:#ff9e64}#hl .n{color:#f78c6c}#hl .f{color:#82aaff}#hl .t{color:#ffcb6b}
#tools{display:flex;gap:12px}#tools select{flex:1}#tools .save{flex:1.3;background:#3b82f6;color:#fff;border:2px solid #2563eb;border-radius:28px;font-weight:700}
.card{border-left:4px solid transparent}.card.bar{border-left-color:#e6b10f}.card.off{border-left-color:var(--r)}.card b small{font-size:14px;color:#8a8a8a;font-weight:600}
footer.foot{text-align:center;color:#555;font-size:13px;margin-top:18px}
#login{max-width:420px;margin:0 auto;padding:18vh 20px 0;text-align:center}#login h1{font-size:30px;margin:0 0 36px}
#login label{display:block;text-align:left;color:#777;font-size:14px;margin-bottom:22px}#login input{display:block;width:100%;background:#fff;color:#000;border:3px solid #ccd3da;border-radius:6px;margin-top:6px;font-size:18px}
#login button{width:100%;background:#3b82f6;color:#fff;border:0;border-radius:40px;padding:19px}#login a,#login footer{display:block;color:#777;text-decoration:none;margin-top:26px;font-size:14px}
body{background:radial-gradient(circle at 0 0,#3a1a66 0,transparent 45%),radial-gradient(circle at 100% 32%,#0d4a63 0,transparent 45%),#090a18 fixed;min-height:100vh}
h2{background:linear-gradient(90deg,#4df3ff,#c56bff);-webkit-background-clip:text;background-clip:text;color:transparent;display:inline-block}h2 small{-webkit-text-fill-color:initial}
#sub{color:#9a93b8;margin:-8px 0 14px;font-size:14px}
#Terminal .ctl button{border:0;border-radius:14px;height:44px;font-size:14px;font-weight:700;color:#fff}
#log,#cmd{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.14)}#log{border-radius:22px 22px 0 0}#cmd{border-radius:0 0 22px 22px}
#stats{grid-template-columns:repeat(6,1fr)}#stats .card{grid-column:span 3;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.14);border-radius:20px}
#stats .ring{grid-column:span 2;text-align:center;padding:14px 4px}.ring i{display:flex;width:84px;height:84px;margin:0 auto 10px;border-radius:50%;align-items:center;justify-content:center;position:relative;font-style:normal;font-weight:700;color:#fff}
.ring i:before{content:"";position:absolute;inset:9px;border-radius:50%;background:#13142b}.ring i span{position:relative}#stats .ring b{font-size:16px}
nav{left:12px;right:12px;gap:0;justify-content:space-around;background:#151633;border:1px solid #33355c;border-radius:26px;padding:6px 0}
nav button{width:auto;height:auto;background:none;border:0;padding:6px;font-size:11px;font-weight:500;color:#7f82a8;display:flex;flex-direction:column;align-items:center;gap:3px}nav button.on{color:#4df3ff}
#log{height:34vh}h2{font-size:21px}
/* VIP server: black, green and amber terminal look */
.vip body{font-family:ui-monospace,Menlo,Consolas,monospace;background:#050805;color:#c8f7c5}
.vip input,.vip button,.vip select,.vip textarea{border-radius:3px!important;border-color:#2a4a2a;background:#0b100b;color:#c8f7c5}
.vip h2{background:none;color:#ffb000}.vip #sub,.vip footer.foot{color:#6f9a6f}
.vip #Terminal .ctl{gap:0}.vip #Terminal .ctl button{background:#0b100b!important;border:1px solid #2a4a2a;border-radius:0!important;color:#ffb000}
.vip #Terminal .ctl button:first-child{color:#4dff6a}.vip #Terminal .ctl button:last-child{color:#ff5f56}
.vip #log,.vip #cmd{background:#000;color:#6dff7e;border:1px solid #2a4a2a;border-radius:0!important}
.vip #stats{display:block;border:1px solid #2a4a2a}
.vip #stats .card{display:flex;align-items:center;gap:8px;text-align:left;background:none;border:0;border-bottom:1px dashed #2a4a2a;border-radius:0;padding:12px;color:#6f9a6f}
.vip #stats .card>b{color:#c8f7c5;font-size:15px;margin-left:auto}
.vip #stats .ring b{color:#ffb000;margin:0 auto 0 0;order:1}.vip .ring small{order:2}
.vip .ring i{order:3;display:block;width:auto;height:auto;margin:0;background:none!important}.vip .ring i:before{display:none}.vip .ring i span{color:#c8f7c5}
.vip .wide{background:#0b100b;border-radius:3px}.vip .red,.vip #bar button,.vip #login button,.vip #tools .save{background:#ffb000;color:#000;border:0;border-radius:3px!important}
.vip #files div{background:#0b100b;color:#c8f7c5;border:1px solid #2a4a2a;border-radius:3px}
.vip nav{background:#0b100b;border-color:#2a4a2a;border-radius:4px}.vip nav button{background:none;color:#6f9a6f}.vip nav button.on{color:#ffb000}
.vip #login input{background:#000;color:#c8f7c5;border:1px solid #2a4a2a}.vip #login h1{color:#c8f7c5}
.vip #menu,.vip #sheet,.vip #code{background:#0b100b}.vip #menu button.on{background:#ffb000;color:#000}
</style>
<div id=login><h1>Login to Continue</h1><label>USERNAME<input id=u autocapitalize=none autocomplete=username></label><label>PASSWORD<input id=p type=password autocomplete=current-password onkeydown="if(event.key=='Enter')login()"></label><button onclick=login()>Login</button><a href="https://t.me/ApXeminibot" target=_blank rel=noopener>FORGOT PASSWORD?</a><footer>NOLOVE Panel</footer></div>
<div id=app hidden>
<div id=prog hidden><div id=ring><b id=pct></b></div><span id=pname></span></div>
<h2>𝐍𝐎𝐋𝐎𝐕𝐄 𝐏𝐀𝐍𝐄𝐋 𝐁𝐎𝐓 <small id=dot></small></h2><div id=sub></div><div id=menu hidden></div><div id=sheet hidden></div>
<section id=Terminal><div class=ctl><button style="background:linear-gradient(135deg,#17c3ff,#7157ff)" onclick=run()>▶ Start</button><button style="background:linear-gradient(135deg,#ffb020,#ff6a3d)" onclick=restart()>⟳ Restart</button><button style="background:linear-gradient(135deg,#ff3b73,#b5104a)" onclick="act('/stop')">■ Stop</button></div>
<pre id=log></pre><input id=cmd placeholder="» Type a command..." onkeydown="if(event.key=='Enter')send()">
<div class=grid id=stats></div></section>
<section id=Files hidden><button class=wide onclick=mk()>Create Directory</button>
<div class=ctl><button class=red onclick="$('up').click()">Upload</button><button class=red onclick=newFile()>New File</button></div><input type=file id=up multiple hidden onchange=upload()>
<p><input type=checkbox onchange=selAll(this.checked) id=all> <span id=path></span></p><div id=files></div>
<div id=bar hidden><button onclick="dl([...sel])">Download</button><button onclick="move([...sel])">Move</button><button onclick="del([...sel])">Delete</button></div></section>
<section id=Edit hidden><p id=fn></p><div id=code><div id=wrap><div id=hl></div><textarea id=ed spellcheck=false autocapitalize=none autocomplete=off autocorrect=off oninput=render() onkeydown=editorKeys(event)></textarea></div></div><div id=tools><select id=lang onchange=render()></select><button class=save onclick=saveF()>Save Content</button></div><button class=wide onclick="go('Files')">Back</button></section>
<section id=Startup hidden><p id=vl>Version</p><select id=ver onchange=setVer()></select><p>Main file</p><input id=main></section>
<section id=Account hidden><div class=grid id=acc></div></section>
<footer class=foot>NOLOVE Panel © 2026</footer>
<nav><button data-n=Terminal onclick="go('Terminal')"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11l9-8 9 8M5 10v11h14V10"/></svg>Console</button><button data-n=Files onclick="go('Files')"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h6l2 3h10v11H3z"/></svg>Files</button><button data-n=Startup onclick="go('Startup')"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>Startup</button><button data-n=Account onclick="go('Account')"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8M4 21c1-6 15-6 16 0"/></svg>Account</button><button onclick="$('menu').hidden=!$('menu').hidden"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>More</button></nav></div>
<script>
const $=id=>document.getElementById(id);const sel=new Set();let last='',cwd='',all=[];
${PAGE_JS}
if(location.pathname==='/vip')document.documentElement.classList.add('vip');
for(const [k,v] of Object.entries(LANGS))$('lang').append(new Option(v,k));
async function api(p,opt={}){const r=await fetch(p,{...opt,headers:{'x-panel':'1'}});const t=await r.text();if(!r.ok){alert(t);throw new Error(t)}return t}
const e=encodeURIComponent;
const post=(p,d)=>api(p,{method:'POST',body:JSON.stringify(d||{})});
async function act(p,d){await post(p,d);show()}
async function login(){await post('/login',{u:$('u').value.trim(),p:$('p').value});show()}
function go(n){for(const b of document.querySelectorAll('nav button[data-n]'))b.className=b.dataset.n===n?'on':'';for(const x of document.querySelectorAll('section'))x.hidden=x.id!==n;$('menu').hidden=true;$('sheet').hidden=true;
for(const b of $('menu').children)b.className=b.dataset.n===n?'on':''}
for(const [n,i] of [['Terminal','>_'],['Files','📁'],['Startup','⚙'],['Account','👤'],['Logout','↪']]){const b=document.createElement('button');b.dataset.n=n;b.textContent=i+'   '+n;b.onclick=()=>n==='Logout'?post('/logout').then(()=>location.reload()):go(n);$('menu').append(b)}
go('Terminal');
function cards(id,list){$(id).replaceChildren(...list.map(([k,v,limit,cls])=>{const d=document.createElement('div'),b=document.createElement('b');d.className='card '+(cls||'');d.textContent=k;b.textContent=v;if(limit){const m=document.createElement('small');m.textContent=' / '+limit;b.append(m)}d.append(b);return d}))}
const size=n=>n<1048576?(n/1024).toFixed(2)+' KiB':n<1073741824?(n/1048576).toFixed(2)+' MiB':(n/1073741824).toFixed(2)+' GiB';
async function show(){const s=await (await fetch('/state')).json();if(!s)return;
$('login').hidden=true;$('app').hidden=false;document.documentElement.classList.toggle('vip',s.gb>=${VIP_GB});$('dot').textContent=s.running?'● Online':'● Offline';$('dot').style.cssText='font-size:13px;padding:6px 12px;border-radius:30px;margin-left:6px;vertical-align:middle;border:1px solid;-webkit-text-fill-color:'+(s.running?'#2dffa0':'#ff5a7a')+';color:'+(s.running?'#2dffa0':'#ff5a7a');
const u=s.up,l=$('log'),end=l.scrollHeight-l.scrollTop-l.clientHeight<40;if(l.dataset.raw!==s.log){l.dataset.raw=s.log;paint(l,s.log);if(end)l.scrollTop=l.scrollHeight}
$('sub').textContent=s.name+' • '+s.lang+' '+s.ver;
const ring=(name,pc,under,col)=>{const d=document.createElement('div'),o=document.createElement('i'),v=document.createElement('span'),b=document.createElement('b'),m=document.createElement('small');d.className='card ring';pc=Math.min(100,Math.max(0,Math.round(pc)||0));o.style.background='conic-gradient('+col+' '+pc+'%,#2a2d45 0)';v.textContent=pc+'%';o.append(v);b.textContent=name;m.textContent=under;d.append(o,b,m);return d};
cards('stats',[['Uptime',s.running?Math.floor(u/3600)+'h '+Math.floor(u/60)%60+'m '+u%60+'s':'Offline'],['Server Network In / Out',size(s.net[0])+' / '+size(s.net[1])]]);
$('stats').prepend(ring('CPU',s.cpu,'of 100%','#4df3ff'),ring('RAM',s.mem*100/s.ram,s.mem+' MB','#c56bff'),ring('Disk',s.used*100/(s.gb*1024),s.used+' MB','#2dffa0'));
cards('acc',[['Username',s.name],['Valid till',s.till],['Storage',s.gb+' GB'],[s.lang,s.ver]]);
if(document.activeElement!==$('ver')){$('ver').replaceChildren(...s.versions.map(v=>new Option(v,v)));$('ver').value=s.ver}
$('vl').textContent=s.lang+' version';$('main').placeholder=s.lang==='Python'?'main.py':'index.js';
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
function dl(list){const a=document.createElement('a');a.href='/download?'+list.map(p=>'f='+e(p)).join('&');a.download='';document.body.append(a);a.click();a.remove()}
function sheet(f){const items=[['Download',()=>dl([f.p])],['Rename',()=>rename(f.p)],['Move',()=>move([f.p])],['Delete',()=>del([f.p])]];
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
async function openF(p){setEditor(p,await api('/file?f='+e(p)))}
function newFile(){const n=prompt('File name');if(!n)return;if(all.some(f=>f.p===join(n)))return alert('Already exists');setEditor(join(n),'')}
async function saveF(){await api('/file?f='+e($('fn').dataset.p),{method:'PUT',body:$('ed').value});alert('Saved');show()}
function ring(n,t){$('prog').hidden=false;$('ring').style.setProperty('--p',n);$('pct').textContent=n+'%';$('pname').textContent=t}
function put(p,file,label){return new Promise((ok,no)=>{const x=new XMLHttpRequest();x.open('PUT','/file?f='+e(p));x.setRequestHeader('x-panel','1');
ring(0,'Uploading '+label);
x.upload.onprogress=v=>{if(v.lengthComputable){const n=Math.floor(v.loaded*100/v.total);ring(n,(n<100?'Uploading ':'Saving ')+label)}};
x.onload=()=>x.status===200?ok():no(new Error(x.responseText||'Upload failed'));x.onerror=()=>no(new Error('Upload failed, check your internet'));x.send(file)})}
async function upload(){const list=[...$('up').files];let done=0;
try{for(const [i,f] of list.entries()){if(f.size>100*1048576){alert(f.name+' is bigger than 100 MB');continue}
const p=join(f.name);await put(p,f,f.name+' ('+(i+1)+'/'+list.length+')');done++;
if(p.toLowerCase().endsWith('.zip')&&confirm('Unzip '+f.name+'?')){ring(100,'Unzipping '+f.name);await post('/unzip?f='+e(p))}}
if(done){ring(100,'✅ Uploaded '+done+' file(s)');await new Promise(r=>setTimeout(r,1500))}}
catch(err){alert(err.message)}finally{$('prog').hidden=true;$('up').value='';show()}}
async function run(){await act('/run?f='+e($('main').value))}
async function setVer(){const t=await post('/version',{v:$('ver').value});if(t!=='ok')alert(t);show()}
setInterval(()=>{if(!$('app').hidden)show()},3000);show();
</script>`;

const body = (req) => new Promise((res, rej) => {
  const parts = []; let n = 0;
  req.on('data', (d) => { n += d.length; if (n > 2 * 1024 * 1024) { rej(new Error('অনুরোধ খুব বড়')); req.destroy(); } else parts.push(d); });
  req.on('end', () => res(Buffer.concat(parts)));
  req.on('error', rej);
});

function receive(name, file, req, size) {
  return new Promise((resolve, reject) => {
    const { uid } = users[name];
    // written to a .part file first, so a broken upload never replaces the old file
    const script = 'cat > "$1.uploading" && [ "$(stat -c %s "$1.uploading")" = "$2" ] && mv -f "$1.uploading" "$1" || { rm -f "$1.uploading"; echo "upload failed" >&2; exit 1; }';
    const c = spawn('sh', ['-c', script, 'sh', file, String(size)], { cwd: home(name), uid, gid: uid, env: userEnv(name), timeout: 30 * 60000 });
    let err = '';
    c.stderr.on('data', (d) => { if (err.length < 500) err += d; });
    c.stdin.on('error', () => {});
    c.on('error', reject);
    c.on('close', (code) => code === 0 ? resolve() : reject(new Error(err || 'upload failed')));
    req.on('aborted', () => c.stdin.end());
    req.pipe(c.stdin);
  });
}

// same page as the normal panel; /vip and VIP servers get the terminal look
const VIP_PAGE = PAGE.replace('<title>Bot Panel</title>', '<title>VIP Server</title>').replace('<h1>Login to Continue</h1>', '<h1>👑 VIP Login</h1>');
const server = http.createServer(async (req, res) => {
  const send = (code, data, type = 'text/plain; charset=utf-8', extra = {}) => {
    res.writeHead(code, { 'content-type': type, 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', ...extra });
    res.end(data);
  };
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/') return send(200, PAGE, 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/vip') return send(200, VIP_PAGE, 'text/html; charset=utf-8');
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
      const out = await asUser(name, 'find', ['.', '-mindepth', '1', '(', '(', '-name', 'node_modules', '-o', '-name', '.npm', '-o', '-name', '.venv-*', '-o', '-name', '__pycache__', ')', '-prune', '-printf', '%y %P\\0', ')', '-o', '-printf', '%y %P\\0']);
      const files = out.toString().split('\0').filter((x) => x && !x.endsWith('.uploading')).map((x) => ({ d: x[0] === 'd', p: x.slice(2) })).sort((a, b) => a.p.localeCompare(b.p));
      return send(200, JSON.stringify({ name, running: !!procs[name], up: procs[name] ? Math.floor((Date.now() - procs[name].at) / 1000) : 0, cpu: procs[name]?.cpu || 0, mem: procs[name]?.mem || 0, ram: ramOf(name), log: logs[name] || '', files, lang: isPy(name) ? 'Python' : 'Node.js', ver: verOf(name), versions: versionsOf(users[name].type), net: netUse(name), till: day(users[name].exp), used: await usedMB(name), gb: gbOf(name) }), 'application/json');
    }
    const f = url.searchParams.get('f') || '';
    if (req.method === 'POST') {
      if (url.pathname === '/stop') { stop(name); delete users[name].run; save(); return send(200, 'ok'); }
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
        const type = users[name].type;
        if (!versionsOf(type).includes(v)) throw new Error('ভার্সন ঠিক নেই');
        users[name][isPy(name) ? 'py' : 'node'] = v; save();
        if (have(type, v)) return send(200, 'ok');
        install(type, v).catch(() => {});
        return send(200, `${v} ইনস্টল হচ্ছে, ১-২ মিনিট পরে ▶ চাপুন`);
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
    if (url.pathname === '/download' && req.method === 'GET') {
      const items = url.searchParams.getAll('f').slice(0, 500).map(safePath);
      if (!items.length) throw new Error('ফাইল বেছে নিন');
      // one plain file goes as it is; folders and several files go as a zip, streamed so size is not limited by RAM
      let single = false;
      if (items.length === 1) { try { await asUser(name, 'test', ['-f', items[0]]); single = true; } catch {} }
      const fname = single ? path.posix.basename(items[0]) : name + '-files.zip';
      const c = spawn(single ? 'cat' : 'zip', single ? ['--', items[0]] : ['-qr', '-y', '-', ...items],
        { cwd: home(name), uid: users[name].uid, gid: users[name].uid, env: userEnv(name), timeout: 600000, stdio: ['ignore', 'pipe', 'ignore'] });
      await new Promise((ok, no) => { c.once('spawn', ok); c.once('error', () => no(new Error('সার্ভারে zip ইনস্টল নেই: apt install -y zip'))); });
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff',
        'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname).replace(/'/g, '%27') });
      res.on('close', () => c.kill());
      c.stdout.pipe(res);
      return;
    }
    if (url.pathname === '/file') {
      const file = safePath(f);
      if (req.method === 'GET') {
        if (Number(await asUser(name, 'stat', ['-c', '%s', file])) > 2 * 1024 * 1024) throw new Error('2MB-এর বড় ফাইল Edit করা যায় না');
        return send(200, await asUser(name, 'cat', [file]));
      }
      if (req.method === 'PUT') {
        const size = Number(req.headers['content-length'] ?? NaN);
        if (!Number.isInteger(size)) throw new Error('upload failed');
        if (size > MAX_UPLOAD) return send(413, 'ফাইল 100MB-এর বেশি');
        if (await usedMB(name) + size / 1048576 > gbOf(name) * 1024) throw new Error(`${gbOf(name)}GB জায়গায় ধরবে না`);
        await receive(name, file, req, size);
        return send(200, 'ok');
      }
    }
    send(404, 'not found');
  } catch (e) { send(400, e.message.slice(0, 500)); }
});
server.requestTimeout = 30 * 60000; // a 100 MB upload from a phone can be slow
server.listen(PORT, '0.0.0.0', () => console.log('Panel: port ' + PORT));

// ---------- Telegram ----------
const tg = async (method, data) => (await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(60000),
})).json();
const TRIAL_DAYS = 4, REF_PTS = 100, MAX_GIVE = 100_000_000;
const MDB = path.join(DATA, 'members.json');
const members = fs.existsSync(MDB) ? JSON.parse(fs.readFileSync(MDB)) : {};
const keep = () => fs.writeFileSync(MDB, JSON.stringify(members), { mode: 0o600 });
const steps = {};
let botName = '';
const btn = (text, callback_data, style) => ({ text, callback_data, ...(style && { style }) });
const back = [btn('⬅️ Back', 'menu')];

// one screen per chat: it is edited in place, every send and edit is a rich message
const screen = {};
const START_PHOTO = 'https://files.catbox.moe/05o7cf.png';
async function ui(chat_id, title, { text = '', table = [], rows = [], fresh = false, photo = '' } = {}) {
  const blocks = [...(photo ? [{ type: 'photo', photo: { type: 'photo', media: photo } }] : []), { type: 'heading', size: 3, text: title }];
  if (text) blocks.push({ type: 'paragraph', text });
  if (table.length) blocks.push({ type: 'table', is_bordered: true, is_striped: true,
    cells: table.map((r) => r.map((c) => ({ text: String(c), align: 'left', valign: 'middle' }))) });
  for (const buttons of rows) blocks.push({ type: 'buttons', align: 'center', buttons });
  const rich_message = { blocks };
  const fail = (e) => ({ ok: false, description: e.message });
  if (!fresh && screen[chat_id]) {
    const r = await tg('editMessageText', { chat_id, message_id: screen[chat_id], rich_message }).catch(fail);
    if (r.ok || /not modified/.test(r.description)) return;
  }
  const r = await tg('sendRichMessage', { chat_id, rich_message }).catch(fail);
  if (!r.ok) {
    console.error('rich:', r.description);
    // the menu still has to arrive if Telegram cannot load the picture
    return photo ? ui(chat_id, title, { text, table, rows, fresh }) : false;
  }
  if (!fresh) screen[chat_id] = r.result.message_id;
  return true;
}
const say = (chat_id, text) => ui(chat_id, 'NOLOVE PANEL', { text, rows: [back] });

const member = (id) => members[id] ||= { refs: 0, used: 0, trial: false, history: [] };
const note = (id, t) => { const h = member(id).history; h.push(`${day(Date.now())} ${t}`); h.splice(0, h.length - 10); keep(); };
const panelsOf = (id) => Object.keys(users).filter((n) => users[n].tg === id);
const points = (id) => member(id).pts ??= Math.max(0, member(id).refs - member(id).used) * REF_PTS;
// mode 'free' is the one-time Free Time, 'paid' costs points; the owner never pays
const offer = (id, mode, gb) => id === OWNER ? PLAN_DAYS : mode === 'gift' ? (member(id).gifts?.some((g) => g.gb === gb) ? PLAN_DAYS : 0) : mode === 'free' ? (member(id).trial ? 0 : TRIAL_DAYS) : points(id) >= PLANS[gb] ? PLAN_DAYS : 0;
const full = () => Object.keys(users).filter((n) => !expired(n)).length >= MAX_USERS;
function consume(id, mode, gb) {
  if (id === OWNER) return;
  if (mode === 'gift') member(id).gifts.splice(member(id).gifts.findIndex((g) => g.gb === gb), 1);
  else if (mode === 'free') member(id).trial = true; else member(id).pts = points(id) - PLANS[gb];
  keep();
}
const inviteLink = (id) => `https://t.me/${botName}?start=ref${id}`;

const menu = (chat, id, first = '') => ui(chat, 'NOLOVE PANEL', {
  photo: START_PHOTO,
  text: `Hi ${first} 👋\nPick an option below`,
  table: [['💰 Balance', id === OWNER ? 'Unlimited' : `${points(id)} pts`], ['🖥 Panels', `${panelsOf(id).length} / ${MAX_PANELS}`], ['👑 Plan', id === OWNER ? 'Owner (Free)' : panelsOf(id).map((n) => `${gbOf(n)} GB`).join(' + ') || '1-10 GB'], ['📡 Status', 'Online']],
  rows: [[btn('🖥 Create Panel', 'create', 'success'), btn('My Panels', 'my', 'primary')],
    [btn(`🎁 Free Trial (${TRIAL_DAYS} Days)`, 'free', 'success')],
    ...(id === OWNER ? [[btn('➕ Give Points', 'give', 'success')]] : []),
    [btn('Balance', 'balance', 'primary'), btn('👑 VIP', 'vip', 'primary')],
    [btn('Invite & Earn', 'invite', 'primary'), btn('💳 Buy Points', 'buypts', 'success')],
    [btn('🖥 Buy VPS', 'vps', 'primary'), btn('Buy ADP', 'adp', 'primary')],
    [btn('History', 'history', 'primary'), btn('🆘 Support', 'support', 'primary')],
    [btn('🏆 Leaderboard', 'lb', 'primary'), btn('🎁 Gift a Panel', 'gift', 'success')],
    [btn('📅 Daily Bonus', 'daily', 'success'), btn('📋 Tasks', 'tasks', 'primary')],
    ...(member(id).gifts?.length ? [[btn(`🎁 Claim Gift (${member(id).gifts.length})`, 'claim', 'success')]] : []),
    [btn('More Features', 'more', 'primary')]],
});

const invite = (chat, id, text = '') => ui(chat, '🎁 Invite & Earn', {
  text: `${text}প্রতি refer-এ ${REF_PTS} pts। ${PLANS[1]} pts থেকে সার্ভার (${PLAN_DAYS} দিন)।\n\n${inviteLink(id)}`,
  table: [['Total refer', member(id).refs], ['Balance', `${points(id)} pts`]],
  rows: [[{ text: 'Copy Link', copy_text: { text: inviteLink(id) } }, { text: 'Share', url: 'https://t.me/share/url?url=' + encodeURIComponent(inviteLink(id)) }], back],
});

function card(chat, name, pass) {
  const u = users[name];
  // VIP servers get their own link
  const link = PANEL_URL && gbOf(name) >= VIP_GB ? PANEL_URL.replace(/\/+$/, '') + '/vip' : PANEL_URL;
  const versions = versionsOf(u.type);
  const copy = [{ text: '👤 Copy Username', copy_text: { text: name } }];
  if (pass) copy.unshift({ text: '🔑 Copy Password', copy_text: { text: pass.slice(0, 256) } });
  return ui(chat, '✅ PANEL CREATED', {
    table: [['URL', link || '-'], ['Username', name], ...(pass ? [['Password', pass]] : []), ['Valid till', day(u.exp)],
      ['Storage', `${gbOf(name)} GB`], ['RAM', `${ramOf(name)} MB`], [isPy(name) ? 'Python' : 'Node.js', `${versions.at(-1)} - ${versions[0]}`]],
    text: '⚠️ এখনই password কপি করে রাখুন, কাউকে দেবেন না।',
    rows: [copy, ...(PANEL_URL.startsWith('http') ? [[{ text: '🌐 Visit Panel', url: link }]] : []), back],
  });
}

const nav = [[btn('❌ Cancel', 'menu', 'danger')], back];
const chooseType = (chat, id) => {
  if (panelsOf(id).length >= MAX_PANELS) return myPanel(chat, id);
  return ui(chat, '🖥 CREATE YOUR PANEL', { text: 'Step 1: Choose your type', rows: [[btn('🟢 NodeJS Panel', 'node', 'primary')], [btn('🐍 Python Panel', 'py', 'primary')], ...nav] });
};
const chooseSize = (chat, id, target = '', type = users[target]?.type) => {
  const vipRenew = target && gbOf(target) >= VIP_GB;
  const buttons = Object.entries(PLANS).filter(([gb]) => vipRenew || gb < VIP_GB).map(([gb, pts]) => btn(`${gb} GB Disk + ${gb * RAM_PER_GB / 1024} GB RAM · ${pts} pts`, (type === 'python' ? 'p' : '') + 'gb' + gb + (target && ':' + target), 'primary'));
  const rows = [];
  for (const b of buttons) rows.push([b]);
  return ui(chat, type === 'python' ? '🐍 PYTHON PANEL' : '🟢 NODEJS PANEL', {
    text: `Step 2: Choose size\n${id === OWNER ? 'Free for owner' : `Your balance: ${points(id)} pts`}`,
    rows: [...rows, [btn('❌ Cancel', 'menu', 'danger'), btn('⬅️ Back', target ? 'my' : 'create')]],
  });
};
const refuse = (chat, id, mode, gb) => ui(chat, '❌ Cancelled', {
  text: mode === 'free' ? 'You have already used your Free Trial.' : `Not enough points.\n${gb} GB needs ${PLANS[gb]} pts, you have ${points(id)} pts.`,
  rows: [[btn('Invite & Earn', 'invite', 'primary'), ...(mode === 'free' ? [] : [btn('💳 Buy Points', 'buypts', 'success')])], [btn('❌ Cancel', 'menu', 'danger'), btn('⬅️ Back', 'create')]],
});

async function beginCreate(chat, id, mode = 'paid', gb = PLAN_GB, target = '', type = 'node') {
  const mine = panelsOf(id);
  // Free Trial with no free slot renews an expired panel instead
  if (!target && mode !== 'paid' && mine.length >= MAX_PANELS) target = mine.find(expired) || '';
  if (target && !(mine.includes(target) && expired(target))) return myPanel(chat, id);
  if (!target && mine.length >= MAX_PANELS) return myPanel(chat, id);
  const days = offer(id, mode, gb);
  if (!days) return refuse(chat, id, mode, gb);
  if (full()) return say(chat, 'এখন সার্ভার ভর্তি, পরে চেষ্টা করুন');
  if (target) {
    Object.assign(users[target], { exp: Date.now() + days * 864e5, paid: id === OWNER || mode !== 'paid' ? 0 : PLANS[gb], mode, gb });
    consume(id, mode, gb); save(); note(id, `renewed ${target} ${gb}GB, ${days} days`);
    return card(chat, target);
  }
  steps[id] = { step: 'user', mode, gb, type };
  return ui(chat, 'STEP 3: Username', { text: `${gb} GB · মেয়াদ: ${days} দিন\nUsername পাঠান (৩-১৬টা ইংরেজি অক্ষর বা সংখ্যা, প্রথমটা অক্ষর)`, rows: nav });
}

// panel username and password: only the ends stay visible, stars do not give away the length
const mask = (v, keep) => String(v).slice(0, keep) + '****' + String(v).slice(-keep);
async function announce(id, name, pass, gb, days) {
  const tgName = members[id]?.username;
  const ok = await ui(CHANNEL, '✅ PANEL CREATED SUCCESSFULLY', {
    fresh: true, photo: START_PHOTO,
    table: [['👤 User', tgName ? '@' + tgName : '-'], ['🆔 ID', String(id)], ['🔤 Username', mask(name, 1)], ['🔑 Password', mask(pass, 1)],
      ['📦 Plan', `${gb} GB · ${days} days`], ['🖥 Type', isPy(name) ? 'PYTHON' : 'NODEJS'], ['🕒 Time', new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kolkata' })]],
    rows: botName ? [[{ text: '🖥 Create Your Panel', url: `https://t.me/${botName}` }]] : [],
  });
  if (!ok) await ui(OWNER, '⚠️ Channel post failed', { fresh: true, text: `বটকে চ্যানেলে admin করুন (Post Messages)।\n${CHANNEL_LINK}` });
}

async function finishCreate(chat, id, name, pass, mode = 'paid', gb = PLAN_GB, type = 'node') {
  const days = offer(id, mode, gb);
  if (panelsOf(id).length >= MAX_PANELS || !days || full()) return beginCreate(chat, id, mode, gb, '', type);
  if (Object.hasOwn(users, name)) return say(chat, 'এই username নেওয়া হয়ে গেছে, আবার Create Panel চাপুন');
  const uid = Math.max(20000, ...Object.values(users).map((u) => u.uid)) + 1;
  users[name] = { tg: id, uid, pass: hash(pass), sealed: seal(pass), approved: true, exp: Date.now() + days * 864e5, node: '24', type, py: PY_DEFAULT, paid: id === OWNER || mode !== 'paid' ? 0 : PLANS[gb], mode, gb };
  prepareHome(name); save(); consume(id, mode, gb); note(id, `created ${name} (${gb}GB, ${days} days)`);
  await card(chat, name, pass);
  await announce(id, name, pass, gb, days).catch((e) => console.error('channel:', e.message));
  if (id !== OWNER) await ui(OWNER, 'নতুন প্যানেল', { fresh: true, text: `${name} (ID ${id})\nমুছতে: /remove ${name}` });
}

function myPanel(chat, id) {
  const mine = panelsOf(id);
  const create = [btn('🖥 Create Panel', 'create', 'success')];
  if (!mine.length) return ui(chat, 'My Panels', { text: 'কোনো প্যানেল নেই', rows: [create, back] });
  return ui(chat, `My Panels (${mine.length} / ${MAX_PANELS})`, {
    table: [['Username', 'GB', 'Status', 'Valid till'], ...mine.map((n) => [n, gbOf(n), expired(n) ? 'মেয়াদ শেষ' : procs[n] ? '🟢 চলছে' : '🔴 বন্ধ', day(users[n].exp)])],
    rows: [
      ...mine.map((n) => [{ text: `👤 ${n}`, copy_text: { text: n } }, ...(expired(n) ? [btn('♻️ Renew', 'renew:' + n, 'success')] : []), btn('🗑 Delete', 'del:' + n, 'danger')]),
      ...(mine.length < MAX_PANELS ? [create] : []),
      back,
    ],
  });
}
const askDelete = (chat, id, n) => panelsOf(id).includes(n)
  ? ui(chat, '🗑 Delete', { text: `${n} প্যানেলের সব ফাইল মুছে যাবে। নিশ্চিত?`, rows: [[btn('হ্যাঁ, মুছুন', 'delyes:' + n, 'danger'), btn('না', 'my')]] })
  : myPanel(chat, id);

// ---------- support, tickets, buying points ----------
const WHATSAPP_LINK = 'https://whatsapp.com/channel/0029VbENdWY2ER6a0hoDQo41';
// ---------- join before use ----------
const gate = (chat, note = '') => ui(chat, '🔐 VERIFY TO CONTINUE', {
  photo: START_PHOTO,
  text: `${note}নিচের দুটো channel-এ join করুন, তারপর VERIFY চাপুন 👇`,
  rows: [[{ text: '📢 TELEGRAM CHALLENGE', url: CHANNEL_LINK, style: 'primary' }], [{ text: '💬 WHATSAPP CHALLENGE', url: WHATSAPP_LINK, style: 'success' }], [btn('✅ VERIFY', 'verify', 'danger')]],
});
// only Telegram can be checked; WhatsApp gives bots no way to see who joined
async function joined(id) {
  if (id === OWNER) return true;
  const r = await tg('getChatMember', { chat_id: CHANNEL, user_id: Number(id) });
  if (!r.ok) {
    console.error('join check:', r.description);
    await ui(OWNER, '⚠️ Verify কাজ করছে না', { fresh: true, text: `বটকে চ্যানেলে admin করুন।\n${r.description}` });
    return false;
  }
  return ['creator', 'administrator', 'member'].includes(r.result.status) || !!r.result.is_member;
}
const allowed = (id) => id === OWNER || !!members[id]?.verified;
// the inviter is paid only after the friend has verified
async function payRef(id) {
  const ref = member(id).ref;
  if (!ref || !members[ref]) return;
  delete member(id).ref;
  members[ref].pts = points(ref) + REF_PTS; members[ref].refs++; (members[ref].refLog ||= []).push(Date.now()); members[ref].refLog.splice(0, members[ref].refLog.length - 500); note(ref, `new refer +${REF_PTS} pts`);
  await ui(ref, '🎉 নতুন refer', { fresh: true, text: `আপনার friend যোগ দিয়েছে\n+${REF_PTS} pts\nBalance: ${points(ref)} pts`, rows: [back] });
}
async function verify_(chat, id, first) {
  if (!(await joined(id))) return gate(chat, '❌ আপনি এখনো Telegram channel-এ join করেননি।\n\n');
  member(id).verified = true; keep(); await payRef(id);
  return menu(chat, id, first);
}

const UPI_ID = 'garairajesh880@okaxis';
// rupees -> points
const PACKS = { 10: 100, 20: 200, 30: 400, 40: 600, 50: 800, 60: 1000, 70: 1200, 80: 1400, 90: 1600, 100: 1800 };
const jsonFile = (n) => { const f = path.join(DATA, n); return [fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : {}, (v) => fs.writeFileSync(f, JSON.stringify(v), { mode: 0o600 })]; };
const [orders, saveOrders] = jsonFile('orders.json');
const [tickets, saveTickets] = jsonFile('tickets.json'); // owner's message id -> user who wrote it
const [cache, saveCache] = jsonFile('cache.json');

const helpPage = (chat, title, text, extra = []) => ui(chat, title, { text, rows: [...extra, [btn('⬅️ Back', 'support')]] });
const support = (chat) => ui(chat, '🆘 SUPPORT CENTER', {
  text: 'How can we help you today?\n\n👇 Choose a topic below:',
  rows: [
    [btn('🖥 How to create a panel?', 'h_create', 'primary')],
    [btn('💰 How to get points?', 'h_points', 'primary')],
    [btn('🗑 How to delete a panel?', 'h_delete', 'danger')],
    [btn('🔑 Forgot my password', 'h_pass', 'primary')],
    [btn('💼 What is ADP?', 'h_adp', 'primary')],
    [{ text: '🔔 Message the Owner', url: OWNER_LINK }],
    [btn('🎫 Open a Ticket', 'ticket', 'primary')],
    [btn('❌ Close', 'close', 'danger')],
    [btn('⬅️ Back', 'menu')],
  ],
});

const buyPage = (chat) => {
  const list = Object.entries(PACKS).map(([rs, pts]) => btn(`₹${rs} = ${pts} pts`, 'buy:' + rs, 'success'));
  const rows = [];
  for (let i = 0; i < list.length; i += 2) rows.push(list.slice(i, i + 2));
  return ui(chat, '💳 BUY POINTS', { text: 'Choose a pack 👇', rows: [...rows, back] });
};

// the QR file is uploaded to Telegram once, after that its file_id is reused
async function qrFileId() {
  if (cache.qr) return cache.qr;
  const form = new FormData();
  form.set('chat_id', OWNER); form.set('disable_notification', 'true');
  form.set('photo', new Blob([fs.readFileSync(path.join(__dirname, 'qr.jpg'))], { type: 'image/jpeg' }), 'qr.jpg');
  const r = await (await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: form, signal: AbortSignal.timeout(60000) })).json();
  if (!r.ok) throw new Error(r.description);
  cache.qr = r.result.photo.at(-1).file_id; saveCache(cache);
  await tg('deleteMessage', { chat_id: OWNER, message_id: r.result.message_id }).catch(() => {});
  return cache.qr;
}
async function payPage(chat, rs) {
  if (!Object.hasOwn(PACKS, rs)) return buyPage(chat);
  const title = `💳 Pay ₹${rs} = ${PACKS[rs]} pts`;
  const text = `1. QR স্ক্যান করে ঠিক ₹${rs} পাঠান\n2. তারপর "I have paid" চাপুন\n3. payment screenshot পাঠান\n\nUPI ID: ${UPI_ID}`;
  const rows = [[{ text: '📋 Copy UPI ID', copy_text: { text: UPI_ID } }], [btn('✅ I have paid', 'paid:' + rs, 'success')], [btn('⬅️ Back', 'buypts')]];
  const photo = await qrFileId();
  const r = await tg('sendRichMessage', { chat_id: chat, rich_message: { blocks: [
    { type: 'photo', photo: { type: 'photo', media: photo } }, { type: 'heading', size: 3, text: title },
    { type: 'paragraph', text }, ...rows.map((buttons) => ({ type: 'buttons', align: 'center', buttons })),
  ] } });
  // the QR must arrive even if the rich message is refused
  if (!r.ok) await tg('sendPhoto', { chat_id: chat, photo, caption: `${title}\n\n${text}`, reply_markup: { inline_keyboard: rows } });
}

const who = (from) => `${from.first_name || ''}${from.username ? ' @' + from.username : ''} (ID ${from.id})`;
// the message a user sends after "Open a Ticket" or "I have paid"
async function incoming(m, id, s) {
  const chat = m.chat.id;
  if (s.step === 'proof') {
    if (!m.photo && !m.document) return ui(chat, '📸 Screenshot', { fresh: true, text: 'payment screenshot (ছবি) পাঠান', rows: [[btn('❌ Cancel', 'menu', 'danger')]] });
    const oid = crypto.randomBytes(5).toString('hex');
    const c = await tg('copyMessage', { chat_id: OWNER, from_chat_id: chat, message_id: m.message_id });
    if (!c.ok) return say(chat, 'পাঠানো যায়নি, আবার চেষ্টা করুন');
    delete steps[id];
    orders[oid] = { user: id, rs: s.rs, pts: PACKS[s.rs] }; saveOrders(orders);
    await ui(OWNER, '💰 Payment Request', { fresh: true,
      table: [['User', who(m.from)], ['Amount', `₹${s.rs}`], ['Points', PACKS[s.rs]]],
      text: 'আগে UPI app / bank-এ টাকা এসেছে কিনা দেখুন। Screenshot নকল হতে পারে।',
      rows: [[btn('✅ Approve', 'ok:' + oid, 'success'), btn('❌ Reject', 'no:' + oid, 'danger')]] });
    return ui(chat, '⏳ Waiting', { fresh: true, text: 'Owner payment যাচাই করলে points যোগ হবে।', rows: [back] });
  }
  const head = await tg('sendMessage', { chat_id: OWNER, text: `🎫 New Ticket\n${who(m.from)}\n\nউত্তর দিতে এই মেসেজে reply করুন।` });
  const c = await tg('copyMessage', { chat_id: OWNER, from_chat_id: chat, message_id: m.message_id });
  if (!head.ok || !c.ok) return say(chat, 'পাঠানো যায়নি, আবার চেষ্টা করুন');
  delete steps[id];
  tickets[head.result.message_id] = id; tickets[c.result.message_id] = id; saveTickets(tickets);
  return ui(chat, '✅ Ticket Sent', { fresh: true, text: 'আপনার মেসেজ Owner-এর কাছে পৌঁছেছে।', rows: [back] });
}
async function decide(chat, oid, approve) {
  const o = Object.hasOwn(orders, oid) ? orders[oid] : null;
  if (!o) return say(chat, 'এই request আগেই শেষ করা হয়েছে');
  delete orders[oid]; saveOrders(orders);
  if (approve) { member(o.user).pts = points(o.user) + o.pts; note(o.user, `bought ${o.pts} pts (₹${o.rs})`); }
  await ui(o.user, approve ? '✅ Payment Approved' : '❌ Payment Rejected', { fresh: true,
    text: approve ? `+${o.pts} pts\nBalance: ${points(o.user)} pts` : `₹${o.rs} payment পাওয়া যায়নি। সমস্যা হলে Support থেকে ticket খুলুন।`, rows: [back] });
  return ui(chat, approve ? '✅ Approved' : '❌ Rejected', { text: `ID ${o.user} · ₹${o.rs} · ${o.pts} pts` });
}
function resetPassword(chat, id, name) {
  if (!panelsOf(id).includes(name)) return support(chat);
  const pw = crypto.randomBytes(6).toString('hex');
  users[name].pass = hash(pw); users[name].sealed = seal(pw); save();
  for (const [sid, n] of sessions) if (n === name) sessions.delete(sid);
  return card(chat, name, pw);
}

// ---------- leaderboard, daily bonus, gifts, tasks, transfer ----------
const DAILY_PTS = 50, TASK_PTS = 100, DAY = 864e5;
const [tasks, saveTasks] = jsonFile('tasks.json'); // channel -> { name, url }
const findUser = (who) => {
  const key = String(who || '').replace(/^@/, '').toLowerCase();
  return Object.hasOwn(members, key) ? key : key && Object.keys(members).find((k) => members[k].username === key);
};
const label = (id) => members[id].username ? '@' + members[id].username : members[id].name || 'User ' + mask(id, 2);
const card2 = (chat, title, text, rows = []) => ui(chat, title, { text, rows: [...rows, back] });

function leaderboard(chat, id, tab = 'points') {
  const weekRefs = (u) => (members[u].refLog || []).filter((t) => Date.now() - t < 7 * DAY).length;
  const score = tab === 'all' ? (u) => members[u].refs || 0 : tab === 'week' ? weekRefs : (u) => points(u);
  const unit = tab === 'points' ? 'pts' : 'refer';
  const list = Object.keys(members).filter((u) => u !== OWNER).map((u) => [u, score(u)]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const lines = list.slice(0, 10).map(([u, n], i) => `${['🥇', '🥈', '🥉'][i] || `${i + 1}.`} ${label(u)} — ${n} ${unit}`);
  const rank = list.findIndex(([u]) => u === id);
  const title = { points: 'Top Balances', all: 'Top Referrers (All-time)', week: 'Top Referrers (7 days)' }[tab];
  const mark = (t, text) => btn((t === tab ? '✔️ ' : '') + text, 'lb:' + t, 'primary');
  return card2(chat, `🏆 LEADERBOARD — ${title}`, `${lines.join('\n') || 'এখনো কেউ নেই'}\n\n${rank < 0 ? 'Your rank: —' : `Your rank: #${rank + 1} (${list[rank][1]} ${unit})`}`,
    [[mark('points', '💰 Points'), mark('all', '👥 All-time'), mark('week', '📅 Week')]]);
}

function dailyBonus(chat, id) {
  const wait = (member(id).daily || 0) + DAY - Date.now();
  if (wait > 0) return card2(chat, '⏳ DAILY BONUS', `আবার নিতে পারবেন ${Math.floor(wait / 36e5)} ঘন্টা ${Math.ceil(wait / 6e4) % 60} মিনিট পরে।`);
  member(id).daily = Date.now();
  member(id).pts = points(id) + DAILY_PTS;
  note(id, `daily bonus +${DAILY_PTS} pts`);
  return card2(chat, '🎁 DAILY BONUS CLAIMED!', `✅ +${DAILY_PTS} pts added!\n💰 New Balance: ${points(id)} pts\n\nCome back in 24 hours!`);
}

// ----- gift: the sender pays, the friend creates the panel and alone sees its login
const giftHelp = (chat) => card2(chat, '🎁 Gift a Panel', `লিখুন: /gift @username <package>\nযেমন: /gift @friend 1gb\n\n${Object.entries(PLANS).map(([gb, pts]) => `${gb}gb = ${pts} pts`).join('\n')}\n\nবন্ধুকে আগে বটে /start দিয়ে verify করতে হবে।`);
function giftAsk(chat, id, who, pack) {
  if (!who || !pack) return giftHelp(chat);
  const to = findUser(who), gb = Number(String(pack).toLowerCase().replace(/gb$/, ''));
  if (!Object.hasOwn(PLANS, gb)) return giftHelp(chat);
  if (!to || !allowed(to)) return card2(chat, '❌ Cancelled', 'এই user পাওয়া যায়নি। তাকে আগে বটে /start দিয়ে verify করতে হবে।');
  if (to === id || to === OWNER) return card2(chat, '❌ Cancelled', 'এই user-কে gift পাঠানো যাবে না।');
  return card2(chat, '🎁 Confirm Gift', `${label(to)} কে ${gb} GB panel\nখরচ: ${id === OWNER ? 'Free' : PLANS[gb] + ' pts'}`, [[btn('✅ Send Gift', `giftok:${to}_${gb}`, 'success')]]);
}
async function giftSend(chat, id, target) {
  const [to, gbText] = target.split('_'), gb = Number(gbText);
  if (!Object.hasOwn(members, to) || !Object.hasOwn(PLANS, gb) || to === id || to === OWNER) return giftHelp(chat);
  if (id !== OWNER) {
    if (points(id) < PLANS[gb]) return card2(chat, '❌ Cancelled', `পর্যাপ্ত pts নেই। লাগবে ${PLANS[gb]}, আছে ${points(id)}।`, [[btn('💳 Buy Points', 'buypts', 'success')]]);
    member(id).pts = points(id) - PLANS[gb];
  }
  (member(to).gifts ||= []).push({ gb, from: id });
  note(id, `gifted ${gb}GB to ${label(to)}`); note(to, `got a ${gb}GB gift from ${label(id)}`);
  await ui(to, '🎁 আপনি একটা Gift পেয়েছেন!', { fresh: true, text: `${label(id)} আপনাকে ${gb} GB panel gift করেছেন।`, rows: [[btn('🎁 Claim Gift', 'claim', 'success')]] });
  return card2(chat, '✅ Gift পাঠানো হয়েছে', `${label(to)} · ${gb} GB\nLogin তথ্য শুধু তিনি দেখতে পাবেন।`);
}
const claim = (chat, id) => {
  const g = member(id).gifts?.[0];
  if (!g) return card2(chat, '🎁 Gift', 'কোনো gift নেই');
  return card2(chat, `🎁 ${g.gb} GB Gift`, 'কোন প্যানেল নেবেন?', [[btn('🟢 NodeJS Panel', 'claimnode', 'primary')], [btn('🐍 Python Panel', 'claimpy', 'primary')]]);
};
const claimAs = (chat, id, type) => member(id).gifts?.[0] ? beginCreate(chat, id, 'gift', member(id).gifts[0].gb, '', type) : claim(chat, id);

// ----- tasks: join a channel the owner added, get points once per channel
const taskPage = (chat, id, msg = '') => {
  const list = Object.entries(tasks), done = member(id).tasks || [];
  const rows = list.filter(([c]) => !done.includes(c)).map(([c, t]) => [{ text: `📢 ${t.name}`, url: t.url }, btn(`✅ Verify +${TASK_PTS}`, 'tcheck:' + c, 'success')]);
  return card2(chat, '📋 Tasks', msg + (rows.length ? `Channel-এ join করে Verify চাপুন। প্রতিটায় ${TASK_PTS} pts।` : list.length ? 'সব task শেষ ✅' : 'এখন কোনো task নেই'), rows);
};
async function taskCheck(chat, id, channel) {
  if (!Object.hasOwn(tasks, channel)) return taskPage(chat, id);
  const r = await tg('getChatMember', { chat_id: channel, user_id: Number(id) });
  const inside = r.ok && (['creator', 'administrator', 'member'].includes(r.result.status) || r.result.is_member);
  if (!inside) return taskPage(chat, id, '❌ আপনি এখনো join করেননি।\n\n');
  // checked again after the await, so two quick taps cannot pay twice
  if ((member(id).tasks ||= []).includes(channel)) return taskPage(chat, id);
  member(id).tasks.push(channel);
  member(id).pts = points(id) + TASK_PTS;
  note(id, `task +${TASK_PTS} pts`);
  return taskPage(chat, id, `🎉 +${TASK_PTS} pts পেয়েছেন!\n\n`);
}
// owner: /addtask Name - https://t.me/channel   (a private channel needs its -100 id at the end)
async function addTask(chat, text) {
  const reply = (t) => tg('sendMessage', { chat_id: chat, text: t });
  const m = text.match(/^\/addtask(?:@\w+)?\s+(.+?)\s*[-|–]\s*(https:\/\/t\.me\/[\w+/-]+)(?:\s+(-100\d+))?$/i);
  const channel = m && (m[3] || (/^https:\/\/t\.me\/[A-Za-z]\w{3,}$/.test(m[2]) && '@' + m[2].split('/').pop().toLowerCase()));
  if (!channel) return reply('এভাবে লিখুন:\n/addtask Join Channel - https://t.me/yourchannel\n\nPrivate channel হলে শেষে id দিন:\n/addtask VIP - https://t.me/+abcd -1001234567890\n\nWhatsApp join যাচাই করা যায় না, তাই শুধু Telegram।');
  const r = await tg('getChatAdministrators', { chat_id: channel });
  if (!r.ok) return reply('আগে বটকে ওই channel-এ admin করুন।\n' + r.description);
  tasks[channel] = { name: m[1].slice(0, 40), url: m[2] }; saveTasks(tasks);
  return reply('✅ Task যোগ হয়েছে');
}
const taskAdmin = (chat) => ui(chat, '🗑 Delete Task', { fresh: true, text: Object.keys(tasks).length ? 'যেটা মুছবেন সেটায় চাপুন' : 'কোনো task নেই',
  rows: [...Object.entries(tasks).map(([c, t]) => [btn(`🗑 ${t.name}`, 'tdel:' + c, 'danger')]), back] });

// the most one user can send, or receive, in a day; this stops farming with extra accounts
const TRANSFER_LIMIT = 500;
const today = () => day(Date.now() + 198e5); // the date in India
const moved = (id, way) => member(id)[way]?.d === today() ? member(id)[way].n : 0;
async function transfer(chat, id, who, amount) {
  const n = Number(amount), to = findUser(who);
  const fail = (t) => card2(chat, '❌ Cancelled', t);
  if (!who || !Number.isInteger(n) || n < 1 || n > MAX_GIVE) return fail('এভাবে লিখুন: /transfer @username 50');
  if (!to) return fail('এই user পাওয়া যায়নি। তাকে আগে বটে /start দিতে হবে।');
  if (to === id) return fail('নিজেকে পাঠানো যায় না');
  if (id !== OWNER) {
    if (points(id) < n) return fail(`আপনার আছে ${points(id)} pts`);
    const canSend = TRANSFER_LIMIT - moved(id, 'sent'), canGet = TRANSFER_LIMIT - moved(to, 'got');
    if (n > canSend) return fail(`দিনে সর্বোচ্চ ${TRANSFER_LIMIT} pts পাঠানো যায়। আজ আর পাঠাতে পারবেন ${canSend} pts।`);
    if (n > canGet) return fail(`${label(to)} আজ আর ${canGet} pts নিতে পারবেন।`);
    member(id).sent = { d: today(), n: moved(id, 'sent') + n };
    member(to).got = { d: today(), n: moved(to, 'got') + n };
    member(id).pts = points(id) - n;
  }
  member(to).pts = points(to) + n;
  note(id, `sent ${n} pts to ${label(to)}`); note(to, `got ${n} pts from ${label(id)}`);
  await ui(to, '💸 Points পেয়েছেন', { fresh: true, text: `${label(id)} পাঠিয়েছেন +${n} pts\nBalance: ${points(to)} pts`, rows: [back] });
  return card2(chat, '✅ Transfer Done', `${label(to)} +${n} pts\nআপনার balance: ${id === OWNER ? 'Unlimited' : points(id) + ' pts'}`);
}

const pages = {
  lb: leaderboard, daily: dailyBonus, gift: giftHelp, claim, tasks: taskPage,
  claimnode: (chat, id) => claimAs(chat, id, 'node'),
  claimpy: (chat, id) => claimAs(chat, id, 'python'),
  buypts: buyPage,
  h_create: (chat) => helpPage(chat, '🖥 Create a panel', '1. Create Panel চাপুন\n2. NodeJS অথবা Python বেছে নিন\n3. সাইজ বেছে নিন\n4. username আর password দিন', [[btn('🖥 Create Panel', 'create', 'success')]]),
  h_points: (chat) => helpPage(chat, '💰 Get points', `১. Invite & Earn: প্রতি refer ${REF_PTS} pts\n২. Buy Points: ₹10 থেকে ₹100`, [[btn('Invite & Earn', 'invite', 'primary'), btn('💳 Buy Points', 'buypts', 'success')]]),
  h_delete: (chat) => helpPage(chat, '🗑 Delete a panel', 'My Panels খুলে প্যানেলের পাশে Delete চাপুন। সব ফাইল মুছে যাবে।', [[btn('My Panels', 'my', 'primary')]]),
  h_pass: (chat, id) => helpPage(chat, '🔑 Forgot password', panelsOf(id).length ? 'নতুন password পেতে প্যানেল বেছে নিন 👇' : 'আপনার কোনো প্যানেল নেই।', panelsOf(id).map((n) => [btn(`Reset ${n}`, 'reset:' + n, 'danger')])),
  h_adp: (chat) => helpPage(chat, '💼 What is ADP?', 'ADP সম্পর্কে জানতে Owner-কে মেসেজ দিন।', [[{ text: '💬 Contact Owner', url: OWNER_LINK }]]),
  ticket: (chat, id) => { steps[id] = { step: 'ticket' }; return ui(chat, '🎫 Open a Ticket', { text: 'আপনার সমস্যা লিখে পাঠান (লেখা, ছবি, ভিডিও সব চলবে)', rows: [[btn('❌ Cancel', 'support', 'danger')]] }); },
  close: async (chat) => { await tg('deleteMessage', { chat_id: chat, message_id: screen[chat] }); delete screen[chat]; },
  balance: (chat, id) => ui(chat, 'Balance', { table: [['Balance', `${points(id)} pts`], ['Total refer', member(id).refs], ['প্রতি refer', `${REF_PTS} pts`], ['Server দাম', `${PLANS[1]}-${PLANS[10]} pts`], ['Free Time', member(id).trial ? 'ব্যবহার হয়েছে' : 'বাকি আছে']], text: `Points পাঠাতে লিখুন:\n/transfer @username 50\n\nদিনে সর্বোচ্চ ${TRANSFER_LIMIT} pts পাঠানো বা পাওয়া যায়।`, rows: [[btn('Invite & Earn', 'invite', 'primary')], back] }),
  vip: vipPage,
  vps: (chat) => contact(chat, '🖥 Buy VPS', 'VPS কিনতে মালিকের সাথে কথা বলুন।'),
  adp: (chat) => contact(chat, 'Buy ADP', 'ADP কিনতে মালিকের সাথে কথা বলুন।'),
  support,
  history: (chat, id) => ui(chat, 'History', { text: member(id).history.join('\n') || 'কিছু নেই', rows: [back] }),
  more: (chat) => ui(chat, 'More Features', { rows: [[btn('🖥 My Panel', 'my', 'primary'), btn('❓ Help', 'help', 'primary')], back] }),
  help: (chat) => say(chat, `১. Create Panel → NodeJS / Python → 1-10 GB (সর্বোচ্চ ${MAX_PANELS}টা প্যানেল)\n২. username ও password দিন\n৩. Visit Panel থেকে লগইন করুন\n\nFree Time: ${TRIAL_DAYS} দিন, একবার। তারপর ${PLANS[1]}-${PLANS[10]} pts = ${PLAN_DAYS} দিন।`),
  invite, my: myPanel, create: chooseType, node: chooseSize, py: (chat, id) => chooseSize(chat, id, '', 'python'),
  free: (chat) => ui(chat, '🎁 FREE TRIAL', { text: 'কোন প্যানেল নেবেন?', rows: [[btn('🟢 NodeJS Panel', 'freenode', 'primary')], [btn('🐍 Python Panel', 'freepy', 'primary')], back] }),
  freenode: (chat, id) => beginCreate(chat, id, 'free'),
  freepy: (chat, id) => beginCreate(chat, id, 'free', PLAN_GB, '', 'python'),
  give: (chat, id) => { if (id !== OWNER) return; steps[id] = { step: 'give' }; return ui(chat, '➕ Give Points', { text: `লিখুন: @username 200\nএকবারে সর্বোচ্চ ${MAX_GIVE} pts`, rows: nav }); },
};
function vipPage(chat, id) {
  const sizes = Object.entries(PLANS).filter(([gb]) => gb >= VIP_GB);
  const rows = sizes.flatMap(([gb, pts]) => [[btn(`🟢 NodeJS ${gb} GB · ${pts} pts`, 'gb' + gb, 'primary')], [btn(`🐍 Python ${gb} GB · ${pts} pts`, 'pgb' + gb, 'success')]]);
  if (PANEL_URL.startsWith('http')) rows.push([{ text: '🌐 Open VIP Page', url: PANEL_URL.replace(/\/+$/, '') + '/vip' }]);
  return ui(chat, '👑 VIP SERVER', {
    text: `${PLAN_DAYS} দিনের বড় সার্ভার\n${id === OWNER ? 'Owner: Free' : `আপনার balance: ${points(id)} pts`}`,
    rows: [...rows, back],
  });
}
function contact(chat, title, text) {
  return ui(chat, title, { text, rows: [[{ text: '💬 Contact Owner', url: OWNER_LINK }], back] });
}

async function givePoints(chat, who, amount) {
  const key = String(who || '').replace(/^@/, '').toLowerCase(), n = Number(amount);
  const to = members[key] ? key : Object.keys(members).find((k) => members[k].username === key);
  const fail = (text) => ui(chat, '❌ Cancelled', { text, rows: [back] });
  if (!Number.isInteger(n) || n < 1 || n > MAX_GIVE) return fail(`১ থেকে ${MAX_GIVE} pts দিন`);
  if (!to) return fail('এই username পাওয়া যায়নি। তাকে আগে বটে /start দিতে হবে।');
  member(to).pts = points(to) + n; note(to, `owner gave ${n} pts`);
  await ui(to, '🎁 Points পেয়েছেন', { fresh: true, text: `+${n} pts\nBalance: ${points(to)} pts`, rows: [back] });
  return ui(chat, '✅ পাঠানো হয়েছে', { text: `${who} +${n} pts\nতার balance: ${points(to)} pts`, rows: [back] });
}
function status(chat) {
  const names = Object.keys(users);
  const table = [['Panel', 'Telegram', 'GB', 'PTS'], ...names.map((n) => {
    const u = users[n], tgName = members[u.tg]?.username;
    const cost = u.tg === OWNER ? 'Owner' : u.mode === 'free' ? 'Free' : u.mode === 'gift' ? 'Gift' : u.paid ?? '-';
    return [`${procs[n] ? '🟢' : expired(n) ? '⌛' : '🔴'} ${n}`, tgName ? '@' + tgName : u.tg, gbOf(n), cost];
  })];
  return ui(chat, '📊 Status', { fresh: true, table: names.length ? table : [],
    text: `মোট প্যানেল: ${names.length} | মোট GB: ${names.reduce((a, n) => a + gbOf(n), 0)} | খরচ PTS: ${names.reduce((a, n) => a + (users[n].paid || 0), 0)} | বট ইউজার: ${Object.keys(members).length}` });
}
async function ping(chat) {
  const t = Date.now();
  await tg('getMe', {});
  const s = Math.floor(process.uptime());
  const caption = `🏓 Pong!\nSpeed: ${Date.now() - t} ms\nUptime: ${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m ${s % 60}s`;
  const r = await tg('sendPhoto', { chat_id: chat, photo: START_PHOTO, caption });
  if (!r.ok) await tg('sendMessage', { chat_id: chat, text: caption });
}

// /sms: reply to any message, put /sms in a photo/video caption, or write /sms <text>
let broadcasting = false;
async function broadcast(m) {
  const chat = m.chat.id, raw = m.text ?? m.caption ?? '';
  const skip = raw.match(/^\/sms(@\w+)?\s*/i)[0].length, rest = raw.slice(skip);
  const entities = (m.entities || m.caption_entities || []).filter((e) => e.offset >= skip).map((e) => ({ ...e, offset: e.offset - skip }));
  const reply = (text) => tg('sendMessage', { chat_id: chat, text });
  let method, data;
  if (m.reply_to_message) [method, data] = ['copyMessage', { from_chat_id: chat, message_id: m.reply_to_message.message_id }];
  else if (!m.text) [method, data] = ['copyMessage', { from_chat_id: chat, message_id: m.message_id, caption: rest, caption_entities: entities }];
  else if (rest) [method, data] = ['sendMessage', { text: rest, entities }];
  else return reply('যে মেসেজ পাঠাতে চান সেটায় reply করে /sms লিখুন, অথবা: /sms আপনার লেখা');
  return sendAll(chat, method, data);
}
async function sendAll(chat, method, data) {
  const reply = (text) => tg('sendMessage', { chat_id: chat, text });
  if (broadcasting) return reply('আগের পাঠানো এখনো চলছে, শেষ হলে আবার দিন');
  const list = Object.keys(members).filter((k) => k !== OWNER);
  broadcasting = true;
  await reply(`📤 ${list.length} জনকে পাঠানো হচ্ছে...`);
  // not awaited, so the bot keeps answering others while this runs
  (async () => {
    let sent = 0, failed = 0;
    for (const to of list) {
      let r;
      for (let i = 0; i < 3; i++) {
        r = await tg(method, { chat_id: to, ...data }).catch((e) => ({ ok: false, description: e.message }));
        if (r.ok || !r.parameters?.retry_after) break;
        await new Promise((s) => setTimeout(s, r.parameters.retry_after * 1000));
      }
      r.ok ? sent++ : failed++;
      await new Promise((s) => setTimeout(s, 50));
    }
    await reply(`✅ পাঠানো শেষ\nপৌঁছেছে: ${sent}\nব্যর্থ (বট block করা ইত্যাদি): ${failed}`);
  })().catch((e) => console.error('send:', e.message)).finally(() => { broadcasting = false; });
}

// /pts <amount>: the same points for everyone who has started the bot
async function giveAll(chat, amount) {
  const n = Number(amount);
  const reply = (text) => tg('sendMessage', { chat_id: chat, text });
  if (!Number.isInteger(n) || n < 1 || n > MAX_GIVE) return reply(`এভাবে লিখুন: /pts 1000 (১ থেকে ${MAX_GIVE})`);
  if (broadcasting) return reply('আগের পাঠানো এখনো চলছে, শেষ হলে আবার দিন');
  for (const id of Object.keys(members)) {
    if (id === OWNER) continue;
    members[id].pts = points(id) + n;
    (members[id].history ||= []).push(`${day(Date.now())} gift +${n} pts`);
    members[id].history.splice(0, members[id].history.length - 10);
  }
  keep();
  return sendAll(chat, 'sendRichMessage', { rich_message: { blocks: [
    { type: 'heading', size: 3, text: '🎁 Points পেয়েছেন' },
    { type: 'paragraph', text: `+${n} pts আপনার balance-এ যোগ হয়েছে।\n/start দিয়ে দেখুন।` },
  ] } });
}

async function onMessage(m) {
  if (m.chat.type !== 'private') return;
  if (String(m.from.id) === OWNER && ADD.test(m.text ?? m.caption ?? '')) return addButton(m);
  if (/^\/sms(@\w+)?(\s|$)/i.test(m.text ?? m.caption ?? '')) {
    if (String(m.from.id) === OWNER) return broadcast(m);
    return tg('sendMessage', { chat_id: m.chat.id, text: 'এটা শুধু মালিক ব্যবহার করতে পারবে।' });
  }
  const from = String(m.from.id), step = steps[from], command = m.text?.startsWith('/');
  const replied = m.reply_to_message?.message_id;
  if (from === OWNER && !command && Object.hasOwn(tickets, replied)) {
    const c = await tg('copyMessage', { chat_id: tickets[replied], from_chat_id: m.chat.id, message_id: m.message_id });
    return tg('sendMessage', { chat_id: m.chat.id, text: c.ok ? '✅ উত্তর পাঠানো হয়েছে' : 'পাঠানো যায়নি: ' + c.description });
  }
  if (!command && (step?.step === 'ticket' || step?.step === 'proof')) return incoming(m, from, step);
  if (!m.text) return;
  const id = String(m.from.id), chat = m.chat.id, text = m.text.trim();
  const [cmd, a, b] = text.split(/\s+/);
  const isNew = !members[id] && !panelsOf(id).length;
  member(id).username = String(m.from.username || '').toLowerCase(); member(id).name = String(m.from.first_name || '').slice(0, 30); points(id); keep();
  if (/^\/ping(@\w+)?$/i.test(cmd)) return ping(chat);
  if (cmd === '/start') {
    delete steps[id];
    delete screen[chat];
    const ref = a?.match(/^ref(\d+)$/)?.[1];
    if (isNew && ref && ref !== id && members[ref]) { member(id).ref = ref; keep(); }
    if (!allowed(id) || !(await joined(id))) { member(id).verified = false; keep(); return gate(chat); }
    return menu(chat, id, m.from.first_name);
  }
  if (!allowed(id)) return gate(chat);
  const word = cmd?.toLowerCase().split('@')[0];
  if (word === '/leaderboard') return leaderboard(chat, id);
  if (word === '/daily') return dailyBonus(chat, id);
  if (word === '/tasks') return taskPage(chat, id);
  if (word === '/gift') return giftAsk(chat, id, a, b);
  if (word === '/transfer') return transfer(chat, id, a, b);
  if (id === OWNER && word === '/addtask') return addTask(chat, text);
  if (id === OWNER && word === '/deltask') return taskAdmin(chat);
  if (cmd === '/create' && a) {
    await tg('deleteMessage', { chat_id: chat, message_id: m.message_id }).catch(() => {});
    const name = a.toLowerCase();
    if (!/^[a-z][a-z0-9]{2,15}$/.test(name) || !b || b.length < 8) return say(chat, 'username ৩-১৬ অক্ষর, password কমপক্ষে ৮');
    return finishCreate(chat, id, name, b);
  }
  if (id === OWNER) {
    if (cmd === '/give') return givePoints(chat, a, b);
    if (cmd === '/pts') return giveAll(chat, a);
    if (/^\/allpanels?(@\w+)?$/i.test(cmd)) return allPanels(chat);
    if (/^\/alldelete?$/i.test(cmd)) {
      delete steps[id];
      const n = Object.keys(users).length;
      if (!n) return say(chat, 'কোনো প্যানেল নেই');
      return ui(chat, '⚠️ DELETE ALL PANELS', { fresh: true, text: `${n}টা প্যানেল আর তার সব ফাইল চিরতরে মুছে যাবে। ফেরত আনা যাবে না। নিশ্চিত?`,
        rows: [[btn(`🗑 হ্যাঁ, সব মুছুন (${n})`, 'wipe', 'danger')], [btn('❌ Cancel', 'menu')]] });
    }
    if (cmd === '/approve' && Object.hasOwn(users, a)) { users[a].approved = true; save(); return say(chat, 'হয়েছে'); }
    if (cmd === '/remove' && Object.hasOwn(users, a)) return say(chat, remove(a));
    if (cmd === '/users') return say(chat, Object.entries(users).map(([n, u]) => `${n} ${day(u.exp)} ${procs[n] ? '🟢' : ''}`).join('\n') || 'কেউ নেই');
  }
  const s = steps[id];
  const drop = () => tg('deleteMessage', { chat_id: chat, message_id: m.message_id }).catch(() => {});
  if (s && !text.startsWith('/')) {
    await drop();
    if (s.step === 'give') { delete steps[id]; return givePoints(chat, a ? cmd : '', a); }
    if (s.step === 'user') {
      const name = text.toLowerCase();
      if (!/^[a-z][a-z0-9]{2,15}$/.test(name) || Object.hasOwn(users, name)) return ui(chat, 'STEP 3: Username', { text: 'এই username চলবে না, আরেকটা পাঠান', rows: nav });
      steps[id] = { step: 'pass', name, mode: s.mode, gb: s.gb, type: s.type };
      return ui(chat, 'STEP 4: Password', { text: 'Password পাঠান (কমপক্ষে ৮ অক্ষর, space ছাড়া)\n\nℹ️ Owner এই password দেখতে পারেন, তাই অন্য কোথাও ব্যবহার করা password দেবেন না।', rows: [[btn('🎲 Random', 'random', 'primary'), btn('❌ Cancel', 'menu', 'danger')], back] });
    }
    if (text.length < 8 || /\s/.test(text)) return ui(chat, 'STEP 4: Password', { text: 'কমপক্ষে ৮ অক্ষর, space ছাড়া আবার পাঠান', rows: nav });
    delete steps[id];
    return finishCreate(chat, id, s.name, text, s.mode, s.gb, s.type);
  }
  if (cmd?.toLowerCase() === '/status') return id === OWNER ? status(chat) : ui(chat, '❌ Cancelled', { fresh: true, text: 'এটা শুধু মালিক ব্যবহার করতে পারবে।' });
  if (cmd === '/delete') return myPanel(chat, id);
  if (cmd === '/create') return chooseType(chat, id);
  return menu(chat, id, m.from.first_name);
}

async function onCallback(q) {
  await tg('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
  const id = String(q.from.id), chat = q.message?.chat.id ?? q.from.id;
  if (q.message && q.message.chat.type !== 'private') return;
  if (q.message) screen[chat] = q.message.message_id;
  if (q.data === 'verify') { delete steps[id]; return verify_(chat, id, q.from.first_name); }
  if (!allowed(id)) return gate(chat);
  if (q.data === 'random') {
    const s = steps[id];
    if (s?.step !== 'pass') return;
    delete steps[id];
    return finishCreate(chat, id, s.name, crypto.randomBytes(6).toString('hex'), s.mode, s.gb, s.type);
  }
  delete steps[id];
  // button data with a panel name: "renew:name", "del:name", "delyes:name", "gb5", "gb5:name"
  const [action, target = ''] = String(q.data).split(':');
  const [, p, size] = action.match(/^(p?)gb(\d+)$/) || [];
  if (size && PLANS[size]) return beginCreate(chat, id, 'paid', Number(size), target, p ? 'python' : 'node');
  const owned = panelsOf(id).includes(target);
  if (action === 'buy') return payPage(chat, target);
  if (action === 'paid' && Object.hasOwn(PACKS, target)) {
    if (Object.values(orders).some((o) => o.user === id)) return say(chat, 'আপনার আগের payment এখনো যাচাই হচ্ছে');
    steps[id] = { step: 'proof', rs: target };
    return ui(chat, '📸 Screenshot', { fresh: true, text: `₹${target} payment-এর screenshot পাঠান`, rows: [[btn('❌ Cancel', 'menu', 'danger')]] });
  }
  if ((action === 'ok' || action === 'no') && id === OWNER) return decide(chat, target, action === 'ok');
  if (action === 'reset') return resetPassword(chat, id, target);
  if (action === 'lb') return leaderboard(chat, id, ['all', 'week'].includes(target) ? target : 'points');
  if (action === 'giftok') return giftSend(chat, id, target);
  if (action === 'tcheck') return taskCheck(chat, id, target);
  if (action === 'tdel' && id === OWNER) { delete tasks[target]; saveTasks(tasks); return taskAdmin(chat); }
  if (action === 'abtn' && id === OWNER) return sendDraft(chat, target);
  if (action === 'wipe' && id === OWNER) {
    const all = Object.keys(users);
    for (const name of all) { const tgId = users[name].tg; remove(name); note(tgId, `owner deleted ${name}`); }
    return say(chat, `✅ ${all.length}টা প্যানেল মুছে ফেলা হয়েছে`);
  }
  if (action === 'renew' && owned) return chooseSize(chat, id, target);
  if (action === 'del') return askDelete(chat, id, target);
  if (action === 'delyes' && owned) { remove(target); note(id, `deleted ${target}`); return myPanel(chat, id); }
  if (Object.hasOwn(pages, q.data)) return pages[q.data](chat, id);
  return menu(chat, id, q.from.first_name);
}
function remove(name) {
  stop(name);
  fs.rmSync(home(name), { recursive: true, force: true });
  delete users[name]; delete logs[name]; save();
  for (const [sid, n] of sessions) if (n === name) sessions.delete(sid);
  return 'মুছে ফেলা হয়েছে';
}

function resume() {
  for (const [name, u] of Object.entries(users)) {
    stop(name); // nothing left over from before the restart may keep running
    if (!u.run || expired(name)) continue;
    const go = () => { if (users[name]?.run && !procs[name]) launch(name, users[name].run); };
    // after a redeploy the chosen version has to be downloaded again first
    const ready = have(u.type, verOf(name)) ? Promise.resolve() : install(u.type, verOf(name));
    ready.then(go).catch((e) => console.error('resume', name, e.message));
  }
}
resume();

// the "/" command list: everyone gets the short one, only the owner's chat gets the owner commands
async function setCommands() {
  const list = (o) => Object.entries(o).map(([command, description]) => ({ command, description }));
  const all = { start: 'Main menu', create: 'Create a panel', delete: 'My panels / delete', ping: 'Check bot speed',
    daily: 'Daily bonus', tasks: 'Tasks', leaderboard: 'Top balances', gift: 'Gift a panel: @user 1gb', transfer: 'Send points: @user 50' };
  const owner = { ...all, allpanel: 'All panels with passwords', status: 'Panel status', users: 'Panel list', give: 'Give points: @user 100', pts: 'Points to everyone: 1000',
    sms: 'Send a message to everyone', addbutton: 'Add buttons to a message', remove: 'Remove a panel: name', alldelet: 'Delete ALL panels', addtask: 'Add a join task', deltask: 'Delete a task' };
  for (const data of [{ commands: list(all) }, { commands: list(owner), scope: { type: 'chat', chat_id: Number(OWNER) } }]) {
    const r = await tg('setMyCommands', data);
    if (!r.ok) console.error('commands:', r.description);
  }
}

// /allpanel: owner only, 15 panels per message
async function allPanels(chat) {
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const names = Object.keys(users);
  if (!names.length) return tg('sendMessage', { chat_id: chat, text: 'কোনো প্যানেল নেই' });
  for (let i = 0; i < names.length; i += 15) {
    const text = names.slice(i, i + 15).map((n, k) => {
      const u = users[n], tgName = members[u.tg]?.username, pw = u.sealed && unseal(u.sealed);
      return `${i + k + 1}. 👤 <code>${esc(n)}</code>\n🔑 ${pw ? `<code>${esc(pw)}</code>` : 'জানা নেই (পুরনো প্যানেল)'}\n🆔 ${u.tg}${tgName ? ' @' + esc(tgName) : ''} · ${gbOf(n)} GB · ${day(u.exp)}`;
    }).join('\n\n');
    await tg('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', protect_content: true });
  }
}

// /addbutton: lines like "Name - https://link" become buttons under a message
let draft = null;
const ADD = /(^|\n)\/add(button|baton)(@\w+)?[ \t]*/i;
async function addButton(m) {
  const chat = m.chat.id, say_ = (text) => tg('sendMessage', { chat_id: chat, text });
  const buttons = [], words = [];
  for (const line of (m.text ?? m.caption ?? '').replace(ADD, '$1').split('\n')) {
    const b = line.trim().match(/^(.+?)\s*[-|–]\s*((?:https?:\/\/|t\.me\/)\S+)$/i);
    if (b) buttons.push({ text: b[1], url: b[2].startsWith('t.me') ? 'https://' + b[2] : b[2] });
    else words.push(line);
  }
  const src = m.reply_to_message || (m.text ? null : m);
  const own = words.join('\n').trim();
  if (!buttons.length || (!src && !own)) return say_('কোনো মেসেজে reply করে লিখুন:\n\n/addbutton\nJoin Channel - https://t.me/yourchannel\nWhatsApp - https://whatsapp.com/channel/xxxx\n\nঅথবা ছবি/ভিডিওর caption-এ একইভাবে দিন।');
  const body = src === m ? own : (src ? src.text ?? src.caption ?? '' : own);
  const formatted = src && src !== m && (src.entities || src.caption_entities);
  const media = src?.photo ? { type: 'photo', photo: { type: 'photo', media: src.photo.at(-1).file_id } }
    : src?.video ? { type: 'video', video: { type: 'video', media: src.video.file_id } } : null;
  // stickers, files and formatted text are copied as they are, with ordinary buttons under them
  const plain = src
    ? { method: 'copyMessage', data: { from_chat_id: chat, message_id: src.message_id, ...(src === m && { caption: own }), reply_markup: { inline_keyboard: buttons.map((b) => [b]) } } }
    : { method: 'sendMessage', data: { text: own, reply_markup: { inline_keyboard: buttons.map((b) => [b]) } } };
  const rich = !formatted && (media || !src || src.text) ? { method: 'sendRichMessage', data: { rich_message: { blocks: [
    ...(media ? [media] : []), ...(body ? [{ type: 'paragraph', text: body }] : []), ...buttons.map((b) => ({ type: 'buttons', align: 'center', buttons: [b] })),
  ] } } } : null;
  draft = rich || plain;
  let r = await tg(draft.method, { chat_id: chat, ...draft.data });
  if (!r.ok && rich) { draft = plain; r = await tg(draft.method, { chat_id: chat, ...draft.data }); }
  if (!r.ok) { draft = null; return say_('হলো না: ' + r.description); }
  return tg('sendMessage', { chat_id: chat, text: '👆 Preview। কোথায় পাঠাবেন?', reply_markup: { inline_keyboard: [
    [{ text: '📤 সব ইউজারকে', callback_data: 'abtn:all' }], [{ text: '📢 Channel-এ', callback_data: 'abtn:ch' }], [{ text: '❌ Cancel', callback_data: 'abtn:no' }]] } });
}
async function sendDraft(chat, where) {
  const d = draft, reply = (text) => tg('sendMessage', { chat_id: chat, text });
  if (where === 'no') { draft = null; return reply('বাতিল করা হয়েছে'); }
  if (!d) return reply('আবার /addbutton দিন');
  if (where === 'all') { draft = null; return sendAll(chat, d.method, d.data); }
  const r = await tg(d.method, { chat_id: CHANNEL, ...d.data });
  if (r.ok) draft = null;
  return reply(r.ok ? '✅ Channel-এ পাঠানো হয়েছে' : 'পাঠানো যায়নি: ' + r.description);
}

(async () => {
  if (!TOKEN) return console.log('BOT_TOKEN নেই, শুধু ওয়েব চলছে');
  let offset = 0;
  await setCommands().catch((e) => console.error('commands:', e.message));
  for (;;) {
    try {
      botName ||= (await tg('getMe', {})).result?.username || '';
      const r = await tg('getUpdates', { offset, timeout: 30 });
      if (!r.ok) throw new Error(r.description);
      for (const up of r.result) {
        offset = up.update_id + 1;
        if (up.message) await onMessage(up.message).catch((e) => console.error(e.message));
        if (up.callback_query) await onCallback(up.callback_query).catch((e) => console.error(e.message));
      }
    } catch (e) { console.error('Telegram:', e.message); await new Promise((s) => setTimeout(s, 5000)); }
  }
})();
