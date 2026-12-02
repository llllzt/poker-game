/*
 * 客户端渲染冒烟测试：用最小 DOM 桩在 Node 中真实执行 app.js，
 * 依次驱动 大厅 → 等待室 → 牌局中 → 摊牌 → 破产补给 → 聊天 的渲染路径，
 * 用于捕获浏览器端才会暴露的运行时错误（未定义元素、空指针、类型错误等）。
 */
var E = require('../engine.js');

var passed = 0, failed = 0;
function ok(label, cond) {
  if (cond) { passed++; }
  else { failed++; console.log('  ✗ FAIL: ' + label); }
}

// ---------------- 最小 DOM 桩 ----------------
function mkClassList(el) {
  var set = {};
  return {
    add: function () { for (var i = 0; i < arguments.length; i++) set[arguments[i]] = 1; },
    remove: function () { for (var i = 0; i < arguments.length; i++) delete set[arguments[i]]; },
    contains: function (c) { return !!set[c]; },
    toggle: function (c, force) {
      var on = (force === undefined) ? !set[c] : !!force;
      if (on) set[c] = 1; else delete set[c];
      return on;
    }
  };
}

var allEls = {};
function El(tag, id) {
  var self = this;
  this.tagName = tag || 'div';
  this.id = id || '';
  this._html = '';
  this.textContent = '';
  this.value = '';
  this.disabled = false;
  this.style = {};
  this.dataset = {};
  this.children = [];
  this.classList = mkClassList(this);
  this._handlers = {};
  this.scrollTop = 0;
  this.scrollHeight = 0;
  Object.defineProperty(this, 'innerHTML', {
    get: function () { return self._html; },
    set: function (v) { self._html = String(v); if (v === '') self.children.length = 0; }
  });
  Object.defineProperty(this, 'className', {
    get: function () { return self._cls || ''; },
    set: function (v) {
      self._cls = String(v);
      String(v).split(/\s+/).forEach(function (c) { if (c) self.classList.add(c); });
    }
  });
}
El.prototype.appendChild = function (c) { this.children.push(c); return c; };
El.prototype.removeChild = function (c) {
  var i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1);
};
El.prototype.remove = function () { };
El.prototype.addEventListener = function (t, fn) { (this._handlers[t] = this._handlers[t] || []).push(fn); };
El.prototype.removeEventListener = function () { };
El.prototype.querySelector = function () { return null; };
El.prototype.querySelectorAll = function () { return []; };
El.prototype.focus = function () { };
El.prototype.select = function () { };
El.prototype.scrollIntoView = function () { };
// app.js 用 getBoundingClientRect 实测操作条/topbar 高度以计算 --bottom-inset
El.prototype.getBoundingClientRect = function () {
  return { top: 0, left: 0, right: 375, bottom: 760, width: 375, height: 72, x: 0, y: 0 };
};
El.prototype.click = function () {
  var self = this;
  (this._handlers.click || []).forEach(function (fn) {
    fn({ preventDefault: function () { }, target: self });
  });
};

var document = {
  getElementById: function (id) { return allEls[id] || (allEls[id] = new El('div', id)); },
  createElement: function (tag) { return new El(tag); },
  addEventListener: function () { },
  querySelector: function () { return null; },
  querySelectorAll: function () { return []; },
  body: new El('body'),
  // app.js 会读取 documentElement.style 写 CSS 变量（视口测量）
  documentElement: {
    clientHeight: 800,
    style: {
      _props: {},
      setProperty: function (k, v) { this._props[k] = v; },
      removeProperty: function (k) { delete this._props[k]; }
    }
  }
};

var store = {};
var localStorage = {
  getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
  setItem: function (k, v) { store[k] = String(v); },
  removeItem: function (k) { delete store[k]; }
};

// ---------------- 全局环境 ----------------
var captured = null;
var netStub = {
  sendAction: function () { }, startGame: function () { }, nextHand: function () { },
  resetChips: function () { }, leave: function () { }, destroy: function () { },
  rename: function () { }, sitOut: function () { }, rebuy: function () { },
  chat: function (t) { sentChats.push(t); }, setAllowRebuy: function () { }
};
var sentChats = [];

global.window = {
  PokerEngine: E,
  PokerNet: {
    connect: function (opts) { captured = opts; return netStub; },
    genId: function () { return 'p_me'; },
    listRooms: function (cb) { cb([]); },
    STALE_MS: 60000,
    __internals: { iceOpts: function () { return { iceServers: [] }; }, queryParams: function () { return {}; } }
  },
  location: { origin: 'http://localhost', pathname: '/', search: '' },
  // 视口相关：app.js 用它计算 --app-h（模拟窄屏竖屏手机）
  innerWidth: 375,
  innerHeight: 760,
  addEventListener: function () { },
  removeEventListener: function () { },
  visualViewport: { height: 760, addEventListener: function () { }, removeEventListener: function () { } }
};
global.requestAnimationFrame = function (fn) { return 0; };
global.document = document;
global.localStorage = localStorage;
global.navigator = {};
global.location = global.window.location;
global.fetch = function () { return Promise.reject(new Error('offline')); };
// 阻断定时器，避免测试进程挂住
var realSetInterval = global.setInterval;
global.setInterval = function () { return 0; };
global.clearInterval = function () { };
global.setTimeout = function () { return 0; };
global.clearTimeout = function () { };

// ---------------- 执行 app.js ----------------
var appErr = null;
try {
  // app.js 引用 window.PokerEngine / window.PokerNet，且直接操作 document
  // 注意：它依赖全局 window，因此在 Node 里 require 后即执行 IIFE
  require('../app.js');
} catch (e) {
  appErr = e;
}
ok('app.js 顶层执行无异常', !appErr);
if (appErr) {
  console.log('    异常: ' + appErr.message);
  console.log(appErr.stack.split('\n').slice(0, 4).join('\n'));
}

// ---------------- 驱动各渲染路径 ----------------
// 先模拟"填昵称 → 点创建房间"，让 app.js 真正走到 PN.connect 并交出 onState 回调
if (!appErr) {
  // 注意：元素由 getElementById 首次访问时才创建，故统一用 document.getElementById 取值后再赋值
  function el(id) { return document.getElementById(id); }
  el('nameInput').value = '我';
  // 房间参数（验证 readRoomConfig 把 number + select 都透传到 PN.connect）
  el('startingChipsInput').value = '2000';
  el('smallBlindInput').value = '20';
  el('bigBlindInput').value = '40';
  el('turnTimeInput').value = '45';
  el('blindUpInput').value = '10';
  try { el('createBtn').click(); } catch (e) {
    console.log('    创建房间异常: ' + e.message);
  }
}

if (captured) {
  // 0) 房间参数透传（readRoomConfig 读取 number + select）
  ok('房间参数透传（筹码/盲注/时限/升级间隔）',
    !!captured.config && captured.config.startingChips === 2000 && captured.config.smallBlind === 20 &&
    captured.config.bigBlind === 40 && captured.config.turnTime === 45 && captured.config.blindUpEvery === 10);

  // 1) 等待室
  var waitingState = {
    code: 'ABC123', stage: 'waiting', hostId: 'p_me', canStart: false,
    players: [{ id: 'p_me', name: '我', chips: 1000, seat: 0 }]
  };
  var errW = null;
  try { captured.onState(waitingState); } catch (e) { errW = e; }
  ok('渲染等待室无异常', !errW);
  if (errW) console.log('    异常: ' + errW.message);

  // 2) 牌局中（自己回合 + 有底池 + 有主/边池 + 有牌型提示）
  function player(o) {
    return {
      id: o.id, name: o.name, seat: o.seat, chips: o.chips,
      folded: !!o.folded, allIn: !!o.allIn, bet: o.bet || 0, totalBet: o.totalBet || 0,
      acted: !!o.acted, connected: o.connected !== false, lastAction: o.lastAction || null,
      sitOut: !!o.sitOut, sitOutAuto: !!o.sitOutAuto, timeoutCount: o.timeoutCount || 0,
      hands: o.hands || 0, wins: o.wins || 0, won: o.won || 0,
      isDealer: !!o.isDealer, isSB: !!o.isSB, isBB: !!o.isBB, isTurn: !!o.isTurn,
      hand: o.hand || [], handHidden: !o.hand || !o.hand.length
    };
  }
  var now = Date.now();
  var playState = {
    code: 'ABC123', stage: 'flop', community: [{ r: 14, s: 0 }, { r: 7, s: 1 }, { r: 2, s: 2 }],
    pot: 700, currentBet: 300, minRaise: 100, dealerSeat: 0, turnSeat: 0, handNumber: 3,
    message: '', lastResults: null, hostId: 'p_me', canStart: false,
    timeLeft: 25, turnDeadline: now + 25000, serverNow: now, turnTimeTotal: 30,
    potBreakdown: [{ amount: 300, label: '主池' }, { amount: 400, label: '边池1' }],
    myHandName: '一对', allowRebuy: true, showdownAt: 0, autoNextMs: 8000,
    smallBlind: 15, bigBlind: 30, blindLevel: 2, blindUpEvery: 10,
    players: [
      player({ id: 'p_me', name: '我', seat: 0, chips: 700, bet: 300, totalBet: 300, isDealer: true, isTurn: true, hand: [{ r: 14, s: 1 }, { r: 9, s: 3 }], hands: 3, wins: 1, won: 120 }),
      player({ id: 'p_b', name: '对手<B>', seat: 1, chips: 400, bet: 300, totalBet: 300, allIn: true, isBB: true, lastAction: 'allin', hands: 3, wins: 0, won: 0 })
    ]
  };
  var errP = null;
  try { captured.onState(playState); } catch (e) { errP = e; }
  ok('渲染牌局中（含主/边池 + 牌型 + 加注面板）无异常', !errP);
  if (errP) { console.log('    异常: ' + errP.message); console.log(errP.stack.split('\n').slice(0, 4).join('\n')); }
  function childText(el) {
    return (el.children || []).map(function (c) { return c.textContent || ''; }).join(' | ');
  }
  ok('底池文字已写入', /底池 700/.test(childText(allEls['pot'])));
  ok('主/边池拆解已写入', /主池 300/.test(childText(allEls['pot'])) && /边池1 400/.test(childText(allEls['pot'])));
  ok('盲注与级别已写入底池区', /盲注 15\/30/.test(childText(allEls['pot'])) && /Lv\.2/.test(childText(allEls['pot'])));
  ok('自己牌型提示已写入', /一对/.test(allEls['myHand'].textContent));
  ok('快捷注码渲染出底池比例档位', (allEls['raiseQuick'].children.length > 0) &&
    /池/.test(allEls['raiseQuick'].children[0].innerHTML));

  // ---- 移动端适配（iPhone 无震动 / 折叠屏 / 地址栏伸缩） ----
  ok('轮到自己时 body 带 my-turn（iPhone 无震动，靠视觉脉冲兜底）',
    document.body.classList.contains('my-turn') === true);
  ok('视口变量 --app-h 已按实测写入',
    document.documentElement.style._props['--app-h'] === '760px');
  ok('底部让位 --bottom-inset 已实测写入（不再硬编码 108px）',
    typeof document.documentElement.style._props['--bottom-inset'] === 'string');
  ok('竖屏窄屏首次进桌出现横屏建议（一次性轻提示）',
    allEls['rotateHint'].classList.contains('show') === true);

  // 房主切后台：客户端要能安全渲染该状态（提示文案由 refreshHostStatus 负责）
  var awayState = JSON.parse(JSON.stringify(playState));
  awayState.hostAway = true;
  var errAway = null;
  try { captured.onState(awayState); } catch (e) { errAway = e; }
  ok('渲染「房主离开」状态无异常', !errAway);
  if (errAway) console.log('    异常: ' + errAway.message);
  try { captured.onState(playState); } catch (e) { }   // 复位，后续断言沿用正常状态
  // 椭圆半径按牌桌尺寸自适应：最外侧座位必须整张卡落在圆角椭圆内，否则会被裁一半
  var seatEls = allEls['seats'].children;
  ok('座位已渲染', seatEls.length > 0);
  ok('座位坐标落在安全椭圆内（不被牌桌圆角裁切）', seatEls.length > 0 && seatEls.every(function (el) {
    var lx = parseFloat(el.style.left), ty = parseFloat(el.style.top);
    return isFinite(lx) && isFinite(ty) && lx >= 15 && lx <= 85 && ty >= 12 && ty <= 88;
  }));

  // 3) 摊牌
  var showState = JSON.parse(JSON.stringify(playState));
  showState.stage = 'showdown';
  showState.turnSeat = -1;
  showState.showdownAt = now;
  showState.lastResults = {
    type: 'showdown',
    community: playState.community,
    pots: [{ amount: 700, winners: ['p_me'], handName: '一对' }],
    hands: [
      { id: 'p_me', name: '我', cards: [{ r: 14, s: 1 }, { r: 9, s: 3 }], handName: '一对', detail: '一对 A', cat: 1, bet: 300 },
      { id: 'p_b', name: '对手<B>', cards: [{ r: 7, s: 0 }, { r: 2, s: 3 }], handName: '两对', detail: '两对 7-2', cat: 2, bet: 300 }
    ]
  };
  var errS = null;
  try { captured.onState(showState); } catch (e) { errS = e; }
  ok('渲染摊牌横幅无异常', !errS);
  if (errS) console.log('    异常: ' + errS.message);
  ok('摊牌结果已写入且昵称被转义', /两对/.test(allEls['banner'].innerHTML) && /&lt;B&gt;/.test(allEls['banner'].innerHTML));
  // 摊牌分支不经过 updateActionBar，必须显式清掉脉冲，否则会一直闪
  ok('摊牌后「轮到你」脉冲已清除', document.body.classList.contains('my-turn') === false);

  // 4) 破产：显示补给条
  var bustState = JSON.parse(JSON.stringify(showState));
  bustState.players[0].chips = 0;
  var errB = null;
  try { captured.onState(bustState); } catch (e) { errB = e; }
  ok('渲染破产状态无异常', !errB);
  ok('破产补给条已显示', allEls['bustBar'].classList.contains('hidden') === false);
  ok('补给按钮可用（房主未关闭）', allEls['rebuyBtn'].disabled === false);

  // 5) 房主关闭补给
  var noRebuy = JSON.parse(JSON.stringify(bustState));
  noRebuy.allowRebuy = false;
  try { captured.onState(noRebuy); } catch (e) { }
  ok('房主关闭补给后按钮禁用', allEls['rebuyBtn'].disabled === true);

  // 6) 聊天
  var errC = null;
  try { captured.onChat({ playerId: 'p_b', name: '对手<B>', text: '好牌<script>' }); } catch (e) { errC = e; }
  ok('聊天消息渲染无异常', !errC);
  ok('聊天内容已转义（防 XSS）', /&lt;script&gt;/.test(allEls['chatList'].children[0].innerHTML));

  // 7) 自己发言走 net.chat
  var chatInput = allEls['chatInput'];
  chatInput.value = '快点~';
  var sendBtn = allEls['chatSend'];
  try { sendBtn.click(); } catch (e) { }
  ok('自己发言经 net.chat 发出', sentChats.indexOf('快点~') >= 0);

  // 8) 空状态 / 异常输入不应崩溃
  var errN = null;
  try { captured.onState(null); } catch (e) { errN = e; }
  ok('onState(null) 不崩溃', !errN);
  // 9) 观战状态渲染
  var specState = JSON.parse(JSON.stringify(playState));
  specState.players = specState.players.filter(function (p) { return p.id !== 'p_me'; });
  var spMe = player({ id: 'p_me', name: '我', seat: -1, chips: 0 });
  spMe.spectator = true;
  specState.players.push(spMe);
  var errSpec = null;
  try { captured.onState(specState); } catch (e) { errSpec = e; }
  ok('渲染观战状态无异常', !errSpec);
  if (errSpec) console.log('    异常: ' + errSpec.message);
  ok('观战状态条已显示', allEls['specBar'].classList.contains('hidden') === false);
  ok('观战状态条文案含「观战中」', /观战中/.test(allEls['specText'].textContent));
  ok('观战者无操作条', allEls['actionBar'].classList.contains('hidden') === true);
  ok('观战者不显示破产补给条', allEls['bustBar'].classList.contains('hidden') === true);

  // 10) 战绩跨局持久化
  ok('战绩已持久化到 localStorage', (function () {
    try {
      var s = JSON.parse(store['th_stats_v1']);
      return !!(s && s['我'] && s['我'].wins === 1 && s['我'].hands === 3);
    } catch (e) { return false; }
  })());

  // 11) 战绩弹窗
  var errSt = null;
  try { document.getElementById('statsBtnLobby').click(); } catch (e) { errSt = e; }
  ok('战绩弹窗渲染无异常', !errSt);
  var statsListEl = document.getElementById('statsList');
  ok('战绩弹窗列出记录（按胜场排序，我排第一）',
    statsListEl.children.length > 0 && /我/.test(statsListEl.children[0].innerHTML));

} else {
  ok('PN.connect 已被调用（可捕获渲染回调）', false);
}

console.log('\n通过: ' + passed + '  失败: ' + failed);
process.exit(failed ? 1 : 0);
