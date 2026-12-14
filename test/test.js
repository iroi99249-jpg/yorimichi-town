// よりみちタウン 自動テスト: 起動・入室・移動・チャット/スタンプ/エモート配信・退室
'use strict';
const http = require('http');
const { server } = require('../server');

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.log(`FAIL ${name}`); }
}
function request(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} },
      (res) => {
        let buf = '';
        res.on('data', (c) => { buf += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(buf); } catch (_) {}
          resolve({ status: res.statusCode, body: buf, json });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
function connectSSE(port, id, token) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.get(
      { host: '127.0.0.1', port, path: `/api/events?id=${id}&token=${token}` },
      (res) => {
        let buf = '';
        res.on('data', (c) => {
          buf += c;
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
            const ev = /event: (.+)/.exec(chunk);
            const da = /data: (.+)/.exec(chunk);
            if (ev && da) { try { events.push({ event: ev[1], data: JSON.parse(da[1]) }); } catch (_) {} }
          }
        });
        resolve({ req, res, events });
      }
    );
    req.on('error', reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitEvent(events, name, pred, timeout) {
  const start = Date.now();
  while (Date.now() - start < (timeout || 3000)) {
    const hit = events.find((e) => e.event === name && (!pred || pred(e.data)));
    if (hit) return hit;
    await sleep(30);
  }
  return null;
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const home = await request(port, 'GET', '/');
    check('トップページ配信', home.status === 200 && home.body.includes('よりみち'));

    const joinA = await request(port, 'POST', '/api/join', { name: 'たろう', color: '#FF8FAB' });
    check('入室A（ゲスト・色指定）', joinA.status === 200 && joinA.json.player.name === 'たろう' && joinA.json.player.color === '#FF8FAB');
    const a = joinA.json;

    const sseA = await connectSSE(port, a.id, a.token);
    check('SSE接続とinit', !!(await waitEvent(sseA.events, 'init')));

    const joinB = await request(port, 'POST', '/api/join', { name: 'はなこ', color: 'bad-color' });
    const b = joinB.json;
    check('入室B（不正な色は既定色）', joinB.status === 200 && b.player.color === '#55D6F5');
    check('入室が他プレイヤーへ配信', !!(await waitEvent(sseA.events, 'join', (d) => d.id === b.id)));

    const sseB = await connectSSE(port, b.id, b.token);
    await waitEvent(sseB.events, 'init');

    const move = await request(port, 'POST', '/api/move', { id: a.id, token: a.token, x: 5, z: -3, ry: 1.2, moving: true, running: true });
    check('移動POST', move.status === 200);
    const moveEv = await waitEvent(sseB.events, 'move', (d) => d.id === a.id);
    check('移動が他プレイヤーへ配信', !!moveEv && moveEv.data.x === 5 && moveEv.data.z === -3 && moveEv.data.running === true);

    const clamp = await request(port, 'POST', '/api/move', { id: a.id, token: a.token, x: 9999, z: 0, ry: 0, moving: false });
    const state = await request(port, 'GET', '/api/state');
    const pa = state.json.players.find((p) => p.id === a.id);
    check('座標クランプ', clamp.status === 200 && pa.x === 38);

    const chat = await request(port, 'POST', '/api/chat', { id: a.id, token: a.token, text: 'こんにちは！' });
    check('チャットPOST', chat.status === 200);
    const chatEv = await waitEvent(sseB.events, 'chat', (d) => d.text === 'こんにちは！');
    check('チャット配信', !!chatEv && chatEv.data.name === 'たろう');

    await sleep(450); // チャットの連投制限を避ける
    const stamp = await request(port, 'POST', '/api/stamp', { id: b.id, token: b.token, stamp: '☕' });
    check('スタンプ配信', stamp.status === 200 && !!(await waitEvent(sseA.events, 'stamp', (d) => d.stamp === '☕')));

    const emote = await request(port, 'POST', '/api/emote', { id: b.id, token: b.token, emote: 'wave' });
    check('エモート配信', emote.status === 200 && !!(await waitEvent(sseA.events, 'emote', (d) => d.emote === 'wave')));

    const bad = await request(port, 'POST', '/api/chat', { id: a.id, token: 'wrong', text: 'x' });
    check('不正トークンは401', bad.status === 401);

    const leave = await request(port, 'POST', '/api/leave', { id: b.id, token: b.token });
    check('退室配信', leave.status === 200 && !!(await waitEvent(sseA.events, 'leave', (d) => d.id === b.id)));

    // SSE切断で退室になること
    const joinC = await request(port, 'POST', '/api/join', { name: 'じろう' });
    const c = joinC.json;
    const sseC = await connectSSE(port, c.id, c.token);
    await waitEvent(sseC.events, 'init');
    sseC.req.destroy();
    check('SSE切断で退室配信', !!(await waitEvent(sseA.events, 'leave', (d) => d.id === c.id)));

    sseA.req.destroy(); sseB.req.destroy();
  } catch (err) {
    failed++;
    console.log('FAIL 例外', err);
  } finally {
    server.close();
    console.log(`\n結果: ${passed} PASS / ${failed} FAIL`);
    process.exit(failed ? 1 : 0);
  }
})();
