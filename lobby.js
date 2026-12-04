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
  var ROOM_TTL_MS = 20000;   // 房间超过 20s 无心跳视为已关闭（房主每 5s 注册一次）
  var PUBLISH_MS = 5000;     // 房主注册心跳间隔
  var RETRY_MS = 4000;       // 大厅断连后的重试间隔
  // 信令连接超时。PeerJS 在某些网络下会「既不 open 也不报错」，
  // 若不等超时就会一直停在"探测中"，玩家只能干等 —— 必须主动判失败。
  var CONNECT_TIMEOUT_MS = 8000;

  var role = null;           // 'chair'（主持人，维护房间表）| 'client'（普通节点）| null（探测中）
  var available = null;      // null=探测中 / true=大厅可用 / false=信令不通，已降级
  var peer = null;
  var conn = null;           // client：到公告板的连接
  var clients = {};          // chair：所有接入的客户端连接
  var connSeq = 0;
  var rooms = {};            // chair 的本地权威表：code -> { code, name, count, stage, lastSeen }
  var remoteList = [];       // client 拿到的推送列表
  var watchers = [];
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

  function startBeat() {
    stopBeat();
    pushPublish();
    beatTimer = setInterval(pushPublish, PUBLISH_MS);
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
      conn.on('open', function () {
        available = true;
        try { conn.send({ type: 'list' }); } catch (e) { }
        pushPublish();     // 本页若是房主，连上就立刻补注册
        startBeat();
      });
      conn.on('data', function (msg) {
        if (!msg || msg.type !== 'rooms') return;
        remoteList = Array.isArray(msg.rooms) ? msg.rooms : [];
        emit();
      });
      conn.on('close', onClientLost);
      conn.on('error', onClientLost);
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
    conn = null;
    remoteList = [];
    stopBeat();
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
    snapshot: snapshot,
    destroy: destroy,
    LOBBY_ID: LOBBY_ID,
    // 仅测试使用：注入假 Peer / 查看内部状态
    __internals: {
      setPeerFactory: function (fn) { peerFactory = fn; },
      state: function () {
        return { role: role, available: available, rooms: rooms, remoteList: remoteList, booted: booted };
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
