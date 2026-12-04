/*
 * e2e.js —— 端到端连通性验证（真实浏览器、真实 PeerJS、真实 WebRTC）
 *
 * 为什么需要它：单元测试能证明状态机正确，但"两台手机能否互相找到并连上"
 * 取决于 PeerJS 信令 + ICE + DataChannel 这一整条真实链路。
 * 之前用 --dump-dom 的方式验证不了：headless 的 virtual-time 会加速定时器，
 * 却不等待真实网络握手，于是永远看到"未 open"。
 *
 * 做法：启动两个独立的 Chromium 实例（各自 user-data-dir），通过 CDP 控制：
 *   A 建房 → B 打开首页看房间列表 → B 点击加入 → 检查 A 是否看到 B 入座。
 *
 * 用法：node tools/e2e.js [baseUrl]
 */
var http = require('http');
var { spawn } = require('child_process');
var fs = require('fs');
var path = require('path');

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

var procs = [];
function launch(port, dir) {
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
    'about:blank'
  ], { stdio: 'ignore' });
  procs.push(p);
  return p;
}

function cleanup() {
  procs.forEach(function (p) { try { p.kill('SIGKILL'); } catch (e) { } });
}

(async function () {
  var results = [];
  function log(name, ok, note) {
    results.push({ name: name, ok: ok, note: note });
    console.log((ok ? '✅ ' : '❌ ') + name + (note ? '  — ' + note : ''));
  }

  try {
    console.log('=== 端到端连通性验证 ===');
    console.log('目标页面:', BASE);
    console.log('');

    launch(9411, '/tmp/e2e_roomA');
    launch(9412, '/tmp/e2e_roomB');

    if (!await waitPort(9411) || !await waitPort(9412)) {
      console.log('❌ 浏览器调试端口未就绪');
      cleanup(); process.exit(1);
    }
    log('两个浏览器实例已启动', true);

    // ---------- A：房主建房 ----------
    var A = await openPage(9411);
    await A.send('Page.navigate', { url: BASE });
    await sleep(3000);

    var aVer = await evaluate(A, 'document.querySelector(".version") ? document.querySelector(".version").textContent : ""');
    log('页面版本', /v2\.\d+\.\d+/.test(aVer || ''), aVer);

    var lobbyReady = await evaluate(A, 'document.querySelector("#lobby").classList.contains("active")');
    log('A 进入大厅', lobbyReady === true);

    // 填昵称 + 建房
    await evaluate(A, '(function(){var n=document.getElementById("nameInput"); n.value="房主A"; n.dispatchEvent(new Event("input")); document.getElementById("createBtn").click(); return 1;})()');
    await sleep(6000);

    var aState = await evaluate(A, 'JSON.stringify({code:(document.getElementById("roomCode")||{}).textContent, status:(document.getElementById("status")||{}).textContent, inGame: document.getElementById("game").classList.contains("active"), lobbyRole: (window.PokerLobby&&window.PokerLobby.__internals)?window.PokerLobby.__internals.state().role:null, lobbyAvail: (window.PokerLobby&&window.PokerLobby.__internals)?window.PokerLobby.__internals.state().available:null})');
    var aS = JSON.parse(aState || '{}');
    log('A 建房后进入牌桌', aS.inGame === true, '房间码=' + aS.code);
    log('A 的房主 peer 已就绪（状态含"就绪"）', /就绪/.test(aS.status || ''), aS.status);
    log('A 的在线大厅角色', aS.lobbyRole !== null, 'role=' + aS.lobbyRole + ' available=' + aS.lobbyAvail);

    // ---------- B：打开首页，看房间列表 ----------
    var B = await openPage(9412);
    await B.send('Page.navigate', { url: BASE });
    await sleep(7000);

    var bList = await evaluate(B, 'JSON.stringify({items: Array.prototype.map.call(document.querySelectorAll("#roomList .room-item"), function(e){return e.textContent;}), empty: (document.querySelector("#roomList .empty")||{}).textContent || "", role: (window.PokerLobby&&window.PokerLobby.__internals)?window.PokerLobby.__internals.state().role:null, avail: (window.PokerLobby&&window.PokerLobby.__internals)?window.PokerLobby.__internals.state().available:null})');
    var bS = JSON.parse(bList || '{}');
    log('B 的在线大厅已连通', bS.avail === true, 'role=' + bS.role + ' available=' + bS.avail);
    log('B 看到在线房间列表', (bS.items || []).length > 0, (bS.items || []).join(' | ') || ('空态: ' + bS.empty));

    // ---------- B：点击房间加入 ----------
    if ((bS.items || []).length > 0) {
      await evaluate(B, 'document.querySelector("#roomList .room-item").click(); 1');
    } else {
      // 列表没出来 → 退回手输码路径，验证另一种加入方式
      await evaluate(B, '(function(){var n=document.getElementById("nameInput"); n.value="玩家B"; document.getElementById("codeInput").value="' + (aS.code || '') + '"; document.getElementById("joinBtn").click(); return 1;})()');
      log('列表为空，改用手输房间码加入', true);
    }
    await sleep(16000);   // ICE 协商在本机环境实测约 9s，留足余量再判定

    // 读客户端连接诊断：定位卡在 peer / conn / ICE 哪一层
    var diag = await evaluate(B, '(window.__pokerDiag ? window.__pokerDiag() : null)');
    console.log('    B 连接诊断: ' + JSON.stringify(diag));

    var bState = await evaluate(B, 'JSON.stringify({inGame: document.getElementById("game").classList.contains("active"), status:(document.getElementById("status")||{}).textContent, waiting: document.getElementById("waiting") ? !document.getElementById("waiting").classList.contains("hidden") : null, seatNames: Array.prototype.map.call(document.querySelectorAll(".seat .pname"), function(e){return e.textContent;}), listNames: Array.prototype.map.call(document.querySelectorAll("#playerList li .pname"), function(e){return e.textContent;})})');
    var bS2 = JSON.parse(bState || '{}');
    log('B 成功进入牌局界面', bS2.inGame === true, 'status=' + bS2.status);
    var bNames = (bS2.seatNames || []).concat(bS2.listNames || []);
    log('B 侧能看到玩家（等待室或牌桌任一）', bNames.length > 0, bNames.join(', '));

    // ---------- B 侧 ICE 候选分布（判断 STUN 在浏览器里是否真的工作） ----------
    var iceInfo = await evaluate(B, '(window.PokerNetCheck ? window.PokerNetCheck.iceCheck(5000) : Promise.resolve({ok:false,note:"netcheck 未加载",cands:{},mdns:0})).then(function(r){ return JSON.stringify(r); })');
    var iceR = JSON.parse(iceInfo || '{}');
    console.log('    ICE 候选: ' + (iceR.ok ? '✅ ' : '❌ ') + iceR.note + '  (mDNS ' + (iceR.mdns || 0) + ')');

    // ---------- 若 B 未连上：深入定位断在哪一环 ----------
    if ((bS2.seatNames || []).length === 0) {
      console.log('\n--- 定位诊断 ---');

      // 诊断 1：B 页面能否再建一个 Peer（排除"多 Peer 并发被限流"）
      var probe = await evaluate(B, 'new Promise(function(res){ try { var p = new Peer({debug:0, config:{iceServers:[{urls:"stun:stun.chat.bilibili.com:3478"}]}}); var done=false; function fin(s){ if(!done){done=true; try{p.destroy();}catch(e){} res(s);} } p.on("open", function(){ fin("OPEN id=" + p.id); }); p.on("error", function(e){ fin("ERR type=" + (e&&e.type) + " msg=" + (e&&e.message)); }); setTimeout(function(){ fin("TIMEOUT open=" + p.open + " destroyed=" + p.destroyed); }, 10000); } catch(e) { res("THROW " + e.message); } })');
      log('B 页面可新建 Peer', /^OPEN/.test(String(probe)), String(probe));

      // 诊断 2：B 直接 connect 房主的 peer id，看是"找不到"还是"建不起通道"
      var direct = await evaluate(B, 'new Promise(function(res){ try { var id = "texas_' + (aS.code || '') + '"; var p = new Peer({debug:0, config:{iceServers:[{urls:"stun:stun.chat.bilibili.com:3478"}]}}); var done=false; function fin(s){ if(!done){done=true; try{p.destroy();}catch(e){} res(s);} } p.on("error", function(e){ fin("PEER_ERR type=" + (e&&e.type)); }); p.on("open", function(){ var c = p.connect(id, {reliable:true}); c.on("open", function(){ fin("CONN_OPEN 已连上房主"); }); c.on("error", function(e){ fin("CONN_ERR " + (e&&e.type)); }); setTimeout(function(){ fin("CONN_TIMEOUT state=" + (c&&c.peerConnection?c.peerConnection.iceConnectionState:"-")); }, 12000); }); setTimeout(function(){ fin("PEER_TIMEOUT open=" + p.open); }, 14000); } catch(e) { res("THROW " + e.message); } })');
      console.log('    （参考）B 另建 peer 直连房主: ' + String(direct));

      // 诊断 3：A 侧房主 peer 是否真的在信令服务器上（用第三方视角查这个 id 是否可达）
      var aPeerAlive = await evaluate(A, 'new Promise(function(res){ try { var p = new Peer({debug:0}); var done=false; function fin(s){ if(!done){done=true; try{p.destroy();}catch(e){} res(s);} } p.on("error", function(e){ fin("ERR " + (e&&e.type)); }); p.on("open", function(){ var c = p.connect("texas_' + (aS.code || '') + '", {reliable:true}); c.on("open", function(){ fin("SELF_REACHABLE 房主 id 可被连接"); }); c.on("error", function(e){ fin("SELF_ERR " + (e&&e.type)); }); setTimeout(function(){ fin("SELF_TIMEOUT"); }, 10000); }); } catch(e) { res("THROW " + e.message); } })');
      log('A 自己的房间 id 可被连接（自查）', /SELF_REACHABLE/.test(String(aPeerAlive)), String(aPeerAlive));
    }

    // ---------- A：确认看到了 B ----------
    await sleep(1500);
    var aSeats = await evaluate(A, 'JSON.stringify({names: Array.prototype.map.call(document.querySelectorAll(".seat .pname"), function(e){return e.textContent;}), waiting: Array.prototype.map.call(document.querySelectorAll("#playerList li .pname"), function(e){return e.textContent;})})');
    var aS2 = JSON.parse(aSeats || '{}');
    var allNames = (aS2.names || []).concat(aS2.waiting || []).join(',');
    log('A 侧看到玩家进入（含 B 的名字或人数增加）', /玩家B|玩家/.test(allNames) || (aS2.names || []).length >= 2, allNames);

    A.close(); B.close();
  } catch (e) {
    console.log('❌ 执行异常:', e && e.message);
  }

  cleanup();
  var okCount = results.filter(function (r) { return r.ok; }).length;
  console.log('\n通过 ' + okCount + ' / ' + results.length);
  process.exit(okCount === results.length ? 0 : 2);
})();
