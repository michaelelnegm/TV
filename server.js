#!/usr/bin/env node
// ريموت الشاشة على الموبايل — سيرفر صغير من غير أي مكتبات خارجية.
// بيشتغل على نفس الواي فاي بتاع الشاشة وبيقدّم صفحة ريموت + واجهة أوامر.
// الأمان: السيرفر ده للشبكة البيتية بس. متعملوش Port Forwarding في الراوتر
// ومتستضيفوش على النت أبدًا — أي حد على نفس الواي فاي يقدر يتحكم في الشاشة.
// بروتوكولات التحكم متاخدة من سكيل tv-connect (LG webOS / Samsung Tizen / Roku ECP).
// الاستخدام: node server.js   (البورت 8080، أو PORT=8081 node server.js)
process.emitWarning = () => {};
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // الشاشة بتقدّم شهادة موقعة ذاتيًا
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const dgram = require('dgram');
const net = require('net');

const PORT = +(process.env.PORT || 8080);
const BASE = process.env.TV_REMOTE_DIR || __dirname; // مكان ملفات الحالة (tv.json ومفاتيح الاقتران)
const STORE = path.join(BASE, '.tv-remote');
const TVFILE = path.join(BASE, 'tv.json');
const PUBLIC = path.join(__dirname, 'public');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => new Date().toLocaleTimeString('ar-EG', { hour12: false });
function log(method, url, status) { console.log(`[${now()}] ${method} ${url} -> ${status}`); }

// الشاشة اللي اخترتها
function loadTv() {
  try { return JSON.parse(fs.readFileSync(TVFILE, 'utf8')); } catch { return null; }
}
function saveTv(tv) {
  fs.mkdirSync(BASE, { recursive: true });
  fs.writeFileSync(TVFILE, JSON.stringify(tv, null, 1));
}
function readKey(kind, ip) {
  try { return JSON.parse(fs.readFileSync(path.join(STORE, `${kind}-${ip}.json`), 'utf8')).key; } catch { return null; }
}
function saveKey(kind, ip, key) {
  fs.mkdirSync(STORE, { recursive: true });
  fs.writeFileSync(path.join(STORE, `${kind}-${ip}.json`), JSON.stringify({ key }));
}
function hasKey(kind, ip) { return !!readKey(kind, ip); }

// حالة اقتران جارية في الخلفية (لما الشاشة تطلّع رسالة قبول على الشاشة)
const pairing = { active: false, done: false, error: null, startedAt: 0 };


function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 65536) req.destroy(); });
    req.on('end', () => {
      if (!s) return resolve({});
      try { resolve(JSON.parse(s)); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}
const isIp = s => typeof s === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && s.split('.').every(n => +n <= 255);
function needTv() {
  const tv = loadTv();
  if (!tv || !tv.ip) throw new Error('لسه مخترتش شاشة — دوس "ابحث عن الشاشة" الأول واختار شاشتك');
  return tv;
}
function wsOpen(url, ms = 6000) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(url); } catch (e) { reject(new Error('تعذّر الاتصال')); return; }
    const t = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('الشاشة مش بترد — اتأكد إنها شغالة وعلى نفس الواي فاي')); }, ms);
    ws.onopen = () => { clearTimeout(t); resolve(ws); };
    ws.onerror = () => { clearTimeout(t); reject(new Error('الشاشة مش بترد — اتأكد إنها شغالة وعلى نفس الواي فاي')); };
  });
}
async function fetchText(url, ms = 4000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal });
    if (!r.ok) return null;
    return await r.text();
  } catch { return null; } finally { clearTimeout(t); }
}
async function fetchJson(url, ms = 4000) {
  const t = await fetchText(url, ms);
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}
const tag = (xml, n) => { const m = xml && xml.match(new RegExp(`<${n}>([^<]*)</${n}>`, 'i')); return m ? m[1].trim() : undefined; };

// البحث عن الشاشات في الشبكة
const PORTS = {
  3000: 'lg-webos', 3001: 'lg-webos',
  8001: 'samsung-tizen', 8002: 'samsung-tizen',
  8060: 'roku-ecp',
  6466: 'androidtv-remote', 6467: 'androidtv-remote',
  5555: 'adb',
  8008: 'cast', 8009: 'cast',
  1925: 'philips-jointspace', 1926: 'philips-jointspace',
  7345: 'vizio-smartcast', 9000: 'vizio-smartcast',
  55000: 'panasonic-viera',
  36669: 'hisense-vidaa',
  10002: 'sharp-aquos',
};

function localSubnets() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || [])
      if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
        out.push({ ip: i.address, base: i.address.split('.').slice(0, 3).join('.') });
  return out;
}

function ssdp(bindIp, ms = 4000) {
  return new Promise(resolve => {
    const found = {};
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.on('error', () => resolve(found));
    s.on('message', (buf, r) => {
      const t = buf.toString();
      const h = {};
      for (const line of t.split(/\r?\n/)) { const m = line.match(/^([^:]+):\s*(.*)$/); if (m) h[m[1].toLowerCase()] = m[2]; }
      const e = (found[r.address] ||= { servers: new Set(), sts: new Set(), locations: new Set() });
      if (h.server) e.servers.add(h.server);
      if (h.st) e.sts.add(h.st);
      if (h.location) e.locations.add(h.location);
    });
    s.bind(0, bindIp, () => {
      const sts = ['ssdp:all', 'urn:lge-com:service:webos-second-screen:1', 'urn:dial-multiscreen-org:service:dial:1',
        'urn:samsung.com:device:RemoteControlReceiver:1', 'roku:ecp', 'urn:schemas-upnp-org:device:MediaRenderer:1',
        'urn:schemas-sony-com:service:IRCC:1', 'urn:panasonic-com:device:p00RemoteController:1'];
      for (const st of sts) {
        const msg = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
        s.send(msg, 1900, '239.255.255.250', () => {});
      }
    });
    setTimeout(() => { try { s.close(); } catch {} resolve(found); }, ms);
  });
}

function probe(ip, port, ms = 450) {
  return new Promise(res => {
    const c = net.connect({ host: ip, port });
    const done = ok => { c.destroy(); res(ok); };
    c.setTimeout(ms); c.on('connect', () => done(true)); c.on('timeout', () => done(false)); c.on('error', () => done(false));
  });
}

async function sweep(base) {
  const jobs = [];
  for (let i = 1; i < 255; i++) for (const p of Object.keys(PORTS)) jobs.push([`${base}.${i}`, +p]);
  const open = {};
  for (let k = 0; k < jobs.length; k += 400)
    await Promise.all(jobs.slice(k, k + 400).map(async ([ip, p]) => { if (await probe(ip, p)) (open[ip] ||= []).push(p); }));
  return open;
}

async function describe(ip, ss, ports) {
  const ev = [], info = {};
  for (const loc of ss?.locations || []) {
    const xml = await fetchText(loc, 2500);
    if (!xml) continue;
    info.manufacturer ||= tag(xml, 'manufacturer'); info.model ||= tag(xml, 'modelName') || tag(xml, 'modelNumber');
    info.name ||= tag(xml, 'friendlyName');
  }
  const servers = [...(ss?.servers || [])].join(' | '), sts = [...(ss?.sts || [])].join(' | ');
  const hay = `${servers} ${sts} ${info.manufacturer || ''} ${info.model || ''} ${info.name || ''}`.toLowerCase();
  const has = p => ports.includes(p);
  let brand, protocol, confidence = 'low';

  if (/webos|lge|lg electronics/.test(hay) || has(3000) || has(3001)) {
    brand = 'LG'; protocol = 'webOS'; confidence = /webos|lge/.test(hay) && (has(3000) || has(3001)) ? 'high' : 'medium'; ev.push('webOS ports/SSDP');
  }
  if (!brand && has(8060)) {
    const xml = await fetchText(`http://${ip}:8060/query/device-info`, 2500);
    if (xml && /<device-info>/.test(xml)) {
      brand = tag(xml, 'vendor-name') || 'Roku'; info.model ||= tag(xml, 'model-name'); info.name ||= tag(xml, 'user-device-name') || tag(xml, 'friendly-device-name');
      protocol = 'Roku ECP'; confidence = 'high'; ev.push('ECP device-info answered');
    }
  }
  if (!brand && (has(8001) || has(8002))) {
    const d = await fetchJson(`http://${ip}:8001/api/v2/`, 2500);
    if (d) {
      brand = 'Samsung'; info.model ||= d.device?.modelName; info.name ||= d.device?.name || d.name;
      info.os = d.device?.OS; info.tokenAuth = d.device?.TokenAuthSupport;
      protocol = 'Samsung Tizen'; confidence = 'high'; ev.push('Tizen api/v2 answered');
    } else if (/samsung/.test(hay)) { brand = 'Samsung'; protocol = 'Samsung'; confidence = 'medium'; }
  }
  if (!brand && /roku/.test(hay)) { brand = 'Roku'; protocol = 'Roku ECP'; confidence = 'medium'; }
  if (!brand && /samsung/.test(hay)) { brand = 'Samsung'; protocol = 'Samsung'; confidence = 'medium'; }
  if (!brand && (/sony|bravia/.test(hay))) { brand = 'Sony'; protocol = 'Bravia أو ADB'; confidence = 'medium'; }
  if (!brand && (/philips/.test(hay) || has(1925) || has(1926))) { brand = 'Philips'; protocol = 'JointSpace'; confidence = 'medium'; }
  if (!brand && (/panasonic|viera/.test(hay) || has(55000))) { brand = 'Panasonic'; protocol = 'Viera'; confidence = 'medium'; }
  if (!brand && (/vizio/.test(hay) || has(7345))) { brand = 'Vizio'; protocol = 'SmartCast'; confidence = 'medium'; }
  if (!brand && (/hisense|vidaa/.test(hay) || has(36669))) { brand = 'Hisense'; protocol = 'VIDAA أو Android TV'; confidence = 'medium'; }
  if (!brand && (has(6466) || has(6467) || has(5555))) {
    brand = info.manufacturer || 'Android TV'; protocol = has(5555) ? 'ADB' : 'Android TV Remote'; confidence = 'medium'; ev.push('Android TV ports');
  }
  if (has(8008) || has(8009)) {
    const d = await fetchJson(`http://${ip}:8008/setup/eureka_info`, 2500);
    if (d) { info.name ||= d.name; info.castBuild = d.build_version; ev.push('Chromecast built-in'); }
    if (!brand) { brand = info.manufacturer || 'Chromecast'; protocol = 'Google Cast'; }
  }
  if (has(5555)) ev.push('ADB port open');
  return { ip, brand, model: info.model, name: info.name, manufacturer: info.manufacturer, protocol, confidence,
    openPorts: ports.sort((a, b) => a - b), evidence: ev };
}

async function discoverAll() {
  const nets = localSubnets();
  if (!nets.length) throw new Error('الموبايل مش متصل بأي شبكة — اتأكد من الواي فاي الأول');
  const ss = {}, open = {};
  await Promise.all(nets.map(async n => {
    const [s, o] = await Promise.all([n.ip ? ssdp(n.ip) : {}, sweep(n.base)]);
    for (const [k, v] of Object.entries(s)) ss[k] = v;
    for (const [k, v] of Object.entries(o)) open[k] = v;
  }));
  const mine = new Set(nets.map(n => n.ip));
  const ips = [...new Set([...Object.keys(open), ...Object.keys(ss)])].filter(ip => !mine.has(ip));
  const all = await Promise.all(ips.map(ip => describe(ip, ss[ip], open[ip] || [])));
  return { localIps: nets.map(n => n.ip), tvs: all.filter(d => d.brand), others: all.filter(d => !d.brand).map(d => ({ ip: d.ip, name: d.name, manufacturer: d.manufacturer, model: d.model })) };
}

async function probePorts(ip) {
  const open = [];
  await Promise.all(Object.keys(PORTS).map(async p => { if (await probe(ip, +p)) open.push(+p); }));
  return open.sort((a, b) => a - b);
}

// LG webOS
const LG_PERMS = ['LAUNCH', 'LAUNCH_WEBAPP', 'APP_TO_APP', 'CLOSE', 'TEST_OPEN', 'TEST_PROTECTED', 'CONTROL_AUDIO', 'CONTROL_DISPLAY',
  'CONTROL_INPUT_JOYSTICK', 'CONTROL_INPUT_MEDIA_RECORDING', 'CONTROL_INPUT_MEDIA_PLAYBACK', 'CONTROL_INPUT_TV', 'CONTROL_POWER',
  'READ_APP_STATUS', 'READ_CURRENT_CHANNEL', 'READ_INPUT_DEVICE_LIST', 'READ_NETWORK_STATE', 'READ_RUNNING_APPS', 'READ_TV_CHANNEL_LIST',
  'WRITE_NOTIFICATION_TOAST', 'READ_POWER_STATE', 'READ_COUNTRY_INFO', 'READ_SETTINGS', 'CONTROL_TV_SCREEN', 'CONTROL_TV_STANBY',
  'CONTROL_MOUSE_AND_KEYBOARD', 'CONTROL_INPUT_TEXT', 'READ_INSTALLED_APPS', 'READ_NOTIFICATIONS', 'SEARCH', 'WRITE_SETTINGS', 'READ_UPDATE_INFO'];

async function lgSession(ip, { waitPairing = false } = {}) {
  const key = readKey('lg', ip);
  if (!key && !waitPairing) throw new Error('الشاشة لسه محتاجة قبول — دوس "اتصل" وبعدين اقبل من الريموت');
  let ws;
  try { ws = await wsOpen(`wss://${ip}:3001`, 5000); }
  catch { ws = await wsOpen(`ws://${ip}:3000`, 5000); }
  const regId = 'reg1';
  const reg = await new Promise((resolve, reject) => {
    const to = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('انتهى الوقت قبل ما تقبل — جرّب تاني واضغط قبول على الشاشة بسرعة')); }, waitPairing ? 60000 : 10000);
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id !== regId) return;
      if (m.type === 'registered') { clearTimeout(to); resolve(m); }
      else if (m.type === 'error') { clearTimeout(to); reject(new Error('الشاشة رفضت الاتصال — جرّب تاني')); }
      // رسالة فيها pairingType يعني الرسالة لسه معروضة على الشاشة — نستنى
    };
    ws.onerror = () => { clearTimeout(to); reject(new Error('الشاشة مش بترد — اتأكد إنها شغالة وعلى نفس الواي فاي')); };
    ws.send(JSON.stringify({ id: regId, type: 'register', payload: { forcePairing: false, pairingType: 'PROMPT', 'client-key': key, manifest: { manifestVersion: 1, appVersion: '1.1', permissions: LG_PERMS } } }));
  });
  const nk = reg.payload && reg.payload['client-key'];
  if (nk && nk !== key) saveKey('lg', ip, nk);
  let id = 0; const pending = new Map();
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) { const fn = pending.get(m.id); pending.delete(m.id); fn(m); }
  };
  const req = (uri, payload = {}) => new Promise((resolve, reject) => {
    const mid = 'm' + (++id);
    const to = setTimeout(() => { pending.delete(mid); reject(new Error('الشاشة مردّتش في الوقت المناسب — جرّب تاني')); }, 8000);
    pending.set(mid, m => { clearTimeout(to); if (m.type === 'error') reject(new Error('الشاشة رفضت الطلب')); else resolve(m); });
    ws.send(JSON.stringify({ id: mid, type: 'request', uri, payload }));
  });
  const pl = async (uri, p) => (await req(uri, p)).payload || {};
  const close = () => { try { ws.close(); } catch {} };
  return { req, pl, close };
}

async function lgPress(ip, keys, gap = 350) {
  const s = await lgSession(ip);
  try {
    const r = await s.req('ssap://com.webos.service.networkinput/getPointerInputSocket');
    if (!r.payload || !r.payload.socketPath) throw new Error('الشاشة مش قابلة أزرار دلوقتي');
    const p = await wsOpen(r.payload.socketPath, 5000);
    for (const k of keys) { p.send(`type:button\nname:${k.trim().toUpperCase()}\n\n`); await sleep(gap); }
    try { p.close(); } catch {}
  } finally { s.close(); }
}

const lg = {
  async info(ip) {
    const s = await lgSession(ip);
    try {
      const [sys, sw, fg, ch, vol] = await Promise.all([
        s.pl('ssap://system/getSystemInfo'), s.pl('ssap://com.webos.service.update/getCurrentSWInformation'),
        s.pl('ssap://com.webos.applicationManager/getForegroundAppInfo'), s.pl('ssap://tv/getCurrentChannel'), s.pl('ssap://audio/getVolume')]);
      return { model: sys.modelName, webos: sw.product_name, firmware: sw.major_ver ? `${sw.major_ver}.${sw.minor_ver}` : undefined,
        app: fg.appId, channel: ch.channelNumber ? `${ch.channelNumber} ${ch.channelName || ''}`.trim() : null,
        volume: vol.volume ?? vol.volumeStatus?.volume, muted: vol.muted ?? vol.volumeStatus?.muteStatus };
    } finally { s.close(); }
  },
  key: (ip, keys, gap) => lgPress(ip, keys, gap),
  async vol(ip, level) {
    const s = await lgSession(ip);
    try { await s.req('ssap://audio/setVolume', { volume: Math.max(0, Math.min(100, +level || 0)) }); } finally { s.close(); }
  },
  async volUp(ip) { const s = await lgSession(ip); try { await s.req('ssap://audio/volumeUp'); } finally { s.close(); } },
  async volDown(ip) { const s = await lgSession(ip); try { await s.req('ssap://audio/volumeDown'); } finally { s.close(); } },
  async mute(ip, mute) { const s = await lgSession(ip); try { await s.req('ssap://audio/setMute', { mute: !!mute }); } finally { s.close(); } },
  async apps(ip) {
    const s = await lgSession(ip);
    try { return (await s.pl('ssap://com.webos.applicationManager/listLaunchPoints')).launchPoints || []; } finally { s.close(); }
  },
  async launch(ip, appId) { const s = await lgSession(ip); try { await s.req('ssap://system.launcher/launch', { id: appId }); } finally { s.close(); } },
  async inputs(ip) {
    const s = await lgSession(ip);
    try { return (await s.pl('ssap://tv/getExternalInputList')).devices || []; } finally { s.close(); }
  },
  async input(ip, inputId) { const s = await lgSession(ip); try { await s.req('ssap://tv/switchInput', { inputId }); } finally { s.close(); } },
  async channels(ip) {
    const s = await lgSession(ip);
    try { return (await s.pl('ssap://tv/getChannelList')).channelList || []; } finally { s.close(); }
  },
  async open(ip, channelId) { const s = await lgSession(ip); try { await s.req('ssap://tv/openChannel', { channelId }); } finally { s.close(); } },
  async toast(ip, message) { const s = await lgSession(ip); try { await s.req('ssap://system.notifications/createToast', { message }); } finally { s.close(); } },
  async off(ip) { const s = await lgSession(ip); try { await s.req('ssap://system/turnOff'); } finally { s.close(); } },
  async shot(ip) {
    const s = await lgSession(ip);
    try {
      const r = await s.pl('ssap://tv/executeOneShot');
      if (!r.imageUri) return null;
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 10000);
      try {
        const res = await fetch(r.imageUri, { signal: ac.signal });
        if (!res.ok) return null;
        return Buffer.from(await res.arrayBuffer());
      } catch { return null; } finally { clearTimeout(t); }
    } finally { s.close(); }
  },
};

// سامسونج — مكتوب من البروتوكول، مش متجرب على شاشة حقيقية
const SAMSUNG_NAME = Buffer.from('TV Remote').toString('base64');

async function samsungSession(ip, { waitPairing = false } = {}) {
  const token = readKey('samsung', ip);
  if (!token && !waitPairing) throw new Error('الشاشة لسه محتاجة قبول — دوس "اتصل" وبعدين اقبل من الريموت');
  const q = `name=${SAMSUNG_NAME}${token ? '&token=' + token : ''}`;
  let ws;
  try { ws = await wsOpen(`wss://${ip}:8002/api/v2/channels/samsung.remote.control?${q}`, 5000); }
  catch { ws = await wsOpen(`ws://${ip}:8001/api/v2/channels/samsung.remote.control?${q}`, 5000); }
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('انتهى الوقت قبل ما تقبل — جرّب تاني واضغط قبول على الشاشة بسرعة')); }, waitPairing ? 45000 : 10000);
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.event === 'ms.channel.connect') {
        clearTimeout(to);
        if (m.data && m.data.token) saveKey('samsung', ip, m.data.token);
        resolve();
      } else if (m.event === 'ms.channel.unauthorized') {
        clearTimeout(to); reject(new Error('الشاشة رفضت الاتصال — اضغط "سماح" على الشاشة'));
      }
    };
    ws.onerror = () => { clearTimeout(to); reject(new Error('الشاشة مش بترد — اتأكد إنها شغالة وعلى نفس الواي فاي')); };
  });
  return ws;
}

const samsung = {
  async info(ip) {
    const d = await fetchJson(`http://${ip}:8001/api/v2/`, 4000);
    if (!d) throw new Error('الشاشة مش بترد — اتأكد إنها شغالة وعلى نفس الواي فاي');
    return { model: d.device?.modelName, name: d.device?.name || d.name, os: d.device?.OS };
  },
  async key(ip, keys, gap = 400) {
    const ws = await samsungSession(ip);
    try {
      for (const k of keys) {
        ws.send(JSON.stringify({ method: 'ms.remote.control', params: { Cmd: 'Click', DataOfCmd: k.trim().toUpperCase(), Option: 'false', TypeOfRemote: 'SendRemoteKey' } }));
        await sleep(gap);
      }
    } finally { try { ws.close(); } catch {} }
  },
  async apps(ip) {
    const ws = await samsungSession(ip);
    try {
      const got = new Promise(res => {
        ws.onmessage = ev => { let m; try { m = JSON.parse(ev.data); } catch { return; } if (m.event === 'ed.installedApp.get') res(m.data?.data || []); };
        setTimeout(() => res(null), 6000);
      });
      ws.send(JSON.stringify({ method: 'ms.channel.emit', params: { event: 'ed.installedApp.get', to: 'host' } }));
      const L = await got;
      if (!L) return [];
      return L;
    } finally { try { ws.close(); } catch {} }
  },
  async launch(ip, appId) {
    const r = await fetch(`http://${ip}:8001/api/v2/applications/${encodeURIComponent(appId)}`, { method: 'POST' });
    if (!r.ok) throw new Error('الشاشة مردّتش على فتح التطبيق');
  },
};

// Roku — من غير اقتران
const rokuBase = ip => `http://${ip}:8060`;
const rokuTag = (x, n) => (x.match(new RegExp(`<${n}>([^<]*)</${n}>`)) || [])[1];
async function rokuPost(ip, p) {
  const r = await fetch(rokuBase(ip) + p, { method: 'POST' });
  if (!r.ok) {
    if (r.status === 403) throw new Error('الشاشة رافضة التحكم — فعّل "التحكم من الموبايل" من إعدادات الشاشة');
    throw new Error('الشاشة مش بترد — اتأكد إنها شغالة وعلى نفس الواي فاي');
  }
}
async function rokuGet(ip, p) {
  const t = await fetchText(rokuBase(ip) + p, 4000);
  if (t === null) throw new Error('الشاشة مش بترد — اتأكد إنها شغالة وعلى نفس الواي فاي');
  return t;
}
const roku = {
  async info(ip) {
    const x = await rokuGet(ip, '/query/device-info');
    return Object.fromEntries(['vendor-name', 'model-name', 'model-number', 'user-device-name', 'software-version', 'power-mode', 'network-type'].map(k => [k, rokuTag(x, k)]));
  },
  async key(ip, keys, gap = 350) {
    for (const k of keys) { await rokuPost(ip, '/keypress/' + encodeURIComponent(k.trim())); await sleep(gap); }
  },
  async apps(ip) {
    const x = await rokuGet(ip, '/query/apps');
    return [...x.matchAll(/<app id="([^"]+)"[^>]*>([^<]*)<\/app>/g)].map(m => ({ id: m[1], title: m[2] }));
  },
  async launch(ip, appId) { await rokuPost(ip, '/launch/' + encodeURIComponent(appId)); },
};

// ترجمة الأزرار حسب نوع الشاشة
const KEYMAP = {
  LG: { UP: 'UP', DOWN: 'DOWN', LEFT: 'LEFT', RIGHT: 'RIGHT', OK: 'ENTER', BACK: 'BACK', EXIT: 'EXIT', HOME: 'HOME', MENU: 'MENU', INFO: 'INFO', PLAY: 'PLAY', PAUSE: 'PAUSE', MUTE: 'MUTE', VOLUP: 'VOLUMEUP', VOLDOWN: 'VOLUMEDOWN', CHUP: 'CHANNELUP', CHDOWN: 'CHANNELDOWN', POWER: null },
  Samsung: { UP: 'KEY_UP', DOWN: 'KEY_DOWN', LEFT: 'KEY_LEFT', RIGHT: 'KEY_RIGHT', OK: 'KEY_ENTER', BACK: 'KEY_RETURN', EXIT: 'KEY_EXIT', HOME: 'KEY_HOME', MENU: 'KEY_MENU', INFO: 'KEY_INFO', PLAY: 'KEY_PLAY', PAUSE: 'KEY_PAUSE', MUTE: 'KEY_MUTE', VOLUP: 'KEY_VOLUP', VOLDOWN: 'KEY_VOLDOWN', CHUP: 'KEY_CHUP', CHDOWN: 'KEY_CHDOWN', POWER: 'KEY_POWER' },
  Roku: { UP: 'Up', DOWN: 'Down', LEFT: 'Left', RIGHT: 'Right', OK: 'Select', BACK: 'Back', EXIT: 'Back', HOME: 'Home', MENU: 'Info', INFO: 'Info', PLAY: 'Play', PAUSE: 'Play', MUTE: 'VolumeMute', VOLUP: 'VolumeUp', VOLDOWN: 'VolumeDown', CHUP: 'ChannelUp', CHDOWN: 'ChannelDown', POWER: 'PowerOff' },
};
function mapKeys(brand, keys) {
  const map = KEYMAP[brand] || KEYMAP.LG;
  return keys.map(k => {
    const kk = String(k).trim().toUpperCase();
    if (/^[0-9]$/.test(kk)) {
      if (brand === 'Samsung') return 'KEY_' + kk;
      if (brand === 'Roku') return 'Lit_' + kk;
      return kk;
    }
    return map[kk] === undefined ? kk : map[kk];
  }).filter(Boolean);
}
const unsupported = msg => { const e = new Error(msg); e.unsupported = true; throw e; };

async function driverKey(tv, keys, gap) {
  if (keys.includes('POWER') && tv.brand === 'LG') { await lg.off(tv.ip); return; }
  const mapped = mapKeys(tv.brand, keys);
  if (!mapped.length) throw new Error('الزرار ده مش موجود على النوع ده');
  if (tv.brand === 'LG') await lg.key(tv.ip, mapped, gap);
  else if (tv.brand === 'Samsung') await samsung.key(tv.ip, mapped, gap);
  else if (tv.brand === 'Roku') await roku.key(tv.ip, mapped, gap);
  else unsupported('النوع ده مش مدعوم في الريموت ده');
}
async function driverInfo(tv) {
  if (tv.brand === 'LG') return lg.info(tv.ip);
  if (tv.brand === 'Samsung') return samsung.info(tv.ip);
  if (tv.brand === 'Roku') return roku.info(tv.ip);
  throw new Error('النوع ده مش مدعوم في الريموت ده');
}
async function driverApps(tv) {
  if (tv.brand === 'LG') return (await lg.apps(tv.ip)).map(x => ({ id: x.id, title: x.title }));
  if (tv.brand === 'Samsung') return (await samsung.apps(tv.ip)).map(x => ({ id: x.appId, title: x.name }));
  if (tv.brand === 'Roku') return roku.apps(tv.ip);
  return unsupported('التطبيقات مش مدعومة على النوع ده');
}
async function driverLaunch(tv, appId) {
  if (tv.brand === 'LG') return lg.launch(tv.ip, appId);
  if (tv.brand === 'Samsung') return samsung.launch(tv.ip, appId);
  if (tv.brand === 'Roku') return roku.launch(tv.ip, appId);
  return unsupported('فتح التطبيقات مش مدعوم على النوع ده');
}

// الاقتران
async function doPair(tv) {
  if (tv.brand === 'Roku') return { paired: true };
  if (tv.brand === 'LG') {
    if (hasKey('lg', tv.ip)) { const s = await lgSession(tv.ip); s.close(); return { paired: true }; }
    const s = await lgSession(tv.ip, { waitPairing: true });
    s.close();
    return { paired: true };
  }
  if (tv.brand === 'Samsung') {
    if (hasKey('samsung', tv.ip)) { const ws = await samsungSession(tv.ip); try { ws.close(); } catch {} return { paired: true }; }
    const ws = await samsungSession(tv.ip, { waitPairing: true });
    try { ws.close(); } catch {}
    return { paired: true };
  }
  throw new Error('النوع ده مش مدعوم في الريموت ده');
}
function isPaired(tv) {
  if (!tv) return false;
  if (tv.brand === 'Roku') return true;
  if (tv.brand === 'LG') return hasKey('lg', tv.ip);
  if (tv.brand === 'Samsung') return hasKey('samsung', tv.ip);
  return false;
}

// السيرفر
let lastDiscover = null;

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const method = req.method;
  const done = code => log(method, p, code);
  try {
    if (method === 'GET' && (p === '/' || p === '/index.html')) {
      const f = path.join(PUBLIC, 'index.html');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(f));
      done(200); return;
    }
    if (!p.startsWith('/api/')) { res.writeHead(404); res.end('not found'); done(404); return; }

    // GET /api/status — حالة الاتصال الحالية
    if (method === 'GET' && p === '/api/status') {
      const tv = loadTv();
      const out = { ok: true, configured: !!tv, ip: tv?.ip || null, brand: tv?.brand || null, model: tv?.model || null, name: tv?.name || null,
        paired: isPaired(tv), pairing: pairing.active, pairingError: pairing.error || null };
      sendJson(res, 200, out); done(200); return;
    }

    // GET /api/discover
    if (method === 'GET' && p === '/api/discover') {
      const r = await discoverAll();
      lastDiscover = r;
      sendJson(res, 200, { ok: true, ...r }); done(200); return;
    }

    // POST /api/connect {ip}
    if (method === 'POST' && p === '/api/connect') {
      const b = await readBody(req);
      if (!isIp(b.ip)) { sendJson(res, 400, { ok: false, error: 'العنوان مش مظبوط — اختار الشاشة من البحث' }); done(400); return; }
      let found = (lastDiscover?.tvs || []).find(t => t.ip === b.ip);
      if (!found) {
        const ports = await probePorts(b.ip);
        found = await describe(b.ip, {}, ports);
      }
      if (!found.brand) { sendJson(res, 400, { ok: false, error: 'الجهاز ده مش باين عليه شاشة ذكية مدعومة' }); done(400); return; }
      const tv = { ip: found.ip, brand: found.brand, model: found.model || null, name: found.name || null };
      saveTv(tv);
      pairing.done = false; pairing.error = null;
      sendJson(res, 200, { ok: true, ...tv, paired: isPaired(tv) }); done(200); return;
    }

    // POST /api/pair
    if (method === 'POST' && p === '/api/pair') {
      const tv = needTv();
      if (isPaired(tv)) { sendJson(res, 200, { ok: true, paired: true }); done(200); return; }
      if (pairing.active) { sendJson(res, 200, { ok: true, pairing: true, message: 'لسه مستني القبول — دوس "قبول" على الشاشة بالريموت' }); done(200); return; }
      pairing.active = true; pairing.done = false; pairing.error = null; pairing.startedAt = Date.now();
      doPair(tv).then(() => { pairing.active = false; pairing.done = true; })
        .catch(e => { pairing.active = false; pairing.error = e.message; });
      sendJson(res, 200, { ok: true, pairing: true, message: 'بص على الشاشة دلوقتي — هتلاقي رسالة، دوس "قبول" بالريموت' });
      done(200); return;
    }

    const tv = needTv();
    const noPair = () => { sendJson(res, 400, { ok: false, pairing: true, error: 'الشاشة لسه محتاجة قبول — دوس "اتصل" وبعدين اقبل من الريموت' }); done(400); };
    const needPair = (brand) => (brand === 'LG' && !hasKey('lg', tv.ip)) || (brand === 'Samsung' && !hasKey('samsung', tv.ip));

    // GET /api/info
    if (method === 'GET' && p === '/api/info') {
      if (needPair(tv.brand)) return noPair();
      const info = await driverInfo(tv);
      sendJson(res, 200, { ok: true, info }); done(200); return;
    }
    // POST /api/key {keys:[...], gapMs?}
    if (method === 'POST' && p === '/api/key') {
      const b = await readBody(req);
      if (!Array.isArray(b.keys) || !b.keys.length) { sendJson(res, 400, { ok: false, error: 'مفيش زرار اتبعت' }); done(400); return; }
      if (needPair(tv.brand)) return noPair();
      await driverKey(tv, b.keys, +b.gapMs || 350);
      sendJson(res, 200, { ok: true }); done(200); return;
    }
    // POST /api/vol {level}
    if (method === 'POST' && p === '/api/vol') {
      const b = await readBody(req);
      if (tv.brand !== 'LG') { sendJson(res, 200, { ok: false, supported: false, error: 'تظبيط الصوت برقم مش مدعوم على النوع ده — استخدم + و -' }); done(200); return; }
      if (needPair(tv.brand)) return noPair();
      await lg.vol(tv.ip, b.level);
      sendJson(res, 200, { ok: true }); done(200); return;
    }
    // POST /api/volup /api/voldown
    if (method === 'POST' && (p === '/api/volup' || p === '/api/voldown')) {
      if (needPair(tv.brand)) return noPair();
      if (tv.brand === 'LG') { if (p === '/api/volup') await lg.volUp(tv.ip); else await lg.volDown(tv.ip); }
      else await driverKey(tv, [p === '/api/volup' ? 'VOLUP' : 'VOLDOWN'], 200);
      sendJson(res, 200, { ok: true }); done(200); return;
    }
    // POST /api/mute {mute}
    if (method === 'POST' && p === '/api/mute') {
      const b = await readBody(req);
      if (needPair(tv.brand)) return noPair();
      if (tv.brand === 'LG') await lg.mute(tv.ip, b.mute !== false);
      else await driverKey(tv, ['MUTE'], 200);
      sendJson(res, 200, { ok: true }); done(200); return;
    }
    // GET /api/apps
    if (method === 'GET' && p === '/api/apps') {
      if (needPair(tv.brand)) return noPair();
      const apps = await driverApps(tv);
      sendJson(res, 200, { ok: true, apps }); done(200); return;
    }
    // POST /api/launch {appId}
    if (method === 'POST' && p === '/api/launch') {
      const b = await readBody(req);
      if (!b.appId) { sendJson(res, 400, { ok: false, error: 'مفيش تطبيق اتبعت' }); done(400); return; }
      if (needPair(tv.brand)) return noPair();
      await driverLaunch(tv, b.appId);
      sendJson(res, 200, { ok: true }); done(200); return;
    }
    // GET /api/inputs
    if (method === 'GET' && p === '/api/inputs') {
      if (tv.brand !== 'LG') { sendJson(res, 200, { ok: false, supported: false, error: 'قايمة المداخل مش مدعومة على النوع ده' }); done(200); return; }
      if (needPair(tv.brand)) return noPair();
      const inputs = await lg.inputs(tv.ip);
      sendJson(res, 200, { ok: true, inputs }); done(200); return;
    }
    // POST /api/input {inputId}
    if (method === 'POST' && p === '/api/input') {
      const b = await readBody(req);
      if (tv.brand !== 'LG') { sendJson(res, 200, { ok: false, supported: false, error: 'تغيير المدخل مش مدعوم على النوع ده' }); done(200); return; }
      if (needPair(tv.brand)) return noPair();
      await lg.input(tv.ip, b.inputId);
      sendJson(res, 200, { ok: true }); done(200); return;
    }
    // GET /api/channels
    if (method === 'GET' && p === '/api/channels') {
      if (tv.brand !== 'LG') { sendJson(res, 200, { ok: false, supported: false, error: 'قايمة القنوات مش مدعومة على النوع ده' }); done(200); return; }
      if (needPair(tv.brand)) return noPair();
      const channels = await lg.channels(tv.ip);
      sendJson(res, 200, { ok: true, channels }); done(200); return;
    }
    // POST /api/open {channelId}
    if (method === 'POST' && p === '/api/open') {
      const b = await readBody(req);
      if (tv.brand !== 'LG') { sendJson(res, 200, { ok: false, supported: false, error: 'فتح القنوات برقم مش مدعوم على النوع ده' }); done(200); return; }
      if (needPair(tv.brand)) return noPair();
      await lg.open(tv.ip, b.channelId);
      sendJson(res, 200, { ok: true }); done(200); return;
    }
    // POST /api/toast {message}
    if (method === 'POST' && p === '/api/toast') {
      const b = await readBody(req);
      if (tv.brand !== 'LG') { sendJson(res, 200, { ok: false, supported: false, error: 'إرسال رسالة للشاشة مش مدعوم على النوع ده' }); done(200); return; }
      if (needPair(tv.brand)) return noPair();
      await lg.toast(tv.ip, String(b.message || 'أهلًا'));
      sendJson(res, 200, { ok: true }); done(200); return;
    }
    // POST /api/off
    if (method === 'POST' && p === '/api/off') {
      if (needPair(tv.brand)) return noPair();
      if (tv.brand === 'LG') await lg.off(tv.ip);
      else await driverKey(tv, ['POWER'], 200);
      sendJson(res, 200, { ok: true }); done(200); return;
    }
    // GET /api/shot
    if (method === 'GET' && p === '/api/shot') {
      if (tv.brand !== 'LG') { sendJson(res, 200, { ok: false, supported: false, error: 'لقطة الشاشة مدعومة على LG بس' }); done(200); return; }
      if (needPair(tv.brand)) return noPair();
      const img = await lg.shot(tv.ip);
      if (!img) { sendJson(res, 200, { ok: false, supported: false, error: 'الشاشة رفضت تاخد لقطة دلوقتي' }); done(200); return; }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      res.end(img); done(200); return;
    }

    res.writeHead(404); res.end(JSON.stringify({ ok: false, error: 'العنوان ده مش موجود' })); done(404);
  } catch (e) {
    if (e.unsupported) { sendJson(res, 200, { ok: false, supported: false, error: e.message }); done(200); return; }
    if (e.message === 'bad json') { sendJson(res, 400, { ok: false, error: 'الطلب مش مظبوط' }); done(400); return; }
    console.error('ERR', e.message);
    sendJson(res, 200, { ok: false, error: e.message || 'حصلت مشكلة — جرّب تاني' });
    done(200);
  }
});

function lanIp() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || [])
      if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')) return i.address;
  return 'localhost';
}

server.listen(PORT, '0.0.0.0', () => {
  const ip = lanIp();
  console.log('');
  console.log('  ريموت الشاشة شغال');
  console.log('  ───────────────────────────────');
  console.log(`  افتح من الموبايل نفسه: http://localhost:${PORT}`);
  console.log(`  أو من أي جهاز على نفس الواي فاي: http://${ip}:${PORT}`);
  console.log('  الشاشة والموبايل لازم يكونوا على نفس الواي فاي.');
  console.log('  للشبكة البيتية بس — متفتحش بورت في الراوتر.');
  console.log('');
});
