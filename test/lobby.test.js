/*
 * lobby.test.js —— 在线房间大厅（公告板）的独立测试
 *
 * 做法：用 vm 把 lobby.js 加载成多个互相隔离的「节点」，共用一个模拟的
 * PeerJS 信令表 + 数据连接，从而在 Node 里真实跑通：
 *   选举 → 房主注册 → 推送给客户端 → 过期清理 → 信令故障降级
 *
 * 这层逻辑没法靠"看代码"保证正确：它涉及固定 id 抢占、双端消息、TTL、降级，
 * 而这些正是"加不进房间"最容易出问题的地方。
 */
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else {
    failed++;
    console.log('  ✗ ' + name + (extra !== undefined ? '  ← ' + JSON.stringify(extra) : ''));
  }
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// ---------------- 模拟 PeerJS：信令表 + 数据连接 ----------------
var peers = {};          // id -> FakePeer（模拟信令服务器上的 id 占用）
var autoSeq = 0;
var failMode = null;     // 'server-error' 时所有 peer 建连失败（模拟信令不可用）

function Conn(owner, partner) {
  this.owner = owner;
  this.partner = partner;
  this.open = false;
  this._h = {};
}
Conn.prototype.on = function (ev, fn) { (this._h[ev] = this._h[ev] || []).push(fn); };
Conn.prototype._fire = function (ev, arg) {
  var hs = (this._h[ev] || []).slice();
  for (var i = 0; i < hs.length; i++) { try { hs[i](arg); } catch (e) { } }
};
Conn.prototype.send = function (msg) {
  var p = this.partner;
  setTimeout(function () { if (p) p._fire('data', msg); }, 1);
};
Conn.prototype.close = function () { this.open = false; this._fire('close'); };
Conn.prototype._emitError = function () { this._fire('error'); };

function makeConn(a, b) {
  var ca = new Conn(a, b), cb = new Conn(b, a);
  ca.partner = cb; cb.partner = ca;
  setTimeout(function () {
    ca.open = true; cb.open = true;
    ca._fire('open');             // 发起方：open
    b._fire('connection', cb);    // 接收方：connection
  }, 1);
  return ca;
}

function FakePeer(id) {
  var self = this;
  self.id = id || ('auto' + (++autoSeq));
  self.destroyed = false;
  self._h = {};
  setTimeout(function () {
    if (self.destroyed) return;
    if (failMode === 'server-error') { self._fire('error', { type: 'server-error' }); return; }
    if (peers[self.id] && peers[self.id] !== self) {
      self._fire('error', { type: 'unavailable-id' });   // id 已被人占用
      return;
    }
    peers[self.id] = self;
    self._fire('open');
  }, 1);
}
FakePeer.prototype.on = function (ev, fn) { (this._h[ev] = this._h[ev] || []).push(fn); };
FakePeer.prototype._fire = function (ev, arg) {
  var hs = (this._h[ev] || []).slice();
  for (var i = 0; i < hs.length; i++) { try { hs[i](arg); } catch (e) { } }
};
FakePeer.prototype.connect = function (remoteId) {
  var self = this, target = peers[remoteId];
  if (!target) {
    // 远端不存在：PeerJS 会在发起方 peer 上抛 peer-unavailable
    setTimeout(function () { self._fire('error', { type: 'peer-unavailable' }); }, 1);
    return new Conn(self, null);
  }
  return makeConn(self, target);
};
FakePeer.prototype.destroy = function () {
  this.destroyed = true;
  if (peers[this.id] === this) delete peers[this.id];
};

// ---------------- 把 lobby.js 加载成独立节点 ----------------
var LOBBY_SRC = fs.readFileSync(path.join(__dirname, '..', 'lobby.js'), 'utf8');

function makeNode() {
  var sandbox = {
    console: console, Date: Date, Math: Math, Object: Object, Array: Array,
    String: String, Number: Number, parseInt: parseInt, JSON: JSON, Promise: Promise,
    Error: Error, setTimeout: setTimeout, clearTimeout: clearTimeout,
    setInterval: setInterval, clearInterval: clearInterval
  };
  sandbox.window = sandbox;
  sandbox.PokerNet = { __internals: { newPeer: function (id) { return new FakePeer(id); } } };
  vm.createContext(sandbox);
  vm.runInContext(LOBBY_SRC, sandbox, { filename: 'lobby.js' });
  return sandbox.PokerLobby;
}

// ---------------- 测试 ----------------
(async function () {
  console.log('\n=== lobby.test.js · 在线房间大厅 ===\n');

  // ---------- 1. 选举：首个打开的节点抢到公告板，成为主持人 ----------
  var A = makeNode();
  var aSeen = null;
  A.watch(function (rooms, meta) { aSeen = { rooms: rooms, meta: meta }; });
  await sleep(30);

  ok('首个节点成为主持人', A.__internals.state().role === 'chair', A.__internals.state().role);
  ok('大厅标记为可用', A.__internals.state().available === true);
  ok('watch 立即回调一次（不等第一次推送）', aSeen !== null);
  ok('初始房间列表为空数组（不是 undefined）', Array.isArray(aSeen.rooms) && aSeen.rooms.length === 0);

  // ---------- 2. 第二个节点：id 被占用 → 自动降为客户端接入 ----------
  var B = makeNode();
  var bRooms = null;
  B.watch(function (rooms) { bRooms = rooms; });
  await sleep(60);

  ok('第二个节点成为客户端', B.__internals.state().role === 'client', B.__internals.state().role);
  ok('客户端标记为可用', B.__internals.state().available === true);
  ok('客户端拿到初始列表', Array.isArray(bRooms) && bRooms.length === 0, bRooms);

  // ---------- 3. 房主注册 → 主持人本地可见 ----------
  var unpubA = A.publish(function () {
    return { code: 'abc123', name: '周五夜局', count: 3, stage: 'preflop' };
  });
  await sleep(30);

  var snapA = A.snapshot();
  ok('主持人本地写入房主房间', snapA.length === 1, snapA);
  ok('房间码统一大写', snapA[0] && snapA[0].code === 'ABC123', snapA[0]);
  ok('房间名保留', snapA[0] && snapA[0].name === '周五夜局');
  ok('人数保留', snapA[0] && snapA[0].count === 3);
  ok('阶段保留', snapA[0] && snapA[0].stage === 'preflop');

  // ---------- 4. 主持人推送 → 客户端看到房间 ----------
  await sleep(40);
  ok('客户端收到推送的房间', Array.isArray(bRooms) && bRooms.length === 1 && bRooms[0].code === 'ABC123', bRooms);

  // ---------- 5. 客户端侧房主注册（客户端也能开房）→ 主持人收到 ----------
  var unpubB = B.publish(function () {
    return { code: 'XYZ789', name: 'B 的局', count: 1, stage: 'waiting' };
  });
  await sleep(60);

  var snapA2 = A.snapshot();
  ok('客户端注册的房间出现在主持人列表', snapA2.length === 2, snapA2);
  ok('两个房间按房间码稳定升序', snapA2[0].code === 'ABC123' && snapA2[1].code === 'XYZ789', snapA2.map(function (r) { return r.code; }));

  // ---------- 6. 心跳更新人数与阶段（不新增条目） ----------
  unpubB();
  await sleep(30);
  var unpubB2 = B.publish(function () {
    return { code: 'XYZ789', name: 'B 的局', count: 5, stage: 'showdown' };
  });
  await sleep(60);
  var rB = A.snapshot().filter(function (r) { return r.code === 'XYZ789'; })[0];
  ok('重复注册更新人数而非新增条目', A.snapshot().length === 2 && rB && rB.count === 5, A.snapshot());
  ok('重复注册更新阶段', rB && rB.stage === 'showdown');

  // ---------- 7. 注销：关房后立刻从列表消失 ----------
  unpubA();
  await sleep(30);
  ok('注销后房间从主持人列表移除', A.snapshot().filter(function (r) { return r.code === 'ABC123'; }).length === 0, A.snapshot());

  // ---------- 8. 过期清理：房主崩溃未注销时按 TTL 回收 ----------
  var st = A.__internals.state();
  st.rooms['XYZ789'].lastSeen = Date.now() - (A.__internals.ttl + 1000);
  var snapExpired = A.snapshot();
  ok('超过 TTL 未心跳的房间被清理', snapExpired.length === 0, snapExpired);
  ok('过期房间真的从表中删除（不是仅过滤）', !st.rooms['XYZ789']);

  // ---------- 9. 字段清洗：脏数据不能污染列表 ----------
  var fakeC = new Conn(null, null); fakeC.open = true;
  A.__internals.onChairData(fakeC, {
    type: 'register',
    room: { code: 'q1', name: new Array(60).join('长'), count: 'abc', stage: null }
  });
  var dirty = A.snapshot().filter(function (r) { return r.code === 'Q1'; })[0];
  ok('房间码大写规范化', !!dirty);
  ok('非法人数归零', dirty && dirty.count === 0, dirty);
  ok('空阶段回落为 waiting', dirty && dirty.stage === 'waiting');
  ok('超长房间名被截断', dirty && dirty.name.length <= 20, dirty && dirty.name.length);

  // ---------- 10. 监听取消：取消后不再收到回调 ----------
  var callCount = 0;
  var off = A.watch(function () { callCount++; });
  await sleep(20);
  var before = callCount;
  off();
  A.publish(function () { return { code: 'Z9', name: 'z', count: 1, stage: 'waiting' }; });
  await sleep(30);
  ok('取消监听后不再回调', callCount === before, { before: before, after: callCount });

  // ---------- 11. 信令不可用 → 整体降级（不阻塞手输房间码） ----------
  failMode = 'server-error';
  var C = makeNode();
  var cSeen = null;
  C.watch(function (rooms, meta) { cSeen = { rooms: rooms, meta: meta }; });
  await sleep(40);
  ok('信令不通时标记为不可用', C.__internals.state().available === false, C.__internals.state());
  ok('信令不通时不强行充当主持人', C.__internals.state().role === null, C.__internals.state().role);
  ok('降级时仍回调一次（UI 可提示改用手输码）', cSeen !== null && cSeen.meta.available === false, cSeen);
  C.destroy();
  failMode = null;

  // ---------- 12. destroy 释放固定 id，让下一个节点能接任 ----------
  A.destroy();
  await sleep(20);
  var chairId = A.LOBBY_ID;
  ok('主持人 destroy 后固定 id 被释放', !peers[chairId]);

  var D = makeNode();
  D.watch(function () { });
  await sleep(40);
  ok('下一个节点能接任主持人', D.__internals.state().role === 'chair', D.__internals.state().role);

  D.destroy(); B.destroy();

  console.log('\n通过: ' + passed + '  失败: ' + failed);
  process.exit(failed ? 1 : 0);
})();
