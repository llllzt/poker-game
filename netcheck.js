/*
 * netcheck.js —— 网络通路自检
 *
 * 【为什么需要它】
 * 「加不进去」在页面上只表现为"一直转圈"，而真实原因是分层的：
 *   ① 浏览器不支持 / 禁用了 WebRTC        → 这台设备根本不可能打牌
 *   ② PeerJS 信令连不上                    → 连房间码都注册不上，双方互相找不到
 *   ③ ICE 收集不到候选                     → 能找到对方，但媒体通道建立不起来
 *   ④ 只拿到 host 候选、且是 mDNS 混淆名    → 同 WiFi 也可能连不上（取决于路由器多播）
 * 这四层的处理方式完全不同，靠猜没有意义。这个自检把结论直接摊开给用户看。
 *
 * 【设计原则】
 * 不依赖业务状态、不改动牌局：只做独立的通路探测，每次都新建临时连接并在结束时销毁。
 */
(function (global) {
  'use strict';

  function signalingCheck(timeoutMs) {
    return new Promise(function (resolve) {
      var done = false, peer = null, t0 = Date.now();
      function finish(ok, note) {
        if (done) return;
        done = true;
        try { if (peer && !peer.destroyed) peer.destroy(); } catch (e) { }
        resolve({ ok: ok, note: note, ms: Date.now() - t0 });
      }
      try {
        var mk = global.PokerNet && global.PokerNet.__internals && global.PokerNet.__internals.newPeer;
        if (typeof mk === 'function') peer = mk();
        else if (typeof global.Peer === 'function') peer = new global.Peer({ debug: 0 });
        else { finish(false, 'PeerJS 未加载'); return; }
      } catch (e) {
        finish(false, '无法创建连接对象：' + (e && e.message));
        return;
      }
      peer.on('open', function () { finish(true, '信令已连通'); });
      peer.on('error', function (e) {
        var t = (e && e.type) || 'unknown';
        finish(false, t === 'browser-incompatible' ? '浏览器不支持 WebRTC' : ('信令错误：' + t));
      });
      setTimeout(function () {
        finish(false, '信令 ' + Math.round(timeoutMs / 1000) + 's 内无响应（网络拦截了 wss）');
      }, timeoutMs);
    });
  }

  function iceCheck(timeoutMs) {
    return new Promise(function (resolve) {
      var RTC = global.RTCPeerConnection || global.webkitRTCPeerConnection;
      if (!RTC) {
        resolve({ ok: false, note: '浏览器不支持 WebRTC，无法建立牌局连接', cands: {}, mdns: 0 });
        return;
      }
      var cands = { host: 0, srflx: 0, relay: 0, other: 0 };
      var mdns = 0, pc = null, done = false, t0 = Date.now();

      function finish(ok, note) {
        if (done) return;
        done = true;
        try { if (pc) pc.close(); } catch (e) { }
        resolve({ ok: ok, note: note, cands: cands, mdns: mdns, ms: Date.now() - t0 });
      }

      try {
        var cfg = { iceServers: [] };
        var mkCfg = global.PokerNet && global.PokerNet.__internals && global.PokerNet.__internals.iceOpts;
        if (typeof mkCfg === 'function') {
          var c = mkCfg();
          if (c && c.iceServers) cfg = c;
        }
        pc = new RTC(cfg);
        pc.createDataChannel('probe');   // 必须有数据通道才会主动收集候选
        pc.onicecandidate = function (e) {
          var cand = e.candidate;
          if (!cand) return;
          var s = cand.candidate || '';
          var t = cand.type;
          if (!t) {
            t = s.indexOf('srflx') >= 0 ? 'srflx'
              : (s.indexOf('relay') >= 0 ? 'relay' : (s.indexOf('host') >= 0 ? 'host' : 'other'));
          }
          cands[t] = (cands[t] || 0) + 1;
          // Chrome / Safari 默认用 mDNS 名称替代真实局域网 IP（如 a1b2.local），
          // 对端能否解析取决于路由器是否允许多播 —— 这是"同一 WiFi 也连不上"的常见原因。
          if (t === 'host' && /\.local(\s|$|:)/i.test(s)) mdns++;
        };
        pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).catch(function (e) {
          finish(false, 'ICE 初始化失败：' + (e && e.message));
        });
      } catch (e) {
        finish(false, 'ICE 初始化异常：' + (e && e.message));
        return;
      }

      setTimeout(function () {
        var total = cands.host + cands.srflx + cands.relay + cands.other;
        if (!total) { finish(false, '未收集到任何网络候选（WebRTC 被网络策略拦截）'); return; }
        if (cands.srflx + cands.relay > 0) {
          finish(true, '局域网 ' + cands.host + ' 个 / 公网 ' + cands.srflx + ' 个 / 中继 ' + cands.relay + ' 个');
        } else if (mdns > 0) {
          finish(false, '只拿到 ' + mdns + ' 个 mDNS 局域网候选（无公网地址）。这类地址在部分路由器下无法互访');
        } else {
          finish(true, '只有局域网候选 ' + cands.host + ' 个（未拿到公网地址，跨网段会连不上）');
        }
      }, timeoutMs);
    });
  }

  function run() {
    return signalingCheck(8000).then(function (sig) {
      return iceCheck(5000).then(function (ice) {
        return { sig: sig, ice: ice };
      });
    });
  }

  global.PokerNetCheck = { run: run, signalingCheck: signalingCheck, iceCheck: iceCheck };
})(window);
