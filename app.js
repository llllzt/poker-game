/*
 * 前端交互：大厅 -> 创建/加入 -> 牌桌渲染与操作
 * 依赖：PokerEngine（engine.js）、PokerNet（net.js）、PeerJS（CDN）
 *
 * 改动记录（fix: 多盘游戏后同名玩家重复）：
 *  - layout() 增加 me===null 分支处理，避免旁观视角/本地 playerId 不在 players 中时
 *    others.forEach 访问 positions[i+1] 越界（positions[n] 为 undefined → NaN），
 *    导致座位"漂走"看起来像少了一张/与上一位重合；
 *  - 渲染 chip stakes / 公共牌前对 p.id 做防御性判空。
 */
(function () {
  'use strict';
  var PE = window.PokerEngine, PN = window.PokerNet;

  // ---------- DOM ----------
  var $ = function (id) { return document.getElementById(id); };
  var lobby = $('lobby'), game = $('game');
  var nameInput = $('nameInput'), codeInput = $('codeInput');
  var roomNameInput = $('roomNameInput'), roomNameField = $('roomNameField');
  var roomListSection = $('roomListSection'), roomList = $('roomList'), codeJoinSection = $('codeJoinSection');
  var lobbyHint = $('lobbyHint');
  var createBtn = $('createBtn'), joinBtn = $('joinBtn'), lobbyMsg = $('lobbyMsg');
  var roomCodeEl = $('roomCode'), copyBtn = $('copyBtn'), statusEl = $('status'), leaveBtn = $('leaveBtn');
  var hallTag = $('hallTag');
  var waiting = $('waiting'), playerList = $('playerList'), startBtn = $('startBtn');
  var tableWrap = $('table'), seatsEl = $('seats'), communityEl = $('community'), potEl = $('pot');
  var actionBar = $('actionBar'), toCallEl = $('toCall'), myChipsEl = $('myChips'), turnTimerEl = $('turnTimer');
  var raiseBox = $('raiseBox'), raiseInput = $('raiseInput'), raiseLabel = $('raiseLabel'), allinBtn = $('allinBtn'), raiseQuick = $('raiseQuick');
  var foldBtn = $('foldBtn'), checkBtn = $('checkBtn'), callBtn = $('callBtn'), raiseBtn = $('raiseBtn'), sitoutBtn = $('sitoutBtn');
  var hostBar = $('hostBar'), nextHandBtn = $('nextHandBtn'), resetBtn = $('resetBtn'), allowRebuyBtn = $('allowRebuyBtn');
  var banner = $('banner');
  var myHandEl = $('myHand'), bustBar = $('bustBar'), rebuyBtn = $('rebuyBtn'), autoNextTip = $('autoNextTip');
  var chatPanel = $('chatPanel'), chatList = $('chatList'), chatInput = $('chatInput'), chatSend = $('chatSend'), chatToggle = $('chatToggle'), chatQuick = $('chatQuick');
  var muteBtn = $('muteBtn'), shareBtn = $('shareBtn');
  var spectateChk = $('spectateChk'), specBar = $('specBar'), specText = $('specText'), sitDownBtn = $('sitDownBtn');
  var statsBtnLobby = $('statsBtnLobby'), statsModal = $('statsModal'), statsList = $('statsList'), statsClose = $('statsClose');
  var rotateHint = $('rotateHint'), rotateOk = $('rotateOk');

  // ---------- 行动倒计时（本地动画驱动：SVG 圆环 + 数字，收到新 state 时重置基线） ----------
  var RING_C = 97.4; // 2πr, r=15.5
  var POT_CHIP_STEP = 30;   // 底池筹码串密度：每 30 筹加一枚
  var STAKE_CHIP_STEP = 25; // 下注筹码堆密度：每 25 筹加一枚
  var turnClock = { deadline: 0, serverNow: 0, recvAt: 0, total: 30, fallback: 0, warned: false, mine: false };
  var turnNotifiedKey = '';   // 本轮「轮到你」提醒去重键

  // ---------- 提示音 / 震动（可静音，无需外部音频资源） ----------
  var MUTE_KEY = 'th_muted';
  var muted = (function () { try { return localStorage.getItem(MUTE_KEY) === '1'; } catch (e) { return false; } })();
  var audioCtx = null;
  function unlockAudio() {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) { }
  }
  function beep(freq, dur, vol) {
    if (muted) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.value = vol || 0.07;
      o.connect(g); g.connect(audioCtx.destination);
      o.start();
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + (dur || 0.18));
      o.stop(audioCtx.currentTime + (dur || 0.18) + 0.02);
    } catch (e) { }
  }
  function vibrate(pattern) {
    if (muted) return;
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { }
  }
  // iPhone Safari 从未实现 navigator.vibrate，iOS 上震动是完全无效的；
  // 安卓也会因系统静音/省电策略被降级。所以「轮到你」必须有纯视觉兜底
  // （body.my-turn 的全屏金色脉冲，见 style.css），不能只依赖震动。
  var CAN_VIBRATE = !!(typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function');
  function syncMuteBtn() { if (muteBtn) muteBtn.textContent = muted ? '🔇' : '🔔'; }
  syncMuteBtn();
  // iOS 要求音频必须由用户手势解锁，且 AudioContext 可能随时被系统挂起，
  // 因此对多种手势都挂上（部分浏览器不派发 touchstart）。
  ['click', 'touchend', 'pointerdown', 'keydown'].forEach(function (ev) {
    document.addEventListener(ev, unlockAudio, { once: true, passive: true });
  });

  // ================= 视口测量与动态布局 =================
  // 真机背景（线下同 WiFi / 手机为主）：
  //   · iPhone Safari 地址栏会随滚动收起，可视高度随之变化；
  //   · vivo X Fold5 等折叠屏在内屏开合时可视区尺寸突变（约 730×830 ↔ 外屏手机尺寸）；
  //   · 手机横竖屏切换会整体重排；
  //   · 操作条高度不是固定的：加注面板展开、快捷注码换行都会让它从 72px 涨到 180px+。
  // 原实现用 calc(100dvh - 36px - 108px) 写死让位高度，且 dvh 需要 Chromium 108+，
  // 在 vivo 等较旧内核上整条 height 声明失效 → 表现为「牌桌塌陷」或「底部座位被压住」。
  // 这里改为 JS 实测写入 CSS 变量，CSS 只引用变量（见 style.css 的 v2.6.0 段）。
  var rootEl = document.documentElement || document.body || {};
  var rootStyle = rootEl.style || { setProperty: function () { }, removeProperty: function () { } };
  var lastBottomInset = -1;

  function measureBottomInset() {
    // 只统计「脱离文档流（fixed）」的底部浮层：
    // 文档流内的条（如桌面端的 host-bar、stickey 的 bust-bar）本身已经占据 flex 空间，
    // 若再从牌桌的 padding-bottom 里扣一次，会造成双重扣减 —— 横屏下牌桌会被压成一条线。
    var max = 0;
    ['actionBar', 'hostBar', 'bustBar'].forEach(function (id) {
      var el = $(id);
      if (!el || el.classList.contains('hidden')) return;
      if (!isFixedPositioned(el)) return;
      var r = el.getBoundingClientRect();
      if (r.height > 0) max = Math.max(max, r.height);
    });
    return max;
  }

  function isFixedPositioned(el) {
    try {
      if (window.getComputedStyle) {
        var cs = window.getComputedStyle(el);
        if (cs && cs.position) return cs.position === 'fixed';
      }
    } catch (e) { }
    // 兜底（无 getComputedStyle 的环境）：移动端 action-bar / host-bar 恒为 fixed
    return el.classList.contains('action-bar') || el.classList.contains('host-bar');
  }

  function syncBottomInset() {
    var v = Math.round(measureBottomInset());
    if (v === lastBottomInset) return;   // 值没变就不写，避免无意义的重排
    lastBottomInset = v;
    rootStyle.setProperty('--bottom-inset', v + 'px');
  }

  function applyViewportVars() {
    // 布局基准用 innerHeight 而不是 visualViewport.height：
    // 软键盘弹出时 innerHeight 不变，可避免聊天输入时牌桌被反复压缩抖动；
    // 而 iOS 地址栏收缩、折叠屏开合、横竖屏切换时 innerHeight 都会正确更新。
    var h = window.innerHeight || document.documentElement.clientHeight || 0;
    if (h > 0) rootStyle.setProperty('--app-h', Math.round(h) + 'px');
    // 视觉视口高度单独导出，供弹窗/浮层避让软键盘使用
    var vv = window.visualViewport;
    if (vv && vv.height) rootStyle.setProperty('--vv-h', Math.round(vv.height) + 'px');
    var tb = document.querySelector('.topbar');
    if (tb) rootStyle.setProperty('--topbar-h', Math.round(tb.getBoundingClientRect().height) + 'px');
    syncBottomInset();
  }
  applyViewportVars();

  // 浮层高度变化（面板展开、文案变长、徽标增减）都要跟随，不只依赖窗口 resize
  if (typeof ResizeObserver === 'function') {
    var chromeObserver = new ResizeObserver(function () { syncBottomInset(); });
    ['actionBar', 'hostBar', 'bustBar'].forEach(function (id) {
      var el = $(id);
      if (el) chromeObserver.observe(el);
    });
  }

  // 视口变化统一入口（带防抖：折叠屏开合会连续触发多次）
  var viewportTimer = 0;
  function onViewportChange() {
    if (viewportTimer) clearTimeout(viewportTimer);
    viewportTimer = setTimeout(function () {
      viewportTimer = 0;
      // 重排期间关掉座位过渡动画，否则座位卡会从旧位置"飞"到新位置
      document.body.classList.add('layout-shift');
      lastBottomInset = -1;   // 强制重算
      applyViewportVars();
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { document.body.classList.remove('layout-shift'); });
      });
    }, 120);
  }
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('orientationchange', function () {
    onViewportChange();
    // iOS 旋转后 innerHeight 更新有延迟，补两次校正
    setTimeout(applyViewportVars, 350);
    setTimeout(applyViewportVars, 900);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', onViewportChange);
    window.visualViewport.addEventListener('scroll', onViewportChange);
  }
  window.addEventListener('pageshow', applyViewportVars);
  // 倒计时：以房主广播的 turnDeadline(绝对到期) + serverNow 为基准，抵消双方时钟差，避免漂移误托管
  function renderTurnTimer() {
    if (!turnTimerEl || turnTimerEl.classList.contains('hidden')) return;
    var rem = 0;
    if (turnClock.deadline && turnClock.serverNow) {
      rem = (turnClock.deadline - turnClock.serverNow) / 1000 - (Date.now() - turnClock.recvAt) / 1000;
    } else if (typeof turnClock.fallback === 'number') {
      rem = turnClock.fallback - (Date.now() - turnClock.recvAt) / 1000;
    }
    rem = Math.max(0, rem);
    var frac = turnClock.total > 0 ? Math.min(1, rem / turnClock.total) : 0;
    var fg = turnTimerEl.querySelector('.ring-fg'), num = turnTimerEl.querySelector('.timer-num');
    if (fg) {
      fg.style.strokeDashoffset = RING_C * (1 - frac);
      fg.classList.toggle('warn', rem <= 15 && rem > 5);
      fg.classList.toggle('danger', rem <= 5);
    }
    if (num) num.textContent = Math.ceil(rem);
    // 仅自己回合时，在最后 5 秒给一次提示音/震动，避免手机放着错过而超时
    if (turnClock.mine && rem <= 5 && rem > 0 && !turnClock.warned) {
      turnClock.warned = true; beep(1320, 0.12, 0.06); vibrate(60);
    }
    if (rem <= 0) turnTimerEl.classList.add('hidden');
  }
  setInterval(function () { renderTurnTimer(); updateAutoNextTip(lastState); }, 200);

  var net = null, myId = null, myRole = null, myName = null, myCode = null;
  var lastState = null;

  function showScreen(s) {
    lobby.classList.toggle('active', s === 'lobby');
    game.classList.toggle('active', s === 'game');
  }

  function sessionKey() { return 'th_session'; }
  function loadSession() { try { return JSON.parse(localStorage.getItem(sessionKey())); } catch (e) { return null; } }
  function saveSession(s) { try { localStorage.setItem(sessionKey(), JSON.stringify(s)); } catch (e) { } }
  function clearSession() { try { localStorage.removeItem(sessionKey()); } catch (e) { } }

  function genCode() {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    var c = '';
    for (var i = 0; i < 6; i++) c += chars[Math.floor(Math.random() * chars.length)];
    return c;
  }

  // 昵称兜底：从邀请链接或房间列表点进来时，用户可能还没填昵称。
  // 自动分配一个可改的昵称，保证「点一下就进」，而不是被一句"请先填写昵称"挡在门外。
  // 进房后点自己的座位卡即可改名。
  function ensureName() {
    var v = ((nameInput && nameInput.value) || '').trim();
    if (v) return v.slice(0, (PE && PE.MAX_NAME_LEN) || 10);
    var auto = '玩家' + Math.random().toString(36).slice(2, 6).toUpperCase();
    if (nameInput) nameInput.value = auto;
    return auto;
  }

  var baseStatus = '';   // onStatus 的原始文案，用于房主离开提示消失后恢复
  function setStatus(t) {
    baseStatus = t || '';
    if (!statusEl) return;
    statusEl.textContent = baseStatus;
    statusEl.classList.remove('warn');
  }

  // ---------- 房主在线状态（P2P 模式下全桌都依赖房主那台手机） ----------
  // 房主切后台/锁屏时页面会被系统冻结，发牌、超时托管、广播全部停摆。
  // 这段时间全桌只会"停在原地"，玩家无法分辨是自己网络坏了还是房主不在，
  // 因此这里用两种信号显式提示：① 房主主动广播的 hostAway；② 房主心跳（5s 一次）缺失。
  var lastHostBeat = 0;
  var pendingActionAt = 0;      // 玩家刚提交操作、尚未收到房主回执的时刻
  var HOST_SILENT_MS = 16000;   // 房主每 5s 一次心跳，连续约 3 次缺失判定为离开
  function hostAwayNow() {
    if (myRole === 'host') return false;                    // 自己就是房主，不需要提示
    if (lastState && lastState.hostAway) return true;        // 房主冻结前成功广播了"我离开了"
    if (!lastHostBeat) return false;                         // 尚未建立心跳基线（或局域网服务器模式）
    return (Date.now() - lastHostBeat) > HOST_SILENT_MS;
  }
  function refreshHostStatus() {
    if (!statusEl) return;
    // 刚点了操作但迟迟没有回执：先告诉玩家"已提交"，避免以为没点到而反复点
    if (pendingActionAt && Date.now() - pendingActionAt > 2500) {
      if (!statusEl.classList.contains('warn')) {
        statusEl.textContent = '已提交，等待房主响应…';
        statusEl.classList.add('warn');
      }
      return;
    }
    if (hostAwayNow()) {
      if (!statusEl.classList.contains('warn')) {
        statusEl.textContent = '房主暂时离开，牌局稍候…';
        statusEl.classList.add('warn');
      }
    } else if (statusEl.classList.contains('warn')) {
      statusEl.textContent = baseStatus;
      statusEl.classList.remove('warn');
    }
  }
  setInterval(refreshHostStatus, 1000);

  // ---------- 竖屏推荐提示（一次性轻提示，不打断开局） ----------
  // 折叠屏展开内屏与小平板空间充足，不做提示；窄屏竖屏首次进桌提示一次，之后记住偏好。
  var ROTATE_PREF_KEY = 'th_rotate_pref';
  var rotateHintTimer = 0, rotateHintShown = false;
  function hideRotateHint(remember) {
    if (rotateHintTimer) { clearTimeout(rotateHintTimer); rotateHintTimer = 0; }
    if (!rotateHint) return;
    rotateHint.classList.remove('show');
    rotateHint.classList.add('hidden');
    if (remember !== false) { try { localStorage.setItem(ROTATE_PREF_KEY, '1'); } catch (e) { } }
  }
  function maybeShowRotateHint() {
    if (!rotateHint || rotateHintShown) return;
    rotateHintShown = true;   // 每个会话最多提示一次
    try { if (localStorage.getItem(ROTATE_PREF_KEY) === '1') return; } catch (e) { }
    var w = window.innerWidth || 0, h = window.innerHeight || 0;
    if (h <= w) return;                 // 已是横屏
    if (Math.min(w, h) >= 620) return;  // 折叠屏展开 / 平板，空间足够
    rotateHint.classList.remove('hidden');
    rotateHint.classList.add('show');
    rotateHintTimer = setTimeout(function () { hideRotateHint(true); }, 9000);
  }

  // 读取大厅「房间参数」配置（起始筹码 / 小盲 / 大盲）；非法值回退到引擎默认
  function readRoomConfig() {
    function num(id) { var v = parseInt($(id).value, 10); return isNaN(v) ? 0 : v; }
    var cfg = {};
    var sc = num('startingChipsInput'), sb = num('smallBlindInput'), bb = num('bigBlindInput');
    if (sc >= 100) cfg.startingChips = sc;
    if (sb >= 1) cfg.smallBlind = sb;
    if (bb >= 2) cfg.bigBlind = bb;
    var tt = num('turnTimeInput'), bu = num('blindUpInput');
    if (tt >= 5 && tt <= 180) cfg.turnTime = tt;   // 行动时限（秒）
    if (bu >= 0) cfg.blindUpEvery = bu;            // 0 = 不升级
    return cfg;
  }

  // 累计战绩（跨局持久，存本机）
  var STATS_KEY = 'th_stats_v1';
  function loadStatsAll() { try { return JSON.parse(localStorage.getItem(STATS_KEY)) || {}; } catch (e) { return {}; } }
  function saveStatsAll(o) { try { localStorage.setItem(STATS_KEY, JSON.stringify(o)); } catch (e) { } }
  // 引擎侧战绩在「重置筹码／重开房间」后会清零，故用 max 合并，保证累计单调不回退
  function mergeStats(players) {
    if (!players || !players.length) return;
    var all = loadStatsAll(), changed = false;
    players.forEach(function (p) {
      if (!p || !p.name || p.spectator) return;
      var cur = all[p.name] || { hands: 0, wins: 0, won: 0 };
      var h = p.hands || 0, w = p.wins || 0, n = p.won || 0;
      if (h > cur.hands) { cur.hands = h; changed = true; }
      if (w > cur.wins) { cur.wins = w; changed = true; }
      if (n > cur.won) { cur.won = n; changed = true; }
      all[p.name] = cur;
    });
    if (changed) saveStatsAll(all);
  }
  function renderStatsModal() {
    if (!statsList) return;
    var all = loadStatsAll();
    var rows = Object.keys(all).map(function (k) {
      return { name: k, hands: all[k].hands || 0, wins: all[k].wins || 0, won: all[k].won || 0 };
    }).filter(function (r) { return r.hands > 0; })
      .sort(function (a, b) { return (b.wins - a.wins) || (b.won - a.won); });
    statsList.innerHTML = '';
    if (!rows.length) {
      var li0 = document.createElement('li');
      li0.className = 'stats-empty';
      li0.textContent = '还没有战绩，打完一手就会自动记录';
      statsList.appendChild(li0);
      return;
    }
    rows.forEach(function (r) {
      var li = document.createElement('li');
      li.className = 'stats-row';
      li.innerHTML = '<span class="sr-name">' + escapeHtml(r.name) + '</span>' +
        '<span class="sr-num">' + r.wins + ' 胜 / ' + r.hands + ' 手</span>' +
        '<span class="sr-win">赢 ' + r.won + '</span>';
      statsList.appendChild(li);
    });
  }

  // ---------- 大厅操作 ----------
  createBtn.addEventListener('click', function () {
    var name = ensureName();
    myName = name;
    myId = PN.genId();
    myRole = 'host';
    lobbyMsg.textContent = '';
    var cfg = readRoomConfig();
    if (currentMode === 'server') {
      // 服务器模式：房间名交给服务器生成房间码，加入者看目录点击
      var rn = (roomNameInput.value || '').trim() || (myName + '的局');
      myCode = null;
      saveSession({ code: '', playerId: myId, role: 'host', name: myName, roomName: rn, config: cfg });
      startNet({ roomName: rn, config: cfg });
    } else {
      // P2P 回退：若 session 中已有本机创建的房主房间（刷新/误关后回来），
      // 复用原房间码与 playerId（及原配置），net 层会从 localStorage 快照自动恢复牌局；
      // 否则本地生成新房间码。
      var sess = loadSession();
      var cfg2 = (sess && sess.config) ? sess.config : cfg;
      // 房间名在 P2P 模式下也要有：在线大厅靠它让其他人认出这是哪个局
      var rn2 = (roomNameInput.value || '').trim() || (myName + '的局');
      if (sess && sess.role === 'host' && sess.code) {
        myCode = sess.code;
        myId = sess.playerId;
        saveSession({ code: myCode, playerId: myId, role: 'host', name: myName, roomName: rn2, config: cfg2 });
        lobbyMsg.textContent = '已恢复房间 ' + myCode + '，牌局将自动续上';
      } else {
        myCode = genCode();
        saveSession({ code: myCode, playerId: myId, role: 'host', name: myName, roomName: rn2, config: cfg2 });
      }
      startNet({ roomName: rn2, config: cfg2 });
    }
  });

  joinBtn.addEventListener('click', function () {
    var code = (codeInput.value || '').trim().toUpperCase();
    if (!code) { lobbyMsg.textContent = '请输入房间码'; return; }
    var name = ensureName();
    myName = name;
    var spectate = !!(spectateChk && spectateChk.checked);
    var sess = loadSession();
    myId = (sess && sess.code === code) ? sess.playerId : PN.genId();
    myCode = code;
    myRole = 'client';
    saveSession({ code: myCode, playerId: myId, role: 'client', name: myName, spectate: spectate });
    startNet({ spectate: spectate });
  });

  // ---------- 网络通路自检 ----------
  // 「加不进去」可能是四层原因之一（浏览器不支持 / 信令不通 / ICE 拿不到候选 / 路由器隔离），
  // 处理方式完全不同。与其让用户对着"转圈"猜，不如一键把结论摊开。
  var netcheckBtn = $('netcheckBtn'), netcheckOut = $('netcheckOut');
  if (netcheckBtn) netcheckBtn.addEventListener('click', function () {
    if (!window.PokerNetCheck || typeof window.PokerNetCheck.run !== 'function') {
      lobbyMsg.textContent = '自检模块未加载，请刷新页面重试';
      return;
    }
    netcheckBtn.disabled = true;
    netcheckOut.classList.remove('hidden');
    netcheckOut.textContent = '正在自检，约需 15 秒…';
    window.PokerNetCheck.run().then(function (r) {
      var lines = [];
      lines.push('【信令服务器】' + (r.sig.ok ? '✅ ' : '❌ ') + r.sig.note + '（' + r.sig.ms + 'ms）');
      lines.push('【网络通道】  ' + (r.ice.ok ? '✅ ' : '❌ ') + r.ice.note);
      lines.push('');
      if (!r.sig.ok) {
        lines.push('结论：信令不通 —— 建房与加入都会失败，与房间码无关。');
        lines.push('处理：换网络重试（可让一人开手机热点，其他人连热点）；');
        lines.push('      或让有电脑的同事运行 server.js，改用局域网模式（不依赖外部信令）。');
      } else if (!r.ice.ok) {
        lines.push('结论：信令正常，但网络通道受限 —— 双方能互相找到，却传不了数据。');
        lines.push('处理：关闭手机的 VPN / 广告拦截 / 隐私代理后重试；换一个 WiFi 或用手机热点。');
      } else {
        lines.push('结论：本机通路正常。若仍加不进房间，原因在对面或路由器：');
        lines.push('      ① 房主页面未停在「房主已就绪 · 等待加入」；');
        lines.push('      ② 房主已离开（列表里的房间最多 20 秒就会消失）；');
        lines.push('      ③ 路由器开启了「AP 隔离 / 客户端隔离」，导致同 WiFi 设备不能互访。');
        lines.push('处理：让房主确认状态；或改用手机热点。');
      }
      netcheckOut.textContent = lines.join('\n');
    }).catch(function (e) {
      netcheckOut.textContent = '自检失败：' + ((e && e.message) || '未知错误');
    }).then(function () {
      netcheckBtn.disabled = false;
    });
  });

  // 目录模式：点击房间卡片加入
  function joinRoom(code) {
    if (!code) return;
    var name = ensureName();
    myName = name;
    var spectate = !!(spectateChk && spectateChk.checked);
    myId = PN.genId();
    myCode = code;
    myRole = 'client';
    saveSession({ code: myCode, playerId: myId, role: 'client', name: myName, spectate: spectate });
    startNet({ spectate: spectate });
  }

  function startNet(extra) {
    extra = extra || {};
    stopRoomListPolling();
    showScreen('game');
    roomCodeEl.textContent = myCode || '----';
    net = PN.connect({
      role: myRole, code: myCode || '', name: myName, playerId: myId,
      roomName: extra.roomName || '', config: extra.config || {}, forceMode: currentMode,
      spectate: !!extra.spectate,
      onState: onState, onError: onError, onStatus: onStatus,
      onChat: function (m) { pushChatMsg(m); },
      // 房主每次发心跳/状态都会刷新这个时间戳，用于判断房主是否已切后台
      onHostBeat: function () { lastHostBeat = Date.now(); },
      onWelcome: function (pid) { myId = pid; },
      // 服务器把局域网地址下发到位后重绘二维码：首帧状态可能早于它到达，
      // 那一刻二维码会先用 localhost 画一版，这里补上正确的局域网版
      onLanUrl: function () { refreshQr(); },
      // 房间已被删除（房主解散/闲置清扫）：回大厅并告知原因，不能停在牌桌空转
      onClosed: function () {
        var wasHost = myRole === 'host';
        clearSession();
        net = null; myRole = null;
        showScreen('lobby');
        setStatus(wasHost ? '房间已关闭' : '房主已解散房间，可从列表加入其他牌局');
      }
    });
    // 暴露连接诊断：连不上时能看清是 peer 没建、通道没建、还是 ICE 失败。
    // 仅用于排查与非侵入式展示，不参与任何业务判断。
    window.__pokerDiag = function () {
      try { return (net && typeof net.getDiag === 'function') ? net.getDiag() : null; } catch (e) { return null; }
    };
    // 包一层 sendAction：记录"刚提交了操作"。房主正常时会立即回广播（pendingActionAt 清零），
    // 房主切后台无响应时则由 refreshHostStatus 提示"已提交，等待房主响应"，避免玩家反复点击。
    if (net && typeof net.sendAction === 'function') {
      var rawSendAction = net.sendAction;
      net.sendAction = function (type, amount) {
        pendingActionAt = Date.now();
        return rawSendAction.call(net, type, amount);
      };
    }
  }

  // ---------- 模式探测与在线房间列表 ----------
  // server 模式：本机服务器提供 /api/rooms 目录；
  // p2p 模式：PokerLobby（公共公告板）提供房间列表 —— 打开页面即可看到在线房间，点一下直接进。
  // 两种模式下「手输房间码」都保留作为兜底：列表拿不到时仍能开局。
  var currentMode = null, roomListTimer = null, lobbyUnwatch = null;

  // 建房后立刻上架，不等 5s 心跳，避免"房主刚建完、玩家刷新还是空的"。
  var lastRefreshAt = 0;
  function lobbyRefresh(force) {
    var L = window.PokerLobby;
    if (!L || typeof L.refresh !== 'function') return;
    var t = Date.now();
    if (!force && t - lastRefreshAt < 1200) return;
    lastRefreshAt = t;
    try { L.refresh(); } catch (e) { }
  }

  var serverRooms = [], lobbyRooms = [], lobbyMeta = { role: null, available: null };

  function detectMode(cb) {
    var t = setTimeout(function () { cb('p2p'); }, 2000);
    fetch(location.origin + '/api/health', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { clearTimeout(t); cb((j && j.mode === 'server') ? 'server' : 'p2p'); })
      .catch(function () { clearTimeout(t); cb('p2p'); });
  }

  function applyMode(mode) {
    currentMode = mode;
    roomListSection.classList.remove('hidden');
    codeJoinSection.classList.remove('hidden');
    roomNameField.classList.remove('hidden');
    if (mode === 'server') {
      lobbyHint.textContent = '已连上发牌服务器：创建房间后，朋友打开此页即可看到房间并点击加入，无需输码。';
      startRoomListPolling();
      renderLobbyRooms();
    } else {
      lobbyHint.textContent = '打开本页即可看到在线房间，点一下直接进，无需输入房间码。';
      stopRoomListPolling();
      startLobbyWatch();
    }
  }

  // 订阅在线大厅。任何异常都静默降级为手输房间码，绝不让大厅故障阻塞开局。
  function startLobbyWatch() {
    if (lobbyUnwatch) return;
    var L = window.PokerLobby;
    if (!L || typeof L.watch !== 'function') {
      lobbyMeta = { role: null, available: false };
      renderLobbyRooms();
      return;
    }
    // 兜底：信令探测超过 6s 仍是"探测中"，就不该让玩家一直盯着「正在获取在线房间…」。
    // 直接提示走手输房间码；大厅真正连上后（available 变为 true/false）会立刻覆盖这条提示。
    var watchSettled = false;
    var giveUpTimer = setTimeout(function () {
      if (watchSettled) return;
      lobbyMeta = { role: null, available: false };
      if (currentMode === 'p2p') renderLobbyRooms();
    }, 6000);
    try {
      lobbyUnwatch = L.watch(function (rooms, meta) {
        if (meta && meta.available !== null && meta.available !== undefined) {
          watchSettled = true;
          clearTimeout(giveUpTimer);
        }
        lobbyRooms = rooms || [];
        lobbyMeta = meta || {};
        if (currentMode === 'p2p') renderLobbyRooms();
        refreshHallTag();
      });
      // 注意：房主「上报本房间」的职责在 net.js（peer 就绪时 publish(roomLobbyInfo)），
      // 这里不要再调 L.publish —— 两者都会覆盖模块内同一个 publisher 变量，
      // 重复注册只会让心跳归属错乱。
    } catch (e) {
      clearTimeout(giveUpTimer);
      lobbyMeta = { role: null, available: false };
      renderLobbyRooms();
      refreshHallTag();
    }
  }

  // 房主可见的大厅状态徽标：让房主自己知道「房间是否已挂上大厅」，
  // 否则只能靠玩家反馈"找不到"，无从判断该让人扫码还是输码。
  function refreshHallTag() {
    if (!hallTag) return;
    if (currentMode !== 'p2p' || myRole !== 'host' || !myCode) {
      hallTag.classList.add('hidden');
      return;
    }
    hallTag.classList.remove('hidden');
    var av = lobbyMeta ? lobbyMeta.available : null;
    if (av === true) {
      hallTag.textContent = '大厅已上架';
      hallTag.className = 'hall-tag ok';
      hallTag.title = '玩家打开网址即可在列表中看到这间房';
    } else if (av === false) {
      hallTag.textContent = '大厅未连通';
      hallTag.className = 'hall-tag bad';
      hallTag.title = '线上大厅连不上，请让玩家用房间码或邀请链接加入';
    } else {
      hallTag.textContent = '大厅连接中';
      hallTag.className = 'hall-tag wait';
      hallTag.title = '正在接入线上大厅';
    }
  }

  // 回到前台立刻补推一次：切后台期间定时器被浏览器节流，5s 心跳可能拖到 60s+，
  // 房间会在大厅里"过期消失"。回前台立即重报，房间秒回列表。
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      lobbyRefresh(true);
      refreshHallTag();
    }
  });

  function startRoomListPolling() {
    stopRoomListPolling();
    refreshRoomList();
    roomListTimer = setInterval(refreshRoomList, 2000);
  }
  function stopRoomListPolling() {
    if (roomListTimer) { clearInterval(roomListTimer); roomListTimer = null; }
  }
  function stageText(s) {
    return s === 'waiting' ? '等待中' : (s === 'showdown' ? '本手结束' : '游戏中');
  }

  function renderLobbyRooms() {
    if (!roomList) return;
    var list = (currentMode === 'server') ? serverRooms : lobbyRooms;
    var maxPlayers = (PE && PE.MAX_PLAYERS) || 10;
    roomList.innerHTML = '';
    if (!list || !list.length) {
      var li = document.createElement('li');
      li.className = 'empty';
      if (currentMode === 'server') li.textContent = '暂无房间，上方「创建房间」开一局吧';
      else if (lobbyMeta.available === false) li.textContent = '未能获取在线房间（网络受限）· 可直接用下方房间码加入';
      else if (lobbyMeta.available === null) li.textContent = '正在获取在线房间…';
      // available === true 但列表为空：本机大厅是通的，问题在房主侧没挂上架。
      // 早期文案只说"暂无在线房间"，房主与玩家会互相以为对方没操作。
      else li.textContent = '大厅已连上，但没有房间在架 · 请房主确认其页面显示「大厅已上架」，或直接用房间码加入';
      roomList.appendChild(li);
      return;
    }
    list.forEach(function (rm) {
      var cnt = rm.count || 0;
      var full = cnt >= maxPlayers;
      var item = document.createElement('li');
      item.className = 'room-item' + (full ? ' full' : '');
      item.innerHTML = '<div class="ri-name">' + escapeHtml(rm.name || ('房间 ' + rm.code)) + '</div>' +
        '<div class="ri-meta">' + cnt + ' 人 · ' + stageText(rm.stage) + (full ? ' · 已满' : '') + '</div>';
      if (!full) item.addEventListener('click', function () { joinRoom(rm.code); });
      roomList.appendChild(item);
    });
  }

  function refreshRoomList() {
    if (currentMode !== 'server') return;
    PN.listRooms(function (list) {
      serverRooms = list || [];
      renderLobbyRooms();
    });
  }

  function onStatus(s) {
    if (s === 'ready') setStatus('房主已就绪 · 等待加入');
    else if (s === 'connected') setStatus('已连接房主');
    else if (s === 'disconnected') setStatus('与房主断开');
    else setStatus(s);
  }
  function onError(m) {
    setStatus('⚠ ' + m);
    if (lobbyMsg && game.classList.contains('active') === false) lobbyMsg.textContent = m;
  }

  // ---------- 状态渲染 ----------
  function onState(state) {
    lastState = state;
    if (!state) return;
    pendingActionAt = 0;   // 收到房主回执，清除"等待响应"标记
    // 房主：人数/阶段一变就同步大厅，让列表里的「N 人 · 等待中」保持真实
    if (myRole === 'host') { lobbyRefresh(false); refreshHallTag(); }
    mergeStats(state.players);
    if (state.code) roomCodeEl.textContent = state.code;
    // 服务器模式下建房时 myCode 是 null（房间码由服务器分配），必须在这里回填。
    // 否则 joinUrl() 永远为空 → 等待室二维码空白、复制房间码无效。
    // 顺带把真实房间码写回 session，刷新后才能正确恢复房主身份。
    if (myRole === 'host' && state.code && myCode !== state.code) {
      myCode = state.code;
      var sess = loadSession();
      if (sess && sess.role === 'host') saveSession({
        code: myCode, playerId: myId, role: 'host', name: myName,
        roomName: sess.roomName, config: sess.config, spectate: sess.spectate
      });
    }
    if (state.stage === 'waiting') {
      waiting.classList.remove('hidden');
      tableWrap.classList.add('hidden');
      renderWaiting(state);
    } else {
      waiting.classList.add('hidden');
      tableWrap.classList.remove('hidden');
      renderTable(state);
      maybeShowRotateHint();   // 首次进入牌桌时给一次竖屏建议
    }
    refreshHostStatus();   // 房主广播 hostAway 后立即反映，不必等 1 秒轮询
  }

  // 观战状态条：观战者显示「入座」，在座者仅显示观战人数
  function renderSpecBar(state, me) {
    if (!specBar) return;
    var specs = state.players.filter(function (p) { return p.spectator; }).length;
    var iAmSpec = !!(me && me.spectator);
    if (iAmSpec) {
      specBar.classList.remove('hidden');
      if (specText) specText.textContent = '观战中 · 共 ' + specs + ' 人在看';
      if (sitDownBtn) {
        sitDownBtn.classList.remove('hidden');
        var canSit = (state.stage === 'waiting' || state.stage === 'showdown');
        sitDownBtn.disabled = !canSit;
        sitDownBtn.textContent = canSit ? '入座' : '本手结束后可入座';
      }
    } else if (specs > 0) {
      specBar.classList.remove('hidden');
      if (specText) specText.textContent = specs + ' 人观战中';
      if (sitDownBtn) sitDownBtn.classList.add('hidden');
    } else {
      specBar.classList.add('hidden');
    }
  }

  function renderWaiting(state) {
    document.body.classList.remove('my-turn');   // 回到等待室时不该有「轮到你」脉冲
    playerList.innerHTML = '';
    var allStats = loadStatsAll();
    state.players.forEach(function (p) {
      var li = document.createElement('li');
      var cum = allStats[p.name];
      var cumTxt = (cum && cum.hands) ? ('累计 ' + cum.wins + '胜/' + cum.hands + '手') : '';
      li.innerHTML = '<div class="avatar">' + escapeHtml(p.name.slice(0, 1)) + '</div>' +
        '<div class="pname">' + escapeHtml(p.name) +
        (p.id === state.hostId ? '（房主）' : '') +
        (p.spectator ? '<span class="badge spec">观战</span>' : '') + '</div>' +
        '<div class="pstats"><div class="pchips">' + (p.spectator ? '—' : p.chips) + '</div>' +
        (cumTxt ? '<div class="pcum">' + cumTxt + '</div>' : '') + '</div>';
      playerList.appendChild(li);
    });
    renderSpecBar(state, findMe(state));
    syncBottomInset();   // 回到等待室时底部条全部隐藏，让位高度要归零
    var isHost = (myId && state.hostId === myId);
    startBtn.disabled = !(isHost && state.canStart);
    startBtn.textContent = isHost ? (state.canStart ? '开始游戏' : '开始游戏（至少 2 人）') : '等待房主开始…';
    // 等待室正是"等朋友进来"的时刻，二维码必须在这里就是最新的
    refreshQr();
  }

  function renderTable(state) {
    // 公共牌
    communityEl.innerHTML = '';
    for (var i = 0; i < 5; i++) {
      var c = state.community[i];
      communityEl.appendChild(c ? cardEl(c, true) : cardEl(null, false, true));
    }
    // 底池（文字 + 视觉化筹码堆 + 主/边池拆解）
    renderPot(state);

    // 实时排名：按筹码降序算名次（仅牌局内进行中/摊牌时显示）
    var ranked = state.players.slice().sort(function (a, b) { return b.chips - a.chips; });
    var rankMap = {};
    ranked.forEach(function (p, i) { rankMap[p.id] = i + 1; });

    // 座位
    var me = findMe(state);
    renderSpecBar(state, me);
    var placed = layout(state.players, me ? me.id : null);
    seatsEl.innerHTML = '';
    placed.forEach(function (p) {
      if (!p || !p.id) return;     // 防御：跳过畸形数据
      seatsEl.appendChild(renderSeat(p, me, rankMap[p.id]));
    });

    // 桌面筹码堆层：每个有 bet 的玩家，朝向桌子中心方向画一摞彩色筹码
    renderChipStakes(state);

    // 操作条 / 房主条 / 横幅
    // 房主条与操作条都是 fixed bottom:0，同时显示会完全互相遮挡（房主看不到自己的弃牌/跟注），
    // 因此只在「摊牌 / 等待」阶段显示房主条，牌局进行中一律让位给操作条。
    var hostControlsVisible = (state.hostId === myId) && (state.stage === 'showdown' || state.stage === 'waiting');
    if (hostControlsVisible) {
      hostBar.classList.remove('hidden');
      nextHandBtn.disabled = (state.stage !== 'showdown');   // 本手进行中禁止重开，防误操作打乱牌局
      if (allowRebuyBtn) allowRebuyBtn.textContent = '补给：' + (state.allowRebuy ? '开' : '关');
    } else {
      hostBar.classList.add('hidden');
    }

    // 破产补给提示：筹码为 0 时持续显示（含摊牌期间），给玩家足够时间决定是否重买
    if (bustBar) {
      var busted = !!(me && !me.spectator && me.chips === 0);
      bustBar.classList.toggle('hidden', !busted);
      if (busted && rebuyBtn) {
        rebuyBtn.disabled = !state.allowRebuy;
        rebuyBtn.textContent = state.allowRebuy ? '补给筹码' : '房主已关闭补给';
      }
    }
    if (state.stage === 'showdown') {
      showBanner(state);
      actionBar.classList.add('hidden');
      // 摊牌分支不经过 updateActionBar，必须在这里清掉「轮到你」脉冲，否则会一直闪
      document.body.classList.remove('my-turn');
    } else {
      banner.classList.add('hidden');
      updateActionBar(state, me);
    }
    // 主动同步一次底部让位高度：ResizeObserver 的回调时机在各浏览器并不一致
    // （部分环境在元素由 hidden 转可见时不会立刻回调），只靠它会让 --bottom-inset
    // 停留在 0，牌桌直接压到操作条底下。这里同步测一次，ResizeObserver 仅作后续兜底。
    syncBottomInset();
  }

  // 渲染底池：横向药丸 = 数字标签 + 横向筹码串（不互相遮挡）
  function renderPot(state) {
    var potAmount = state.pot || 0;
    potEl.innerHTML = '';
    // 数字标签
    var txt = document.createElement('div');
    txt.className = 'pot-text';
    txt.textContent = '底池 ' + potAmount;
    potEl.appendChild(txt);
    // 盲注信息（升级后同时标注级别，避免玩家误以为盲注没变）
    if (state.smallBlind && state.bigBlind) {
      var be = document.createElement('div');
      be.className = 'pot-blinds';
      be.textContent = '盲注 ' + state.smallBlind + '/' + state.bigBlind +
        ((state.blindLevel || 1) > 1 ? (' · Lv.' + state.blindLevel) : '');
      potEl.appendChild(be);
    }
    // 主池/边池：仅在 all-in 产生多个池时显示，让玩家清楚各部分归属
    var bd = state.potBreakdown || [];
    if (bd.length > 1) {
      var bdEl = document.createElement('div');
      bdEl.className = 'pot-breakdown';
      bdEl.textContent = bd.map(function (x) { return x.label + ' ' + x.amount; }).join(' · ');
      potEl.appendChild(bdEl);
    }
    // 中心筹码串（数量与 pot 量成正比，最少 2 最多 6）
    if (potAmount > 0) {
      var n = Math.max(2, Math.min(6, Math.ceil(potAmount / POT_CHIP_STEP) + 1));
      var colors = ['c-red', 'c-blue', 'c-gold', 'c-green', 'c-purple'];
      var chipsWrap = document.createElement('div');
      chipsWrap.className = 'pot-chips';
      for (var i = 0; i < n; i++) {
        var chip = document.createElement('div');
        chip.className = 'chip ' + colors[i % colors.length];
        chipsWrap.appendChild(chip);
      }
      potEl.appendChild(chipsWrap);
    }
  }

  // 渲染每个玩家下注的筹码堆（位于玩家和桌子中心连线的中段，朝向中心）
  function renderChipStakes(state) {
    // 清掉旧独立浮层（兼容老代码）
    var old = tableWrap.querySelector('.chip-stakes');
    if (old) old.remove();
    tableWrap.querySelectorAll('.seat .seat-chips').forEach(function (n) { n.remove(); });
    state.players.forEach(function (p) {
      if (!p || !p.id) return;       // 防御
      if (!p.bet || p.bet <= 0) return;
      var seatEl = tableWrap.querySelector('.seat[data-pid="' + p.id + '"]');
      if (!seatEl) return;
      var info = seatEl.querySelector('.pinfo');
      if (!info) return;
      var wrap = document.createElement('div');
      wrap.className = 'seat-chips';
      var amt = document.createElement('span');
      amt.className = 'seat-chips-amt';
      amt.textContent = '下注 ' + p.bet;
      wrap.appendChild(amt);
      var row = document.createElement('span');
      row.className = 'seat-chips-row';
      var n = Math.max(1, Math.min(4, Math.ceil(p.bet / STAKE_CHIP_STEP)));
      var colors = ['c-red', 'c-blue', 'c-gold', 'c-green', 'c-purple'];
      for (var i = 0; i < n; i++) {
        var chip = document.createElement('span');
        chip.className = 'chip ' + colors[i % colors.length];
        row.appendChild(chip);
      }
      wrap.appendChild(row);
      info.appendChild(wrap);
    });
  }

  function findMe(state) {
    for (var i = 0; i < state.players.length; i++) if (state.players[i].id === myId) return state.players[i];
    return null;
  }

  // 给每位玩家分配椭圆形布局坐标 (_x, _y 均为百分比)
  // 修复：当 me 不在 players 中（如旁观者、刷新时本地 playerId 还未写入），
  //       原代码 `positions[i+1]` 会越界访问 undefined → NaN → 座位漂走/重叠。
  // 现改为：me 有 → me 占 positions[0]，others 从 1 起；
  //         me 无 → 直接全员按 seat 环形排布，从 positions[0] 起。
  function layout(players, myId) {
    // 观战者不占座：不参与椭圆排布
    players = players.filter(function (p) { return p && !p.spectator; });
    var n = players.length;
    if (!n) return players;
    var positions = [];
    var step = (2 * Math.PI) / n;
    var start = Math.PI / 2; // 底部
    for (var i = 0; i < n; i++) positions.push(start + i * step);
    var me = null, others = [];
    players.forEach(function (p) { if (p && p.id === myId) me = p; else others.push(p); });
    others.sort(function (a, b) { return a.seat - b.seat; });
    var startIdx = me ? 1 : 0;

    // 椭圆半径按牌桌实际尺寸自适应。
    // 原实现固定 42% / 40%：牌桌是 overflow:hidden 的圆角椭圆，座位卡又以自身中心对齐，
    // 于是最外侧座位（x≈8%）会有近一半被圆角裁掉——竖屏手机与横屏矮屏尤其明显。
    // 这里按「座位卡半宽半高占牌桌的比例」反推安全半径，保证整张卡都落在椭圆内。
    var box = seatsEl && seatsEl.getBoundingClientRect ? seatsEl.getBoundingClientRect() : null;
    var W = (box && box.width > 0) ? box.width : 760;
    var H = (box && box.height > 0) ? box.height : 520;
    if (typeof window !== 'undefined' && window.innerWidth && window.innerWidth < 600) {
      W = Math.min(W, window.innerWidth);
    }
    function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
    var halfW = Math.min(70, W * 0.17);   // 座位卡半宽（受 CSS 的 38vw 上限约束）
    // 座位卡半高：牌行 46 + 间距 5 + 信息卡 ~70 ≈ 121px 总高，半高约 62px。
    // 旧值 42 严重低估——座位以中心对齐锚点，低估会让竖屏矮桌上底部座位
    // 的下半截（下注筹码行）溢出椭圆被 overflow:hidden 裁掉。
    var halfH = 62;
    var rx = clamp(0.5 - halfW / W - 0.02, 0.24, 0.42);
    var ry = clamp(0.5 - halfH / H - 0.02, 0.26, 0.40);

    if (me) {
      me._x = 50 + rx * 100 * Math.cos(positions[0]); me._y = 50 + ry * 100 * Math.sin(positions[0]);
    }
    others.forEach(function (p, i) {
      var idx = startIdx + i;
      // 环形处理：当 idx 越过 n 时回卷（防御性，正常情况由于 n 与 others.length 一致不会触发）
      if (idx >= n) idx = idx - n;
      var a = positions[idx];
      p._x = 50 + rx * 100 * Math.cos(a); p._y = 50 + ry * 100 * Math.sin(a);
    });
    return players;
  }

  function renderSeat(p, me, rank) {
    var el = document.createElement('div');
    el.className = 'seat' + (p.isTurn ? ' turn' : '') + (p.isDealer ? ' dealer' : '') + (p.isSB ? ' sb' : '') + (p.isBB ? ' bb' : '') + (p.folded ? ' folded' : '') + (p.id === myId ? ' mine' : '');
    el.dataset.pid = p.id;
    el.style.left = p._x + '%';
    el.style.top = p._y + '%';

    var row = document.createElement('div');
    row.className = 'card-row';
    if (p.handHidden) {
      row.appendChild(cardEl(null, false, false));
      row.appendChild(cardEl(null, false, false));
    } else {
      (p.hand && p.hand.length ? p.hand : [null, null]).forEach(function (c) {
        row.appendChild(c ? cardEl(c, true) : cardEl(null, false, true));
      });
    }
    el.appendChild(row);

    var info = document.createElement('div');
    info.className = 'pinfo';
    var badges = '';
    if (p.allIn) badges += '<span class="badge allin">ALLIN</span>';
    if (p.sitOut) badges += '<span class="badge sitout">挂机</span>';
    if (!p.connected) badges += '<span class="badge off">离线</span>';
    // 庄家 / 小盲 / 大盲 标签（一次只可能命中其中一个；庄家时同色 D 优先，SB/BB 紧跟其后）
    var roleTags = '';
    if (p.isDealer) roleTags += '<span class="role-tag dealer">D</span>';
    if (p.isSB)     roleTags += '<span class="role-tag sb">SB</span>';
    if (p.isBB)     roleTags += '<span class="role-tag bb">BB</span>';
    var rankBadge = (rank != null) ? '<span class="rank">' + rank + '</span>' : '';
    info.innerHTML =
      '<div class="pname">' + rankBadge + escapeHtml(p.name) + roleTags + badges + '</div>' +
      '<div class="pchips">' + p.chips + ' 筹</div>' +
      '<div class="pstat">' + (p.wins || 0) + '胜 · 入' + (p.hands || 0) + ' · 赢' + (p.won || 0) + '</div>' +
      (p.bet > 0 ? '<div class="paction"></div>' : '<div class="paction">' + actionText(p) + '</div>');
    el.appendChild(info);
    // 点击自己的座位卡可改名
    if (p.id === myId) {
      el.addEventListener('click', function () { openRename(); });
    }
    return el;
  }

  function actionText(p) {
    if (p.folded) return '弃牌';
    if (p.lastAction === 'check') return '过牌';
    if (p.lastAction === 'call') return '跟注';
    if (p.lastAction === 'raise') return '加注';
    if (p.lastAction === 'allin') return '全下';
    if (p.lastAction === 'fold') return '弃牌';
    return '';
  }

  function cardEl(card, faceUp, placeholder) {
    var d = document.createElement('div');
    if (placeholder) { d.className = 'card placeholder'; return d; }
    if (!faceUp) { d.className = 'card back'; return d; }
    var red = PE.isRed(card.s);
    d.className = 'card' + (red ? ' red' : '');
    d.textContent = PE.rankLabel(card.r) + PE.SUITS[card.s];
    return d;
  }

  function updateActionBar(state, me) {
    // 牌局进行中（非 showdown/waiting）必须始终显示操作条，
    // 任何玩家都能随时弃牌；非自己回合时按钮灰显 + 顶部信息区显示「等待 XX 行动」。
    // 观战者无操作条
    if (me && me.spectator) {
      actionBar.classList.add('hidden');
      if (myHandEl) myHandEl.textContent = '';
      document.body.classList.remove('my-turn');
      return;
    }
    if (!me || state.stage === 'showdown' || state.stage === 'waiting') {
      actionBar.classList.add('hidden');
      if (myHandEl) myHandEl.textContent = '';   // 避免残留上一手的牌型提示
      document.body.classList.remove('my-turn');
      return;
    }
    actionBar.classList.remove('hidden');

    var isMyTurn = me.isTurn && !me.folded && !me.allIn && me.connected;
    // iPhone 没有震动能力，靠全屏金色脉冲兜底提示「轮到你了」（iOS / 安卓都生效）
    document.body.classList.toggle('my-turn', !!isMyTurn);
    // 非自己回合才收起加注面板；自己回合保留展开状态，避免选注时被判"没反应"
    if (!isMyTurn) raiseBox.classList.add('hidden');

    // 轮到你时提醒一次（音效 + 震动），避免手机放桌上错过 30 秒被超时托管
    var turnKey = isMyTurn ? (state.handNumber + ':' + state.stage + ':' + state.turnSeat) : '';
    if (turnKey && turnKey !== turnNotifiedKey) {
      turnNotifiedKey = turnKey;
      beep(880, 0.16, 0.08);
      setTimeout(function () { beep(1180, 0.16, 0.08); }, 170);
      vibrate([120, 80, 120]);
    }
    var toCall = Math.max(0, state.currentBet - me.bet);
    var canFold = !me.folded && me.connected;
    var canCheck = isMyTurn && toCall === 0;
    var canCall = isMyTurn && toCall > 0 && me.chips > 0;
    var canRaise = isMyTurn && me.chips > 0 && (me.bet + me.chips) > state.currentBet;

    // 顶部信息
    if (isMyTurn) {
      toCallEl.textContent = toCall > 0 ? ('需跟注 ' + toCall) : '轮到你：可以过牌或加注';
    } else {
      // 找当前轮到谁
      var cur = null;
      for (var i = 0; i < state.players.length; i++) {
        if (state.players[i].isTurn) { cur = state.players[i]; break; }
      }
      var curName = cur ? cur.name : '...';
      if (me.folded) toCallEl.textContent = '你已弃牌 · 等待 ' + curName + ' 行动';
      else if (me.allIn) toCallEl.textContent = '你已全下 · 等待 ' + curName + ' 行动';
      else toCallEl.textContent = '等待 ' + curName + ' 行动…';
    }
    // 被超时托管 / 主动挂机：明确说明原因与恢复方式
    if (me.sitOut) {
      toCallEl.textContent = me.sitOutAuto
        ? '你已超时被托管本手（下一手自动回桌，或点「回桌」立即恢复）'
        : '你正在挂机（点「回桌」恢复）';
    }
    // 当前牌型提示（仅自己可见，翻牌后才出现）
    if (myHandEl) myHandEl.textContent = state.myHandName ? ('牌型：' + state.myHandName) : '';
    // 行动倒计时：以房主广播的 turnDeadline/serverNow 为基准（抗时钟漂移），recvAt 抵消传输延迟
    if (turnTimerEl) {
      var showTimer = state.stage !== 'waiting' && state.stage !== 'showdown' && state.turnDeadline && state.turnDeadline > 0;
      if (!showTimer) {
        turnTimerEl.classList.add('hidden');
      } else {
        turnClock.deadline = state.turnDeadline;
        turnClock.serverNow = state.serverNow || 0;
        turnClock.recvAt = Date.now();
        turnClock.total = state.turnTimeTotal || 30;
        turnClock.fallback = (typeof state.timeLeft === 'number') ? state.timeLeft : 0;
        turnClock.mine = !!isMyTurn;
        turnClock.warned = false;
        turnTimerEl.classList.remove('hidden');
        renderTurnTimer();
      }
    }
    myChipsEl.textContent = '我的筹码 ' + me.chips + (me.bet > 0 ? ' · 本轮已下 ' + me.bet : '');

    // 挂机/回桌按钮（可随时挂机，回桌后恢复）
    if (sitoutBtn) {
      var sitOutOn = !!me.sitOut;
      sitoutBtn.textContent = sitOutOn ? '回桌' : '挂机';
      sitoutBtn.classList.toggle('active', sitOutOn);
      sitoutBtn.disabled = !me.connected;
    }

    // 按钮：自己回合时启用；其他玩家回合时全部 disabled（弃牌始终允许）
    foldBtn.disabled = !canFold;
    if (canFold && !isMyTurn) {
      foldBtn.textContent = '弃牌（随时可）';
    } else {
      foldBtn.textContent = '弃牌';
    }

    if (toCall === 0) {
      checkBtn.classList.remove('hidden'); callBtn.classList.add('hidden');
      checkBtn.textContent = '过牌';
      checkBtn.disabled = !canCheck;
    } else {
      checkBtn.classList.add('hidden'); callBtn.classList.remove('hidden');
      var callAmt = Math.min(toCall, me.chips);
      callBtn.textContent = '跟注 ' + callAmt;
      callBtn.disabled = !canCall;
    }

    raiseBtn.disabled = !canRaise;
    var raiseOpen = !raiseBox.classList.contains('hidden');
    if (me.chips === 0 || (me.bet + me.chips) <= state.currentBet) {
      raiseBtn.textContent = '只能全下';
    } else {
      raiseBtn.textContent = raiseOpen ? '确认加注' : '加注';
    }

    // 加注范围
    var minRaiseTo = state.currentBet + state.minRaise;
    var maxRaiseTo = me.bet + me.chips;
    if (maxRaiseTo >= minRaiseTo) {
      raiseInput.min = minRaiseTo; raiseInput.max = maxRaiseTo; raiseInput.value = minRaiseTo;
      raiseLabel.textContent = '加注到 ' + minRaiseTo;
    } else {
      // 只能全下
      raiseInput.value = maxRaiseTo;
      raiseLabel.textContent = '加注到 ' + maxRaiseTo + '（全下）';
    }
    // 快捷注码：按底池比例给出 ½池 / ⅔池 / 满池 / 全下（德州玩家最常用的档位）
    renderQuickRaise(minRaiseTo, maxRaiseTo, state, me);
  }

  // 根据底池比例生成快捷档位：目标 = 跟注到的本轮 bet + 相应比例底池
  function renderQuickRaise(minTo, maxTo, state, me) {
    raiseQuick.innerHTML = '';
    if (maxTo < minTo) return; // 只能全下时无档位
    var potNow = state.pot || 0;
    var toCall = Math.max(0, (state.currentBet || 0) - (me.bet || 0));
    var potAfterCall = potNow + toCall;
    var callTo = state.currentBet || 0;
    var defs = [
      { label: '½池', v: callTo + Math.round(potAfterCall * 0.5) },
      { label: '⅔池', v: callTo + Math.round(potAfterCall * 2 / 3) },
      { label: '满池', v: callTo + potAfterCall },
      { label: '全下', v: maxTo }
    ];
    var seen = [];
    defs.forEach(function (d) {
      var v = Math.max(minTo, Math.min(maxTo, Math.round(d.v)));
      if (seen.indexOf(v) >= 0) return;   // 收敛后重复的档位只留一个
      seen.push(v);
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'quick-chip';
      b.innerHTML = '<b>' + d.label + '</b><span>' + v + '</span>';
      if (parseInt(raiseInput.value, 10) === v) b.classList.add('active');
      b.addEventListener('click', function () {
        raiseInput.value = v;
        raiseLabel.textContent = '加注到 ' + v;
        Array.prototype.forEach.call(raiseQuick.querySelectorAll('.quick-chip'), function (x) {
          x.classList.toggle('active', x === b);
        });
      });
      raiseQuick.appendChild(b);
    });
  }

  function showBanner(state) {
    var r = state.lastResults;
    if (!r) { banner.classList.add('hidden'); return; }
    banner.classList.remove('hidden');
    var html = '';
    if (r.type === 'fold') {
      html += '<h3>本手结束</h3>';
      html += '<div class="winners">' + escapeHtml(nameOf(state, r.winners[0])) + ' 赢得底池 ' + r.pots[0].amount + '（其余弃牌）</div>';
    } else {
      html += '<h3>摊牌结果</h3>';
      r.pots.forEach(function (pot, i) {
        var names = pot.winners.map(function (id) { return escapeHtml(nameOf(state, id)); }).join('、');
        var pool = (r.pots.length > 1) ? (i === 0 ? '主池' : '边池 ' + i) + ' ' : '';
        html += '<div class="winners">' + pool + names + ' 以「' + pot.handName + '」赢得 ' + pot.amount + '</div>';
      });
      // 5 张公共牌：在 winners 行下方单独展示，让人一眼看出公牌与各人手牌如何组成最终牌型
      if (r.community && r.community.length) {
        html += '<div class="community-line"><div class="lbl">公牌</div><div class="cards">';
        r.community.forEach(function (c) { html += cardHTML(c); });
        html += '</div></div>';
      }
      // 结算明细：每人牌型（详细名）+ 整手投入
      html += '<div class="reveal">';
      (r.hands || []).forEach(function (h) {
        var detail = h.detail || h.handName || '—';
        var invest = (typeof h.bet === 'number') ? ' · 投入 ' + h.bet : '';
        html += '<div><div class="who">' + escapeHtml(h.name) + ' · <b>' + escapeHtml(detail) + '</b>' + invest + '</div><div style="display:flex;gap:3px;justify-content:center">';
        h.cards.forEach(function (c) { html += cardHTML(c); });
        html += '</div></div>';
      });
      html += '</div>';
    }
    banner.innerHTML = html;
    if (state.hostId === myId) banner.innerHTML += '<p class="hint" style="margin-top:10px">点击「下一手」继续</p>';
  }

  function cardHTML(c) {
    var red = PE.isRed(c.s);
    return '<div class="card small' + (red ? ' red' : '') + '">' + PE.rankLabel(c.r) + PE.SUITS[c.s] + '</div>';
  }
  function nameOf(state, id) {
    for (var i = 0; i < state.players.length; i++) if (state.players[i].id === id) return state.players[i].name;
    return id;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // ---------- 自动下一手倒计时提示 ----------
  function updateAutoNextTip(state) {
    if (!autoNextTip) return;
    if (!state || state.stage !== 'showdown' || !state.showdownAt) {
      autoNextTip.classList.add('hidden'); return;
    }
    var ms = (state.showdownAt + (state.autoNextMs || 8000)) - Date.now();
    var sec = Math.ceil(ms / 1000);
    autoNextTip.textContent = sec > 0 ? (sec + ' 秒后自动开始下一手') : '正在开始下一手…';
    autoNextTip.classList.remove('hidden');
  }

  // ---------- 聊天 ----------
  var chatMsgs = [];
  var MAX_CHAT_SHOW = 40;
  var QUICK_CHATS = ['快点~', '好牌！', '我弃了', '😏', '😂', '👍', '😭', 'gg'];
  function pushChatMsg(m) {
    if (!m || !m.text) return;
    chatMsgs.push(m);
    if (chatMsgs.length > MAX_CHAT_SHOW) chatMsgs.shift();
    renderChat();
    if (chatPanel && chatPanel.classList.contains('hidden') && chatToggle) {
      chatToggle.classList.add('has-unread');
    }
  }
  function renderChat() {
    if (!chatList) return;
    chatList.innerHTML = '';
    chatMsgs.forEach(function (m) {
      var li = document.createElement('li');
      li.className = 'chat-item' + (m.playerId === myId ? ' mine' : '');
      li.innerHTML = '<span class="chat-name">' + escapeHtml(m.name || '') + '</span>' +
        '<span class="chat-text">' + escapeHtml(m.text || '') + '</span>';
      chatList.appendChild(li);
    });
    chatList.scrollTop = chatList.scrollHeight;
  }
  function sendChat(text) {
    text = (text || '').trim();
    if (!text) return;
    if (net && net.chat) net.chat(text);
    if (chatInput) chatInput.value = '';
  }

  // ---------- 操作按钮 ----------
  foldBtn.addEventListener('click', function () { net && net.sendAction('fold'); });
  checkBtn.addEventListener('click', function () { net && net.sendAction('check'); });
  callBtn.addEventListener('click', function () { net && net.sendAction('call'); });
  raiseBtn.addEventListener('click', function () {
    if (raiseBox.classList.contains('hidden')) {
      raiseBox.classList.remove('hidden');
      raiseLabel.textContent = '加注到 ' + raiseInput.value;
      raiseBtn.textContent = '确认加注';
    } else {
      net && net.sendAction('raise', parseInt(raiseInput.value, 10));
      raiseBox.classList.add('hidden');
      raiseBtn.textContent = '加注';
    }
  });
  raiseInput.addEventListener('input', function () {
    raiseLabel.textContent = '加注到 ' + raiseInput.value;
    // 手动滑动后取消快捷注码高亮
    Array.prototype.forEach.call(raiseQuick.querySelectorAll('.quick-chip'), function (x) { x.classList.remove('active'); });
  });
  allinBtn.addEventListener('click', function () {
    var me = findMe(lastState);
    if (me) net && net.sendAction('raise', me.bet + me.chips);
    raiseBox.classList.add('hidden');
    raiseBtn.textContent = '加注';
  });
  sitoutBtn.addEventListener('click', function () {
    var me = findMe(lastState);
    if (me && net && net.sitOut) net.sitOut(!me.sitOut);
  });

  // 破产补给 / 房主补给开关 / 观战入座
  if (rebuyBtn) rebuyBtn.addEventListener('click', function () { if (net && net.rebuy) net.rebuy(); });
  if (sitDownBtn) sitDownBtn.addEventListener('click', function () { if (net && net.sitDown) net.sitDown(); });
  if (allowRebuyBtn) allowRebuyBtn.addEventListener('click', function () {
    if (net && net.setAllowRebuy) net.setAllowRebuy(!(lastState && lastState.allowRebuy));
  });

  // 静音开关
  if (muteBtn) muteBtn.addEventListener('click', function () {
    muted = !muted;
    try { localStorage.setItem(MUTE_KEY, muted ? '1' : '0'); } catch (e) { }
    syncMuteBtn();
    if (!muted) beep(880, 0.1, 0.06);
  });

  // 邀请链接（带房间码，点开直达）
  // ---------- 扫码进房 ----------
  // 只有手机、没有电脑时，让朋友"打开网址自动看到房间"依赖公网公告板，
  // 而公网 WebRTC 会出现半开连接（看着连着、数据单向丢失），这条不保证可靠。
  // 二维码是保底路径：内容就是邀请链接，扫到即走 autoJoinFromUrl 自动进房，
  // 全程不依赖大厅、不需要输入任何东西。
  var qrCanvas = $('qrCanvas'), qrCodeText = $('qrCodeText');
  var qrModal = $('qrModal'), qrBigCanvas = $('qrBigCanvas'), qrBigCode = $('qrBigCode');
  var qrBtn = $('qrBtn'), qrClose = $('qrClose'), qrCopyLink = $('qrCopyLink'), qrCopyCode = $('qrCopyCode');

  function joinUrl() {
    if (!myCode) return '';
    // 服务器模式下，若页面是通过 localhost/127.0.0.1 打开的（房主在自己电脑上很常见），
    // location.origin 对手机毫无意义 —— 必须改用服务器下发的局域网地址，
    // 否则二维码扫出来是"手机自己的 localhost"，必然进不了房。
    var originPart = location.origin, pathPart = location.pathname;
    if (currentMode === 'server' && net && net.lanUrl) {
      var h = location.hostname;
      if (h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0') originPart = net.lanUrl;
    }
    // 云端部署的分享链接带 sharecode 网关：新手机扫码首跳必须带上它才能进。
    // 本机/局域网部署没有这个参数，透传即可。
    var share = new URLSearchParams(location.search).get('sharecode');
    var url = originPart + pathPart + '?code=' + encodeURIComponent(myCode);
    if (share) url += '&sharecode=' + encodeURIComponent(share);
    return url;
  }

  // 按设备像素比绘制，避免高密度屏上二维码发虚扫不出来。
  function drawQr(canvas, text, cssSize) {
    if (!canvas || !text) return;
    if (typeof window.qrcode !== 'function') return;   // 库未加载时静默跳过，不影响开局
    var dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    var px = Math.round(cssSize * dpr);
    canvas.width = px; canvas.height = px;
    canvas.style.width = cssSize + 'px';
    canvas.style.height = cssSize + 'px';
    var q;
    try {
      q = window.qrcode(0, 'L');       // 0 = 自动选版本，L 级纠错足够且码点更疏
      q.addData(text);
      q.make();
    } catch (e) { return; }
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var n = q.getModuleCount();
    var quiet = 2;                      // 静区：扫码器靠它识别边界，不能省
    var cell = Math.floor(px / (n + quiet * 2));
    var offset = Math.floor((px - cell * n) / 2);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = '#000';
    for (var r = 0; r < n; r++) {
      for (var c = 0; c < n; c++) {
        if (q.isDark(r, c)) ctx.fillRect(offset + c * cell, offset + r * cell, cell, cell);
      }
    }
  }

  function refreshQr() {
    var url = joinUrl();
    if (qrCodeText) qrCodeText.textContent = myCode || '----';
    if (qrBigCode) qrBigCode.textContent = myCode || '----';
    if (!url) return;
    if (qrCanvas) drawQr(qrCanvas, url, qrCanvas.clientWidth || 132);
    if (qrBigCanvas && !qrModal.classList.contains('hidden')) drawQr(qrBigCanvas, url, qrBigCanvas.clientWidth || 232);
  }

  function openQrModal() {
    if (!qrModal) return;
    qrModal.classList.remove('hidden');
    // 先显示再测量：隐藏状态下 clientWidth 为 0，量不到真实尺寸会画出空白
    requestAnimationFrame(refreshQr);
  }
  function closeQrModal() { if (qrModal) qrModal.classList.add('hidden'); }

  if (qrBtn) qrBtn.addEventListener('click', openQrModal);
  if (qrClose) qrClose.addEventListener('click', closeQrModal);
  if (qrModal) qrModal.addEventListener('click', function (e) { if (e.target === qrModal) closeQrModal(); });
  // 横竖屏切换 / 键盘弹出都会改变可用宽度，二维码是位图，必须按新尺寸重绘，
  // 否则会被 CSS 拉伸成非整数倍而扫不出来。
  var qrResizeTimer = null;
  window.addEventListener('resize', function () {
    if (qrResizeTimer) clearTimeout(qrResizeTimer);
    qrResizeTimer = setTimeout(refreshQr, 180);
  });
  window.addEventListener('orientationchange', function () {
    setTimeout(refreshQr, 320);
  });
  if (qrCopyCode) qrCopyCode.addEventListener('click', function () {
    if (!myCode) return;
    var txt = String(myCode);
    if (navigator.clipboard) navigator.clipboard.writeText(txt).then(function () { qrCopyCode.textContent = '已复制 ✓'; setTimeout(function () { qrCopyCode.textContent = '复制房间码'; }, 1400); });
  });
  if (qrCopyLink) qrCopyLink.addEventListener('click', function () {
    var url = joinUrl();
    if (!url) return;
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(function () {
      qrCopyLink.textContent = '已复制 ✓';
      setTimeout(function () { qrCopyLink.textContent = '复制邀请链接'; }, 1400);
    });
  });

  if (shareBtn) shareBtn.addEventListener('click', function () {
    var url = location.origin + location.pathname + '?code=' + encodeURIComponent(myCode || '');
    if (navigator.share) {
      try { navigator.share({ title: '德州扑克', text: '来打牌，房间码 ' + (myCode || ''), url: url }); return; } catch (e) { }
    }
    if (navigator.clipboard) {
      navigator.clipboard.writeText(url).then(function () { setStatus('邀请链接已复制，发给朋友点开即可进房'); });
    } else setStatus('邀请链接：' + url);
  });

  // 聊天面板
  if (chatToggle) chatToggle.addEventListener('click', function () {
    var isOpen = !chatPanel.classList.contains('hidden');
    chatPanel.classList.toggle('hidden', isOpen);
    chatToggle.classList.remove('has-unread');
    if (!isOpen && chatInput) setTimeout(function () { chatInput.focus(); }, 30);
  });
  // 面板内关闭按钮：面板是浮层，之前只能靠顶栏的 💬 切换，遮挡时不易发现
  var chatClose = $('chatClose');
  if (chatClose) chatClose.addEventListener('click', function () {
    chatPanel.classList.add('hidden');
  });
  if (chatSend) chatSend.addEventListener('click', function () { sendChat(chatInput && chatInput.value); });
  if (chatInput) chatInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); sendChat(chatInput.value); }
  });
  if (chatQuick) {
    QUICK_CHATS.forEach(function (t) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'quick-chat';
      b.textContent = t;
      b.addEventListener('click', function () { sendChat(t); });
      chatQuick.appendChild(b);
    });
  }

  startBtn.addEventListener('click', function () { net && net.startGame(); });
  nextHandBtn.addEventListener('click', function () { net && net.nextHand(); });
  resetBtn.addEventListener('click', function () { net && net.resetChips(); });

  if (copyBtn) copyBtn.addEventListener('click', function () {
    var txt = myCode;
    if (navigator.clipboard) navigator.clipboard.writeText(txt).then(function () { setStatus('房间码已复制：' + txt); });
    else setStatus('房间码：' + txt);
  });

  leaveBtn.addEventListener('click', function () {
    // 服务器模式下房主离开 = 解散房间：否则目录里会留下一间"还有人在、
    // 实际没人管"的空壳房，其他玩家点进去没有任何人能开局。
    if (net && myRole === 'host' && currentMode === 'server' && typeof net.closeRoom === 'function') {
      if (!confirm('关闭房间？所有玩家都会被请出，房间从列表消失。')) return;
      net.closeRoom();
      clearSession(); net = null; myRole = null;
      showScreen('lobby');
      setStatus('房间已关闭');
      return;
    }
    // 房间下架由 net.js 的 destroy 负责（它持有 publish 返回的 unpublish 句柄）
    if (net) { if (myRole === 'client') net.leave(); net.destroy(); }
    clearSession(); net = null; myRole = null;
    refreshHallTag();
    showScreen('lobby');
  });

  // ---------- 玩法说明（点问号 ?） ----------
  var helpModal = $('helpModal'), helpClose = $('helpClose');
  var helpBtn = $('helpBtn'), helpBtnLobby = $('helpBtnLobby');
  function openHelp() { if (helpModal) helpModal.classList.remove('hidden'); }
  function closeHelp() { if (helpModal) helpModal.classList.add('hidden'); }
  if (helpBtn) helpBtn.addEventListener('click', openHelp);
  if (helpBtnLobby) helpBtnLobby.addEventListener('click', openHelp);
  if (helpClose) helpClose.addEventListener('click', closeHelp);
  if (helpModal) helpModal.addEventListener('click', function (e) { if (e.target === helpModal) closeHelp(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeHelp(); });

  // ---------- 累计战绩弹窗 ----------
  if (statsBtnLobby) statsBtnLobby.addEventListener('click', function () {
    renderStatsModal();
    if (statsModal) statsModal.classList.remove('hidden');
  });
  if (statsClose) statsClose.addEventListener('click', function () { if (statsModal) statsModal.classList.add('hidden'); });
  if (statsModal) statsModal.addEventListener('click', function (e) { if (e.target === statsModal) statsModal.classList.add('hidden'); });

  // ---------- 牌局内改名（点自己座位卡） ----------
  var renameModal = $('renameModal'), renameInput = $('renameInput'), renameSave = $('renameSave'), renameCancel = $('renameCancel');
  function openRename() {
    if (!renameInput) return;
    renameInput.value = myName || '';
    renameModal.classList.remove('hidden');
    setTimeout(function () { renameInput.focus(); renameInput.select(); }, 30);
  }
  function closeRename() { if (renameModal) renameModal.classList.add('hidden'); }
  if (renameSave) renameSave.addEventListener('click', function () {
    var v = (renameInput.value || '').trim().slice(0, PE.MAX_NAME_LEN || 10);
    if (!v) { renameInput.focus(); return; }
    myName = v;
    saveSession({ code: myCode || '', playerId: myId, role: myRole, name: myName });
    if (net && net.rename) net.rename(v);
    closeRename();
  });
  if (renameCancel) renameCancel.addEventListener('click', closeRename);
  if (renameModal) renameModal.addEventListener('click', function (e) { if (e.target === renameModal) closeRename(); });
  if (renameInput) renameInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') renameSave.click(); });

  // 竖屏推荐提示：选择继续竖屏后记住偏好，之后不再打扰
  if (rotateOk) rotateOk.addEventListener('click', function () { hideRotateHint(true); });

  // 启动：先显示大厅，探测模式后再决定房间列表来源
  showScreen('lobby');
  // 上次牌局会话引导：房间码与昵称都自动填好，点一下即可继续；
  // 房主点「创建房间」会自动复用原房间码并从快照恢复牌局（见 createBtn 逻辑）
  var sess = loadSession();
  if (sess) {
    if (sess.name && nameInput && !nameInput.value) nameInput.value = sess.name;
    if (sess.spectate && spectateChk) spectateChk.checked = !!sess.spectate;
  }

  // 邀请链接：?code=XXXXXX（可带 &spectate=1）
  // 目标：朋友在群里点开链接，房间码与昵称自动就位、直接进房，不需要任何输入。
  // 返回是否已发起加入，供启动流程决定是否还要做"上次牌局"引导。
  function autoJoinFromUrl() {
    var q = {};
    try { (new URLSearchParams(location.search)).forEach(function (v, k) { q[k] = v; }); } catch (e) { return false; }
    var qc = (q.code || '').trim().toUpperCase();
    if (!qc) return false;
    if (codeInput) codeInput.value = qc;
    if (spectateChk && (q.spectate === '1' || q.spectate === 'true')) spectateChk.checked = true;
    var nm = (q.name || '').trim();
    if (nm && nameInput) nameInput.value = nm.slice(0, (PE && PE.MAX_NAME_LEN) || 10);
    ensureName();     // 没有昵称就自动分配，避免被"请先填写昵称"挡在门外
    lobbyMsg.textContent = '正在加入房间 ' + qc + '…';
    setTimeout(function () { joinBtn.click(); }, 80);
    return true;
  }

  // 微信 / QQ 等内置浏览器对 WebRTC DataChannel 的支持不稳定，
  // 表现就是「点了加入一直转圈」—— 而这恰好是本应用唯一的传输通道，且无法用前端代码绕过。
  // 提前给一句提示，避免用户把环境问题误判成程序坏了、反复重试。
  function warnInAppBrowser() {
    var ua = '';
    try { ua = navigator.userAgent || ''; } catch (e) { return; }
    if (!/MicroMessenger|QQ\//i.test(ua)) return;
    var tip = '提示：微信内打开可能连不上牌局，建议点右上角「…」→「在浏览器打开」';
    lobbyMsg.textContent = lobbyMsg.textContent ? (lobbyMsg.textContent + ' · ' + tip) : tip;
  }

  detectMode(function (mode) {
    applyMode(mode);
    var joining = autoJoinFromUrl();   // 邀请链接：直接进房，不再提示
    if (!joining && sess && sess.code) {
      if (codeInput) codeInput.value = sess.code;
      lobbyMsg.textContent = (sess.role === 'host')
        ? '上次你开的房间 ' + sess.code + '：点「创建房间」可原样恢复牌局'
        : '检测到上次牌局（' + sess.code + '），点「加入」继续';
    }
    warnInAppBrowser();
  });
})();
