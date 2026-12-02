/*
 * Service Worker：缓存应用外壳，实现「添加到主屏幕 + 离线可用」。
 * 关键作用：把 peerjs 一并缓存，消除对 unpkg CDN 的运行时依赖。
 *
 * 缓存策略：
 *  - HTML（导航请求）：网络优先 → 保证发新版后立即生效，离线才回退缓存。
 *  - 其余静态资源：缓存优先 + 后台静默更新 → 秒开，且版本号变更时随 CACHE 一起替换。
 * 升级版本时只需改 CACHE 常量（activate 会清掉旧缓存）。
 */
var CACHE = 'texas-v2.6.0';
var ASSETS = [
  './',
  './index.html',
  './style.css',
  './engine.js',
  './net.js',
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
    caches.open(CACHE)
      .then(function (c) { return c.addAll(ASSETS); })
      .then(function () { return self.skipWaiting(); })
      .catch(function () { return self.skipWaiting(); })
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
  // 只接管本站静态资源；信令服务器等第三方请求直接放行
  if (url.origin !== self.location.origin) return;

  var isHTML = req.mode === 'navigate'
    || /\.html?$/.test(url.pathname)
    || url.pathname.slice(-1) === '/';

  // HTML：网络优先（新版立即生效），离线回退缓存
  if (isHTML) {
    e.respondWith(
      fetch(req).then(function (res) { return putInCache(req, res); })
        .catch(function () {
          return caches.match(req).then(function (hit) {
            return hit || caches.match('./index.html');
          });
        })
    );
    return;
  }

  // 静态资源：缓存优先 + 后台更新
  e.respondWith(
    caches.match(req).then(function (hit) {
      var fetching = fetch(req)
        .then(function (res) { return putInCache(req, res); })
        .catch(function () { return hit; });
      return hit || fetching;
    })
  );
});
