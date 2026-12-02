/*
 * 移动端 / 同 WiFi 场景回归测试
 *
 * 覆盖 net.js 的 ICE 配置。背景：
 *   PeerJS 默认 ICE 服务器是 Google STUN（stun.l.google.com），国内不可达时
 *   ICE 收集会一直等到超时，即使同一 WiFi 的 host candidate 早已可用，玩家也会
 *   感觉"进房间等了半天"。因此默认改为国内可达 STUN，并提供 ?lan=1 走纯本地候选。
 *
 * 说明：视口测量、布局重算、轮到你脉冲等 DOM 相关行为在 smoke.test.js 中覆盖。
 */
var E = require('../engine.js');

var passed = 0, failed = 0;
function ok(label, cond) {
  if (cond) { passed++; }
  else { failed++; console.log('  ✗ FAIL: ' + label); }
}

// net.js 是 IIFE(window)，顶层只取 window.PokerEngine / window.Peer，
// 因此可以给每个用例构造独立的 window 来切换 location.search 后重新加载。
function loadNet(search) {
  var store = {};
  var win = {
    PokerEngine: E,
    Peer: function PeerStub() { },      // 顶层仅取引用，不会实例化
    location: { origin: 'http://localhost', pathname: '/', search: search || '' },
    localStorage: {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
      setItem: function (k, v) { store[k] = String(v); },
      removeItem: function (k) { delete store[k]; }
    }
  };
  var prevWindow = global.window;
  global.window = win;
  try {
    delete require.cache[require.resolve('../net.js')];
    require('../net.js');
  } finally {
    global.window = prevWindow;
  }
  return win.PokerNet;
}

// ---------- 1. 默认 ICE：国内可达 STUN，且不含 Google ----------
(function () {
  var net = loadNet('');
  ok('net 暴露内部构造器以便验证 ICE 配置', !!(net && net.__internals && net.__internals.iceOpts));
  var ice = net.__internals.iceOpts();
  ok('默认配置带 iceServers', Array.isArray(ice.iceServers) && ice.iceServers.length > 0);
  var urls = (ice.iceServers || []).map(function (s) { return s.urls; }).join(' ');
  ok('默认 STUN 不含 Google（国内不可达，会拖慢 ICE 收集）',
    !/l\.google\.com|google\.com/i.test(urls));
  ok('默认 STUN 指向国内可达服务', /miwifi\.com|bilibili\.com/.test(urls));
  ok('开启 candidate pool 以加速首连', ice.iceCandidatePoolSize >= 1);
})();

// ---------- 2. ?lan=1：纯本地候选（同一 WiFi 秒连） ----------
(function () {
  var net = loadNet('?lan=1');
  var ice = net.__internals.iceOpts();
  ok('lan=1 时清空 ICE 服务器（只走局域网 host candidate）',
    Array.isArray(ice.iceServers) && ice.iceServers.length === 0);
})();

// ---------- 3. ?lan=true 同样生效 ----------
(function () {
  var net = loadNet('?lan=true');
  var ice = net.__internals.iceOpts();
  ok('lan=true 同样清空 ICE 服务器', ice.iceServers.length === 0);
})();

// ---------- 4. ?lan=0 不应误判 ----------
(function () {
  var net = loadNet('?lan=0');
  var ice = net.__internals.iceOpts();
  ok('lan=0 保持默认 STUN（不误判为局域网模式）', ice.iceServers.length > 0);
})();

// ---------- 5. 查询参数解析（自建信令覆盖） ----------
(function () {
  var net = loadNet('?peerhost=signal.example.com&peerport=8443&peerpath=/peer&peersecure=0&lan=1');
  var q = net.__internals.queryParams();
  ok('解析 peerhost', q.peerhost === 'signal.example.com');
  ok('解析 peerport', q.peerport === '8443');
  ok('解析 peerpath', q.peerpath === '/peer');
  ok('自定义信令参数与 lan 开关可共存', net.__internals.iceOpts().iceServers.length === 0);
})();

// ---------- 6. 无 location.search 时不抛异常（Node / 非常规环境） ----------
(function () {
  var net = loadNet('');
  var q = net.__internals.queryParams();
  ok('空查询串返回空对象且不抛异常', !!q && typeof q === 'object' && !q.peerhost);
})();

console.log('\n通过: ' + passed + '  失败: ' + failed);
process.exit(failed ? 1 : 0);
