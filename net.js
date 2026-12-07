/*
 * 统一网络层
 *  - 优先探测"局域网游戏服务器"（同源 /api/health 命中）→ 服务器模式（SSE 推送 + HTTP 操作）。
 *  - 探测失败（如来自 CloudStudio 等纯静态托管）→ 回退 P2P 模式（PeerJS，房主浏览器为权威节点）。
 * 对外暴露统一 API：connect(opts) -> { mode, sendAction, startGame, nextHand, resetChips, leave, destroy }
 *   opts: { role:'host'|'client', code, name, playerId, onState, onError, onStatus, onWelcome }
 *
 * P2P 房主容错（v2）：
 *  - 房主每次广播前把完整牌局快照(serializeFull)写入 localStorage；
 *  - 房主刷新/误关浏览器后重进：用同一房间码 + 同一 playerId 建房，自动从快照恢复牌局；
 *  - 客户端断线后每 2s 自动重连（host id 固定为 texas_<code>）；
 *  - 房主 15s 未回来，客户端尝试以固定 id 接管房间（PeerJS id 先到先得，天然解决抢注冲突），
 *    接管者用本地快照重建引擎继续发牌，其余客户端自动连上新房主；
 *  - 原房主回来发现 id 被占用 → 自动降级为普通玩家，坐回原座位。
 *
 * 改动记录（fix: 多盘游戏后同名玩家重复）：
 *  - P2P 房主 handle('join') 合并条件扩展，覆盖 4 种"原玩家已不再活跃"场景：
 *      ① stage === 'waiting'                                  （原代码：等待阶段直接合并）
 *      ② !conns[pp.id]                                        （原代码：原连接已 close）
 *      ③ pp.sitOut                                            （本次新增：已挂机的玩家，视为换设备）
 *      ④ pp.lastActionAt && now - pp.lastActionAt > STALE_MS  （本次新增：N 秒无操作视为僵尸）
 *    放宽"游戏中"合并条件 → 同一真玩家用第二台设备/标签中途加入时复用旧条目，不再叠加新条目。
 *  - STALE_MS 默认 60000（60s），即"超过 1 分钟没出过任何牌/操作/重连"的玩家视为僵尸。
 */
(function (global) {
  'use strict';
  var PokerEngine = global.PokerEngine;
  var Peer = global.Peer;

  // 僵尸判定阈值的对外默认值（单一事实来源：engine.js ZOMBIE_STALE_MS，此处只导出便于观测）
  var STALE_MS = (PokerEngine && PokerEngine.ZOMBIE_STALE_MS) || 60000;
  var MAX_CHAT_LEN = 40;        // 单条聊天最大字符数（防超大报文）
  var CHAT_THROTTLE_MS = 1200;  // 同一玩家两条聊天最小间隔（防刷屏）

  function genId() { return 'p_' + Math.random().toString(36).slice(2, 10); }
  function peerIdFor(code) { return 'texas_' + code; }
  function backupKey(code) { return 'th_snap_' + code; }

  function queryParams() {
    var q = {};
    try {
      var s = (global.location && global.location.search) || '';
      (new URLSearchParams(s)).forEach(function (v, k) { q[k] = v; });
    } catch (e) { }
    return q;
  }

  // 信令服务器配置：默认走 PeerJS 官方公共服务器；
  // 可用 URL 参数覆盖（?peerhost=your.host&peerport=443&peerpath=/&peersecure=1），
  // 便于在官方服务器不可达时改指自建/备用信令（纯静态托管无法自建，需一台服务器）。
  function signalingOpts() {
    var q = queryParams();
    if (!q.peerhost) return null;   // null = 用 PeerJS 默认服务器
    return {
      host: q.peerhost,
      port: parseInt(q.peerport, 10) || 443,
      path: q.peerpath || '/',
      secure: q.peersecure !== '0'
    };
  }

  // ICE 配置：本应用面向「线下同一 WiFi 娱乐局」，两端几乎总在同一局域网。
  // PeerJS 默认 ICE 服务器是 Google STUN（stun.l.google.com），国内不可达时
  // ICE 收集会一直等到超时（数秒到数十秒），即使同一 WiFi 的 host candidate 早已可用，
  // 玩家仍会觉得"进房间等了半天"。这里显式改为国内可达的 STUN 服务器。
  // ?lan=1 → 完全清空 ICE 服务器，只走本地候选：同一 WiFi 下基本瞬时连上，
  // 代价是「一端 WiFi / 一端 4G」的混合场景连不通，因此不作为默认值。
  // ICE 服务器配置。
  // 注意：这里列出的地址都经过实测（UDP 3478 发 STUN Binding Request 收到响应），
  // 早期版本写过 stun.miwifi.com，实测已无响应 —— 失效的 STUN 不会报错，
  // 只会让收集候选变慢甚至拿不到公网候选，是"连不上"的隐性成因之一。
  function iceOpts() {
    var q = queryParams();
    var lanOnly = (q.lan === '1' || q.lan === 'true');
    return {
      iceCandidatePoolSize: 2,
      // 只放两个：国内就近一个 + 全球 anycast 一个。
      // 放太多会延长 ICE 收集窗口（每个不可达的 STUN 都要等一轮超时），
      // 反而拖慢"连接建立"这个最影响体感的环节。
      iceServers: lanOnly ? [] : [
        { urls: 'stun:stun.chat.bilibili.com:3478' },  // 实测 47ms，国内首选
        { urls: 'stun:stun.cloudflare.com:3478' }      // 实测 217ms，anycast 兜底
      ]
    };
  }

  function newPeer(id) {
    var sig = signalingOpts();
    var opts = { debug: 0, config: iceOpts() };
    if (sig) { opts.host = sig.host; opts.port = sig.port; opts.path = sig.path; opts.secure = sig.secure; }
    return id ? new Peer(id, opts) : new Peer(opts);
  }

  function loadBackup(code) {
    try {
      var b = localStorage.getItem(backupKey(code));
      if (b) {
        var s = JSON.parse(b);
        if (s && s.v === 1 && s.code === code) return s;
      }
    } catch (e) { }
    return null;
  }
  function storeBackupRaw(code, full) {
    try { if (full) localStorage.setItem(backupKey(code), JSON.stringify(full)); } catch (e) { }
  }
  function clearBackup(code) {
    try { localStorage.removeItem(backupKey(code)); } catch (e) { }
  }

  // ---------------- P2P 模式（PeerJS，房主权威 + 容错） ----------------
  function startP2P(opts, api) {
    var code = (opts.code || '').toUpperCase();
    var name = opts.name || '玩家';
    var playerId = opts.playerId || genId();
    api.mode = 'p2p';
    api.playerId = playerId;

    // ---------- 主机角色（含刷新恢复 / 客户端接管两入口） ----------
    function startAsHost(peer) {
      // 重试建房会多次进入本函数：必须先清掉上一轮遗留的定时器与可见性监听，
      // 否则旧闭包仍在运行，会用旧 room 反复调用 onState，把界面刷回上一轮的状态。
      if (api._hostCleanup) { try { api._hostCleanup(); } catch (e) { } api._hostCleanup = null; }
      var room = null, conns = {};
      var snap = loadBackup(code);
      // 本机是否曾是这个房间的房主（刷新/重进时本地还留有快照）。
      // 这个标记决定了「房间 id 被占用」时该重试建房、还是该降级为玩家 —— 见下方 error 处理。
      var wasHostBefore = !!snap;
      if (!wasHostBefore) {
        try {
          var sess = JSON.parse(global.localStorage.getItem('th_sess') || 'null');
          wasHostBefore = !!(sess && sess.role === 'host' && sess.code === code);
        } catch (e) { }
      }
      if (snap) {
        try {
          room = PokerEngine.Room.fromSnapshot(snap);
          var m = room.getPlayer(playerId);
          if (m) { m.connected = true; m.lastActionAt = Date.now(); if (name) m.name = name; }
          else room.addPlayer(playerId, name, true);
          if (api.onStatus) api.onStatus('已恢复上一局，房主身份延续');
        } catch (e) { room = null; }
      }
      if (!room) {
        var cfg = opts.config || {};
        var startingChips = Number(cfg.startingChips) || 1000;
        var smallBlind = Number(cfg.smallBlind) || 10;
        var bigBlind = Number(cfg.bigBlind) || 20;
        var turnTime = Number(cfg.turnTime) || (PokerEngine.DEFAULT_TURN_TIME || 30);
        var blindUpEvery = Math.max(0, Math.floor(Number(cfg.blindUpEvery) || 0));
        room = new PokerEngine.Room({
          code: code, startingChips: startingChips, smallBlind: smallBlind, bigBlind: bigBlind,
          turnTime: turnTime, blindUpEvery: blindUpEvery
        });
        room.addPlayer(playerId, name);
      }
      room.hostId = playerId; // 现在的房主一定是自己

      // 同 tick 内多次状态变更（如链式自动弃牌）合并为一次广播，避免网络风暴；
      // serializeFull 每帧只算一次，复用于本地备份与各客户端视图。
      var broadcastPending = false;
      function flushBroadcast() {
        broadcastPending = false;
        var full = room.serializeFull();
        storeBackupRaw(code, full);
        Object.keys(conns).forEach(function (pid) {
          var c = conns[pid];
          if (c && c.open) c.send({ type: 'state', state: room.serialize(pid), full: full });
        });
        if (api.onState) api.onState(room.serialize(playerId));
      }
      function broadcast() {
        if (broadcastPending) return;
        broadcastPending = true;
        setTimeout(flushBroadcast, 0);
      }

      // 连接健康：心跳参数 + 最近一次收到数据的时刻
      var HEARTBEAT_INTERVAL = 5000;
      var HEARTBEAT_TIMEOUT = 15000;
      var lastSeen = {};
      function touch(pid) { if (pid) lastSeen[pid] = Date.now(); }
      function dropConn(pid) {
        if (!pid) return;
        var p = room.getPlayer(pid);
        if (p) { p.connected = false; p.lastActionAt = 0; }
        delete conns[pid];
        delete lastSeen[pid];
        broadcast();
      }

      // 聊天中转：房主统一转发给所有连接（含房主自己），并做长度/频率限制防刷屏
      var chatThrottle = {};
      function relayChat(cp, text) {
        if (!cp) return;
        text = (text || '').toString().replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_CHAT_LEN);
        if (!text) return;
        var now = Date.now();
        if (chatThrottle[cp.id] && now - chatThrottle[cp.id] < CHAT_THROTTLE_MS) return;
        chatThrottle[cp.id] = now;
        var payload = { type: 'chat', playerId: cp.id, name: cp.name, text: text, t: now };
        Object.keys(conns).forEach(function (pid2) {
          var c2 = conns[pid2];
          if (c2 && c2.open) { try { c2.send(payload); } catch (e) { } }
        });
        if (api.onChat) api.onChat(payload);
      }

      // 合并判定委托给 Room（统一规则，单测可独立验证）
      // 覆盖 4 种"原玩家已不再活跃"场景：①等待阶段 ②原连接已断 ③已挂机 ④久未操作
      function tryReuse(pp) {
        return room.shouldReuseSameNamePlayer(pp, { conns: conns });
      }

      function handle(conn, msg) {
        if (!msg || !msg.type) return;
        if (msg.type === 'join') {
          // 合并：等待阶段 / 僵尸连接 / 已挂机 / 久未操作 → 复用同名玩家条目，
          // 避免多设备/标签累积重复条目。
          var dup = null;
          if (msg.name) {
            for (var i = 0; i < room.players.length; i++) {
              var pp = room.players[i];
              if (pp.name !== msg.name) continue;
              if (tryReuse(pp)) { dup = pp; break; }
            }
          }
          if (dup) {
            dup.connected = true;
            dup.lastActionAt = Date.now();    // 接管后刷新活跃时间
            if (msg.name) dup.name = msg.name;
            // 删除原僵尸连接（如果还有）
            if (conns[dup.id] && conns[dup.id] !== conn) {
              try { conns[dup.id].close(); } catch (e) { }
            }
            conns[dup.id] = conn; conn._pid = dup.id;
            conn.send({ type: 'welcome', playerId: dup.id, state: room.serialize(dup.id), full: room.serializeFull() });
            broadcast();
          } else {
            var pid = msg.playerId && room.getPlayer(msg.playerId) ? msg.playerId : genId();
            var p = room.addPlayer(pid, msg.name || '玩家', true, { spectator: !!msg.spectate });
            if (!p) {
              conn.send({ type: 'error', msg: '房间已满员（上限 ' + (PokerEngine.MAX_PLAYERS || 10) + ' 人）' });
              return;
            }
            conns[pid] = conn; conn._pid = pid; touch(pid);
            conn.send({ type: 'welcome', playerId: pid, state: room.serialize(pid), full: room.serializeFull() });
            broadcast();
          }
        } else if (msg.type === 'reconnect') {
          var ex = room.getPlayer(msg.playerId);
          if (ex) {
            ex.connected = true;
            ex.lastActionAt = Date.now();      // 重连后立即刷新活跃时间
            if (msg.name) ex.name = msg.name;
            // 关闭旧僵尸连接
            if (conns[msg.playerId] && conns[msg.playerId] !== conn) {
              try { conns[msg.playerId].close(); } catch (e) { }
            }
            conns[msg.playerId] = conn; conn._pid = msg.playerId; touch(msg.playerId);
            conn.send({ type: 'welcome', playerId: msg.playerId, state: room.serialize(msg.playerId), full: room.serializeFull() });
            broadcast();
          } else { handle(conn, { type: 'join', name: msg.name, playerId: msg.playerId }); }
        } else if (msg.type === 'action') {
          var res = room.doAction(msg.playerId, msg.action, msg.amount);
          if (res && res.error && conn.open) conn.send({ type: 'error', msg: res.error });
          broadcast();
        } else if (msg.type === 'rename') {
          room.renamePlayer(msg.playerId, msg.name);
          broadcast();
        } else if (msg.type === 'sitout') {
          var sp = room.getPlayer(msg.playerId);
          if (sp) {
            sp.sitOut = !!msg.sitOut;
            if (!sp.sitOut) { sp.sitOutAuto = false; sp.timeoutCount = 0; } // 手动回桌：清除超时托管标记
            broadcast();
          }
        } else if (msg.type === 'rebuy') {
          var rb = room.rebuy(msg.playerId, msg.amount);
          if (rb && rb.error && conn.open) conn.send({ type: 'error', msg: rb.error });
          broadcast();
        } else if (msg.type === 'chat') {
          relayChat(room.getPlayer(msg.playerId), msg.text);
        } else if (msg.type === 'allowrebuy') {
          if (msg.playerId === room.hostId) { room.setAllowRebuy(msg.allow); broadcast(); }
        } else if (msg.type === 'sitdown') {
          var sd = room.sitDown(msg.playerId);
          if (sd && sd.error && conn.open) conn.send({ type: 'error', msg: sd.error });
          broadcast();
        } else if (msg.type === 'standup') {
          var su = room.standUp(msg.playerId);
          if (su && su.error && conn.open) conn.send({ type: 'error', msg: su.error });
          broadcast();
        } else if (msg.type === 'leave') {
          room.removePlayer(msg.playerId); delete conns[msg.playerId]; delete lastSeen[msg.playerId]; broadcast();
        }
      }

      // 对「当前行动者」执行一次自动动作（挂机弃牌 / 超时托管）。规则本体在引擎层
      // （Room.autoActForCurrent），这里只负责调度与广播，保证与局域网服务器模式行为一致。
      function hostAutoAct() {
        if (!room) return false;
        return room.autoActForCurrent();
      }

      // 超时托管 / 挂机自动弃牌：每秒检查当前行动者
      var turnTimer = setInterval(function () {
        if (hostAutoAct()) broadcast();
      }, 1000);

      // 摊牌后自动下一手：房主可能暂时离开，避免全桌卡在结算界面干等
      var autoNextFired = false;
      var autoNextTimer = setInterval(function () {
        if (!room) return;
        if (room.stage !== 'showdown' || !room.showdownAt) { autoNextFired = false; return; }
        if (autoNextFired) return;
        if (Date.now() - room.showdownAt < (room.autoNextMs || 8000)) return;
        autoNextFired = true;
        if (room.getParticipants().length >= 2 && room.startHand()) broadcast();
      }, 1000);

      // 房主页面可见性感知。
      // 现实约束：iOS Safari（以及多数安卓浏览器）在页面切到后台/锁屏后会冻结 JS，
      // 期间 setInterval、WebRTC 回调、广播全部停摆 —— 这段时间里房主无法发牌，
      // 全桌只能等。架构上无法消除这个空窗期，但可以做到三件事：
      //   ① 在冻结前尽力广播 hostAway，让其他玩家知道"是房主暂时不在"，而不是自己网络坏了；
      //   ② 回到前台后立刻追补冻结期间漏掉的超时托管与自动下一手（否则第 2 个人还要再等满 30 秒）；
      //   ③ 追补后立即广播，让全桌一次性追平到当前状态。
      function catchUpAfterResume(awayAt) {
        if (!room) return;
        // 恢复流程的规则本体在引擎层（Room.resumeFromAway，可独立测试）：
        // 冻结牌局时钟 → 补做摊牌后的自动下一手 → 连续追补超时。
        var res = room.resumeFromAway(awayAt);
        if (res.autoNextStarted) autoNextFired = true;
        broadcast();
      }

      var pageHidden = false;
      function onHostVisibility() {
        var hidden = (typeof document !== 'undefined' && document.visibilityState === 'hidden');
        if (hidden === pageHidden) return;
        pageHidden = hidden;
        if (!room) return;
        if (hidden) {
          room.setHostAway(true);
          broadcast();   // 尽力在被冻结前把"房主离开"发出去
        } else {
          var awayAt = room.hostAwayAt;   // 离开时刻要先取出，setHostAway(false) 会清零
          room.setHostAway(false);
          catchUpAfterResume(awayAt);
        }
      }
      if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('visibilitychange', onHostVisibility);
      }
      api._detachVisibility = function () {
        if (typeof document !== 'undefined' && document.removeEventListener) {
          document.removeEventListener('visibilitychange', onHostVisibility);
        }
      };

      // 心跳：每 5s 向各客户端发 ping；超过 15s 未回应（WebRTC 静默死链）则标记掉线，
      // 后续轮到该玩家时由 advanceTurn 自动弃牌，避免卡局。
      var hbTimer = setInterval(function () {
        if (!room) return;
        var now = Date.now();
        Object.keys(conns).forEach(function (pid) {
          var c = conns[pid];
          if (!c || !c.open) return;
          try { c.send({ type: 'ping', t: now }); } catch (e) { }
          if (lastSeen[pid] && now - lastSeen[pid] > HEARTBEAT_TIMEOUT) {
            var p = room.getPlayer(pid);
            if (p && p.connected) { p.connected = false; broadcast(); }
          }
        });
      }, HEARTBEAT_INTERVAL);

      // 向在线大厅注册本房间：其他人打开网址就能在列表里看到这个房间、点一下直接进，
      // 无需输入房间码。心跳每 5s 刷新人数与阶段；大厅不可用（信令不通）时
      // PokerLobby 会自行降级，这里静默跳过，绝不影响正常开局。
      var unpublishLobby = null;
      function roomLobbyInfo() {
        if (!room) return null;
        var seated = 0;
        for (var i = 0; i < room.players.length; i++) if (!room.players[i].spectator) seated++;
        return {
          code: code,
          name: opts.roomName || (name ? name + '的局' : '牌局'),
          count: seated,
          stage: room.stage
        };
      }
      function publishToLobby() {
        if (!global.PokerLobby || typeof global.PokerLobby.publish !== 'function') return;
        try { unpublishLobby = global.PokerLobby.publish(roomLobbyInfo); } catch (e) { }
      }

      peer.on('open', function () {
        if (api.onStatus) api.onStatus('房主已就绪 · 等待加入');
        broadcast();
        publishToLobby();
      });
      peer.on('connection', function (conn) {
        conn.on('data', function (msg) {
          if (msg && msg.type === 'pong') { touch(conn._pid); return; }
          if (conn._pid) touch(conn._pid);
          handle(conn, msg);
        });
        conn.on('close', function () { dropConn(conn._pid); });
        conn.on('error', function () { dropConn(conn._pid); });
      });
      peer.on('error', function (err) {
        var et = err && err.type;
        // 信令服务器不可用：此时"降级为客户端"毫无意义（客户端同样连不上），直接给出明确指引
        if (et === 'server-error' || et === 'socket-error' || et === 'socket-closed') {
          if (api.onError) api.onError('信令服务器不可用，无法建房：请检查网络；或用 ?peerhost= 指定自建信令；或改用局域网模式（node server.js，无需外部信令）');
          return;
        }
        // 「房间 id 已被占用」有两种截然不同的成因，不能一律降级为玩家：
        //   ① 本机曾是房主（刷新页面 / 退出后重进）：旧的信令注册尚未释放，此刻若降级为客户端，
        //      会连到一个马上要消失的旧 id 上，房间就此彻底找不回来 —— 应等几秒重试占用同一 id。
        //   ② 房间确实已被其他设备接管：降级为玩家是正确行为。
        if (et === 'unavailable-id') {
          if (wasHostBefore && (api._hostRetries || 0) < 6) {
            api._hostRetries = (api._hostRetries || 0) + 1;
            try { peer.destroy(); } catch (e) { }
            if (api.onStatus) api.onStatus('正在恢复房间（' + api._hostRetries + '/6）…');
            setTimeout(function () {
              if (!api._destroyed) startAsHost(newPeer(peerIdFor(code)));
            }, 2500);
            return;
          }
          if (api.onStatus) api.onStatus('该房间码已被占用，以玩家身份加入');
          try { peer.destroy(); } catch (e) { }
          startAsClient();
          return;
        }
        // 房间不可达 / 网络异常 → 以玩家身份加入，避免卡死
        if (et === 'peer-unavailable' || et === 'invalid-id' || et === 'network') {
          if (api.onStatus) api.onStatus('房间不可达，以玩家身份加入');
          try { peer.destroy(); } catch (e) { }
          startAsClient();
          return;
        }
        if (api.onError) api.onError('房主连接异常：' + (err && err.type || '未知'));
      });

      api.playerId = playerId;
      // 统一登记本轮的清理动作（重试建房 / destroy 都会调用）
      api._hostCleanup = function () {
        clearInterval(turnTimer);
        clearInterval(hbTimer);
        clearInterval(autoNextTimer);
        if (api._detachVisibility) api._detachVisibility();
      };
      api.startGame = function () { if (!room.startHand()) { if (api.onError) api.onError('人数不足，至少需要 2 人'); } else broadcast(); };
      api.nextHand = function () { if (!room.startHand()) { if (api.onError) api.onError('人数不足，无法开始下一手（可重置筹码）'); } else broadcast(); };
      api.resetChips = function () { room.resetChips(); broadcast(); };
      api.sendAction = function (t, a) { var r = room.doAction(playerId, t, a); if (r && r.error && api.onError) api.onError(r.error); broadcast(); };
      api.rename = function (nm) { if (room.renamePlayer(playerId, nm)) broadcast(); };
      api.sitOut = function (b) {
        var mp = room.getPlayer(playerId);
        if (mp) { mp.sitOut = !!b; if (!b) { mp.sitOutAuto = false; mp.timeoutCount = 0; } broadcast(); }
      };
      api.rebuy = function (amount) {
        var r = room.rebuy(playerId, amount);
        if (r && r.error && api.onError) api.onError(r.error);
        broadcast();
      };
      api.chat = function (text) { relayChat(room.getPlayer(playerId), text); };
      api.setAllowRebuy = function (b) { room.setAllowRebuy(b); broadcast(); };
      api.sitDown = function () {
        var r = room.sitDown(playerId);
        if (r && r.error && api.onError) api.onError(r.error);
        broadcast();
      };
      api.standUp = function () {
        var r = room.standUp(playerId);
        if (r && r.error && api.onError) api.onError(r.error);
        broadcast();
      };
      api.leave = function () { };
      api.destroy = function () {
        api._destroyed = true;
        // 先从在线大厅摘掉自己，避免别人点到一个已关闭的房间
        if (unpublishLobby) { try { unpublishLobby(); } catch (e) { } unpublishLobby = null; }
        clearBackup(code);
        clearInterval(turnTimer);
        clearInterval(hbTimer);
        clearInterval(autoNextTimer);
        if (api._detachVisibility) api._detachVisibility();
        try { peer.destroy(); } catch (e) { }
      };
    }

    // ---------- 客户端角色（断线重连 + 超时接管） ----------
    function startAsClient() {
      var peer2 = null, conn = null, retryTimer = null, upgradeTimer = null;
      var firstJoin = true;
      // 连接过程诊断。用户报「一直连不上」时，页面只能显示"连接中…"，
      // 而真实卡点可能是 peer 没 open、conn 没 open、还是 ICE 建不起通道 ——
      // 三者处理方式完全不同，必须可观测。（api.getDiag 读取）
      var diag = {
        mode: 'p2p', forceMode: opts.forceMode || null, retries: 0,
        peerState: 'init', connOpen: false, iceState: '-',
        cands: { host: 0, srflx: 0, relay: 0 }, lastErr: '', elapsedMs: 0, timeouts: 0
      };
      var diagT0 = Date.now();
      function diagSnap() { diag.elapsedMs = Date.now() - diagT0; return JSON.parse(JSON.stringify(diag)); }

      function clearTimers() {
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        if (upgradeTimer) { clearTimeout(upgradeTimer); upgradeTimer = null; }
      }

      function scheduleReconnect(msg) {
        if (api.onStatus) api.onStatus(msg || '与房主断开，自动重连…');
        clearTimers();
        retryTimer = setTimeout(connectOnce, 2000);
        // 15s 仍未连上 → 尝试接管房间
        upgradeTimer = setTimeout(tryUpgrade, 15000);
      }

      function onData(msg) {
        if (!msg || !msg.type) return;
        // 房主每 5s 发一次 ping。客户端据此判断房主是否还能响应：
        // 房主切后台/锁屏时页面被冻结，ping 会停 —— 这是"房主离开"最可靠的信号，
        // 比"多久没收到 state"更准（房主在等别人出牌时本来就不广播 state）。
        if (msg.type === 'ping') { if (conn && conn.open) conn.send({ type: 'pong' }); if (api.onHostBeat) api.onHostBeat(); return; }
        if (msg.type === 'state') {
          storeBackupRaw(code, msg.full);
          if (api.onHostBeat) api.onHostBeat();   // 能收到状态即说明房主在线
          if (api.onState) api.onState(msg.state);
        } else if (msg.type === 'welcome') {
          api.playerId = msg.playerId; if (api.onWelcome) api.onWelcome(msg.playerId);
          storeBackupRaw(code, msg.full);
          if (api.onState) api.onState(msg.state);
        } else if (msg.type === 'chat') { if (api.onChat) api.onChat(msg); }
        else if (msg.type === 'error') { if (api.onError) api.onError(msg.msg); }
      }

      function connectOnce() {
        diag.retries++;
        diag.peerState = 'creating';
        if (peer2 && !peer2.destroyed) { try { peer2.destroy(); } catch (e) { } }
        peer2 = newPeer();
        peer2.on('open', function () {
          diag.peerState = 'open';
          conn = peer2.connect(peerIdFor(code), { reliable: true });
          diag.peerState = 'connecting';
          // 记录 ICE 状态与候选类型：能区分"找不到对方"与"找到了但通道建不起来"
          try {
            var pc = conn.peerConnection;
            if (pc && pc.addEventListener) {
              pc.addEventListener('icecandidate', function (e) {
                var c = e.candidate; if (!c) return;
                var t = c.type || (/srflx/.test(c.candidate) ? 'srflx' : (/relay/.test(c.candidate) ? 'relay' : 'host'));
                diag.cands[t] = (diag.cands[t] || 0) + 1;
              });
              pc.addEventListener('iceconnectionstatechange', function () { diag.iceState = pc.iceConnectionState; });
              diag.iceState = pc.iceConnectionState;
            }
          } catch (e) { }
          // 通道建立超时（关键修复）。
          // WebRTC 存在一种静默失败：peer 已找到、ICE 一直在 checking，但
          // DataChannel 的 open/error/close 全都不触发。原实现没有任何超时，
          // 于是界面永远停在"连接中…"，用户只能干等 —— 这正是"加不进房间"的
          // 典型表现，而且看起来像是程序卡死。这里主动判定超时并重连。
          // 两段式超时。第一段只提示、不打断；第二段才强制重连。
          // 原因：ICE 协商本身可能耗时数秒（实测本机环境约 9 秒才 connected），
          // 若用一个较短的硬超时直接掐断，会把「本来能连上」的连接判死，
          // 形成"刚连上就重连"的抖动，比不修更糟。
          var timedOut = false;
          var softTimer = setTimeout(function () {
            if (diag.connOpen) return;
            diag.lastErr = 'conn-slow';
            if (api.onStatus) {
              api.onStatus('仍在建立通道（ICE：' + (diag.iceState || '未知') + '），网络较慢请稍候…');
            }
          }, 8000);
          var connTimer = setTimeout(function () {
            if (diag.connOpen) return;
            timedOut = true;
            diag.lastErr = 'conn-open-timeout';
            diag.timeouts = (diag.timeouts || 0) + 1;
            var detail = '（ICE：' + (diag.iceState || '未知') + '）';
            var msg;
            if (diag.timeouts >= 3) {
              // 连续失败基本是链路被阻，而非偶发抖动：给出可执行的处置建议
              msg = '多次尝试仍无法建立通道' + detail + ' · 可能是路由器隔离了设备互访，建议改用手机热点';
            } else {
              msg = '通道建立超时' + detail + '，重试中 ' + diag.timeouts + '/3…';
            }
            try { if (conn && conn.close) conn.close(); } catch (e) { }
            scheduleReconnect(msg);
          }, 22000);
          conn.on('open', function () {
            clearTimeout(softTimer);
            clearTimeout(connTimer);
            diag.connOpen = true;
            diag.timeouts = 0;
            if (api.onStatus) api.onStatus('已直连房主');
            if (firstJoin) { firstJoin = false; conn.send({ type: 'join', name: name, playerId: playerId, spectate: !!opts.spectate }); }
            else conn.send({ type: 'reconnect', name: name, playerId: playerId });
          });
          conn.on('data', onData);
          // 超时回调已自行调度重连，这里必须去重，否则一次故障会触发两轮重连互相打断
          conn.on('close', function () {
            clearTimeout(softTimer); clearTimeout(connTimer);
            if (!timedOut) scheduleReconnect();
          });
          conn.on('error', function () {
            clearTimeout(softTimer); clearTimeout(connTimer);
            if (!timedOut) scheduleReconnect();
          });
        });
        // 区分失败成因：房间不存在（房主还没建房／码错）与网络问题，给玩家的应对动作完全不同
        peer2.on('error', function (err) {
          var et = err && err.type;
          diag.lastErr = 'peer:' + (et || 'unknown');
          diag.peerState = 'error';
          if (et === 'peer-unavailable') {
            scheduleReconnect('未找到房间 ' + code + '（房主可能还没建房，或房间码有误）· 自动重试中…');
          } else if (et === 'server-error' || et === 'socket-error' || et === 'socket-closed') {
            scheduleReconnect('信令服务器不可用，正在重试…');
          } else {
            scheduleReconnect('无法连接房间，重试中…');
          }
        });
      }

      function tryUpgrade() {
        if (conn && conn.open) return;
        if (api.onStatus) api.onStatus('房主长时间离线，尝试接管房间…');
        var p2 = newPeer(peerIdFor(code));
        var settled = false;
        p2.on('open', function () {
          if (settled) return; settled = true;
          try { if (peer2 && !peer2.destroyed) peer2.destroy(); } catch (e) { }
          clearTimers();
          if (api.onStatus) api.onStatus('由你接管房间，继续游戏');
          startAsHost(p2); // 抢到固定 id → 直接用这个 peer 当主机
        });
        p2.on('error', function () {
          if (settled) return; settled = true;
          try { p2.destroy(); } catch (e) { }
          scheduleReconnect('房主已恢复连接…');
        });
      }

      api.playerId = playerId;
      api.getDiag = diagSnap;
      api.sendAction = function (t, a) { if (conn && conn.open) conn.send({ type: 'action', playerId: api.playerId, action: t, amount: a }); };
      api.rename = function (nm) { if (conn && conn.open) conn.send({ type: 'rename', playerId: api.playerId, name: nm }); };
      api.sitOut = function (b) { if (conn && conn.open) conn.send({ type: 'sitout', playerId: api.playerId, sitOut: !!b }); };
      api.rebuy = function (amount) { if (conn && conn.open) conn.send({ type: 'rebuy', playerId: api.playerId, amount: amount }); };
      api.chat = function (text) { if (conn && conn.open) conn.send({ type: 'chat', playerId: api.playerId, text: text }); };
      api.setAllowRebuy = function () { };
      api.sitDown = function () { if (conn && conn.open) conn.send({ type: 'sitdown', playerId: api.playerId }); };
      api.standUp = function () { if (conn && conn.open) conn.send({ type: 'standup', playerId: api.playerId }); };
      api.startGame = function () { };
      api.nextHand = function () { };
      api.resetChips = function () { };
      api.leave = function () { if (conn && conn.open) conn.send({ type: 'leave', playerId: api.playerId }); };
      api.destroy = function () { clearTimers(); try { if (peer2) peer2.destroy(); } catch (e) { } };
      connectOnce();
    }

    if (opts.role === 'host') startAsHost(newPeer(peerIdFor(code)));
    else startAsClient();
  }

  // ---------------- 服务器模式（SSE + fetch，局域网权威） ----------------
  function startServer(opts, api) {
    var role = opts.role;
    var name = opts.name || '玩家';
    var playerId = opts.playerId || genId();
    api.mode = 'server';
    api.code = (opts.code || '').toUpperCase();
    var base = global.location.origin;

    function post(path, body) {
      fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
        .then(function (r) { return r.json().catch(function () { return {}; }); })
        .then(function (j) { if (j && j.error && api.onError) api.onError(j.error); })
        .catch(function () { if (api.onError) api.onError('与服务器通信失败'); });
    }

    function openSSE(code, pid) {
      var es = new EventSource(base + '/api/events?code=' + encodeURIComponent(code) + '&playerId=' + encodeURIComponent(pid));
      es.onmessage = function (ev) {
        try {
          var m = JSON.parse(ev.data);
          if (m.type === 'state' && api.onState) api.onState(m.state);
          else if (m.type === 'chat' && api.onChat) api.onChat(m);
          else if (m.type === 'closed') {
            // 房主解散了房间（或闲置清扫）：停掉轮询并通知 UI
            if (api._poll) { clearInterval(api._poll); api._poll = null; }
            if (api.onClosed) api.onClosed();
          }
        } catch (e) { }
      };
      es.onerror = function () { if (api.onStatus) api.onStatus('连接中断，重连中…'); };
      api._es = es;
      // 轮询兜底：云端部署要过反向代理，SSE 可能被缓冲或静默断流。
      // 每 3s 拉一次状态，SSE 正常时只是幂等刷新；断流时它是唯一的数据来源。
      if (!api._poll) {
        api._pollMiss = 0;
        api._poll = setInterval(function () {
          if (!api.code || !api.playerId) return;
          fetch(base + '/api/state?code=' + encodeURIComponent(api.code) + '&playerId=' + encodeURIComponent(api.playerId), { cache: 'no-store' })
            .then(function (r) { return r.ok ? r.json() : Promise.reject({ status: r.status }); })
            .then(function (j) { api._pollMiss = 0; if (j && j.state && api.onState) api.onState(j.state); })
            .catch(function (e) {
              // 连续两次 404 视为房间已被删除（房主关闭/闲置清扫），不再空转
              if (e && e.status === 404) {
                if (++api._pollMiss >= 2) {
                  if (api._poll) { clearInterval(api._poll); api._poll = null; }
                  if (api.onClosed) api.onClosed();
                }
              }
            });
        }, 3000);
      }
      if (api.onStatus) api.onStatus('已连接服务器（局域网）');
    }

    if (api.onStatus) api.onStatus('正在连接局域网服务器…');

    if (role === 'host') {
      // 房主：服务器分配房间码并建房
      var roomName = (opts.roomName || (name + '的局')).toString().trim().slice(0, 24) || '牌局';
      fetch(base + '/api/create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: roomName, hostName: name, playerId: playerId, config: opts.config || {} })
      })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (!j || !j.code) { if (api.onError) api.onError('创建房间失败，请重试'); return; }
          api.code = j.code;
          api.playerId = j.playerId || playerId;
          if (api.onWelcome) api.onWelcome(api.playerId);
          if (j.state && api.onState) api.onState(j.state);
          openSSE(j.code, api.playerId);
        })
        .catch(function () { if (api.onError) api.onError('与服务器通信失败'); });
    } else {
      // 加入者：房间码来自目录点击
      fetch(base + '/api/join', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: api.code, name: name, playerId: playerId, spectate: !!opts.spectate })
      })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (!j || !j.playerId) { if (api.onError) api.onError('房间不存在或已解散'); return; }
          api.playerId = j.playerId;
          if (api.onWelcome) api.onWelcome(j.playerId);
          if (j.state && api.onState) api.onState(j.state);
          openSSE(api.code, j.playerId);
        })
        .catch(function () { if (api.onError) api.onError('与服务器通信失败'); });
    }

    api.sendAction = function (t, a) { post('/api/action', { code: api.code, playerId: api.playerId, action: t, amount: a }); };
    api.rename = function (name) { post('/api/rename', { code: api.code, playerId: api.playerId, name: name }); };
    api.sitOut = function (b) { post('/api/sitout', { code: api.code, playerId: api.playerId, sitOut: !!b }); };
    api.rebuy = function (amount) { post('/api/rebuy', { code: api.code, playerId: api.playerId, amount: amount }); };
    api.chat = function (text) { post('/api/chat', { code: api.code, playerId: api.playerId, text: text }); };
    api.setAllowRebuy = function (b) { post('/api/allowrebuy', { code: api.code, playerId: api.playerId, allow: !!b }); };
    api.sitDown = function () { post('/api/sitdown', { code: api.code, playerId: api.playerId }); };
    api.standUp = function () { post('/api/standup', { code: api.code, playerId: api.playerId }); };
    api.startGame = function () { post('/api/control', { code: api.code, playerId: api.playerId, op: 'start' }); };
    api.nextHand = function () { post('/api/control', { code: api.code, playerId: api.playerId, op: 'next' }); };
    api.resetChips = function () { post('/api/control', { code: api.code, playerId: api.playerId, op: 'reset' }); };
    api.leave = function () { post('/api/leave', { code: api.code, playerId: api.playerId }); };
    // 房主解散房间：服务器广播 closed 给所有在线玩家后删除房间
    api.closeRoom = function () {
      post('/api/close', { code: api.code, playerId: api.playerId });
      if (api._poll) { clearInterval(api._poll); api._poll = null; }
      if (api._es) try { api._es.close(); } catch (e) { }
    };
    api.destroy = function () {
      if (api._poll) { clearInterval(api._poll); api._poll = null; }
      if (api._es) try { api._es.close(); } catch (e) { }
    };
  }

  // 拉取房间目录（仅服务器模式可用；非服务器返回 []）
  function listRooms(cb) {
    fetch(global.location.origin + '/api/rooms', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { cb((j && j.rooms) || []); })
      .catch(function () { cb([]); });
  }

  // ---------------- 统一入口：探测局域网服务器，失败回退 P2P ----------------
  function connect(opts) {
    var api = {
      role: opts.role, code: (opts.code || '').toUpperCase(), name: opts.name,
      onState: opts.onState, onError: opts.onError, onStatus: opts.onStatus, onWelcome: opts.onWelcome,
      onChat: opts.onChat, onHostBeat: opts.onHostBeat,
      mode: null
    };
    if (api.onStatus) api.onStatus('正在连接房主…');

    // 若调用方已明确模式（大厅探测过），直接走对应实现，免去 2.5s 兜底延迟
    if (opts.forceMode === 'server') {
      // 建房流程跳过了健康探测，但二维码仍需要服务器下发的局域网地址
      // （房主用 localhost 打开页面时，location.origin 对手机毫无意义）。
      // 异步补取，拿到后通过 onLanUrl 通知业务层重绘二维码。
      fetch(global.location.origin + '/api/health', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          if (j && j.lanUrl && api.lanUrl !== j.lanUrl) {
            api.lanUrl = j.lanUrl;
            if (api.onLanUrl) api.onLanUrl(j.lanUrl);
          }
        })
        .catch(function () { });
      startServer(opts, api); return api;
    }
    if (opts.forceMode === 'p2p') { startP2P(opts, api); return api; }

    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      if (api.onStatus) api.onStatus('未检测到局域网服务器，切换为点对点模式');
      startP2P(opts, api);
    }, 2500);

    fetch(global.location.origin + '/api/health', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (done) return;
        done = true; clearTimeout(timer);
        if (j && j.mode === 'server') {
          // 服务器下发的局域网地址：房主用 localhost 打开页面时，
          // 二维码/邀请链接必须指向这个地址，否则手机扫码会打开手机自己的 localhost。
          api.lanUrl = j.lanUrl || null;
          startServer(opts, api);
        }
        else startP2P(opts, api);
      })
      .catch(function () {
        if (done) return;
        done = true; clearTimeout(timer);
        startP2P(opts, api);
      });
    return api;
  }

  global.PokerNet = { connect: connect, listRooms: listRooms, genId: genId, peerIdFor: peerIdFor,
                      STALE_MS: STALE_MS,
                      // 内部构造器外露：便于测试验证同 WiFi ICE 配置，并让 lobby.js 复用同一份
                      // 信令/ICE 配置（避免两处各自实现导致漂移；非公开 API，勿在业务中依赖）
                      __internals: { iceOpts: iceOpts, queryParams: queryParams, newPeer: newPeer } };
})(window);
