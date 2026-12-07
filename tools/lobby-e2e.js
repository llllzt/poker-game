/*
 * lobby-e2e.js —— 在线大厅「房主能否挂上架」的端到端验证
 *
 * 【为什么单独写这个】
 * 大厅是「固定 peer id 抢注」的单点结构：谁先连上信令服务器谁当 chair（公告板本体），
 * 后来者只能作为 client 把房间信息"上报"给 chair。
 * 这就产生了两条完全不同的代码路径：
 *   路径①房主自己就是 chair → 房间写进本地表，天然可见
 *   路径②房主是 client → 必须通过 publish 回调把房间上报给远端 chair
 *
 * 旧的 e2e 只覆盖了路径①（先启动的房主恰好抢到 chair），于是路径②的缺陷
 * ——app.js 从未调用 PokerLobby.publish()——整整一个版本没被发现。
 * 真实场景里恰恰是路径②：玩家先打开手机页面占了 chair，房主随后才建房。
 *
 * 本脚本强制构造路径②：先开 B 占 chair，再让 A 建房。
 *
 * 用法：node tools/lobby-e2e.js [baseUrl]
 */
var http = require('http');
var { spawn } = require('child_process');
var fs = require('fs');

var BASE = process.argv[2] || 'http://127.0.0.1:8920/index.html';
var EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

function httpReq(port, p, method) {
  return new Promise(function (resolve, reject) {
    var req = http.request({ host: '127.0.0.1', port: port, path: p, method: method || 'GET' }, function (res) {
      var d = '';
      res.on('data', function (c) { d += c; });
      res.on('end', function () { resolve(d); });
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitPort(port, tries) {
  for (var i = 0; i < (tries || 60); i++) {
    try { await httpReq(port, '/json/version'); return true; } catch (e) { await sleep(300); }
  }
  return false;
}

function makeClient(wsUrl) {
  var ws = new WebSocket(wsUrl);
  var id = 0;
  var pending = new Map();
  var ready = new Promise(function (res, rej) { ws.onopen = function () { res(); }; ws.onerror = function (e) { rej(e); }; });
  ws.onmessage = function (e) {
    var m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  return {
    ready: ready,
    send: function (method, params) {
      return new Promise(function (res) {
        var i = ++id;
        pending.set(i, res);
        ws.send(JSON.stringify({ id: i, method: method, params: params || {} }));
      });
    },
    close: function () { try { ws.close(); } catch (e) { } }
  };
}

async function openPage(port) {
  var raw = await httpReq(port, '/json/new?url=about:blank', 'PUT');
  var t = JSON.parse(raw);
  var c = makeClient(t.webSocketDebuggerUrl);
  await c.ready;
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  return c;
}

async function evaluate(c, expr) {
  var r = await c.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result && r.result.exceptionDetails) return { __error: r.result.exceptionDetails.text };
  return r.result && r.result.result ? r.result.result.value : undefined;
}

// 安全取 JSON：表达式抛错时把原因打出来，而不是让 JSON.parse 炸在 "[object Object]"
async function evalJson(c, expr, tag) {
  var v = await evaluate(c, expr);
  if (v && typeof v === 'object' && v.__error) {
    console.log('    [' + tag + ' eval错误] ' + v.__error);
    return {};
  }
  if (typeof v !== 'string') return {};
  try { return JSON.parse(v); } catch (e) { return {}; }
}

// 等到页面真正可交互（脚本已跑完、DOM 已就绪），避免按固定 sleep 猜时机
async function waitReady(c, ms) {
  var t0 = Date.now();
  while (Date.now() - t0 < (ms || 15000)) {
    var st = await evaluate(c, 'document.readyState + "|" + (typeof window.PokerLobby) + "|" + !!document.getElementById("createBtn")');
    if (typeof st === 'string' && /^complete\|object\|true/.test(st)) return true;
    await sleep(400);
  }
  return false;
}

var procs = [];
function launch(port, dir) {
  // 每次用全新目录：复用残留 profile 会让 Service Worker / HTTP 缓存
  // 把上一次的旧 JS 喂进来，测试就会在"改了代码却没生效"的假象里空转。
  dir = dir + '-' + Date.now();
  procs.push({ _dir: dir });
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
  var p = spawn(EDGE, [
    '--headless=new',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + dir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--no-sandbox',
    '--allow-loopback-in-peer-connection',
    '--ignore-certificate-errors',
    'about:blank'
  ], { stdio: 'ignore' });
  var last = procs[procs.length - 1];
  if (last && last._dir) last._proc = p; else procs.push(p);
  return p;
}

function cleanup() {
  procs.forEach(function (x) {
    var p = (x && x._proc) ? x._proc : x;
    try { p.kill('SIGKILL'); } catch (e) { }
  });
}

var ST = '(function(){var s=(window.PokerLobby&&window.PokerLobby.__internals)?window.PokerLobby.__internals.state():{};return JSON.stringify({role:s.role,avail:s.available,peerId:s.peerId,connPeer:s.connPeer,rooms:Object.keys(s.rooms||{}),remote:(s.remoteList||[]).map(function(r){return r.code;}),clients:s.clientsCount});})()';

(async function () {
  var results = [];
  function log(name, ok, note) {
    results.push({ name: name, ok: ok, note: note });
    console.log((ok ? '✅ ' : '❌ ') + name + (note ? '  — ' + note : ''));
  }

  try {
    console.log('=== 在线大厅：房主挂上架验证（强制走"房主非 chair"路径）===');
    console.log('目标页面:', BASE);
    console.log('');

    // ---------- 第一步：B 先开，抢占 chair（公告板本体）----------
    launch(9412, '/tmp/lobby_e2e_B');
    if (!await waitPort(9412)) { console.log('❌ B 浏览器未就绪'); cleanup(); process.exit(1); }
    var B = await openPage(9412);
    await B.send('Page.navigate', { url: BASE });
    if (!await waitReady(B, 20000)) console.log('    [警告] B 页面未在 20s 内就绪');
    await sleep(9000);   // 留足信令握手时间（chair 抢注最长 8s 判超时）

    var b0 = await evalJson(B, ST, 'B');
    log('B 先开并抢占到公告板（chair）', b0.role === 'chair', 'role=' + b0.role + ' avail=' + b0.avail);

    // ---------- 第二步：A 后开并建房 —— 此时 A 必然只能是 client ----------
    launch(9411, '/tmp/lobby_e2e_A');
    if (!await waitPort(9411)) { console.log('❌ A 浏览器未就绪'); cleanup(); process.exit(1); }
    var A = await openPage(9411);
    await A.send('Page.navigate', { url: BASE });
    if (!await waitReady(A, 20000)) console.log('    [警告] A 页面未在 20s 内就绪');
    await sleep(5000);

    var clickRes = await evaluate(A, '(function(){var n=document.getElementById("nameInput"); if(n){n.value="房主A"; n.dispatchEvent(new Event("input"));} var b=document.getElementById("createBtn"); if(!b) return "NO_BTN"; b.click(); return "OK";})()');
    if (clickRes !== 'OK') console.log('    [点击创建失败] ' + String(clickRes));
    await sleep(10000);

    var aS = await evalJson(A, 'JSON.stringify({code:(document.getElementById("roomCode")||{}).textContent, inGame: document.getElementById("game").classList.contains("active"), hall: (document.getElementById("hallTag")||{}).textContent, hallHidden: (document.getElementById("hallTag")||{classList:{contains:function(){return true;}}}).classList.contains("hidden")})', 'A');
    log('A 建房成功并进入牌桌', aS.inGame === true, '房间码=' + aS.code);

    var aL = await evalJson(A, ST, 'A');
    log('A 处于 client 角色（这正是旧版漏掉上报的场景）', aL.role === 'client', 'role=' + aL.role);
    // 版本判别器：refresh 是修复版才有的 API。若这里为 undefined，
    // 说明浏览器加载的是旧 lobby.js（缓存/回退失误），后面的断言都不作数。
    var verProbe = await evaluate(A, 'typeof (window.PokerLobby && window.PokerLobby.refresh)');
    log('页面确实加载了目标版本的 lobby.js', verProbe === 'function', 'PokerLobby.refresh=' + verProbe);
    log('A 页面的「大厅已上架」徽标可见且为成功态', aS.hallHidden === false && /已上架/.test(aS.hall || ''), 'hallTag=' + aS.hall);

    // ---------- 第三步：核心断言 —— chair 端是否收到了 A 上报的房间 ----------
    var bRooms = await evalJson(B, ST, 'B');
    var gotRoom = (bRooms.rooms || []).indexOf(String(aS.code || '').toUpperCase()) >= 0;
    log('chair(B) 已收到房主 A 上报的房间', gotRoom, 'chair 表内房间=' + JSON.stringify(bRooms.rooms || []));

    // ---------- 第四步：C 作为普通玩家打开首页，看列表 ----------
    launch(9413, '/tmp/lobby_e2e_C');
    if (await waitPort(9413)) {
      var C = await openPage(9413);
      await C.send('Page.navigate', { url: BASE });
      if (!await waitReady(C, 20000)) console.log('    [警告] C 页面未在 20s 内就绪');
      await sleep(26000);
      var cList = await evalJson(C, 'JSON.stringify({items: Array.prototype.map.call(document.querySelectorAll("#roomList .room-item"), function(e){return e.textContent;}), empty: (document.querySelector("#roomList .empty")||{}).textContent || "", role:(window.PokerLobby&&window.PokerLobby.__internals)?window.PokerLobby.__internals.state().role:null})', 'C');
      var cSt = await evalJson(C, ST, 'C');
      var bRooms2 = await evalJson(B, ST, 'B');
      var aSt2 = await evalJson(A, ST, 'A');
      console.log('    B  role=' + bRooms2.role + ' peerId=' + bRooms2.peerId + ' rooms=' + JSON.stringify(bRooms2.rooms || []) + ' clients=' + bRooms2.clients);
      console.log('    C  role=' + cSt.role + ' peerId=' + cSt.peerId + ' connPeer=' + cSt.connPeer + ' remote=' + JSON.stringify(cSt.remote || []));
      console.log('    A  role=' + aSt2.role + ' peerId=' + aSt2.peerId + ' connPeer=' + aSt2.connPeer);
      var found = (cList.items || []).some(function (t) { return /房主A/.test(t || ''); });
      log('新玩家 C 打开页面即看到这间房', found, (cList.items || []).join(' | ') || ('空态文案: ' + cList.empty));
      C.close();
    } else {
      log('新玩家 C 打开页面即看到这间房', false, 'C 浏览器未就绪');
    }

    A.close(); B.close();
  } catch (e) {
    console.log('❌ 执行异常:', e && e.message);
  }

  cleanup();
  var okCount = results.filter(function (r) { return r.ok; }).length;
  console.log('\n通过 ' + okCount + ' / ' + results.length);
  process.exit(okCount === results.length ? 0 : 2);
})();
