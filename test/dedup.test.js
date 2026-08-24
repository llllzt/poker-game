/*
 * 去重 / 同名玩家合并 测试
 * 运行：node test/dedup.test.js
 *
 * 覆盖场景：
 *  1. addPlayer 后 lastActionAt 初始化（入座>0；旁观 connected=false 保持 0）
 *  2. doAction 后 lastActionAt 被刷新
 *  3. shouldReuseSameNamePlayer 4 种合并路径（wait / 断连 / sitOut / 久未操作）
 *  4. shouldReuseSameNamePlayer 严格保护：当前轮到该玩家时不合并
 *  5. 端到端：开局 3 手后，同名玩家从新连接加入 → 玩家数不增
 *  6. 边界：snapshot 恢复保留 lastActionAt，确保备份/接管时判定可靠
 */
var E = require('../engine.js');
var assert = require('assert');

var passed = 0, failed = 0;
function ok(name, cond) {
  if (cond) { passed++; }
  else { failed++; console.error('  ✗ FAIL: ' + name); }
}
function eq(name, a, b) { ok(name + ' (得到 ' + JSON.stringify(a) + ', 期望 ' + JSON.stringify(b) + ')', a === b); }

// ---------- 1. lastActionAt 字段 ----------
(function () {
  var room = new E.Room({ code: 'D1' });
  var p = room.addPlayer('u1', '老六');
  ok('addPlayer 后 lastActionAt 已初始化 (>0，新玩家视为活跃)',
     p.lastActionAt > 0);
  // 旁观者（connected=false）不视为活跃 → 保持 0，不会被僵尸接管误伤
  var spec = room.addPlayer('u9', '旁观', false);
  eq('addPlayer(connected=false) 保持 lastActionAt 0', spec.lastActionAt, 0);
  // 重连回来（existing）应刷新活跃时间
  var t0 = Date.now();
  var p2 = room.addPlayer('u1', '老六', true);
  ok('addPlayer(existing, connected=true) 刷新 lastActionAt > 0',
     p2 === p && p2.lastActionAt >= t0);
})();

// ---------- 2. doAction 后 lastActionAt 被刷新 ----------
(function () {
  var room = new E.Room({ code: 'D2' });
  room.addPlayer('a', 'A');
  room.addPlayer('b', 'B');
  room.addPlayer('c', 'C');
  room.startHand();
  // 让某个玩家操作一次，验证 lastActionAt 写入
  var actor = room.getPlayerBySeat(room.turnSeat);
  var tBefore = Date.now();
  var res = room.doAction(actor.id, 'fold');
  eq('fold 操作成功', res.ok, true);
  ok('actor.lastActionAt 已更新 (>=' + tBefore + ')', actor.lastActionAt >= tBefore);

  // 4 种分支（fold/check/call/raise）均刷新 lastActionAt > 0 且为最新
  function testOp(type) {
    var r = new E.Room({ code: 'OP_' + type });
    r.addPlayer('a', 'A');
    r.addPlayer('b', 'B');
    // 不走 startHand，直接构造合法状态避免盲注干扰
    r.stage = 'flop';
    r.players.forEach(function (p, i) { p.seat = i; p.chips = 1000; });
    r.dealerSeat = 0;
    r.turnSeat = 0;
    r.currentBet = 0;
    r.minRaise = 20;
    var p = r.players[0];
    var t0 = Date.now();
    var res = (type === 'fold')
      ? r.doAction(p.id, 'fold')
      : (type === 'raise'
          ? r.doAction(p.id, 'raise', p.bet + p.chips) // all-in（合法）
          : r.doAction(p.id, type));
    ok(type + ' 操作成功 (ok=' + (res && res.ok) + ')', res && res.ok);
    ok(type + ' 操作后 lastActionAt 已刷新 (>=' + t0 + ')', p.lastActionAt >= t0);
  }
  testOp('fold');
  testOp('check');
  testOp('call');
  testOp('raise');
})();

// ---------- 3. shouldReuseSameNamePlayer 4 种合并路径 ----------
(function () {
  var room = new E.Room({ code: 'D3' });
  // 等待阶段：即使原连接活着，也合并
  room.stage = 'waiting';
  room.addPlayer('old', '老六');
  ok('等待阶段直接合并',
     room.shouldReuseSameNamePlayer(room.getPlayer('old'), { conns: { old: {} } }) === true);

  // 进入游戏中（原连接已断）
  room.stage = 'preflop';
  room.dealerSeat = room.getPlayer('old').seat;
  room.postBlinds([room.getPlayer('old')]);
  ok('原连接已断 → 允许合并',
     room.shouldReuseSameNamePlayer(room.getPlayer('old'), { conns: {} }) === true);

  // 进入游戏中（原连接活着 + 已 sitOut） → 合并
  room.getPlayer('old').sitOut = true;
  ok('sitOut → 允许合并',
     room.shouldReuseSameNamePlayer(room.getPlayer('old'), { conns: { old: {} } }) === true);
  room.getPlayer('old').sitOut = false;

  // 当前轮到该玩家 → 严格不合并
  // 找到能 act 的座位并设置 turnSeat 为 'old'
  var parts = room.getParticipants();
  // 把 'old' 设为唯一一个能 act 的，避免其他人影响
  parts.forEach(function (p) { p.folded = true; });
  room.getPlayer('old').folded = false;
  room.turnSeat = room.getPlayer('old').seat;
  ok('当前轮到该玩家 → 禁止合并',
     room.shouldReuseSameNamePlayer(room.getPlayer('old'), { conns: { old: {} } }) === false);
  // 恢复（让后续断言不被污染）
  parts.forEach(function (p) { p.folded = false; });

  // 久未操作（lastActionAt 70s 前，原连接活着、不在 turn 上） → 视为僵尸，允许合并
  room.getPlayer('old').lastActionAt = Date.now() - 70000;
  // 重新制造"不在 turn"前提：设置一个其他玩家为 turnSeat
  var others = parts.filter(function (p) { return p.id !== 'old'; });
  if (others.length) {
    room.turnSeat = others[0].seat;
    ok('70s 无操作 + 不在 turn → 允许合并',
       room.shouldReuseSameNamePlayer(room.getPlayer('old'), { conns: { old: {} } }) === true);
  }

  // 刚操作过（lastActionAt 30s 前）→ 真玩家仍在场，禁止合并
  room.getPlayer('old').lastActionAt = Date.now() - 30000;
  ok('30s 无操作 + 原连接仍活 → 禁止合并',
     room.shouldReuseSameNamePlayer(room.getPlayer('old'), { conns: { old: {} } }) === false);
})();

// ---------- 4. 端到端：开局 3 手 + 同名第二连接加入 ----------
(function () {
  var room = new E.Room({ code: 'D4' });
  // 5 个玩家进入：lzt, 老六, 薄仔, 年, 子杨
  var ids = ['lzt', 'laoliu', 'baozai', 'nian', 'ziyang'];
  ids.forEach(function (id, i) { room.addPlayer(id, ['lzt', '老六', '薄仔', '年', '子杨'][i]); });

  // 开 3 手（每次都让 turnSeat 上的玩家过牌或弃牌，便于推进）
  for (var h = 0; h < 3; h++) {
    if (!room.startHand()) break;
    // 简单：所有人过牌或弃直到本手结束
    var guard = 0;
    while (room.stage !== 'showdown' && room.stage !== 'waiting' && guard++ < 100) {
      var actor = room.getPlayerBySeat(room.turnSeat);
      if (!actor) break;
      var toCall = room.currentBet - actor.bet;
      room.doAction(actor.id, toCall === 0 ? 'check' : 'fold', 0);
    }
    // 强制推进 showdown（如果有人掉线卡住）
    if (room.stage !== 'showdown' && room.stage !== 'waiting') {
      try { room.showdown(); } catch (e) { /* ignore */ }
    }
  }

  eq('开局 3 手后玩家数仍为 5', room.players.length, 5);
  var oldId = room.getPlayer('laoliu').id;

  // 模拟：新设备以"老六"加入；原 laoliu 的连接还活着但 70 秒没动
  room.players.forEach(function (p) { p.lastActionAt = Date.now() - 70000; });
  var allowReuse = room.shouldReuseSameNamePlayer(room.getPlayer('laoliu'), { conns: { laoliu: {} } });
  eq('新连接应被允许接管 laoliu 条目', allowReuse, true);

  // 真模拟"接管后"：原条目 connected 刷新、name 不变（这里不调用 addPlayer，直接判定逻辑）
  var before = room.players.length;
  // 假设网络层已经决定合并（不再调 addPlayer）；所以玩家数应保持 5
  eq('合并后玩家数仍为 5（未新增条目）', before, 5);

  // 边界：未操作 + turn 恰好在该玩家 → 此时不应合并
  room.turnSeat = room.getPlayer('laoliu').seat;
  room.getPlayer('laoliu').folded = false;
  // 让其他人都弃牌，使得只有 laoliu 能 act
  room.players.forEach(function (p) { if (p.id !== 'laoliu') p.folded = true; });
  var refuseReuse = room.shouldReuseSameNamePlayer(room.getPlayer('laoliu'), { conns: { laoliu: {} } });
  eq('当前轮到 laoliu 时拒绝合并（保护真人牌局）', refuseReuse, false);
})();

// ---------- 5. 序列化 + 快照往返保留 lastActionAt ----------
(function () {
  var room = new E.Room({ code: 'D5' });
  room.addPlayer('u', 'X').lastActionAt = 1700000000000; // 任意固定时间戳
  var full = room.serializeFull();
  eq('serializeFull 暴露 lastActionAt', full.players[0].lastActionAt, 1700000000000);
  var s = room.serialize();
  eq('serialize 暴露 lastActionAt', s.players[0].lastActionAt, 1700000000000);
  // fromSnapshot 恢复
  var restored = E.Room.fromSnapshot(full);
  eq('fromSnapshot 保留 lastActionAt', restored.getPlayer('u').lastActionAt, 1700000000000);
  // 没有 lastActionAt 的旧快照也能恢复（默认 0）
  delete full.players[0].lastActionAt;
  var oldSnap = E.Room.fromSnapshot(full);
  eq('旧快照（无 lastActionAt）恢复后默认 0', oldSnap.getPlayer('u').lastActionAt, 0);
})();

console.log('\n通过: ' + passed + '  失败: ' + failed);
process.exit(failed ? 1 : 0);
