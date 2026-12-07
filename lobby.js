/*
 * lobby.js —— 在线房间大厅（P2P 公共公告板）
 *
 * 【为什么需要这一层】
 * 纯浏览器 P2P 没有中心目录：玩家只握有 6 位房间码，没有码就无从加入。
 * 而浏览器出于安全限制，既不能读取本机局域网 IP，也不能发 UDP 广播／mDNS，
 * 所以「扫描同一 WiFi 下的设备」在技术上做不到（这是浏览器沙箱的硬边界，不是实现取舍）。
 *
 * 【折中方案：固定 id 公告板】
 * PeerJS 的 id 全局唯一且可通过信令服务器寻址。于是用一个固定 id 当「公告板」：
 *   · 谁先打开页面，谁去占用该 id，占用成功者成为「主持人」，维护房间表；
 *   · 房主建房后每 5s 向公告板注册自己的房间（房间名／人数／状态）；
 *   · 玩家打开页面自动连上公告板，实时看到在线房间，点一下即入 —— 全程无需输入房间码；
 *   · 主持人掉线后，其余节点自动重新选举；房主的心跳在数秒内把房间补注册回去。
 *
 * 【效果与代价】
 * 效果上等价于「打开网址就能看到局」；代价是公告板是公共的（同 id 的实例互相可见），
 * 对内部娱乐局可接受，房间名可用来辨识。若信令不可用，大厅整体降级，
 * 首页自动回退到「手输房间码」路径 —— 绝不阻塞开局。
 *
 * 依赖：window.PokerNet.__internals.newPeer（复用网络层的信令／ICE 配置）
 */
(function (global) {
  'use strict';

  // 固定公告板 id。带年份后缀，便于将来换板时与旧客户端彻底隔离。
  var LOBBY_ID = 'wbtexas-lobby-2026-01';
  // 房间超过该时长无心跳视为已关闭（房主每 5s 注册一次）。
  // 不能设太短：房主切后台时浏览器会把定时器节流到 60s+，20s 会让房间直接从大厅消失，
  // 玩家于是"找不到房间"。宁可让已关房的僵尸条目多留一会儿，也不能让真房间掉线。
  var ROOM_TTL_MS = 45000;
  var PUBLISH_MS = 5000;     // 房主注册心跳间隔
  var RETRY_MS = 4000;       // 大厅断连后的重试间隔
  // 信令连接超时。PeerJS 在某些网络下会「既不 open 也不报错」，
  // 若不等超时就会一直停在"探测中"，玩家只能干等 —— 必须主动判失败。
  var CONNECT_TIMEOUT_MS = 8000;
  // 连上公告板后等房间列表的上限。公告板只是内存查表，正常是毫秒级；
  // 超过这个时间没回，基本可判定对方页面已被浏览器挂起（僵尸 chair）。
  var LIST_TIMEOUT_MS = 4000;
  // 连续多久收不到任何房间列表响应，就判定这条连接已半死。
  // 取 8s：小于它容易误杀正常抖动，大于它玩家要多等一轮才恢复。
  var STALE_MS = 8000;

  var role = null;           // 'chair'（主持人，维护房间表）| 'client'（普通节点）| null（探测中）
  var available = null;      // null=探测中 / true=大厅可用 / false=信令不通，已降级
  var peer = null;
  var conn = null;           // client：到公告板的连接
  var clients = {};          // chair：所有接入的客户端连接
  var connSeq = 0;
  var rooms = {};            // chair 的本地权威表：code -> { code, name, count, stage, lastSeen }
  var remoteList = [];       // client 拿到的推送列表
  var watchers = [];
  var lastRoomsAt = 0;       // 最近一次真正收到房间列表的时间（半开连接判据）
  var publisher = null;      // 房主注册函数：() => { code, name, count, stage } | null
  var beatTimer = null;
  var retryTimer = null;
  var booted = false;
  var destroyed = false;
  var peerFactory = null;    // 测试可替换

  function nowMs() { return Date.now(); }

  function makePeer(id) {
    if (peerFactory) return peerFactory(id);
    var n = global.PokerNet && global.PokerNet.__internals && global.PokerNet.__internals.newPeer;
    if (typeof n === 'function') return n(id);
    if (!global.Peer) throw new Error('PeerJS 未加载');
    return id ? new global.Peer(id) : new global.Peer();
  }

  function safeDestroy(p) {
    if (!p) return;
    try { if (!p.destroyed) p.destroy(); } catch (e) { }
  }

  // 输出稳定排序的快照。排序是必要的：对象键序在不同引擎上可能不同，
  // 若直接遍历会让 UI 列表在每次刷新时抖动、用户点错房间。
  function snapshot() {
    if (role !== 'chair') return remoteList.slice();
    var t = nowMs(), out = [];
    Object.keys(rooms).forEach(function (code) {
      var r = rooms[code];
      if (!r) return;
      if (t - r.lastSeen > ROOM_TTL_MS) { delete rooms[code]; return; }
      out.push({ code: r.code, name: r.name, count: r.count, stage: r.stage });
    });
    out.sort(function (a, b) { return a.code < b.code ? -1 : (a.code > b.code ? 1 : 0); });
    return out;
  }

  function emit() {
    var list = snapshot();
    var meta = { role: role, available: available };
    watchers.forEach(function (fn) {
      try { fn(list, meta); } catch (e) { }
    });
    // 主持人负责把最新列表推给所有在线客户端
    if (role === 'chair') {
      var payload = { type: 'rooms', rooms: list };
      Object.keys(clients).forEach(function (id) {
        var c = clients[id];
        if (c && c.open) { try { c.send(payload); } catch (e) { } }
      });
    }
  }

  // ---------------- 房主注册 ----------------

  function currentInfo() {
    if (typeof publisher !== 'function') return null;
    var info = null;
    try { info = publisher(); } catch (e) { return null; }
    if (!info || !info.code) return null;
    return info;
  }

  // 房间字段规范化。
  // 两条写入路径（主持人本地注册 / 客户端经公告板注册）必须走同一份清洗，
  // 否则会出现「本地 key 是小写码、远端 key 是大写码」这类不一致 ——
  // 现象就是列表里明明看得见这个房间，点进去却连不上。
  function normalizeRoom(r) {
    return {
      code: String(r.code || '').toUpperCase(),
      name: String(r.name || '').slice(0, 20),
      count: Math.max(0, parseInt(r.count, 10) || 0),
      stage: r.stage || 'waiting'
    };
  }

  function writeRoom(r) {
    var nr = normalizeRoom(r);
    if (!nr.code) return null;
    rooms[nr.code] = {
      code: nr.code, name: nr.name, count: nr.count, stage: nr.stage, lastSeen: nowMs()
    };
    return nr.code;
  }

  function pushPublish() {
    var info = currentInfo();
    if (info) {
      if (role === 'chair') {
        // 本页就是公告板：直接写本地权威表
        writeRoom(info);
      } else if (role === 'client' && conn && conn.open) {
        try { conn.send({ type: 'register', room: info }); } catch (e) { }
      }
    }
    // 主持人即使本页不开房，也要周期性 emit：顺带清理过期房间并推送最新列表
    if (role === 'chair') emit();
  }

  // 客户端主动索取房间列表。
  // 【为什么必须轮询】早期实现只在 conn.open 那一刻发一次 'list'，此后全靠公告板
  // 主动把列表推过来。这条推送一旦断掉（对方页面重连过、clients 表被重建、
  // 数据包丢失），客户端就会永久停在第一次拿到的快照上 —— 典型表现是
  // 「公告板明明是通的，列表却一直是空的」，而房主那边房间好好地挂在表里。
  //
  // 【为什么还要判"陈旧"】公网 WebRTC 会出现半开连接：conn.open 仍为 true、
  // send 也不抛错，但数据单向丢失，对端其实早已把这条连接摘掉。
  // 此时任何"是否已连接"的判断都会给出错误答案，只能看"多久没收到真实数据"。
  function requestList() {
    if (role !== 'client') return;
    if (!conn || !conn.open) return;
    if (lastRoomsAt && Date.now() - lastRoomsAt > STALE_MS) {
      try { if (conn.close) conn.close(); } catch (e) { }
      onClientLost();
      return;
    }
    try { conn.send({ type: 'list' }); } catch (e) { }
  }

  function startBeat() {
    stopBeat();
    pushPublish();
    requestList();
    beatTimer = setInterval(function () {
      pushPublish();
      requestList();
    }, PUBLISH_MS);
  }

  function stopBeat() {
    if (beatTimer) { clearInterval(beatTimer); beatTimer = null; }
  }

  // ---------------- 主持人角色 ----------------

  function becomeChair(p) {
    role = 'chair';
    available = true;
    peer = p;
    p.on('connection', function (c) {
      var id = 'c' + (++connSeq);
      clients[id] = c;
      c.on('data', function (msg) { onChairData(c, msg); });
      c.on('close', function () { delete clients[id]; });
      c.on('error', function () { delete clients[id]; });
      // 不等对方发 'list' 就先推一份：请求包丢失或对端时序慢时，
      // 客户端不必白等一个 LIST_TIMEOUT 周期才看到房间。
      var push = function () {
        try { if (c.open) c.send({ type: 'rooms', rooms: snapshot() }); } catch (e) { }
      };
      if (c.open) push(); else c.on('open', push);
    });
    emit();
    // 本页若已是房主，立刻注册并保活
    startBeat();
  }

  function onChairData(c, msg) {
    if (!msg || !msg.type || !c) return;
    if (msg.type === 'list') {
      try { c.send({ type: 'rooms', rooms: snapshot() }); } catch (e) { }
      return;
    }
    if (msg.type === 'register' && msg.room && msg.room.code) {
      if (writeRoom(msg.room)) emit();
      return;
    }
    if (msg.type === 'unregister' && msg.code) {
      delete rooms[String(msg.code).toUpperCase()];
      emit();
    }
  }

  // ---------------- 普通节点角色 ----------------

  function becomeClient() {
    if (destroyed) return;
    role = 'client';
    available = true;
    emit();
    peer = makePeer();
    var settled = false;
    // 连不上公告板时同样要判失败，否则列表永远停在"探测中"
    var openTimer = setTimeout(function () {
      if (settled || destroyed) return;
      settled = true;
      safeDestroy(peer); peer = null;
      available = false;
      emit();
      scheduleRetry();
    }, CONNECT_TIMEOUT_MS);
    peer.on('open', function () {
      if (settled || destroyed) return;
      settled = true;
      clearTimeout(openTimer);
      conn = peer.connect(LOBBY_ID, { reliable: true });
      // 通道建成 ≠ 公告板可用。真实故障形态：某个旧页面还占着 chair（公告板 id），
      // 但页面已切后台/锁屏被浏览器挂起 —— DataChannel 能建起来，可它不执行 JS，
      // 于是永远不回房间列表。此时若只看 conn.open 就判定"大厅已连通"，
      // 玩家会看到「暂无在线房间」而非"大厅不可用"，把问题误指向"房主没建房"。
      var gotList = false;
      var listTimer = null;
      conn.on('open', function () {
        available = true;
        lastRoomsAt = Date.now();   // 起算基线，给首个响应留出宽限
        try { conn.send({ type: 'list' }); } catch (e) { }
        pushPublish();     // 本页若是房主，连上就立刻补注册
        startBeat();
        listTimer = setTimeout(function () {
          if (gotList || destroyed) return;
          // 一次不回应可能是抖动，直接判定并重连；重连会重新选一次 chair
          try { if (conn && conn.close) conn.close(); } catch (e) { }
          onClientLost();
        }, LIST_TIMEOUT_MS);
      });
      conn.on('data', function (msg) {
        if (!msg || msg.type !== 'rooms') return;
        gotList = true;
        lastRoomsAt = Date.now();
        if (listTimer) { clearTimeout(listTimer); listTimer = null; }
        remoteList = Array.isArray(msg.rooms) ? msg.rooms : [];
        emit();
      });
      conn.on('close', function () { if (listTimer) clearTimeout(listTimer); onClientLost(); });
      conn.on('error', function () { if (listTimer) clearTimeout(listTimer); onClientLost(); });
    });
    peer.on('error', function () {
      if (settled || destroyed) return;
      settled = true;
      clearTimeout(openTimer);
      available = false;
      emit();
      scheduleRetry();
    });
  }

  function onClientLost() {
    if (destroyed) return;
    lastRoomsAt = 0;
    conn = null;
    remoteList = [];
    stopBeat();
    // 连接已断，就不能再对外声称"大厅可用"。
    // 否则 UI 会一直显示「暂无在线房间」，把"连不上公告板"误报成"没人建房" ——
    // 这正是玩家和房主互相怀疑对方没操作的根源。
    available = false;
    emit();
    scheduleRetry();
  }

  // ---------------- 选举与启动 ----------------

  function startAttempt() {
    if (destroyed) return;
    role = null;
    safeDestroy(peer);
    peer = null;
    conn = null;
    clients = {};

    var p;
    try { p = makePeer(LOBBY_ID); } catch (e) { available = false; emit(); scheduleRetry(); return; }
    peer = p;
    var settled = false;
    // 抢注公告板也可能「既不成功也不报错」（网络半通），超时即判失败并稍后重试
    var openTimer = setTimeout(function () {
      if (settled || destroyed) return;
      settled = true;
      safeDestroy(p); peer = null;
      available = false; role = null;
      emit();
      scheduleRetry();
    }, CONNECT_TIMEOUT_MS);

    p.on('open', function () {
      if (settled || destroyed) return;
      settled = true;
      clearTimeout(openTimer);
      becomeChair(p);
    });
    p.on('error', function (err) {
      if (settled || destroyed) return;
      settled = true;
      clearTimeout(openTimer);
      var et = err && err.type;
      safeDestroy(p);
      peer = null;
      if (et === 'unavailable-id') {
        // 公告板已有人占用 → 正常情况，作为客户端接入
        becomeClient();
      } else {
        // 信令不可用：大厅整体降级，首页回退到手输房间码（不阻塞开局）
        available = false;
        role = null;
        emit();
        scheduleRetry();
      }
    });
  }

  function ensureStarted() {
    if (destroyed || booted) return;
    booted = true;
    startAttempt();
  }

  function scheduleRetry() {
    if (destroyed || retryTimer) return;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      booted = false;
      ensureStarted();
    }, RETRY_MS);
  }

  // ---------------- 对外 API ----------------

  // 监听房间列表。回调签名 (rooms, meta)，meta = { role, available }。
  // 返回取消监听的函数。
  function watch(fn) {
    if (typeof fn !== 'function') return function () { };
    watchers.push(fn);
    try { fn(snapshot(), { role: role, available: available }); } catch (e) { }
    ensureStarted();
    return function () {
      var i = watchers.indexOf(fn);
      if (i >= 0) watchers.splice(i, 1);
    };
  }

  // 房主发布自己的房间。getInfo 每次心跳都会被调用，返回最新房间信息。
  // 返回取消发布的函数（关房时调用，立刻从大厅移除）。
  function publish(getInfo) {
    publisher = (typeof getInfo === 'function') ? getInfo : null;
    ensureStarted();
    if (role) startBeat();
    return function () {
      var info = currentInfo();
      if (info) {
        var ic = String(info.code).toUpperCase();
        if (role === 'chair') { delete rooms[ic]; emit(); }
        else if (conn && conn.open) {
          try { conn.send({ type: 'unregister', code: ic }); } catch (e) { }
        }
      }
      publisher = null;
      stopBeat();
    };
  }

  function destroy() {
    destroyed = true;
    stopBeat();
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    watchers = [];
    publisher = null;
    safeDestroy(peer);
    safeDestroy(conn);
    peer = null; conn = null; clients = {}; rooms = {}; remoteList = [];
  }

  global.PokerLobby = {
    watch: watch,
    publish: publish,
    // 立刻推一次自身房间信息（建房/改人数后调用，不必等 5s 心跳）
    refresh: function () { try { pushPublish(); } catch (e) { } },
    snapshot: snapshot,
    destroy: destroy,
    LOBBY_ID: LOBBY_ID,
    // 仅测试使用：注入假 Peer / 查看内部状态
    __internals: {
      setPeerFactory: function (fn) { peerFactory = fn; },
      state: function () {
        return {
          role: role, available: available, rooms: rooms, remoteList: remoteList, booted: booted,
          // 诊断用：明确"我占的是哪个 id / 我连的是哪个 id"。
          // 出问题时最常见的两种形态是多节点各自占了不同 chair、或连到了僵尸 chair，
          // 只有把 id 摊开才能区分，否则只能靠猜。
          peerId: (peer && peer.id) || null,
          connPeer: (conn && conn.peer) || null,
          // 公告板侧：当前有多少客户端连着我。若这里为 0 而对方自称已连上，
          // 说明连接虽在 peer 层存活，却已不在推送名单内（clients 表被重建过）。
          clientsCount: Object.keys(clients).length
        };
      },
      onChairData: onChairData,
      pushPublish: pushPublish,
      reset: function () {
        destroyed = false; booted = false; role = null; available = null;
        peer = null; conn = null; clients = {}; rooms = {}; remoteList = [];
        watchers = []; publisher = null; connSeq = 0;
        stopBeat();
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      },
      ttl: ROOM_TTL_MS,
      publishMs: PUBLISH_MS
    }
  };
})(window);
