/*
 * 生成 PWA / 主屏图标 PNG（无第三方依赖，只用 Node 内置 zlib）。
 *
 * 为什么需要：iOS Safari 不接受 SVG 作为 apple-touch-icon，只有 SVG 时会退回
 * "页面截图"当图标，添加到主屏后很难看。Android 的 manifest 也建议提供 192/512 PNG。
 *
 * 用法：node tools/make-icons.js
 * 产物：icon-180.png（iOS 主屏）、icon-192.png、icon-512.png（manifest）
 */
'use strict';
var fs = require('fs');
var path = require('path');
var zlib = require('zlib');

// ---------------- PNG 编码（RGBA8，无调色板） ----------------
var CRC_TABLE = (function () {
  var t = new Int32Array(256);
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  var c = 0xFFFFFFFF;
  for (var i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function chunk(type, data) {
  var len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  var body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  var crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePNG(W, H, rgba) {
  var stride = W * 4;
  var raw = Buffer.alloc((stride + 1) * H);
  for (var y = 0; y < H; y++) {
    raw[y * (stride + 1)] = 0;                                  // filter type 0 = None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  var ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;    // bit depth
  ihdr[9] = 6;    // color type: truecolor + alpha
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

// ---------------- 图形判定（归一化坐标 0..1） ----------------
function inRoundRect(x, y, cx, cy, w, h, r, ang) {
  var dx = x - cx, dy = y - cy;
  var ca = Math.cos(-ang), sa = Math.sin(-ang);
  var lx = dx * ca - dy * sa, ly = dx * sa + dy * ca;
  var hw = w / 2, hh = h / 2;
  var ax = Math.abs(lx), ay = Math.abs(ly);
  if (ax > hw || ay > hh) return false;
  var qx = ax - (hw - r), qy = ay - (hh - r);
  if (qx <= 0 || qy <= 0) return true;          // 直线段区域
  return qx * qx + qy * qy <= r * r;            // 圆角
}

function inDiamond(x, y, cx, cy, w, h) {
  return Math.abs(x - cx) / (w / 2) + Math.abs(y - cy) / (h / 2) <= 1;
}

// ---------------- 绘制 ----------------
var BG_IN = [0x17, 0x5C, 0x3C];       // 牌桌绒面亮部
var BG_OUT = [0x04, 0x1F, 0x14];      // 边缘暗部
var CARD_BACK = [0xD5, 0xCE, 0xBC];   // 后一张牌（略暗，制造层次）
var CARD_FRONT = [0xF7, 0xF3, 0xE9];  // 前一张牌
var PIP = [0xD4, 0x27, 0x1F];         // 方块花色（红）

function render(size) {
  var W = size, H = size;
  var out = Buffer.alloc(W * H * 4);
  var SS = 3;                          // 3x3 超采样，边缘抗锯齿

  for (var y = 0; y < H; y++) {
    for (var x = 0; x < W; x++) {
      var r = 0, g = 0, b = 0;
      for (var sy = 0; sy < SS; sy++) {
        for (var sx = 0; sx < SS; sx++) {
          var nx = (x + (sx + 0.5) / SS) / W;
          var ny = (y + (sy + 0.5) / SS) / H;

          // 背景：径向渐变
          var dx = nx - 0.5, dy = ny - 0.42;
          var d = Math.min(1, Math.sqrt(dx * dx + dy * dy) / 0.78);
          var cr = BG_IN[0] + (BG_OUT[0] - BG_IN[0]) * d;
          var cg = BG_IN[1] + (BG_OUT[1] - BG_IN[1]) * d;
          var cb = BG_IN[2] + (BG_OUT[2] - BG_IN[2]) * d;

          // 后一张牌（左倾）
          if (inRoundRect(nx, ny, 0.452, 0.528, 0.395, 0.570, 0.055, -0.24)) {
            cr = CARD_BACK[0]; cg = CARD_BACK[1]; cb = CARD_BACK[2];
          }
          // 前一张牌（右倾，压在后面那张上）
          if (inRoundRect(nx, ny, 0.552, 0.472, 0.395, 0.570, 0.055, 0.14)) {
            cr = CARD_FRONT[0]; cg = CARD_FRONT[1]; cb = CARD_FRONT[2];
          }
          // 前牌中心的方块花色
          if (inDiamond(nx, ny, 0.552, 0.472, 0.150, 0.230)) {
            cr = PIP[0]; cg = PIP[1]; cb = PIP[2];
          }

          r += cr; g += cg; b += cb;
        }
      }
      var n = SS * SS;
      var i = (y * W + x) * 4;
      out[i] = Math.round(r / n);
      out[i + 1] = Math.round(g / n);
      out[i + 2] = Math.round(b / n);
      out[i + 3] = 255;                 // 不透明：iOS 主屏图标不要透明通道
    }
  }
  return encodePNG(W, H, out);
}

var dir = path.join(__dirname, '..');
[180, 192, 512].forEach(function (size) {
  var file = path.join(dir, 'icon-' + size + '.png');
  fs.writeFileSync(file, render(size));
  console.log('生成 ' + path.basename(file) + '  ' + fs.statSync(file).size + ' bytes');
});
