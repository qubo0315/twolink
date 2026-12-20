'use strict';

/**
 * TwoLink 服务端
 * - 静态页面 + WebSocket 信令 + 文件中转
 * - 房间硬限制 2 人
 * - 服务器只做转发，不关心端到端加密的明文（加密由浏览器完成）
 */

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

/* ------------------------------ 读取 .env ------------------------------ */
(function loadEnv() {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return;
  const txt = fs.readFileSync(p, 'utf8');
  for (const line of txt.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i < 0) continue;
    const k = s.slice(0, i).trim();
    let v = s.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!(k in process.env)) process.env[k] = v;
  }
})();

const PORT = Number(process.env.PORT || 3000);
const ACCESS_CODE = String(process.env.ACCESS_CODE || '888888').trim();
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB || 50);
const MAX_FILE = Math.max(1, MAX_FILE_MB) * 1024 * 1024;
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(os.tmpdir(), 'twolink-uploads');
const NOTIFY_WEBHOOK = String(process.env.NOTIFY_WEBHOOK || '').trim();
const MAX_PEERS = 2;
const MAX_HISTORY = 300;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/* ------------------------------ HTTP 基础 ------------------------------ */
const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public'), { etag: true, maxAge: 0 }));

function buildIce() {
  const list = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }
  ];
  if (process.env.TURN_URL) {
    list.push({
      urls: String(process.env.TURN_URL).split(',').map((s) => s.trim()).filter(Boolean),
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || ''
    });
  }
  return list;
}

app.get('/api/config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ iceServers: buildIce(), maxFileMB: MAX_FILE_MB });
});

/* ------------------------------ 文件上传 ------------------------------ */
/** 内存里只保存元数据，文件本体落盘（临时目录） */
const files = new Map();

app.put('/api/upload', (req, res) => {
  const rawName = String(req.headers['x-file-name'] || 'file');
  let name = 'file';
  try { name = decodeURIComponent(rawName); } catch (e) { name = rawName; }
  name = name.replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 160) || 'file';

  const mime = String(req.headers['x-file-type'] || 'application/octet-stream').slice(0, 120);
  const id = crypto.randomBytes(9).toString('hex');
  const finalPath = path.join(UPLOAD_DIR, id);
  const partPath = finalPath + '.part';

  let size = 0;
  let done = false;
  const out = fs.createWriteStream(partPath);

  const fail = (code, msg) => {
    if (done) return;
    done = true;
    try { out.destroy(); } catch (e) {}
    fs.unlink(partPath, () => {});
    if (!res.headersSent) res.status(code).json({ error: msg });
  };

  req.on('data', (chunk) => {
    if (done) return;
    size += chunk.length;
    if (size > MAX_FILE) fail(413, `超过 ${MAX_FILE_MB}MB 上限`);
  });

  req.on('aborted', () => fail(400, '上传中断'));
  req.on('error', () => fail(400, '上传失败'));
  out.on('error', () => fail(500, '写入失败'));

  req.pipe(out);

  out.on('finish', () => {
    if (done) return;
    if (!size) return fail(400, '空文件');
    done = true;
    fs.rename(partPath, finalPath, (err) => {
      if (err) return fail(500, '保存失败');
      files.set(id, { id, name, mime, size, filePath: finalPath, at: Date.now() });
      res.json({ id, name, size, mime, url: `/api/file/${id}` });
    });
  });
});

app.get('/api/file/:id', (req, res) => {
  const f = files.get(String(req.params.id));
  if (!f || !fs.existsSync(f.filePath)) return res.status(404).type('text/plain; charset=utf-8').send('文件已失效');
  const inline = req.query.inline === '1';
  res.setHeader('Content-Type', f.mime || 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`
  );
  res.setHeader('Content-Length', f.size);
  fs.createReadStream(f.filePath).pipe(res);
});

/* ------------------------------ WebSocket ------------------------------ */
const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });

/** @type {Set<{id:string,name:string,ws:any,ready:boolean}>} */
const peers = new Set();
/** @type {any[]} */
const history = [];

const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const peerInfo = (u) => ({ id: u.id, name: u.name });
const broadcast = (obj, except) => { for (const u of peers) if (u !== except) send(u.ws, obj); };
const pushHistory = (m) => { history.push(m); if (history.length > MAX_HISTORY) history.shift(); };

async function notifyWebhook(text) {
  if (!NOTIFY_WEBHOOK) return;
  try {
    await fetch(NOTIFY_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text } })
    });
  } catch (e) { /* 忽略提醒失败 */ }
}

wss.on('connection', (ws) => {
  const user = { id: crypto.randomBytes(6).toString('hex'), name: '', ws, ready: false };

  ws.on('message', (raw) => {
    let d;
    try { d = JSON.parse(raw.toString()); } catch (e) { return; }

    /* 入场 */
    if (d.t === 'hello') {
      if (user.ready) return;
      if (String(d.code || '').trim() !== ACCESS_CODE) {
        send(ws, { t: 'error', code: 'bad-code', msg: '房间密码不正确' });
        return;
      }
      if (peers.size >= MAX_PEERS) {
        send(ws, { t: 'error', code: 'full', msg: '房间已满，本房间仅限两人' });
        return;
      }
      user.name = String(d.name || '').trim().slice(0, 12) || '访客';
      user.ready = true;
      peers.add(user);
      const others = [...peers].filter((u) => u !== user);
      send(ws, {
        t: 'welcome',
        self: { id: user.id, name: user.name },
        peer: others.length ? peerInfo(others[0]) : null,
        history,
        maxPeers: MAX_PEERS
      });
      broadcast({ t: 'presence', peers: [...peers].map(peerInfo) }, user);
      return;
    }

    if (!user.ready) return;

    /* 文字消息 */
    if (d.t === 'msg') {
      const text = typeof d.text === 'string' ? d.text.slice(0, 8000) : '';
      const enc = typeof d.enc === 'string' ? d.enc.slice(0, 64000) : '';
      if (!text && !enc) return;
      const msg = {
        id: crypto.randomBytes(6).toString('hex'),
        kind: 'text',
        from: user.id,
        name: user.name,
        ts: Date.now()
      };
      if (enc) msg.enc = enc; else msg.text = text;
      pushHistory(msg);
      broadcast({ t: 'msg', msg });
      const other = [...peers].filter((u) => u !== user).length;
      if (!other) notifyWebhook(`【TwoLink】${user.name}：${enc ? '（加密消息）' : text.slice(0, 80)}`);
      return;
    }

    /* 文件消息 */
    if (d.t === 'file') {
      const f = files.get(String(d.fileId || ''));
      if (!f) { send(ws, { t: 'error', code: 'no-file', msg: '文件已失效，请重发' }); return; }
      const msg = {
        id: crypto.randomBytes(6).toString('hex'),
        kind: 'file',
        from: user.id,
        name: user.name,
        ts: Date.now(),
        file: {
          id: f.id,
          name: f.name,
          size: f.size,
          mime: f.mime,
          url: `/api/file/${f.id}`,
          enc: !!d.enc,
          iv: d.iv ? String(d.iv).slice(0, 64) : null
        }
      };
      pushHistory(msg);
      broadcast({ t: 'msg', msg });
      const others = [...peers].filter((u) => u !== user).length;
      if (!others) notifyWebhook(`【TwoLink】${user.name} 发来文件：${f.name}`);
      return;
    }

    /* 正在输入 */
    if (d.t === 'typing') {
      broadcast({ t: 'typing', name: user.name, on: !!d.on }, user);
      return;
    }

    /* 通话信令：一路透传给对方 */
    if (['call-invite', 'call-accept', 'call-reject', 'hangup', 'rtc'].includes(d.t)) {
      broadcast({ ...d, from: user.id, name: user.name }, user);
      return;
    }
  });

  ws.on('close', () => {
    const was = peers.delete(user);
    if (was) broadcast({ t: 'presence', peers: [...peers].map(peerInfo) }, user);
    if (was) broadcast({ t: 'hangup' }, user);
  });

  ws.on('error', () => {});
});

/* 心跳：防代理断开 */
setInterval(() => {
  for (const u of peers) {
    if (u.ws.readyState === 1) { try { u.ws.ping(); } catch (e) {} }
  }
}, 25000);

/* 清理过期上传文件（>6 小时） */
setInterval(() => {
  const now = Date.now();
  for (const [id, f] of files) {
    if (now - f.at > 6 * 3600 * 1000) {
      fs.unlink(f.filePath, () => {});
      files.delete(id);
    }
  }
}, 30 * 60 * 1000);

server.listen(PORT, '0.0.0.0', () => {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const key of Object.keys(nets)) {
    for (const n of nets[key] || []) {
      if (n.family === 'IPv4' && !n.internal) ips.push(n.address);
    }
  }
  console.log('');
  console.log('  TwoLink 已启动');
  console.log(`  本机访问： http://localhost:${PORT}`);
  ips.forEach((ip) => console.log(`  局域网访问： http://${ip}:${PORT}   ← 手机连同一个 Wi-Fi 时用这个`));
  console.log(`  房间密码： ${ACCESS_CODE}`);
  console.log('');
});
