/*
 * 德州扑克核心引擎（纯逻辑，无依赖）
 * 同时兼容浏览器（挂到 window.PokerEngine）与 Node（module.exports），便于单元测试。
 *
 * 设计要点：
 *  - 房主浏览器作为"权威节点"运行本引擎，客户端仅收发状态。
 *  - 支持记分娱乐局：每人初始等额筹码，盲注固定，可重开/重置。
 *  - 完整支持全下(All-in)与边池(Side Pot)、弃牌、过牌、跟注、加注。
 *
 * 改动记录（fix: 多盘游戏后同名玩家重复）：
 *  - addPlayer() 给玩家对象加 lastActionAt 字段（最后操作时间戳）
 *  - doAction() 4 个分支成功后写入 p.lastActionAt
 *  - 序列化中保留 lastActionAt 供 net 层判定僵尸用
 *  - 复查修正：addPlayer 新玩家分支原写 this.connected（Room 从未设置该属性，恒 false 的死代码），
 *    改为 p.connected —— 修复"新加入但从未行动"的玩家无法被僵尸接管路径回收的残留缺陷；
 *    同时抽出命名常量（DEFAULT_TURN_TIME / ZOMBIE_STALE_MS / MAX_NAME_LEN）与 seatsOf 座位助手。
 */
(function (global) {
  'use strict';

  // ---------- 基础常量 ----------
  var SUITS = ['♠', '♥', '♦', '♣']; // ♠ ♥ ♦ ♣
  var RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
  var RANK_LABEL = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
  // 牌型类别（数值越大越强）
  var CAT = {
    HIGH: 0, PAIR: 1, TWO_PAIR: 2, TRIPS: 3, STRAIGHT: 4,
    FLUSH: 5, FULL_HOUSE: 6, QUADS: 7, STRAIGHT_FLUSH: 8
  };
  var CAT_NAME = ['高牌', '一对', '两对', '三条', '顺子', '同花', '葫芦', '四条', '同花顺'];

  // ---------- 命名常量（避免魔法数字） ----------
  var DEFAULT_TURN_TIME = 30;      // 每人行动限时（秒），超时由房主自动托管
  var ZOMBIE_STALE_MS = 60000;     // 同名玩家"僵尸接管"阈值（ms）：超过这么久无操作视为已离线
  var MAX_NAME_LEN = 10;           // 昵称最大长度
  var MAX_PLAYERS = 10;            // 单桌人数上限（标准德州一桌 10 人）
  var AUTO_NEXT_MS = 8000;         // 摊牌后自动开始下一手的延迟（ms），避免房主不在时全桌卡住

  function rankLabel(r) { return RANK_LABEL[r] ? RANK_LABEL[r] : '' + r; }
  function cardLabel(c) { return rankLabel(c.r) + SUITS[c.s]; }
  function isRed(s) { return s === 1 || s === 2; } // ♥ ♦

  // ---------- 牌堆 ----------
  function createDeck() {
    var d = [];
    for (var s = 0; s < 4; s++) for (var i = 0; i < RANKS.length; i++) d.push({ r: RANKS[i], s: s });
    return d;
  }
  function shuffle(deck, rng) {
    rng = rng || Math.random;
    for (var i = deck.length - 1; i > 0; i--) {
      var j = Math.floor(rng() * (i + 1));
      var t = deck[i]; deck[i] = deck[j]; deck[j] = t;
    }
    return deck;
  }

  // ---------- 牌型评估 ----------
  // 评估 5 张牌，返回 {cat, tb:[...]} 可比较结构
  function evaluate5(cards) {
    var ranks = cards.map(function (c) { return c.r; }).sort(function (a, b) { return b - a; });
    var suits = cards.map(function (c) { return c.s; });
    var isFlush = suits.every(function (x) { return x === suits[0]; });
    var uniq = [];
    ranks.forEach(function (r) { if (uniq.indexOf(r) < 0) uniq.push(r); });
    uniq.sort(function (a, b) { return b - a; });
    var isStraight = false, straightHigh = 0;
    if (uniq.length === 5) {
      if (uniq[0] - uniq[4] === 4) { isStraight = true; straightHigh = uniq[0]; }
      // 轮子 A-2-3-4-5
      else if (uniq[0] === 14 && uniq[1] === 5 && uniq[2] === 4 && uniq[3] === 3 && uniq[4] === 2) { isStraight = true; straightHigh = 5; }
    }
    var counts = {};
    ranks.forEach(function (r) { counts[r] = (counts[r] || 0) + 1; });
    var groups = Object.keys(counts).map(function (k) { return { r: +k, c: counts[k] }; });
    groups.sort(function (a, b) { return (b.c - a.c) || (b.r - a.r); });

    if (isStraight && isFlush) return { cat: CAT.STRAIGHT_FLUSH, tb: [straightHigh] };
    if (groups[0].c === 4) return { cat: CAT.QUADS, tb: [groups[0].r, groups[1].r] };
    if (groups[0].c === 3 && groups[1].c === 2) return { cat: CAT.FULL_HOUSE, tb: [groups[0].r, groups[1].r] };
    if (isFlush) return { cat: CAT.FLUSH, tb: ranks.slice() };
    if (isStraight) return { cat: CAT.STRAIGHT, tb: [straightHigh] };
    if (groups[0].c === 3) return { cat: CAT.TRIPS, tb: [groups[0].r, groups[1].r, groups[2].r] };
    if (groups[0].c === 2 && groups[1].c === 2) return { cat: CAT.TWO_PAIR, tb: [groups[0].r, groups[1].r, groups[2].r] };
    if (groups[0].c === 2) return { cat: CAT.PAIR, tb: [groups[0].r, groups[1].r, groups[2].r, groups[3].r] };
    return { cat: CAT.HIGH, tb: ranks.slice() };
  }

  // 比较两手牌：-1 / 0 / 1
  function compare(a, b) {
    if (a.cat !== b.cat) return a.cat - b.cat;
    var n = Math.max(a.tb.length, b.tb.length);
    for (var i = 0; i < n; i++) {
      var x = a.tb[i] || 0, y = b.tb[i] || 0;
      if (x !== y) return x - y;
    }
    return 0;
  }

  // 从 5~7 张中挑出最佳 5 张
  function best7(cards) {
    var n = cards.length, best = null;
    for (var a = 0; a < n - 4; a++)
      for (var b = a + 1; b < n - 3; b++)
        for (var c = b + 1; c < n - 2; c++)
          for (var d = c + 1; d < n - 1; d++)
            for (var e = d + 1; e < n; e++) {
              var h = evaluate5([cards[a], cards[b], cards[c], cards[d], cards[e]]);
              if (!best || compare(h, best) > 0) best = h;
            }
    return best;
  }
  function handName(h) { return h ? CAT_NAME[h.cat] : ''; }
  // 详细牌型名：如「三条 A」「两对 A-K」「同花顺」「葫芦 Q 满 5」等，用于摊牌明细
  function handDetail(h) {
    if (!h) return '';
    var t = h.tb || [];
    function r(v) { return rankLabel(v); }
    switch (h.cat) {
      case CAT.STRAIGHT_FLUSH: return '同花顺' + (t[0] ? '（' + r(t[0]) + ' 高）' : '');
      case CAT.QUADS: return '四条 ' + r(t[0]);
      case CAT.FULL_HOUSE: return '葫芦 ' + r(t[0]) + ' 满 ' + r(t[1]);
      case CAT.FLUSH: return '同花（' + r(t[0]) + ' 高）';
      case CAT.STRAIGHT: return '顺子（' + r(t[0]) + ' 高）';
      case CAT.TRIPS: return '三条 ' + r(t[0]);
      case CAT.TWO_PAIR: return '两对 ' + r(t[0]) + '-' + r(t[1]);
      case CAT.PAIR: return '一对 ' + r(t[0]);
      default: return '高牌 ' + r(t[0]);
    }
  }

  // ---------- 牌局（单桌） ----------
  function Room(opts) {
    opts = opts || {};
    this.startingChips = opts.startingChips || 1000;
    this.smallBlind = opts.smallBlind || 10;
    this.bigBlind = opts.bigBlind || 20;
    this.turnTime = opts.turnTime || DEFAULT_TURN_TIME; // 每人行动限时（秒），超时由房主自动托管
    // 盲注阶梯升级：每 blindUpEvery 手升一级（×1.5，0 = 不升级）。base* 供「重置筹码」回到初始盲注
    this.baseSmallBlind = this.smallBlind;
    this.baseBigBlind = this.bigBlind;
    this.blindUpEvery = Math.max(0, Math.floor(Number(opts.blindUpEvery) || 0));
    this.blindLevel = 1;
    this.allowRebuy = (opts.allowRebuy !== false);      // 是否允许破产后自助补给（房主可关闭）
    this.autoNextMs = opts.autoNextMs || AUTO_NEXT_MS;  // 摊牌后自动下一手延迟
    this.showdownAt = 0;                                // 最近一次摊牌时刻（自动下一手倒计时基准）
    // 房主临时离开标记（切后台/锁屏/接电话）。P2P 模式下房主页面被系统冻结时，
    // 发牌、超时托管、广播都会停摆，需要让全桌知道"是房主暂时不在"而不是自己网络故障。
    this.hostAway = false;
    this.hostAwayAt = 0;
    this.turnStartedAt = 0;              // 当前行动者开始行动的时间戳（ms）
    this.code = opts.code || '';
    this.name = opts.name || ''; // 房间名（目录展示用）
    this.players = [];          // {id,name,chips,seat,folded,allIn,hand,bet,totalBet,acted,connected,lastAction,lastActionAt,sitOut}
    this.stats = {};             // 战绩：{ [playerId]: { hands:0, wins:0, won:0 } }
    this.deck = [];
    this.community = [];
    this.pot = 0;
    this.currentBet = 0;        // 本轮最高下注额
    this.minRaise = this.bigBlind;
    this.dealerSeat = -1;
    this.sbSeat = -1;     // 小盲座位（每手轮转）
    this.bbSeat = -1;     // 大盲座位（每手轮转）
    this.turnSeat = -1;
    this.stage = 'waiting';     // waiting|preflop|flop|turn|river|showdown
    this.hostId = null;
    this.handNumber = 0;
    this.message = '';
    this.lastResults = null;
  }

  // 下一个可用座位号（跳过已占用；观战者不占座，seat = -1）
  Room.prototype.nextFreeSeat = function () {
    var used = {};
    this.players.forEach(function (p) { if (!p.spectator && p.seat >= 0) used[p.seat] = true; });
    var s = 0;
    while (used[s]) s++;
    return s;
  };

  // 在座人数（观战者不计入，用于满员判定）
  Room.prototype.seatedCount = function () {
    return this.players.filter(function (p) { return !p.spectator; }).length;
  };

  Room.prototype.addPlayer = function (id, name, connected, opts) {
    opts = opts || {};
    var existing = this.getPlayer(id);
    if (existing) {
      existing.name = name || existing.name;
      existing.connected = (connected !== false);
      // 重连回来也刷新一下活跃时间
      if (existing.connected) existing.lastActionAt = Date.now();
      return existing;
    }
    var asSpec = !!opts.spectator;
    // 满员只限制在座玩家；观战不受人数上限约束
    if (!asSpec && this.seatedCount() >= MAX_PLAYERS) return null;
    var p = {
      id: id, name: name || '玩家',
      chips: asSpec ? 0 : this.startingChips,
      spectator: asSpec,                       // 观战：不占座、不发牌、不参与彩池与座位轮转
      seat: asSpec ? -1 : this.nextFreeSeat(),
      folded: false, allIn: false, hand: [],
      bet: 0, totalBet: 0, acted: false, connected: (connected !== false), lastAction: null,
      sitOut: false,   // 挂机/离桌：轮到即自动弃牌，回桌后恢复
      lastActionAt: 0  // 最近一次成功行动/重连的时间戳(ms)；0 表示从未行动，net 层据此判定僵尸
    };
    this.players.push(p);
    // 新加入即视为活跃（若以连接身份入座）。修复：原代码写 this.connected——
    // 但 Room 从不设置该属性（恒为 undefined），导致"新加入但从未行动"的玩家
    // 永远拿不到时间戳、无法被僵尸接管路径回收，正是多盘重复玩家的残留场景。
    if (p.connected) p.lastActionAt = Date.now();
    if (!this.hostId && !asSpec) this.hostId = id;
    return p;
  };

  // 入座：观战者转为正式玩家（仅牌间可入座，避免打乱进行中的手牌）
  Room.prototype.sitDown = function (id, chips) {
    var p = this.getPlayer(id);
    if (!p) return { error: '玩家不存在' };
    if (!p.spectator) return { error: '你已在座' };
    if (this.stage !== 'waiting' && this.stage !== 'showdown') return { error: '本手进行中，请等本手结束再入座' };
    if (this.seatedCount() >= MAX_PLAYERS) return { error: '座位已满（上限 ' + MAX_PLAYERS + ' 人）' };
    var amt = Math.floor(Number(chips));
    if (!isFinite(amt) || amt < this.bigBlind) amt = this.startingChips;
    p.spectator = false;
    p.seat = this.nextFreeSeat();
    p.chips = amt;
    p.folded = false; p.allIn = false; p.bet = 0; p.totalBet = 0; p.acted = false;
    p.hand = []; p.sitOut = false; p.sitOutAuto = false; p.timeoutCount = 0;
    this.message = p.name + ' 入座';
    return { ok: true, seat: p.seat, chips: p.chips };
  };

  // 离座观战：仅在牌间可离座（本手进行中不允许，避免破坏彩池归属）
  Room.prototype.standUp = function (id) {
    var p = this.getPlayer(id);
    if (!p) return { error: '玩家不存在' };
    if (p.spectator) return { error: '你已是观战状态' };
    if (this.stage !== 'waiting' && this.stage !== 'showdown') return { error: '本手进行中，无法离座' };
    p.spectator = true;
    p.seat = -1;
    p.chips = 0;
    p.folded = true; p.allIn = false; p.bet = 0; p.totalBet = 0; p.acted = false; p.hand = [];
    this.message = p.name + ' 离座观战';
    return { ok: true };
  };

  // 改名：校验非空与长度（≤MAX_NAME_LEN），成功返回 true
  Room.prototype.renamePlayer = function (id, name) {
    var p = this.getPlayer(id);
    if (!p) return false;
    name = (name || '').toString().trim().slice(0, MAX_NAME_LEN);
    if (!name) return false;
    p.name = name;
    return true;
  };

  Room.prototype.getPlayer = function (id) {
    for (var i = 0; i < this.players.length; i++) if (this.players[i].id === id) return this.players[i];
    return null;
  };

  // 仅移除"等待中且未开始"的玩家；游戏中不移除，仅标记掉线。观战者随时可离开。
  Room.prototype.removePlayer = function (id) {
    var idx = -1;
    for (var i = 0; i < this.players.length; i++) if (this.players[i].id === id) { idx = i; break; }
    if (idx < 0) return;
    var isSpec = !!this.players[idx].spectator;
    if (!isSpec && this.stage !== 'waiting') { this.players[idx].connected = false; return; }
    this.players.splice(idx, 1);
    // 座位重排只针对在座玩家，观战者保持 seat = -1
    var s = 0;
    this.players.forEach(function (p) { if (!p.spectator) p.seat = s++; });
    if (this.hostId === id) {
      var nxt = this.players.filter(function (p) { return !p.spectator; })[0];
      this.hostId = nxt ? nxt.id : null;
    }
  };

  Room.prototype.getParticipants = function () {
    // 有筹码（可参与下一手）且非观战的玩家，按座位升序
    return this.players.filter(function (p) { return !p.spectator && p.chips > 0; })
      .sort(function (a, b) { return a.seat - b.seat; });
  };

  Room.prototype.canAct = function (p) {
    return p && !p.spectator && !p.folded && !p.allIn && p.chips > 0;
  };

  // 返回满足 pred 的玩家座位号（升序）；pred 为空则全员。供"找下一位"类逻辑复用。
  Room.prototype.seatsOf = function (pred) {
    var seats = [];
    for (var i = 0; i < this.players.length; i++) {
      if (this.players[i].spectator) continue;   // 观战者不占座，不参与座位轮转
      if (!pred || pred(this.players[i])) seats.push(this.players[i].seat);
    }
    return seats.sort(function (a, b) { return a - b; });
  };

  // 在"有筹码"的玩家中，返回 fromSeat 之后的下一个座位（环形）
  Room.prototype.nextParticipantSeat = function (fromSeat) {
    var seats = this.seatsOf(function (p) { return p.chips > 0; });
    if (!seats.length) return -1;
    for (var i = 0; i < seats.length; i++) if (seats[i] > fromSeat) return seats[i];
    return seats[0];
  };

  // 在"未弃牌"的玩家中，返回 fromSeat 之后下一个还能操作(未全下/有筹码)的座位
  Room.prototype.nextActorSeat = function (fromSeat) {
    var seats = this.seatsOf(function (p) { return !p.folded; });
    if (!seats.length) return -1;
    var cand = seats.filter(function (s) { return s > fromSeat; });
    if (!cand.length) cand = seats;
    for (var i = 0; i < cand.length; i++) {
      var p = this.getPlayerBySeat(cand[i]);
      if (this.canAct(p)) return cand[i];
    }
    return -1;
  };

  Room.prototype.getPlayerBySeat = function (seat) {
    for (var i = 0; i < this.players.length; i++) if (this.players[i].seat === seat) return this.players[i];
    return null;
  };

  // 判定"是否应让新连接接管玩家 pp（视为同一人换设备）"。
  // opts = { conns, stage, staleMs }
  //   - stage:  本房当前阶段，默认 room.stage
  //   - conns:  { [playerId]: conn } 集合；判定原连接是否仍活跃
  //   - staleMs: 僵尸阈值（毫秒），超过这么久无操作视为已离线
  // 返回 true → 允许新连接合并到 pp；false → 新连接应创建新条目（保留真人对新真人）。
  Room.prototype.shouldReuseSameNamePlayer = function (pp, opts) {
    opts = opts || {};
    var conns = opts.conns || {};
    var stage = opts.stage || this.stage;
    var staleMs = opts.staleMs != null ? opts.staleMs : ZOMBIE_STALE_MS;
    if (!pp) return false;
    // 等待阶段：全员合并（无座位冲突顾虑）
    if (stage === 'waiting') return true;
    // 原连接已断（conn close 事件已 fire）
    if (!conns[pp.id]) return true;
    // 已主动挂机：玩家本人已离座，让位给新连接
    if (pp.sitOut) return true;
    // 当前正要轮到该玩家行动：严格保护，避免误抢真人牌局
    if (this.turnSeat >= 0 && pp.seat === this.turnSeat) return false;
    // 超过阈值（默认 60s）无任何操作 → 视为僵尸连接（WebRTC 未报 close 但已不可用）
    if (pp.lastActionAt && (Date.now() - pp.lastActionAt) > staleMs) return true;
    // 真玩家 + 真玩家同名罕见情况：默认保留为新条目
    return false;
  };

  Room.prototype.postBlind = function (p, amt) {
    var pay = Math.min(amt, p.chips);
    p.chips -= pay; p.bet = pay; p.totalBet = pay; p.acted = false; this.pot += pay;
  };

  // 盲注阶梯升级：每 blindUpEvery 手升一级（×1.5，至少 +1），提升长局张力
  Room.prototype.maybeLevelUpBlinds = function () {
    if (!this.blindUpEvery) return false;
    if (this.handNumber <= 1) return false;
    if ((this.handNumber - 1) % this.blindUpEvery !== 0) return false;
    var nsb = Math.max(1, Math.round(this.smallBlind * 1.5));
    var nbb = Math.max(nsb + 1, Math.round(this.bigBlind * 1.5));
    this.smallBlind = nsb;
    this.bigBlind = nbb;
    this.blindLevel = (this.blindLevel || 1) + 1;
    return true;
  };

  // 开始新一手
  Room.prototype.startHand = function () {
    // 安全阀：本手进行中禁止重开，防止房主误点「下一手」打乱牌局
    if (this.stage !== 'waiting' && this.stage !== 'showdown') { this.message = '本手进行中，不能开始新的一手'; return false; }
    var parts = this.getParticipants();
    if (parts.length < 2) { this.message = '人数不足，至少需要 2 人'; return false; }
    this.handNumber++;
    this.showdownAt = 0;
    var leveled = this.maybeLevelUpBlinds();   // 必须在 postBlinds 之前，保证本手即用新盲注
    this.deck = shuffle(createDeck());
    this.community = []; this.pot = 0; this.currentBet = 0; this.minRaise = this.bigBlind;
    this.lastResults = null;
    this.message = (leveled ? ('盲注升级 ' + this.smallBlind + '/' + this.bigBlind + ' · ') : '') + '第 ' + this.handNumber + ' 手开始';
    var self = this;
    this.players.forEach(function (p) {
      p.hand = []; p.bet = 0; p.totalBet = 0; p.folded = false; p.allIn = false; p.acted = false; p.lastAction = null;
    });
    // 超时托管宽容策略：上一手因超时被自动托管的玩家，累计超时 < 2 次则本手自动回桌；
    // 连续超时则保留挂机，避免长期 AFK 的人每手都白占 30 秒拖慢牌局。
    this.players.forEach(function (p) {
      if (p.sitOutAuto && (p.timeoutCount || 0) < 2) { p.sitOut = false; p.sitOutAuto = false; }
    });
    // 庄家按钮轮转
    this.dealerSeat = this.nextParticipantSeat(this.dealerSeat);
    parts = this.getParticipants();
    parts.forEach(function (p) {
      var st = self.stats[p.id] || (self.stats[p.id] = { hands: 0, wins: 0, won: 0 });
      st.hands++;
    });
    parts.forEach(function (p) { p.hand = [self.deck.pop(), self.deck.pop()]; });
    this.stage = 'preflop';
    this.postBlinds(parts);
    this.setFirstToAct();
    return true;
  };

  Room.prototype.postBlinds = function (parts) {
    var n = parts.length;
    var sbSeat, bbSeat;
    if (n === 2) {
      sbSeat = this.dealerSeat;
      bbSeat = this.nextParticipantSeat(this.dealerSeat);
    } else {
      sbSeat = this.nextParticipantSeat(this.dealerSeat);
      bbSeat = this.nextParticipantSeat(sbSeat);
    }
    this.sbSeat = sbSeat;  // 记录小盲座位
    this.bbSeat = bbSeat;  // 记录大盲座位
    var sb = this.getPlayerBySeat(sbSeat), bb = this.getPlayerBySeat(bbSeat);
    this.postBlind(sb, this.smallBlind);
    this.postBlind(bb, this.bigBlind);
    this.currentBet = Math.max(sb.totalBet, bb.totalBet);
    this.minRaise = Math.max(this.currentBet, this.bigBlind);
  };

  Room.prototype.setFirstToAct = function () {
    var n = this.getParticipants().length, idx;
    if (n === 2) idx = this.dealerSeat; // 单挑：小盲(庄家)先行动
    else {
      var bbSeat = this.nextParticipantSeat(this.nextParticipantSeat(this.dealerSeat));
      idx = this.nextParticipantSeat(bbSeat);
    }
    this.turnSeat = idx;
    this.turnStartedAt = Date.now();
    this.skipIfCannotAct();
  };

  Room.prototype.skipIfCannotAct = function () {
    var guard = 0;
    while (this.turnSeat >= 0 && !this.canAct(this.getPlayerBySeat(this.turnSeat)) && guard++ < 20) {
      var nxt = this.nextActorSeat(this.turnSeat);
      if (nxt < 0) break;
      this.turnSeat = nxt;
    }
  };

  // 玩家操作：type ∈ fold|check|call|raise
  // bet      = 本轮下注额（每街清零）
  // totalBet = 整手累计下注额（用于边池，不清零）
  // currentBet = 本轮最高 bet；raise 时 amount 为"目标本轮 bet"
  Room.prototype.doAction = function (playerId, type, amount) {
    var p = this.getPlayer(playerId);
    if (!p) return { error: '玩家不存在' };
    if (this.stage === 'waiting' || this.stage === 'showdown') return { error: '当前不可操作' };
    if (p.seat !== this.turnSeat) return { error: '还没轮到你' };
    if (!this.canAct(p)) return { error: '你已无法操作（全下或已弃牌）' };

    if (type === 'fold') {
      p.folded = true; p.acted = true; p.lastAction = 'fold';
      this.message = p.name + ' 弃牌';
      this.afterAction();
      p.lastActionAt = Date.now(); p.timeoutCount = 0;   // ← 修复：记录本玩家最近活跃时间
      return { ok: true };
    }
    if (type === 'check') {
      if (p.bet < this.currentBet) return { error: '不能过牌，需要跟注' };
      p.acted = true; p.lastAction = 'check';
      this.message = p.name + ' 过牌';
      this.afterAction();
      p.lastActionAt = Date.now(); p.timeoutCount = 0;
      return { ok: true };
    }
    if (type === 'call') {
      var need = Math.min(this.currentBet - p.bet, p.chips);
      p.chips -= need; p.bet += need; p.totalBet += need; this.pot += need;
      p.acted = true;
      if (p.chips === 0) p.allIn = true;
      p.lastAction = p.allIn ? 'allin' : 'call';
      this.message = p.name + (p.allIn ? ' 跟注全下' : ' 跟注 ' + need);
      this.afterAction();
      p.lastActionAt = Date.now(); p.timeoutCount = 0;
      return { ok: true };
    }
    if (type === 'raise') {
      if (typeof amount !== 'number' || isNaN(amount)) return { error: '加注额无效' };
      var target = Math.max(0, Math.floor(amount));      // 目标"本轮 bet"
      var maxTarget = p.bet + p.chips;                    // 最多只能加到这么多
      if (target > maxTarget) return { error: '筹码不足' };
      var isAllInRaise = (target === maxTarget);
      if (!isAllInRaise && target < this.currentBet + this.minRaise)
        return { error: '加注至少到 ' + (this.currentBet + this.minRaise) };
      if (target <= this.currentBet) return { error: '加注必须高于当前下注' };
      var pay = target - p.bet;
      p.chips -= pay; p.bet = target; p.totalBet += pay; this.pot += pay;
      var raiseSize = target - this.currentBet;
      if (raiseSize > 0) this.minRaise = raiseSize;
      this.currentBet = target;
      p.acted = true;
      if (p.chips === 0) { p.allIn = true; p.lastAction = 'allin'; this.message = p.name + ' 全下 ' + target; }
      else { p.lastAction = 'raise'; this.message = p.name + ' 加注到 ' + target; }
      this.players.forEach(function (o) { if (o !== p && !o.folded && !o.allIn) o.acted = false; });
      this.afterAction();
      p.lastActionAt = Date.now(); p.timeoutCount = 0;
      return { ok: true };
    }
    return { error: '未知操作' };
  };

  Room.prototype.afterAction = function () {
    var inHand = this.players.filter(function (p) { return !p.spectator && !p.folded; });
    if (inHand.length === 1) { this.awardUncontested(inHand[0]); return; }
    if (this.bettingRoundComplete()) { this.endBettingRound(); return; }
    this.advanceTurn();
  };

  Room.prototype.bettingRoundComplete = function () {
    var actors = this.players.filter(function (p) { return !p.spectator && !p.folded && !p.allIn; });
    if (actors.length === 0) return true;
    return actors.every(function (p) { return p.acted && p.bet === this.currentBet; }, this);
  };

  Room.prototype.advanceTurn = function () {
    var idx = this.nextActorSeat(this.turnSeat);
    if (idx < 0) { this.endBettingRound(); return; }
    this.turnSeat = idx;
    this.turnStartedAt = Date.now();
    var p = this.getPlayerBySeat(idx);
    if (p && !p.connected) {
      p.folded = true; p.acted = true; p.lastAction = 'fold';
      this.message = p.name + ' 掉线，自动弃牌';
      this.afterAction();
    }
  };

  Room.prototype.endBettingRound = function () {
    var self = this;
    this.players.forEach(function (p) { p.bet = 0; });
    var inHand = this.players.filter(function (p) { return !p.spectator && !p.folded; });
    if (inHand.length === 1) { this.awardUncontested(inHand[0]); return; }
    var canAct = this.players.filter(function (p) { return !p.spectator && !p.folded && !p.allIn; });
    if (canAct.length <= 1) { this.runOut(); return; }
    // 进入下一街（若已是河牌且仍 ≥2 人可行动，则直接摊牌）
    this.currentBet = 0; this.minRaise = this.bigBlind;
    this.players.forEach(function (p) { p.acted = false; });
    this.dealStreet();
    if (this.stage === 'river') { this.showdown(); return; }
    var idx = this.nextActorSeat(this.dealerSeat);
    this.turnSeat = idx;
    if (idx < 0) this.endBettingRound();
  };

  Room.prototype.dealStreet = function () {
    // 真实德州发牌流程：每发一条街（翻牌/转牌/河牌）前，荷官先烧掉一张牌（burn），
    // 该牌不参与本手任何比牌。烧牌不改变牌局结果（烧掉的是随机牌），但让发牌更贴近现实。
    var need = (this.stage === 'preflop') ? 4 : 2; // 烧 1 张 + 本街要发的张数
    if (this.deck.length < need) return;            // 安全保护，正常 10 人局远不会触发
    this.deck.pop();                                // 烧牌
    if (this.stage === 'preflop') { this.community.push(this.deck.pop(), this.deck.pop(), this.deck.pop()); this.stage = 'flop'; }
    else if (this.stage === 'flop') { this.community.push(this.deck.pop()); this.stage = 'turn'; }
    else if (this.stage === 'turn') { this.community.push(this.deck.pop()); this.stage = 'river'; }
  };

  // 无人可下注时，直接发完剩余公共牌并摊牌
  Room.prototype.runOut = function () {
    var guard = 0;
    while (this.stage !== 'river' && guard++ < 5) this.dealStreet();
    this.showdown();
  };

  Room.prototype.awardUncontested = function (winner) {
    var st = this.stats[winner.id] || (this.stats[winner.id] = { hands: 0, wins: 0, won: 0 });
    st.wins++; st.won += this.pot;
    winner.chips += this.pot;
    this.lastResults = {
      type: 'fold', winners: [winner.id], community: this.community.slice(),
      pots: [{ amount: this.pot, winners: [winner.id] }],
      hands: []
    };
    this.message = winner.name + ' 赢得底池 ' + this.pot + '（他人弃牌）';
    this.stage = 'showdown'; this.turnSeat = -1; this.showdownAt = Date.now();
  };

  // 边池计算：返回 [{amount, eligible:[playerId...]}]
  Room.prototype.calcPots = function () {
    var contributors = this.players.filter(function (p) { return p.totalBet > 0; });
    if (!contributors.length) return [];
    var levels = {};
    contributors.forEach(function (p) { levels[p.totalBet] = true; });
    var lv = Object.keys(levels).map(Number).sort(function (a, b) { return a - b; });
    var pots = [], prev = 0;
    for (var i = 0; i < lv.length; i++) {
      var lvl = lv[i];
      var contrib = contributors.filter(function (p) { return p.totalBet >= lvl; });
      var amount = (lvl - prev) * contrib.length;
      if (amount > 0) {
        var eligible = contrib.filter(function (p) { return !p.folded; }).map(function (p) { return p.id; });
        pots.push({ amount: amount, eligible: eligible });
      }
      prev = lvl;
    }
    return pots;
  };

  Room.prototype.showdown = function () {
    this.stage = 'showdown'; this.turnSeat = -1; this.showdownAt = Date.now();
    var self = this;
    var inHand = this.players.filter(function (p) { return !p.spectator && !p.folded; });
    var evals = inHand.map(function (p) {
      return { p: p, h: best7(p.hand.concat(self.community)) };
    }).filter(function (e) { return !!e.h; });   // 牌不足 5 张时 best7 返回 null，跳过以免崩溃
    var pots = this.calcPots();
    var results = [];
    pots.forEach(function (pot) {
      var elig = evals.filter(function (e) { return pot.eligible.indexOf(e.p.id) >= 0; });
      if (!elig.length) return;
      var best = elig[0];
      elig.forEach(function (e) { if (compare(e.h, best.h) > 0) best = e; });
      var winners = elig.filter(function (e) { return compare(e.h, best.h) === 0; }).map(function (e) { return e.p.id; });
      var share = Math.floor(pot.amount / winners.length);
      var rem = pot.amount - share * winners.length;
      winners.forEach(function (id, i) {
        var pl = self.getPlayer(id);
        if (pl) pl.chips += share + (i === 0 ? rem : 0);
        var st = self.stats[id] || (self.stats[id] = { hands: 0, wins: 0, won: 0 });
        st.wins++; st.won += share + (i === 0 ? rem : 0);
      });
      results.push({ amount: pot.amount, winners: winners, handName: handName(best.h) });
    });
    this.lastResults = {
      type: 'showdown', community: this.community.slice(), pots: results,
      hands: evals.map(function (e) {
        return {
          id: e.p.id, name: e.p.name, cards: e.p.hand.slice(),
          handName: handName(e.h), detail: handDetail(e.h), cat: e.h.cat,
          bet: e.p.totalBet // 整手投入（结算复盘用）
        };
      })
    };
    if (results.length) {
      var wnames = results[0].winners.map(function (id) { var pl = self.getPlayer(id); return pl ? pl.name : id; });
      this.message = wnames.join('、') + ' 以「' + results[0].handName + '」赢得 ' + results[0].amount;
    }
  };

  // 房主重置所有筹码（记分娱乐局方便重开）
  Room.prototype.resetChips = function () {
    this.players.forEach(function (p) {
      if (p.spectator) return;              // 观战者不参与筹码重置
      p.chips = this.startingChips;
      p.sitOut = false; p.sitOutAuto = false; p.timeoutCount = 0;
    }, this);
    this.showdownAt = 0;
    this.smallBlind = this.baseSmallBlind;   // 重置时盲注回到初始级别
    this.bigBlind = this.baseBigBlind;
    this.blindLevel = 1;
    this.stage = 'waiting'; this.community = []; this.pot = 0; this.lastResults = null;
    this.message = '已重置筹码';
  };

  // 单人补给（破产重买）：仅在没有进行中的手牌时生效，避免中途加筹码破坏牌局公平。
  // 默认补到起始筹码；amount 非法或过小则回退起始筹码。
  Room.prototype.rebuy = function (id, amount) {
    var p = this.getPlayer(id);
    if (!p) return { error: '玩家不存在' };
    if (!this.allowRebuy) return { error: '房主已关闭补给' };
    if (this.stage !== 'waiting' && this.stage !== 'showdown') return { error: '本手进行中，无法补给' };
    if (p.chips > 0) return { error: '筹码未耗尽，无需补给' };
    var amt = Math.floor(Number(amount));
    if (!isFinite(amt) || amt < this.bigBlind) amt = this.startingChips;
    p.chips = amt;
    p.sitOut = false; p.sitOutAuto = false; p.timeoutCount = 0;
    this.message = p.name + ' 补给 ' + amt + ' 筹码';
    return { ok: true, chips: p.chips };
  };

  // 房主开关补给
  Room.prototype.setAllowRebuy = function (b) {
    this.allowRebuy = !!b;
    return this.allowRebuy;
  };

  // 房主离开 / 回到前台（由 net 层根据页面可见性调用）。
  // 只作为"对外可见的状态标记"，不影响牌局规则：
  // 房主回到前台时会由 net 层追补冻结期间漏掉的超时托管与自动下一手。
  Room.prototype.setHostAway = function (away) {
    this.hostAway = !!away;
    this.hostAwayAt = away ? Date.now() : 0;
    return this.hostAway;
  };

  // 房主离开期间「冻结牌局时钟」：把离开时长从当前行动的计时基准里扣回去。
  //
  // 为什么必须做：行动时限是相对 turnStartedAt 计算的。房主切后台 1 分钟期间没人能收到广播、
  // 也没人能操作，如果这 1 分钟照常计入，房主一回来追补就会把全桌一次性自动托管 ——
  // 用户只是切出去看了条消息，回来发现所有人都被弃牌了，这是不可接受的。
  // 补偿后：当前行动者的剩余时间与离开前一致。
  //
  // 注意这里**刻意不动 showdownAt**：摊牌结果在上一次广播里已经送达，玩家是在"已看到结果"
  // 的状态下等待下一手。若把摊牌时刻也顺延，补偿量恰好等于离开时长，差值永远为 0，
  // 「摊牌后 8 秒自动下一手」就再也不会触发（等于把自动推进关掉了）。
  Room.prototype.compensateAway = function (awayMs) {
    var ms = Math.floor(Number(awayMs));
    if (!isFinite(ms) || ms <= 0) return 0;
    if (this.turnStartedAt) this.turnStartedAt += ms;
    return ms;
  };

  // 房主回到前台后的完整恢复流程：冻结时钟 → 补做自动下一手 → 连续追补超时。
  //
  // 放在引擎层的意义：这段是「房主切后台不误伤全桌」的核心承诺，必须能被测试直接证明，
  // 而不是只靠浏览器里手动观察。返回值便于调用方判断是否需要广播：
  //   { compensated, autoNextStarted, autoActed }
  Room.prototype.resumeFromAway = function (awayAt, now) {
    var t = (typeof now === 'number') ? now : Date.now();
    var out = { compensated: 0, autoNextStarted: false, autoActed: 0 };

    // ① 冻结时钟：把房主离开的时长从计时基准里扣回，避免回来时全班都被判超时
    if (awayAt) out.compensated = this.compensateAway(t - awayAt);

    // ② 补做摊牌后的自动下一手（冻结期间倒计时早已到期）
    if (this.stage === 'showdown' && this.showdownAt &&
        t - this.showdownAt >= (this.autoNextMs || AUTO_NEXT_MS) &&
        this.getParticipants().length >= 2) {
      out.autoNextStarted = !!this.startHand();
    }

    // ③ 连续追补超时：只处理当前一个人是不够的，后面的人还得再等满整个时限
    var guard = 0;
    while (guard++ < 24) { if (!this.autoActForCurrent(t)) break; out.autoActed++; }

    return out;
  };

  // 对「当前行动者」执行一次自动动作（挂机弃牌 / 超时托管），返回是否执行了动作。
  //
  // 放在引擎层而不是网络层，原因有两个：
  //   ① 房主页面被系统冻结（iOS 切后台 / 锁屏）后定时器不跑，回到前台需要"追补"多次，
  //      每次推进到下一位行动者 —— 这段推进逻辑必须可独立测试；
  //   ② P2P 房主与局域网服务器两种模式共用同一套托管规则，避免两处实现漂移。
  // now 参数便于测试构造"已冻结很久"的时间点，默认取当前时间。
  Room.prototype.autoActForCurrent = function (now) {
    if (this.stage === 'waiting' || this.stage === 'showdown') return false;
    var p = this.getPlayerBySeat(this.turnSeat);
    if (!p || p.folded || p.allIn || !p.connected) return false;
    var t = (typeof now === 'number') ? now : Date.now();

    if (p.sitOut) {
      // 挂机：轮到即自动弃牌，不卡局。
      // 注意 doAction 会把 timeoutCount 清零（它的语义是"玩家主动行动 = 恢复活跃"），
      // 但自动弃牌不是主动行动，必须把累计次数留下来 —— 否则「连续超时 2 次才长期挂机」
      // 的宽容策略永远累计不到 2，AFK 玩家每手都能自动回桌白占一个行动时限。
      var keepTimeouts = p.timeoutCount || 0;
      this.doAction(p.id, 'fold');
      p.timeoutCount = keepTimeouts;
      this.message = p.name + ' 挂机自动弃牌';
      return true;
    }

    if (t - this.turnStartedAt > this.turnTime * 1000) {
      // 超时：能过就过、能跟就跟、否则弃牌，并进入托管
      var toCall = Math.max(0, this.currentBet - p.bet);
      var action = toCall <= 0 ? 'check' : (p.chips >= toCall ? 'call' : 'fold');
      var prevTimeouts = p.timeoutCount || 0;
      this.doAction(p.id, action, undefined);
      // 本手进入托管（后续街道自动弃牌）；timeoutCount 累计，下一手按宽容策略决定是否自动回桌
      p.sitOut = true; p.sitOutAuto = true;
      p.timeoutCount = prevTimeouts + 1;
      var label = action === 'check' ? '过牌' : (action === 'call' ? '跟注' : '弃牌');
      this.message = p.name + ' 超时自动' + label + '（本手已托管）';
      return true;
    }
    return false;
  };

  // 序列化给指定玩家看（隐藏他人手牌，摊牌时全揭示）
  Room.prototype.serialize = function (forPlayerId) {
    var self = this;
    return {
      code: this.code,
      name: this.name,
      stage: this.stage,
      community: this.community.slice(),
      pot: this.pot,
      // 主池/边池拆解：仅当存在 all-in（边池只可能由 all-in 产生）且确实裂成多池时下发。
      // 否则各人 totalBet 不等只是"本轮下注尚未完成"（如翻前小盲 10 / 大盲 20），并非分池。
      potBreakdown: (function () {
        if (self.pot <= 0) return [];
        var hasAllIn = self.players.some(function (p) { return p.allIn; });
        if (!hasAllIn) return [];
        var ps = self.calcPots();
        if (ps.length <= 1) return [];
        return ps.map(function (x, i) { return { amount: x.amount, label: (i === 0 ? '主池' : ('边池' + i)) }; });
      })(),
      // 仅下发给本人：当前已成型的最大牌型（翻牌后即可计算），帮助新手看懂自己的牌
      myHandName: (function () {
        if (!forPlayerId) return '';
        var mp = self.getPlayer(forPlayerId);
        if (!mp || mp.folded || !mp.hand || mp.hand.length < 2) return '';
        if (self.community.length < 3) return '';   // 至少 2+3=5 张才能成牌
        try { return handName(best7(mp.hand.concat(self.community))); } catch (e) { return ''; }
      })(),
      allowRebuy: !!this.allowRebuy,
      showdownAt: this.showdownAt || 0,
      autoNextMs: this.autoNextMs || AUTO_NEXT_MS,
      hostAway: !!this.hostAway,
      hostAwayAt: this.hostAwayAt || 0,
      minRaise: this.minRaise,
      // 本轮最高下注额：客户端的跟注额/最小加注计算全依赖它（app.js toCall）。
      // 此前只在 serializeFull 下发，serialize 漏了 → 服务器模式下 toCall 变 NaN，
      // 测试的自动打牌循环也因此永远跟不动注（server.test 3 项失败的根因）。
      currentBet: this.currentBet || 0,
      dealerSeat: this.dealerSeat,
      turnSeat: this.turnSeat,
      handNumber: this.handNumber,
      message: this.message,
      lastResults: this.lastResults,
      hostId: this.hostId,
      canStart: this.stage === 'waiting' && this.getParticipants().length >= 2,
      timeLeft: (function () {
        if (self.stage === 'waiting' || self.stage === 'showdown' || self.turnSeat < 0) return 0;
        var v = Math.ceil(self.turnTime - (Date.now() - self.turnStartedAt) / 1000);
        return isFinite(v) ? Math.max(0, v) : 0;
      })(),
      turnDeadline: (self.stage === 'waiting' || self.stage === 'showdown' || self.turnSeat < 0)
        ? 0 : (self.turnStartedAt + self.turnTime * 1000),   // 绝对到期时间戳，客户端据此算倒计时（抗时钟漂移）
      serverNow: Date.now(),                                 // 房主当前时间，客户端结合 recvAt 抵消时钟差
      turnTimeTotal: self.turnTime,
      smallBlind: self.smallBlind,
      bigBlind: self.bigBlind,
      blindLevel: self.blindLevel || 1,
      blindUpEvery: self.blindUpEvery || 0,
      players: this.players.map(function (p) {
        // 观战者自己没有手牌；摊牌阶段他人手牌照常公开，故仅对"本人"这一项加限制
        var showHand = !p.spectator && ((forPlayerId && p.id === forPlayerId) || self.stage === 'showdown');
        return {
          id: p.id, name: p.name, seat: p.seat, chips: p.chips,
          spectator: !!p.spectator,                               // 观战中：不占座、不发牌
          folded: p.folded, allIn: p.allIn, bet: p.bet, totalBet: p.totalBet,
          acted: p.acted, connected: p.connected, lastAction: p.lastAction, sitOut: !!p.sitOut,
          sitOutAuto: !!p.sitOutAuto,                            // 因超时被自动托管（下一手可能自动回桌）
          timeoutCount: p.timeoutCount || 0,
          lastActionAt: p.lastActionAt || 0,                      // ← 修复：暴露僵尸判定信号
          hands: (self.stats[p.id] && self.stats[p.id].hands) || 0,
          wins: (self.stats[p.id] && self.stats[p.id].wins) || 0,
          won: (self.stats[p.id] && self.stats[p.id].won) || 0,
          isDealer: !p.spectator && p.seat === self.dealerSeat,
          isSB: !p.spectator && p.seat === self.sbSeat,
          isBB: !p.spectator && p.seat === self.bbSeat,
          isTurn: !p.spectator && p.seat === self.turnSeat,
          hand: showHand ? p.hand.slice() : [],
          handHidden: !showHand
        };
      })
    };
  };

  // ---------- 房主容错：完整快照（含所有手牌与牌堆，用于备份/恢复/接管） ----------
  Room.prototype.serializeFull = function () {
    var self = this;
    return {
      v: 1,
      code: this.code, name: this.name, hostId: this.hostId,
      startingChips: this.startingChips, smallBlind: this.smallBlind, bigBlind: this.bigBlind,
      blindUpEvery: this.blindUpEvery || 0, blindLevel: this.blindLevel || 1,
      baseSmallBlind: this.baseSmallBlind, baseBigBlind: this.baseBigBlind,
      turnTime: this.turnTime,
      allowRebuy: !!this.allowRebuy,
      autoNextMs: this.autoNextMs || AUTO_NEXT_MS,
      showdownAt: this.showdownAt || 0,
      hostAway: !!this.hostAway,
      hostAwayAt: this.hostAwayAt || 0,
      stats: this.stats,
      stage: this.stage, community: this.community.slice(), pot: this.pot,
      currentBet: this.currentBet, minRaise: this.minRaise,
      dealerSeat: this.dealerSeat, sbSeat: this.sbSeat, bbSeat: this.bbSeat, turnSeat: this.turnSeat,
      handNumber: this.handNumber, message: this.message, lastResults: this.lastResults,
      deck: this.deck.map(function (c) { return { r: c.r, s: c.s }; }),
      players: this.players.map(function (p) {
        return {
          id: p.id, name: p.name, seat: p.seat, chips: p.chips, bet: p.bet, totalBet: p.totalBet,
          spectator: !!p.spectator,
          folded: p.folded, allIn: p.allIn, acted: p.acted, connected: p.connected, sitOut: !!p.sitOut,
          sitOutAuto: !!p.sitOutAuto, timeoutCount: p.timeoutCount || 0,
          lastAction: p.lastAction, lastActionAt: p.lastActionAt || 0,  // ← 修复：快照带活跃时间
          hand: p.hand.map(function (c) { return { r: c.r, s: c.s }; })
        };
      })
    };
  };

  // 从完整快照重建房间（房主刷新恢复 / 客户端接管）
  Room.fromSnapshot = function (snap) {
    var room = new Room({
      code: snap.code || '', startingChips: snap.startingChips || 1000,
      smallBlind: snap.smallBlind || 10, bigBlind: snap.bigBlind || 20,
      turnTime: snap.turnTime || 30, blindUpEvery: snap.blindUpEvery || 0
    });
    room.baseSmallBlind = snap.baseSmallBlind || room.smallBlind;
    room.baseBigBlind = snap.baseBigBlind || room.bigBlind;
    room.blindLevel = snap.blindLevel || 1;
    room.name = snap.name || '';
    room.players = (snap.players || []).map(function (p) {
      return {
        id: p.id, name: p.name, chips: p.chips, seat: p.seat,
        spectator: !!p.spectator,
        folded: !!p.folded, allIn: !!p.allIn,
        hand: (p.hand || []).map(function (c) { return { r: c.r, s: c.s }; }),
        bet: p.bet || 0, totalBet: p.totalBet || 0, acted: !!p.acted,
        connected: p.connected !== false, lastAction: p.lastAction || null,
        sitOut: !!p.sitOut,
        sitOutAuto: !!p.sitOutAuto, timeoutCount: p.timeoutCount || 0,
        lastActionAt: p.lastActionAt || 0   // ← 修复：快照恢复保留活跃时间
      };
    });
    room.deck = (snap.deck || []).map(function (c) { return { r: c.r, s: c.s }; });
    room.community = (snap.community || []).map(function (c) { return { r: c.r, s: c.s }; });
    room.pot = snap.pot || 0;
    room.currentBet = snap.currentBet || 0;
    room.minRaise = snap.minRaise || room.bigBlind;
    room.dealerSeat = (snap.dealerSeat != null) ? snap.dealerSeat : -1;
    room.sbSeat = (snap.sbSeat != null) ? snap.sbSeat : -1;
    room.bbSeat = (snap.bbSeat != null) ? snap.bbSeat : -1;
    room.turnSeat = (snap.turnSeat != null) ? snap.turnSeat : -1;
    room.stage = snap.stage || 'waiting';
    room.allowRebuy = (snap.allowRebuy !== false);
    room.autoNextMs = snap.autoNextMs || AUTO_NEXT_MS;
    room.showdownAt = snap.showdownAt || 0;
    room.hostId = snap.hostId || null;
    room.stats = snap.stats || {};
    room.handNumber = snap.handNumber || 0;
    room.message = snap.message || '';
    room.lastResults = snap.lastResults || null;
    room.turnStartedAt = Date.now(); // 恢复后重新计时，避免立即超时托管
    return room;
  };

  var API = {
    SUITS: SUITS, RANKS: RANKS, CAT: CAT, CAT_NAME: CAT_NAME,
    DEFAULT_TURN_TIME: DEFAULT_TURN_TIME, ZOMBIE_STALE_MS: ZOMBIE_STALE_MS, MAX_NAME_LEN: MAX_NAME_LEN, MAX_PLAYERS: MAX_PLAYERS,
    AUTO_NEXT_MS: AUTO_NEXT_MS,
    rankLabel: rankLabel, cardLabel: cardLabel, isRed: isRed,
    createDeck: createDeck, shuffle: shuffle,
    evaluate5: evaluate5, compare: compare, best7: best7, handName: handName,
    Room: Room
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else global.PokerEngine = API;
})(typeof window !== 'undefined' ? window : globalThis);
