/*
 * v2.3.0 玩家体验相关断言
 *  1. 开局安全阀（手牌进行中禁止重开）
 *  2. 破产单人补给（rebuy / allowRebuy）
 *  3. 主池 / 边池拆解（potBreakdown，仅 all-in 时展示）
 *  4. 自己牌型提示（myHandName，仅本人可见）
 *  5. 超时托管宽容（首次超时下一手自动回桌，连续超时保留挂机）
 *  6. 序列化 / 快照新增字段往返
 *
 * 说明：需要"手牌已结束"的状态时，直接置 stage='showdown'，
 *       避免在公共牌不足 5 张时走真实摊牌（best7 会返回 null）。
 */
var E = require('../engine.js');

var passed = 0, failed = 0;
function ok(label, cond) {
  if (cond) { passed++; }
  else { failed++; console.log('  ✗ FAIL: ' + label); }
}

// ---------- 1. 开局安全阀 ----------
(function () {
  var r = new E.Room({});
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  ok('安全阀：等待阶段可开局', r.startHand() === true);
  ok('安全阀：手牌进行中重开被拒绝', r.startHand() === false);
  ok('安全阀：拒绝时给出提示文案', /进行中/.test(r.message));
  r.stage = 'showdown';
  ok('安全阀：摊牌后可开下一手', r.startHand() === true);
})();

// ---------- 2. 破产补给 ----------
(function () {
  var r = new E.Room({ startingChips: 1000, bigBlind: 20 });
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  r.startHand();
  var a = r.getPlayer('a'), b = r.getPlayer('b');

  // 手牌进行中：任何补给都拒绝（防中途加筹码破坏牌局）
  b.chips = 0;
  ok('补给：手牌进行中拒绝', /进行中/.test(r.rebuy('b').error));

  // 进入牌间（摊牌后）
  r.stage = 'showdown';

  a.chips = 500;
  ok('补给：筹码未耗尽时拒绝', /未耗尽/.test(r.rebuy('a').error));

  a.chips = 0;
  var res = r.rebuy('a');
  ok('补给：破产后成功', !!(res && res.ok === true));
  ok('补给：补到起始筹码', a.chips === 1000);

  r.setAllowRebuy(false);
  ok('补给：房主关闭后拒绝', /关闭/.test(r.rebuy('b').error));

  r.setAllowRebuy(true);
  ok('补给：重新开启后可补', r.rebuy('b').ok === true);
  ok('补给：不存在玩家报错', /不存在/.test(r.rebuy('zz').error));
})();

// ---------- 3. 主池 / 边池 ----------
(function () {
  var r = new E.Room({});
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B'); r.addPlayer('c', 'C');
  r.startHand();
  r.getPlayer('a').totalBet = 100; r.getPlayer('a').allIn = true;
  r.getPlayer('b').totalBet = 300;
  r.getPlayer('c').totalBet = 300;
  r.pot = 700;
  var s = r.serialize('a');
  ok('主/边池：all-in 后拆出 2 个池', s.potBreakdown.length === 2);
  ok('主池 = 100×3 = 300', s.potBreakdown[0].amount === 300 && s.potBreakdown[0].label === '主池');
  ok('边池1 = 200×2 = 400', s.potBreakdown[1].amount === 400 && s.potBreakdown[1].label === '边池1');

  // 无人 all-in 时，各人 totalBet 不等只是下注未完成，不应显示分池
  var r2 = new E.Room({});
  r2.addPlayer('x', 'X'); r2.addPlayer('y', 'Y');
  r2.startHand();   // 小盲 10 / 大盲 20，totalBet 天然不等
  ok('主/边池：无 all-in 时不显示（避免把小盲/大盲差额误报为边池）', r2.serialize('x').potBreakdown.length === 0);
})();

// ---------- 4. 自己牌型提示 ----------
(function () {
  var r = new E.Room({});
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  r.startHand();
  ok('牌型：翻牌前不提示', r.serialize('a').myHandName === '');

  r.community = [{ r: 14, s: 0 }, { r: 7, s: 1 }, { r: 2, s: 2 }];
  r.getPlayer('a').hand = [{ r: 14, s: 1 }, { r: 9, s: 3 }];  // AA + 公牌 A → 一对
  r.getPlayer('b').hand = [{ r: 7, s: 0 }, { r: 2, s: 3 }];   // 77 22 + 公牌 → 两对
  ok('牌型：A 看到自己的一对', r.serialize('a').myHandName === '一对');
  ok('牌型：B 看到自己的两对（各按自己手牌计算）', r.serialize('b').myHandName === '两对');
  ok('牌型：非本局玩家无提示', r.serialize('nobody').myHandName === '');

  r.getPlayer('a').folded = true;
  ok('牌型：已弃牌不提示', r.serialize('a').myHandName === '');
})();

// ---------- 5. 超时托管宽容 ----------
(function () {
  var r = new E.Room({});
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  r.startHand();
  var a = r.getPlayer('a');

  a.sitOut = true; a.sitOutAuto = true; a.timeoutCount = 1;
  r.stage = 'showdown';
  r.startHand();
  ok('超时宽容：首次超时 → 下一手自动回桌', a.sitOut === false && a.sitOutAuto === false);
  ok('超时宽容：timeoutCount 保留（用于连续判定）', a.timeoutCount === 1);

  a.sitOut = true; a.sitOutAuto = true; a.timeoutCount = 2;
  r.stage = 'showdown';
  r.startHand();
  ok('超时宽容：连续 2 次超时 → 保持挂机', a.sitOut === true);

  // 主动挂机（非超时）不会被自动回桌
  var b = r.getPlayer('b');
  b.sitOut = true; b.sitOutAuto = false;
  r.stage = 'showdown';
  r.startHand();
  ok('超时宽容：手动挂机不自动回桌', b.sitOut === true);
})();

// ---------- 6. 序列化 / 快照新字段 ----------
(function () {
  var r = new E.Room({});
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  var s = r.serialize('a');
  ok('序列化：含 allowRebuy 默认开', s.allowRebuy === true);
  ok('序列化：含 autoNextMs', s.autoNextMs === E.AUTO_NEXT_MS);
  ok('序列化：摊牌前 showdownAt = 0', s.showdownAt === 0);
  ok('常量导出：AUTO_NEXT_MS = 8000', E.AUTO_NEXT_MS === 8000);

  r.stage = 'showdown'; r.showdownAt = Date.now();
  ok('序列化：摊牌后 showdownAt > 0', r.serialize('a').showdownAt > 0);

  var r2 = E.Room.fromSnapshot(r.serializeFull());
  ok('快照：保留 autoNextMs', r2.autoNextMs === E.AUTO_NEXT_MS);
  ok('快照：保留 showdownAt', r2.showdownAt > 0);
  ok('快照：allowRebuy 默认为开', r2.allowRebuy === true);

  r.setAllowRebuy(false);
  ok('快照：allowRebuy=关 可往返', E.Room.fromSnapshot(r.serializeFull()).allowRebuy === false);
})();

// ---------- 7. 观战模式 ----------
(function () {
  var r = new E.Room({ startingChips: 1000, bigBlind: 20 });
  r.addPlayer('a', 'A');
  r.addPlayer('b', 'B');
  var w = r.addPlayer('w', '观众', true, { spectator: true });

  ok('观战：观战者创建成功', !!w && w.spectator === true);
  ok('观战：不占座（seat = -1）', w.seat === -1);
  ok('观战：无筹码', w.chips === 0);
  ok('观战：在座人数不含观战', r.seatedCount() === 2);
  ok('观战：参与者不含观战', r.getParticipants().length === 2);
  ok('观战：不可行动', r.canAct(w) === false);
  ok('观战：不进入座位序列', r.seatsOf().length === 2);

  r.startHand();
  ok('观战：观战者不发牌', (w.hand || []).length === 0);
  ok('观战：庄位仍正常轮到在座玩家', r.dealerSeat >= 0);
  var sw = r.serialize('w').players.filter(function (p) { return p.id === 'w'; })[0];
  ok('观战：serialize 标记 spectator', sw.spectator === true);
  ok('观战：观战者不被标为 isTurn', sw.isTurn === false);
  ok('观战：观战者不被标为 isDealer', sw.isDealer === false);
  var sa = r.serialize('w').players.filter(function (p) { return p.id === 'a'; })[0];
  ok('观战：未摊牌看不到他人手牌', sa.handHidden === true);

  ok('观战：手牌进行中入座被拒', /进行中/.test(r.sitDown('w').error));

  r.stage = 'showdown';
  var sd = r.sitDown('w');
  ok('观战：牌间入座成功', !!(sd && sd.ok === true));
  ok('观战：入座后占座', w.spectator === false && w.seat >= 0);
  ok('观战：入座后获得筹码', w.chips === 1000);
  ok('观战：入座后计入在座人数', r.seatedCount() === 3);
  ok('观战：已在座不可重复入座', /已在座/.test(r.sitDown('w').error));

  var su = r.standUp('w');
  ok('观战：离座成功', !!(su && su.ok === true));
  ok('观战：离座后回到观战态', w.spectator === true && w.seat === -1);
  ok('观战：离座后筹码清零（视为离开牌局）', w.chips === 0);

  r.startHand();
  ok('观战：手牌进行中离座被拒', /进行中/.test(r.standUp('a').error));
})();

// ---------- 8. 观战与容量 / 重置 / 快照 / 离开 ----------
(function () {
  var full = new E.Room({});
  for (var i = 0; i < 10; i++) full.addPlayer('p' + i, 'P' + i);
  ok('观战：满员时第 11 位在座被拒', full.addPlayer('p10', 'P10') === null);
  ok('观战：满员时仍可加入观战', !!full.addPlayer('sp', '观众', true, { spectator: true }));
  ok('观战：满员时入座被拒', /座位已满/.test(full.sitDown('sp').error));

  var r = new E.Room({ startingChips: 1000 });
  r.addPlayer('a', 'A');
  var s = r.addPlayer('s', '观众', true, { spectator: true });
  r.resetChips();
  ok('观战：重置筹码不影响观战者', s.chips === 0);

  var r2 = E.Room.fromSnapshot(r.serializeFull());
  ok('观战：快照保留观战标记与座位', r2.getPlayer('s').spectator === true && r2.getPlayer('s').seat === -1);

  var r3 = new E.Room({});
  r3.addPlayer('a', 'A'); r3.addPlayer('b', 'B');
  r3.addPlayer('v', '观众', true, { spectator: true });
  r3.startHand();
  r3.removePlayer('v');
  ok('观战：游戏中观战者可真正离开', r3.getPlayer('v') === null);
  r3.removePlayer('a');
  ok('观战：游戏中在座玩家仅标记掉线', !!(r3.getPlayer('a') && r3.getPlayer('a').connected === false));
})();

// ---------- 9. 盲注阶梯升级 ----------
(function () {
  var r = new E.Room({ smallBlind: 10, bigBlind: 20, blindUpEvery: 10 });
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  ok('盲注升级：初始 1 级、盲注为设定值', r.blindLevel === 1 && r.smallBlind === 10 && r.bigBlind === 20);

  function playOneHand(room) { room.startHand(); room.stage = 'showdown'; }

  for (var i = 0; i < 10; i++) playOneHand(r);
  ok('盲注升级：第 10 手结束时仍未升级', r.blindLevel === 1 && r.smallBlind === 10);

  playOneHand(r);   // 第 11 手
  ok('盲注升级：第 11 手升到 2 级', r.blindLevel === 2);
  ok('盲注升级：小盲 10 → 15', r.smallBlind === 15);
  ok('盲注升级：大盲 20 → 30', r.bigBlind === 30);
  var s = r.serialize('a');
  ok('盲注升级：serialize 暴露盲注 / 级别 / 间隔',
    s.smallBlind === 15 && s.bigBlind === 30 && s.blindLevel === 2 && s.blindUpEvery === 10);

  // 关闭时长期不升级
  var r2 = new E.Room({ smallBlind: 10, bigBlind: 20, blindUpEvery: 0 });
  r2.addPlayer('a', 'A'); r2.addPlayer('b', 'B');
  for (var j = 0; j < 25; j++) playOneHand(r2);
  ok('盲注升级：关闭时 25 手不升级', r2.smallBlind === 10 && r2.bigBlind === 20 && r2.blindLevel === 1);

  // 重置筹码回到初始盲注
  r.resetChips();
  ok('盲注升级：重置筹码回到初始盲注与 1 级',
    r.smallBlind === 10 && r.bigBlind === 20 && r.blindLevel === 1);

  // 快照往返
  var r3 = new E.Room({ smallBlind: 10, bigBlind: 20, blindUpEvery: 5 });
  r3.addPlayer('a', 'A'); r3.addPlayer('b', 'B');
  for (var k = 0; k < 6; k++) playOneHand(r3);
  var r4 = E.Room.fromSnapshot(r3.serializeFull());
  ok('盲注升级：快照保留间隔与当前级别', r4.blindUpEvery === 5 && r4.blindLevel === r3.blindLevel);
  ok('盲注升级：快照保留当前盲注', r4.smallBlind === r3.smallBlind && r4.bigBlind === r3.bigBlind);
})();

// ---------- 10. 行动时限可配 ----------
(function () {
  var r = new E.Room({ turnTime: 45 });
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  r.startHand();
  ok('时限：房间选项生效', r.turnTime === 45);
  var s = r.serialize('a');
  ok('时限：serialize 暴露 turnTimeTotal', s.turnTimeTotal === 45);
  ok('时限：倒计时基于该时限', s.timeLeft > 40 && s.timeLeft <= 45);
  ok('时限：默认 30 秒', new E.Room({}).turnTime === 30);
})();

// ---------- 11. 房主临时离开标记（切后台 / 锁屏） ----------
(function () {
  var r = new E.Room({});
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  r.startHand();

  ok('离开标记：初始为 false', r.serialize('a').hostAway === false);
  r.setHostAway(true);
  var s1 = r.serialize('a');
  ok('离开标记：置位后 serialize 暴露 true', s1.hostAway === true);
  ok('离开标记：记录离开时刻', s1.hostAwayAt > 0);

  // 关键：标记只影响对外提示，不能改变任何牌局规则
  var before = { stage: r.stage, turnSeat: r.turnSeat, pot: r.pot, hand: r.handNumber };
  r.setHostAway(true);
  ok('离开标记：不影响牌局状态（阶段/行动者/底池/手数）',
    r.stage === before.stage && r.turnSeat === before.turnSeat &&
    r.pot === before.pot && r.handNumber === before.hand);

  r.setHostAway(false);
  var s2 = r.serialize('a');
  ok('离开标记：回来后清除', s2.hostAway === false && s2.hostAwayAt === 0);

  // 快照恢复后应回到"未离开"（恢复的时机就是房主回来了）
  r.setHostAway(true);
  var r2 = E.Room.fromSnapshot(r.serializeFull());
  ok('离开标记：快照恢复后视为已回到前台', r2.hostAway === false);
})();

// ---------- 12. 房主切后台后的超时托管追补 ----------
// 场景：iOS 切后台/锁屏会冻结页面 JS，房主的 setInterval 不跑。
// 回到前台后如果只处理"当前这一个"超时，第 2 个人还要再等满 30 秒，全桌会像死掉一样。
// 因此需要能连续追补，直到追平当前时间。
(function () {
  var r = new E.Room({ startingChips: 1000, smallBlind: 10, bigBlind: 20, turnTime: 30 });
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B'); r.addPlayer('c', 'C');
  r.startHand();

  ok('追补：未超时返回 false', r.autoActForCurrent(Date.now()) === false);

  // 模拟"页面被冻结 95 秒后恢复"：一次追补应能连续推进多个行动者
  var resumeAt = Date.now() + 95000;
  var acted = 0;
  for (var i = 0; i < 12; i++) {
    if (!r.autoActForCurrent(resumeAt)) break;
    acted++;
  }
  ok('追补：冻结 95 秒后可连续推进多人（而非只处理一人）', acted >= 3);

  var autoActed = r.players.filter(function (p) { return p.sitOutAuto; });
  ok('追补：被托管者打上 sitOutAuto 标记', autoActed.length >= 1);
  ok('追补：累计 timeoutCount ≥ 1',
    autoActed.length > 0 && autoActed.every(function (p) { return (p.timeoutCount || 0) >= 1; }));

  // 追平后必须能停下来（否则回到前台会死循环）
  var settled = r.autoActForCurrent(resumeAt);
  ok('追补：追平后返回 false，不会无限循环', settled === false || r.stage === 'showdown');
  ok('追补：阶段合法（推进到摊牌或继续行动，不会卡在非法状态）',
    r.stage === 'showdown' || r.stage === 'preflop' || r.stage === 'flop' ||
    r.stage === 'turn' || r.stage === 'river');

  // 等待中 / 已摊牌时不应动作
  var r2 = new E.Room({});
  r2.addPlayer('x', 'X'); r2.addPlayer('y', 'Y');
  ok('追补：waiting 阶段不动作', r2.autoActForCurrent(Date.now() + 999999) === false);
  r2.startHand(); r2.showdown();
  ok('追补：showdown 阶段不动作', r2.autoActForCurrent(Date.now() + 999999) === false);
})();

// ---------- 13. 房主离开期间「冻结牌局时钟」 ----------
// 房主切后台的这段时长不能计入玩家行动时限，否则回来一追补就把全桌自动托管。
(function () {
  var r = new E.Room({ startingChips: 1000, smallBlind: 10, bigBlind: 20, turnTime: 30 });
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B');
  r.startHand();
  var seat = r.turnSeat;
  var startedAt = r.turnStartedAt;

  ok('冻结时钟：非法时长不处理', r.compensateAway(0) === 0 && r.compensateAway(-5) === 0 && r.compensateAway(NaN) === 0);
  ok('冻结时钟：补偿前计时基准不变', r.turnStartedAt === startedAt);

  // 房主切后台 60 秒后回来
  var compensated = r.compensateAway(60000);
  ok('冻结时钟：返回补偿时长', compensated === 60000);
  ok('冻结时钟：当前行动者计时基准顺延 60 秒', r.turnStartedAt === startedAt + 60000);
  ok('冻结时钟：补偿后该玩家仍是合法行动者（未被误托管）', r.turnSeat === seat && r.stage !== 'showdown');
  ok('冻结时钟：补偿后立即判定不会误触发托管', r.autoActForCurrent(Date.now()) === false);

  // 摊牌时刻不应被顺延：否则补偿量恰好抵消离开时长，8 秒自动下一手永远不会触发
  var r3 = new E.Room({ startingChips: 1000, smallBlind: 10, bigBlind: 20 });
  r3.addPlayer('a', 'A'); r3.addPlayer('b', 'B');
  r3.startHand(); r3.showdown();
  var sdAt = r3.showdownAt;
  ok('冻结时钟：摊牌时刻存在', sdAt > 0);
  r3.compensateAway(30000);
  ok('冻结时钟：摊牌时刻不被顺延（否则自动下一手永不触发）', r3.showdownAt === sdAt);
})();

// ---------- 14. 房主回到前台的恢复流程（核心承诺：切后台不误伤全桌） ----------
(function () {
  var TURN = 30;
  var r = new E.Room({ startingChips: 1000, smallBlind: 10, bigBlind: 20, turnTime: TURN });
  r.addPlayer('a', 'A'); r.addPlayer('b', 'B'); r.addPlayer('c', 'C');
  r.startHand();

  var turnSeat = r.turnSeat;
  var now = Date.now();
  var awayAt = now - 60000;          // 房主 60 秒前切了后台，现在回来

  var res = r.resumeFromAway(awayAt, now);
  ok('恢复流程：返回补偿时长 60000ms', res.compensated === 60000);
  ok('恢复流程：行动者未被误托管（autoActed = 0）', res.autoActed === 0);
  ok('恢复流程：行动权仍在原玩家手上', r.turnSeat === turnSeat && r.stage !== 'showdown');
  ok('恢复流程：无人被打上超时托管标记',
    r.players.filter(function (p) { return p.sitOutAuto; }).length === 0);

  // 对比：如果不做时钟冻结，同样的 60 秒离开会直接把当前行动者判超时
  var r2 = new E.Room({ startingChips: 1000, smallBlind: 10, bigBlind: 20, turnTime: TURN });
  r2.addPlayer('a', 'A'); r2.addPlayer('b', 'B'); r2.addPlayer('c', 'C');
  r2.startHand();
  var skipped = r2.resumeFromAway(0, now + 60000);   // awayAt = 0 → 不冻结时钟
  ok('对照：不冻结时钟时，60 秒空白会让玩家被判超时',
    skipped.compensated === 0 && skipped.autoActed >= 1);

  // 离开前就已经超时的积压，恢复时必须被处理掉（而不是继续无限等下去）
  var r3 = new E.Room({ startingChips: 1000, smallBlind: 10, bigBlind: 20, turnTime: TURN });
  r3.addPlayer('a', 'A'); r3.addPlayer('b', 'B');
  r3.startHand();
  r3.turnStartedAt = now - (TURN + 5) * 1000;        // 已超时 5 秒
  var res3 = r3.resumeFromAway(now - 1000, now);     // 只离开 1 秒
  ok('恢复流程：离开前已有的超时积压会被处理（autoActed ≥ 1）', res3.autoActed >= 1);

  // 摊牌状态：摊牌发生在房主离开之前，回来时早该自动下一手 → 应立即进入下一手
  var r4 = new E.Room({ startingChips: 1000, smallBlind: 10, bigBlind: 20 });
  r4.addPlayer('a', 'A'); r4.addPlayer('b', 'B');
  r4.startHand(); r4.showdown();
  var now4 = Date.now();
  r4.showdownAt = now4 - 30000;                       // 摊牌已过去 30 秒（房主离开了这么久）
  var res4 = r4.resumeFromAway(now4 - 30000, now4);
  ok('恢复流程：摊牌后离开较久，回来立即进入下一手', res4.autoNextStarted === true);
  ok('恢复流程：确实已开新一手', r4.handNumber === 2);
})();

console.log('\n通过: ' + passed + '  失败: ' + failed);
process.exit(failed ? 1 : 0);
