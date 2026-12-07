/*
 * qr-verify.js —— 验证页面上真实渲染出来的进房二维码能被扫出来
 *
 * 【为什么必须这么做】二维码是本轮"只有手机、没有电脑"场景的唯一保底路径。
 * 生成逻辑写错（静区缺失、模块被 CSS 拉伸、内容不对）在页面上看起来都"像个二维码"，
 * 但手机扫不出来 —— 这种错误无法靠肉眼或单元测试发现。
 *
 * 做法：headless 浏览器真实建房 → 从 canvas 取 PNG → 用 Apple Vision（iPhone 相机
 * 同一套识别引擎）解码 → 比对内容是否等于预期邀请链接。
 *
 * 用法：node tools/qr-verify.js [baseUrl]
 */
var http = require('http');
var { spawn, execFileSync } = require('child_process');
var fs = require('fs');

var BASE = process.argv[2] || 'http://127.0.0.1:8920/index.html';
var EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
var READER = '/tmp/qrread';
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
  var ws = new WebSocket(wsUrl), id = 0, pending = new Map();
  var ready = new Promise(function (res, rej) { ws.onopen = function () { res(); }; ws.onerror = function (e) { rej(e); }; });
  ws.onmessage = function (e) {
    var m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  return {
    ready: ready,
    send: function (method, params) {
      return new Promise(function (res) { var i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method: method, params: params || {} })); });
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
  dir = dir + '-' + Date.now();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
  var p = spawn(EDGE, [
    '--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + dir,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--no-sandbox',
    '--allow-loopback-in-peer-connection', '--ignore-certificate-errors', 'about:blank'
  ], { stdio: 'ignore' });
  procs.push(p);
  return p;
}
function cleanup() { procs.forEach(function (p) { try { p.kill('SIGKILL'); } catch (e) { } }); }

function decodePng(file) {
  try {
    var out = execFileSync(READER, [file], { encoding: 'utf8' }).trim();
    if (out.indexOf('DECODED:') === 0) return { ok: true, text: out.slice(8) };
    return { ok: false, text: out };
  } catch (e) { return { ok: false, text: 'READER_FAIL ' + (e.message || '') }; }
}

async function grabCanvas(page, sel, file) {
  var dataUrl = await evaluate(page, '(function(){var c=document.querySelector("' + sel + '");return c?c.toDataURL("image/png"):"";})()');
  if (typeof dataUrl !== 'string' || dataUrl.indexOf('data:image/png') !== 0) return { ok: false, text: 'NO_CANVAS(' + String(dataUrl).slice(0, 40) + ')' };
  fs.writeFileSync(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
  return decodePng(file);
}

(async function () {
  var results = [];
  function log(name, ok, note) {
    results.push({ ok: ok });
    console.log((ok ? '✅ ' : '❌ ') + name + (note ? '  — ' + note : ''));
  }
  try {
    if (!fs.existsSync(READER)) { console.log('❌ 缺少解码器 ' + READER); process.exit(1); }
    console.log('=== 扫码进房验证（Vision 解码真实 canvas）===');
    console.log('目标页面:', BASE, '\n');

    launch(9421, '/tmp/qr_verify');
    if (!await waitPort(9421)) { console.log('❌ 浏览器未就绪'); cleanup(); process.exit(1); }
    var A = await openPage(9421);
    await A.send('Page.navigate', { url: BASE });
    await sleep(4000);

    var libOk = await evaluate(A, 'typeof window.qrcode');
    log('二维码库已加载', libOk === 'function', 'typeof qrcode=' + libOk);

    // 建房
    await evaluate(A, '(function(){var n=document.getElementById("nameInput"); if(n){n.value="房主A"; n.dispatchEvent(new Event("input"));} var b=document.getElementById("createBtn"); if(b) b.click(); return 1;})()');
    await sleep(7000);

    var code = await evaluate(A, '(document.getElementById("roomCode")||{}).textContent');
    log('建房成功', /^[A-Z0-9]{6}$/.test(String(code || '')), '房间码=' + code);

    // ---- 等待室内的二维码 ----
    var small = await grabCanvas(A, '#qrCanvas', '/tmp/qr_wait.png');
    var expect = null;
    try { expect = new URL(BASE); } catch (e) { }
    var expectedUrl = expect ? (expect.origin + expect.pathname + '?code=' + encodeURIComponent(String(code))) : null;
    log('等待室二维码可被扫出', small.ok, small.ok ? small.text : small.text);
    log('等待室二维码内容正确（含房间码）', small.ok && String(small.text).indexOf('code=' + code) >= 0, '期望含 code=' + code);

    // ---- 弹窗内的大二维码 ----
    await evaluate(A, 'document.getElementById("qrBtn").click(); 1');
    await sleep(900);
    var big = await grabCanvas(A, '#qrBigCanvas', '/tmp/qr_modal.png');
    log('弹窗大二维码可被扫出', big.ok, big.ok ? big.text : big.text);
    log('弹窗大二维码内容正确', big.ok && String(big.text).indexOf('code=' + code) >= 0, '期望含 code=' + code);
    log('两处二维码内容一致', small.ok && big.ok && small.text === big.text);

    // ---- 扫码后的自动加入链路：直接用该链接打开第二个页面 ----
    if (big.ok) {
      var B = await openPage(9421);
      await B.send('Page.navigate', { url: big.text });
      await sleep(9000);
      var joined = await evaluate(B, 'JSON.stringify({inGame: document.getElementById("game").classList.contains("active"), code:(document.getElementById("roomCode")||{}).textContent, msg:(document.getElementById("lobbyMsg")||{}).textContent})');
      var j = {};
      try { j = JSON.parse(joined || '{}'); } catch (e) { }
      log('扫到的链接能自动进房（无需任何输入）', j.inGame === true, 'inGame=' + j.inGame + ' code=' + j.code + ' msg=' + (j.msg || ''));
      B.close();
    }

    A.close();
  } catch (e) {
    console.log('❌ 执行异常:', e && e.message);
  }
  cleanup();
  var okCount = results.filter(function (r) { return r.ok; }).length;
  console.log('\n通过 ' + okCount + ' / ' + results.length);
  process.exit(okCount === results.length ? 0 : 2);
})();
