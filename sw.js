/*
 * Service Worker：离线兜底 + 添加到主屏幕 + 把 peerjs 一并缓存（消除 CDN 运行时依赖）。
 *
 * 【策略：所有同源请求一律「网络优先」，离线才回退缓存】
 *
 * 早期版本对 JS/CSS 用的是「缓存优先 + 后台更新」，为的是秒开。但那个策略有个致命副作用：
 * HTML 走网络（拿到新版），JS/CSS 走缓存（还是旧版），于是出现「新页面 + 旧脚本」的版本错配。
 * 对单页小工具也许无感，但这是个多人实时协作的牌局应用：
 * 房主与玩家的脚本版本不一致会直接导致协议字段对不上、**加不进房间**，
 * 而且用户看到的现象只是"连不上"，极难定位。
 *
 * 所以这里宁可牺牲一点首屏（GitHub Pages 本身有 CDN，代价很小），
 * 也要保证「每次打开拿到的都是同一版本」。
 *
 * 另注意：index.html 里注册本文件时带了 ?v= 版本参数。
 * 因为 GitHub Pages 给 sw.js 的 HTTP 缓存约 10 分钟，不带参数会导致
 * 「明明发了新版，浏览器还在跑旧 Service Worker」。
 */
var CACHE = 'texas-v2.8.6';
var ASSETS = [
  './',
  './index.html',
  './style.css',
  './engine.js',
  './net.js',
  './lobby.js',
  './netcheck.js',
  './app.js',
  './vendor/peerjs.min.js',
  './icon.svg',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './manifest.webmanifest'
];

self.addEventListener('install', function (e) {
  e.waitUntil(
    // 逐个缓存而不是 addAll：单个资源 404 不应该让整个安装失败。
    //（addAll 是全有全无，一处失败就装不上，旧 SW 会一直服务旧缓存且无法自愈。）
    Promise.all(ASSETS.map(function (u) {
      return caches.open(CACHE).then(function (c) {
        return fetch(u, { cache: 'reload' }).then(function (r) {
          if (r && r.ok) return c.put(u, r);
        }).catch(function () { });
      });
    })).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        return k === CACHE ? null : caches.delete(k);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function putInCache(req, res) {
  if (!res || res.status !== 200 || res.type === 'opaque') return res;
  var copy = res.clone();
  caches.open(CACHE).then(function (c) { c.put(req, copy); }).catch(function () { });
  return res;
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;

  var url;
  try { url = new URL(req.url); } catch (err) { return; }
  // 只接管本站资源；信令服务器等第三方请求直接放行
  if (url.origin !== self.location.origin) return;
  // 接口请求不缓存：局域网服务器模式下要拿实时房间列表
  if (url.pathname.indexOf('/api/') === 0) return;

  e.respondWith(
    fetch(req)
      .then(function (res) { return putInCache(req, res); })
      .catch(function () {
        // 离线：回退缓存；导航请求再退到 index.html，保证单页应用能起来
        return caches.match(req).then(function (hit) {
          if (hit) return hit;
          if (req.mode === 'navigate') return caches.match('./index.html');
          return Response.error();
        });
      })
  );
});
