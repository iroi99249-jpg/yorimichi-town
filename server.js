// よりみちタウン - 日常RP 3D Webマルチプレイ (依存ゼロNode.js)
// 静的配信 + SSE配信 + POST受信。部屋コードなし、全員同じ街。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const WORLD_RADIUS = 38;
const COLORS = ['#55D6F5', '#FF8FAB', '#FFD166', '#8CE99A', '#B197FC', '#FFA94D', '#F1F3F5', '#63E6BE'];
const STAMPS = ['👋', '❤️', '😆', '😢', '👍', '🎉', '☕', '🐱'];
const EMOTES = ['wave', 'sit', 'jump'];

const players = new Map(); // id -> {id, token, name, color, x, z, ry, moving, running, emote, lastSeen}
const clients = new Set(); // {res, playerId}

function sanitizeName(s) {
  const name = String(s || '').replace(/[<>&"']/g, '').trim().slice(0, 16);
  return name || 'ゲスト';
}
function clampPos(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-WORLD_RADIUS, Math.min(WORLD_RADIUS, n));
}
function publicPlayer(p) {
  return { id: p.id, name: p.name, color: p.color, x: p.x, z: p.z, ry: p.ry, moving: p.moving, running: p.running, emote: p.emote };
}
function broadcast(event, data, exceptId) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (exceptId && c.playerId === exceptId) continue;
    try { c.res.write(payload); } catch (_) { /* 切断済み */ }
  }
}
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (chunk) => { buf += chunk; if (buf.length > 8192) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(buf || '{}')); } catch (_) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function authPlayer(body) {
  const p = players.get(body && body.id);
  if (!p || p.token !== body.token) return null;
  p.lastSeen = Date.now();
  return p;
}
function removePlayer(id, reason) {
  const p = players.get(id);
  if (!p) return;
  players.delete(id);
  broadcast('leave', { id, name: p.name, reason: reason || 'leave' });
}

// 放置プレイヤーの掃除（SSE切断でも消えるが二重の安全策）
setInterval(() => {
  const now = Date.now();
  for (const p of [...players.values()]) {
    if (now - p.lastSeen > 60000) removePlayer(p.id, 'timeout');
  }
}, 15000).unref();

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  // --- SSE ---
  if (req.method === 'GET' && pathname === '/api/events') {
    const id = url.searchParams.get('id');
    const token = url.searchParams.get('token');
    const p = players.get(id);
    if (!p || p.token !== token) { sendJson(res, 401, { error: 'unauthorized' }); return; }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: init\ndata: ${JSON.stringify({ players: [...players.values()].map(publicPlayer) })}\n\n`);
    const client = { res, playerId: id };
    clients.add(client);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 25000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(client);
      // 同じプレイヤーの別接続がなければ退室扱い
      const still = [...clients].some((c) => c.playerId === id);
      if (!still) removePlayer(id, 'disconnect');
    });
    return;
  }

  // --- API ---
  if (req.method === 'GET' && pathname === '/api/state') {
    sendJson(res, 200, { players: [...players.values()].map(publicPlayer), count: players.size });
    return;
  }
  if (req.method === 'POST' && pathname.startsWith('/api/')) {
    const body = await readBody(req);

    if (pathname === '/api/join') {
      const name = sanitizeName(body.name);
      const color = COLORS.includes(body.color) ? body.color : COLORS[0];
      const id = crypto.randomUUID();
      const token = crypto.randomBytes(16).toString('hex');
      const angle = Math.random() * Math.PI * 2;
      const p = {
        id, token, name, color,
        x: Math.cos(angle) * 4, z: 8 + Math.sin(angle) * 2,
        ry: Math.PI, moving: false, running: false, emote: null,
        lastSeen: Date.now(), lastChatAt: 0,
      };
      players.set(id, p);
      broadcast('join', publicPlayer(p));
      sendJson(res, 200, { id, token, player: publicPlayer(p), players: [...players.values()].map(publicPlayer) });
      return;
    }

    const p = authPlayer(body);
    if (!p) { sendJson(res, 401, { error: 'unauthorized' }); return; }

    if (pathname === '/api/move') {
      p.x = clampPos(body.x); p.z = clampPos(body.z);
      p.ry = Number.isFinite(Number(body.ry)) ? Number(body.ry) : p.ry;
      p.moving = !!body.moving; p.running = !!body.running;
      if (p.moving) p.emote = null;
      broadcast('move', publicPlayer(p), p.id);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/chat') {
      const text = String(body.text || '').trim().slice(0, 120);
      if (!text) { sendJson(res, 400, { error: 'empty' }); return; }
      const now = Date.now();
      if (now - p.lastChatAt < 400) { sendJson(res, 429, { error: 'too fast' }); return; }
      p.lastChatAt = now;
      broadcast('chat', { id: p.id, name: p.name, color: p.color, text, ts: now });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/stamp') {
      if (!STAMPS.includes(body.stamp)) { sendJson(res, 400, { error: 'bad stamp' }); return; }
      const now = Date.now();
      if (now - p.lastChatAt < 400) { sendJson(res, 429, { error: 'too fast' }); return; }
      p.lastChatAt = now;
      broadcast('stamp', { id: p.id, name: p.name, stamp: body.stamp, ts: now });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/emote') {
      if (!EMOTES.includes(body.emote)) { sendJson(res, 400, { error: 'bad emote' }); return; }
      p.emote = body.emote;
      broadcast('emote', { id: p.id, emote: body.emote, ts: Date.now() });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/leave') {
      removePlayer(p.id, 'leave');
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { error: 'not found' });
    return;
  }

  // --- 静的配信 ---
  if (req.method === 'GET') {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.join(PUBLIC, rel);
    if (!file.startsWith(PUBLIC)) { res.writeHead(403); res.end(); return; }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return; }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
    return;
  }
  res.writeHead(405); res.end();
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`yorimichi-town listening on http://localhost:${PORT}`));
}
module.exports = { server, players, COLORS, STAMPS, EMOTES };
