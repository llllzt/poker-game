/*
 * 稳定性 / 战绩 / 时钟 新增测试
 * 运行：node test/stability.test.js
 *
 * 覆盖：
 *  1. raise 金额守卫：undefined / NaN / 字符串 → 报错且不污染筹码状态
 *  2. MAX_PLAYERS 满员：第 11 人返回 null，玩家数保持上限
 *  3. serialize timeLeft 防御：turnStartedAt=NaN 时 timeLeft 仍为有限非负值
 *  4. 时钟统一：serialize 暴露 turnDeadline / serverNow，且二者满足 deadline=now+turnTime*1000
 *  5. 战绩 stats：hands / wins / won 累计正确，并经序列化与快照往返保留
 */
var E = require('../engine.js');
var passed = 0, failed = 0;
function ok(name, cond) {
  if (cond) { passed++; }
  else { failed++; console.error('  ✗ FAIL: ' + name); }
}
function eq(name, a, b) { ok(name + ' (得到 ' + JSON.stringify(a) + ', 期望 ' + JSON.stringify(b) + ')', a === b); }

// ---------- 1. raise 金额守卫 ----------
(function () {
  var r = new E.Room({ code: 'S1' });
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  r.stage = 'flop';
  r.players.forEach(function (p, i) { p.seat = i; p.chips = 1000; });
  r.dealerSeat = 0; r.turnSeat = 0; r.currentBet = 0; r.minRaise = 20;
  var p = r.players[0];
  ok('raise undefined → 报错', !!r.doAction(p.id, 'raise', undefined).error);
  ok('raise NaN → 报错', !!r.doAction(p.id, 'raise', NaN).error);
  ok('raise "abc" → 报错', !!r.doAction(p.id, 'raise', 'abc').error);
  eq('非法 raise 后筹码未被污染（仍有限值）', isNaN(p.chips), false);
  var good = r.doAction(p.id, 'raise', p.bet + p.chips); // 全下（合法）
  ok('合法 raise(全下) 仍成功', good && good.ok);
})();

// ---------- 2. MAX_PLAYERS 满员上限 ----------
(function () {
  var r = new E.Room({ code: 'S2' });
  for (var i = 0; i < E.MAX_PLAYERS; i++) ok('加入第 ' + (i + 1) + ' 人成功', !!r.addPlayer('p' + i, 'P' + i));
  var extra = r.addPlayer('overflow', 'X');
  eq('超过上限返回 null', extra, null);
  eq('玩家数保持上限 ' + E.MAX_PLAYERS, r.players.length, E.MAX_PLAYERS);
})();

// ---------- 3. serialize timeLeft 防御 ----------
(function () {
  var r = new E.Room({ code: 'S3' });
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  r.startHand();
  r.turnStartedAt = NaN; // 模拟异常时间戳
  var s = r.serialize('a');
  ok('timeLeft 不为 NaN', !isNaN(s.timeLeft));
  ok('timeLeft >= 0', s.timeLeft >= 0);
})();

// ---------- 4. 时钟统一（turnDeadline / serverNow） ----------
(function () {
  var r = new E.Room({ code: 'S4' });
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  var sw = r.serialize('a');
  eq('等待阶段 turnDeadline=0', sw.turnDeadline, 0);
  ok('等待阶段 serverNow>0', sw.serverNow > 0);
  r.startHand();
  var sg = r.serialize('a');
  ok('游戏中 turnDeadline>0', sg.turnDeadline > 0);
  ok('turnDeadline = serverNow + turnTime*1000（容差<60ms）',
    Math.abs(sg.turnDeadline - (sg.serverNow + r.turnTime * 1000)) < 60);
})();

// ---------- 5. 战绩 stats 累计 + 序列化/快照保留 ----------
(function () {
  var r = new E.Room({ code: 'S5' });
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  r.startHand();
  var guard = 0;
  while (r.stage !== 'showdown' && guard++ < 100) {
    var actor = r.getPlayerBySeat(r.turnSeat);
    if (!actor) break;
    var toCall = r.currentBet - actor.bet;
    r.doAction(actor.id, toCall === 0 ? 'check' : 'call', 0);
  }
  if (r.stage !== 'showdown') { try { r.showdown(); } catch (e) { } }
  ok('参与玩家 hands >= 1', (r.stats['a'] && r.stats['a'].hands) >= 1);
  var totalWins = (r.stats['a'] ? r.stats['a'].wins : 0) + (r.stats['b'] ? r.stats['b'].wins : 0);
  // 平分底池（双方牌力完全相同）时会产生 2 个赢家，故按实际结算结果校验，避免随机发牌导致的偶发失败
  var expectedWins = 0;
  if (r.lastResults && r.lastResults.pots) {
    var seenW = {};
    r.lastResults.pots.forEach(function (pot) {
      (pot.winners || []).forEach(function (id) { seenW[id] = true; });
    });
    expectedWins = Object.keys(seenW).length;
  }
  eq('本手赢家数与结算结果一致', totalWins, expectedWins);
  ok('本手至少产生 1 个赢家', totalWins >= 1);
  var winnerId = (r.stats['a'] && r.stats['a'].wins) ? 'a' : 'b';
  ok('赢家 won > 0', r.stats[winnerId].won > 0);

  // 序列化暴露战绩
  var s = r.serialize('a');
  var pa = s.players.filter(function (p) { return p.id === 'a'; })[0];
  eq('serialize 暴露 hands', pa.hands, r.stats['a'].hands);

  // 快照往返保留 stats
  var full = r.serializeFull();
  var restored = E.Room.fromSnapshot(full);
  eq('fromSnapshot 保留 stats.hands', restored.stats['a'].hands, r.stats['a'].hands);
  eq('fromSnapshot 保留 stats.won', restored.stats['a'].won, r.stats['a'].won);
})();

console.log('\n通过: ' + passed + '  失败: ' + failed);
process.exit(failed ? 1 : 0);
