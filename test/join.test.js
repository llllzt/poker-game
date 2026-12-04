/*
 * join.test.js —— 「加入牌局」链路的专项测试
 *
 * 这份测试针对的是一类真实故障：**进不去房间**。
 * 它不在引擎规则里，而在"从打开页面到进入牌座"这条链路上，因此必须单独验证：
 *   1. 邀请链接 ?code= 能自动填入并直接加入（不再被"请先填写昵称"挡住）
 *   2. 房间列表在 P2P 模式下可见、可点击加入
 *   3. 昵称缺失时自动分配，不阻塞
 *   4. 大厅不可用 / 房间满员 时有明确提示且不会误入
 *
 * 做法：用 vm 把 app.js 加载进独立沙箱，逐场景设置 location.search。
 */
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var E = require('../engine.js');

var passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else {
    failed++;
    console.log('  ✗ ' + name + (extra !== undefined ? '  ← ' + JSON.stringify(extra) : ''));
  }
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

var APP_SRC = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

// ---------------- 最小 DOM 桩 ----------------
function mkClassList() {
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

function buildApp(search) {
  var allEls = {};
  function El(tag, id) {
    var self = this;
    this.tagName = tag || 'div';
    this.id = id || '';
    this._html = '';
    this.textContent = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.classList = mkClassList();
    this._handlers = {};
    Object.defineProperty(this, 'innerHTML', {
      get: function () { return self._html; },
      set: function (v) { self._html = String(v); if (v === '') self.children.length = 0; }
    });
    Object.defineProperty(this, 'className', {
      get: function () { return self._cls || ''; },
      set: function (v) { self._cls = String(v); }
    });
  }
  El.prototype.appendChild = function (c) { this.children.push(c); return c; };
  El.prototype.removeChild = function (c) { var i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); };
  El.prototype.remove = function () { };
  El.prototype.addEventListener = function (t, fn) { (this._handlers[t] = this._handlers[t] || []).push(fn); };
  El.prototype.removeEventListener = function () { };
  El.prototype.querySelector = function () { return null; };
  El.prototype.querySelectorAll = function () { return []; };
  El.prototype.focus = function () { };
  El.prototype.select = function () { };
  El.prototype.scrollIntoView = function () { };
  El.prototype.getBoundingClientRect = function () {
    return { top: 0, left: 0, right: 375, bottom: 760, width: 375, height: 72, x: 0, y: 0 };
  };
  El.prototype.click = function () {
    var self = this;
    (this._handlers.click || []).forEach(function (fn) { fn({ preventDefault: function () { }, target: self }); });
  };

  var doc = {
    getElementById: function (id) { return allEls[id] || (allEls[id] = new El('div', id)); },
    createElement: function (tag) { return new El(tag); },
    addEventListener: function () { },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    body: new El('body'),
    documentElement: {
      clientHeight: 800,
      style: { _p: {}, setProperty: function (k, v) { this._p[k] = v; }, removeProperty: function (k) { delete this._p[k]; } }
    }
  };

  var store = {};
  var ls = {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    setItem: function (k, v) { store[k] = String(v); },
    removeItem: function (k) { delete store[k]; }
  };

  var connects = [];          // 每次 PN.connect 的入参
  var lobbyWatchers = [];

  var sandbox = {
    console: console, Date: Date, Math: Math, Object: Object, Array: Array,
    String: String, Number: Number, Boolean: Boolean, JSON: JSON, Promise: Promise,
    parseInt: parseInt, parseFloat: parseFloat, isNaN: isNaN, isFinite: isFinite,
    setTimeout: setTimeout, clearTimeout: clearTimeout,
    setInterval: setInterval, clearInterval: clearInterval,
    URLSearchParams: URLSearchParams,
    requestAnimationFrame: function () { return 0; },
    location: { origin: 'http://localhost', pathname: '/', search: search || '' },
    document: doc,
    localStorage: ls,
    navigator: {},
    innerWidth: 375, innerHeight: 760,
    addEventListener: function () { }, removeEventListener: function () { },
    visualViewport: { height: 760, addEventListener: function () { }, removeEventListener: function () { } },
    fetch: function () { return Promise.reject(new Error('offline')); },
    matchMedia: function () { return { matches: false, addEventListener: function () { }, removeEventListener: function () { } }; },
    ResizeObserver: function () { this.observe = function () { }; this.unobserve = function () { }; this.disconnect = function () { }; },
    PokerEngine: E,
    PokerNet: {
      connect: function (opts) {
        connects.push(opts);
        return {
          sendAction: function () { }, startGame: function () { }, nextHand: function () { },
          resetChips: function () { }, leave: function () { }, destroy: function () { },
          rename: function () { }, sitOut: function () { }, rebuy: function () { },
          chat: function () { }, setAllowRebuy: function () { }, sitDown: function () { }, standUp: function () { }
        };
      },
      genId: function () { return 'p_me'; },
      listRooms: function (cb) { cb([]); },
      STALE_MS: 60000,
      __internals: {
        iceOpts: function () { return { iceServers: [] }; },
        queryParams: function () { return {}; },
        newPeer: function () { throw new Error('不应在测试中创建真实 peer'); }
      }
    },
    PokerLobby: {
      watch: function (fn) {
        lobbyWatchers.push(fn);
        fn([], { role: 'chair', available: true });
        return function () { };
      },
      publish: function () { return function () { }; }
    }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(APP_SRC, sandbox, { filename: 'app.js' });

  return {
    el: function (id) { return doc.getElementById(id); },
    connects: connects,
    pushRooms: function (rooms, meta) {
      lobbyWatchers.forEach(function (f) { f(rooms, meta || {}); });
    }
  };
}

(async function () {
  console.log('\n=== join.test.js · 加入牌局链路 ===\n');

  // ---------- 1. 无邀请链接：大厅显示房间列表 + 兜底手输码 ----------
  var app1 = buildApp('');
  await sleep(40);
  ok('P2P 模式下房间列表可见（不再被隐藏）',
    app1.el('roomListSection').classList.contains('hidden') === false);
  ok('P2P 模式下仍保留手输房间码入口',
    app1.el('codeJoinSection').classList.contains('hidden') === false);
  ok('P2P 模式下房间名输入可见（大厅要靠它认房间）',
    app1.el('roomNameField').classList.contains('hidden') === false);
  ok('未带链接时不自动加入', app1.connects.length === 0, app1.connects.length);

  // ---------- 2. 大厅推送房间 → 渲染 → 点击加入 ----------
  app1.pushRooms([
    { code: 'ABC123', name: '周五夜局', count: 3, stage: 'waiting' }
  ], { role: 'chair', available: true });

  var listEl = app1.el('roomList');
  ok('房间渲染出 1 条', listEl.children.length === 1, listEl.children.length);
  ok('房间名与人数已展示', /周五夜局/.test(listEl.children[0].innerHTML) && /3 人/.test(listEl.children[0].innerHTML),
    listEl.children[0].innerHTML);

  listEl.children[0].click();
  await sleep(20);
  ok('点击房间即以该房间码连接', app1.connects.length === 1 && app1.connects[0].code === 'ABC123',
    app1.connects.map(function (c) { return c.code; }));
  ok('昵称缺失时自动分配（不再阻塞在"请先填写昵称"）',
    !!app1.el('nameInput').value && app1.el('nameInput').value.length > 0,
    app1.el('nameInput').value);

  // ---------- 3. 满员房间：可见但不可点 ----------
  var app2 = buildApp('');
  await sleep(40);
  app2.pushRooms([{ code: 'FULL01', name: '满员局', count: 10, stage: 'preflop' }], { available: true });
  var fullList = app2.el('roomList');
  ok('满员房间仍然展示（让玩家知道这局存在）', fullList.children.length === 1);
  ok('满员房间带"已满"标记', /已满/.test(fullList.children[0].innerHTML), fullList.children[0].innerHTML);
  fullList.children[0].click();
  await sleep(20);
  ok('满员房间点击不发起连接', app2.connects.length === 0, app2.connects.length);

  // ---------- 4. 大厅不可用 → 明确提示改用手输码 ----------
  var app3 = buildApp('');
  await sleep(40);
  app3.pushRooms([], { available: false });
  var emptyText = app3.el('roomList').children[0] ? app3.el('roomList').children[0].textContent : '';
  ok('大厅不可用时给出降级提示', /房间码/.test(emptyText), emptyText);

  // ---------- 5. 邀请链接（小写码）：自动执行加入，无需任何输入 ----------
  var app4 = buildApp('?code=abc123');
  await sleep(160);
  ok('邀请链接自动发起加入（零输入）', app4.connects.length === 1, app4.connects.length);
  ok('房间码自动转为大写', app4.connects[0] && app4.connects[0].code === 'ABC123',
    app4.connects[0] && app4.connects[0].code);
  ok('链接加入时自动生成昵称', !!(app4.connects[0] && app4.connects[0].name),
    app4.connects[0] && app4.connects[0].name);
  ok('链接加入时不带观战标记', !(app4.connects[0] && app4.connects[0].spectate));

  // ---------- 6. 观战链接 ----------
  var app5 = buildApp('?code=ABC123&spectate=1');
  await sleep(160);
  ok('观战链接自动进入观战身份', app5.connects.length === 1 && app5.connects[0].spectate === true,
    app5.connects[0] && app5.connects[0].spectate);
  ok('观战链接勾选了观战选项', app5.el('spectateChk').checked === true);

  console.log('\n通过: ' + passed + '  失败: ' + failed);
  process.exit(failed ? 1 : 0);
})();
