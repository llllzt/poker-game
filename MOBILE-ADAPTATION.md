# 移动端与线下同 WiFi 适配（v2.6.0）

> 场景前提：**线下、同一 WiFi、手机为主要终端**（iPhone Safari + vivo 等 Chromium 内核浏览器，含折叠屏）。
> 本文记录这一版为适配该场景所做的改动，以及每项改动解决的真实问题。
> 验证：`node test/engine.test.js && node test/dedup.test.js && node test/stability.test.js && node test/ux.test.js && node test/smoke.test.js && node test/device.test.js`
> → **219 项断言全部通过**（6 套件 × 6 轮无偶发失败）。
> 另用 Chromium 内核在 4 种视口（492×932 / 492×667 / 690×860 / 798×390）做了实测截图与几何测量。

## 一、先说结论：这一版修掉了 5 个真机才会暴露的缺陷

| # | 缺陷 | 实际表现 | 根因 |
|---|------|---------|------|
| 1 | iOS 安全区完全失效 | iPhone 上底部操作按钮被 Home 指示条压住、右上聊天面板被刘海遮挡 | `viewport` 缺 `viewport-fit=cover`，导致 `env(safe-area-inset-*)` 恒为 0 |
| 2 | 牌桌高度塌陷 / 被压成一条 | vivo 等旧内核上牌桌高度异常；横屏手机牌桌只剩 190px | `100dvh` 需 Chromium 108+；且 `calc(100dvh - 36px - 108px)` 里 108px 是硬编码假设 |
| 3 | 房主看不到自己的操作按钮 | 房主在牌局进行中，底部「下一手/重置筹码」把「弃牌/跟注」完全盖住 | 房主条与操作条都是 `fixed bottom:0`，同时显示 |
| 4 | 横屏牌桌被压成一条线 | 横屏下牌桌仅剩 60-70px 高，座位全叠在一起 | `host-bar` 在横屏是 `relative`（占 flex 空间），又被 `padding-bottom` 二次扣减 |
| 5 | iPhone 静音时完全收不到「轮到你」提醒 | 手机放桌上错过 30 秒被超时托管 | iOS Safari 不实现 `navigator.vibrate`，只有提示音，且常被系统静音 |

## 二、移动端适配

### 安全区与视口
- `viewport` 补 `viewport-fit=cover`，并在 `#game` 上加 `padding-top: env(safe-area-inset-top)`。
- 新增 `app.js` 的视口测量模块，实时写入 CSS 变量，CSS 只引用变量：
  | 变量 | 来源 | 用途 |
  |------|------|------|
  | `--app-h` | `window.innerHeight` | 整屏高度（iOS 地址栏收缩、折叠屏开合都会更新；软键盘弹出时不变，避免抖动） |
  | `--vv-h` | `visualViewport.height` | 弹窗/浮层避让软键盘 |
  | `--bottom-inset` | 实测底部浮层高度 | 牌桌底部让位，替代硬编码 108px |
  | `--topbar-h` | 实测顶栏高度 | 备用 |
- 用 `var(--app-h, 100vh)` 兜底，兼容不支持 `dvh` 的旧内核。
- 监听 `resize` / `orientationchange` / `visualViewport.resize` / `visualViewport.scroll` / `pageshow`，
  防抖 120ms 后重算；iOS 旋转后再补两次校正（350ms / 900ms）。重排期间给 `body` 加 `layout-shift` 关掉座位过渡动画，避免座位卡「横穿屏幕」。

### 布局改为 flex 纵向分配
移动端（`max-width: 1024px`）下 `#game.active` 改为 `flex-direction: column` + 固定高度，
牌桌 `flex: 1` 自动吃掉剩余空间。这样顶栏、观战条、牌桌、操作条的高度关系由浏览器算，不再靠 `calc` 猜。
底部让位只统计**脱离文档流（fixed）**的条，避免与文档流内的条重复扣减。

### 折叠屏 / 平板档位（600–1024px）
此前 730px 宽的折叠屏展开态会直接落进手机规则，座位卡 `max-width: 38vw` 变成 277px，牌桌被撑变形。
新增专属档位：牌桌限宽 720px、座位卡上限 150px、字号取中间值、操作按钮 46px。

### 横屏手机（`max-height: 520px`）
- 底部操作条压成单行（信息区改横向排列、隐藏快捷注码档位，用滑块替代），高度从 161px 降到 70px。
- 座位卡缩到 118px / `scale(.82)`，底池上移并隐藏筹码图案，装饰字 `TEXAS HOLD'EM` 隐藏（都与座位卡重叠）。

### 椭圆半径自适应（`layout()`）
原实现固定 `42% / 40%`，而牌桌是 `overflow: hidden` 的圆角椭圆、座位卡以自身中心对齐，
所以最外侧座位会有近一半被圆角裁掉（竖屏与横屏矮屏尤其明显）。
改为按牌桌实测尺寸反推安全半径：`rx = 0.5 - 座位半宽/桌宽 - 0.02`（clamp 0.24–0.42），纵向同理。

### 触控
- `body { touch-action: manipulation }`：iOS 10+ 会忽略 `user-scalable=no`，双击/双指仍能缩放，
  真正生效的是 `touch-action`。
- 可点元素补 `touch-action: manipulation` + `user-select: none`；输入框保留可选中。
- 顶栏按钮触控目标从约 24px 提到 34px；主要操作按钮 ≥44px。
- 输入框字号统一 ≥16px（iOS 上 <16px 聚焦会自动放大页面）。
- `format-detection: telephone=no`：房间码是 6 位数字，iOS 会把它识别成电话号码变成可点链接。

### 竖屏提示
原实现是全屏遮罩 + 媒体查询强制 `display: flex`，但元素始终带 `.hidden`（`!important`），
**实际从未显示过**，是死代码。改为顶部轻提示条：仅「竖屏 + 窄屏 + 首次进桌」出现一次，
9 秒自动消失，点击后记住偏好（`th_rotate_pref`），不再打扰。

## 三、「轮到你」提醒（iPhone 无震动兜底）
- 新增 `body.my-turn` → 全屏金色边框脉冲（`prefers-reduced-motion` 下改为静态）。
- 摊牌分支不经过 `updateActionBar`，已显式清除该类，否则脉冲会一直闪。
- 回到等待室同样清除。
- 音频解锁从单一手势扩展为 `click/touchend/pointerdown/keydown` 多事件并 `resume()`，
  避免部分浏览器不派发 `touchstart` 导致始终无声。

## 四、同 WiFi 连接优化（net.js）
- PeerJS 默认 ICE 服务器是 **Google STUN**（`stun.l.google.com`），国内不可达时 ICE 收集会一直等到超时，
  即使同一 WiFi 的 host candidate 早已可用，玩家也会觉得「进房间等了半天」。
- 默认改为国内可达 STUN（小米 / B 站），并开启 `iceCandidatePoolSize`。
- `?lan=1` → 清空 `iceServers`，只走本地候选：同一 WiFi 下基本瞬时连上
  （代价：一端 WiFi / 一端 4G 的混合场景连不通，因此不作为默认）。

## 五、PWA 图标
iOS 不接受 SVG 作为 `apple-touch-icon`，只有 SVG 时会退回「页面截图」当主屏图标。
新增 `tools/make-icons.js`（零依赖，Node 内置 zlib 手写 PNG 编码）生成
`icon-180.png` / `icon-192.png` / `icon-512.png`，manifest 补 PNG 与 `maskable`，
`orientation` 由 `landscape` 改为 `any`（不再强制横屏）。

## 六、文件改动

| 文件 | 改动 |
|------|------|
| `index.html` | `viewport-fit=cover`、`format-detection`、PNG 主屏图标、竖屏提示改轻提示条、版本号 v2.6.0 |
| `style.css` | 新增 v2.6.0 适配层：安全区、触控、`my-turn` 脉冲、flex 布局、折叠屏档位、横屏矮屏、超窄屏、顶栏压缩；修掉房主条横屏 `relative` 与 `--bottom-inset` 冲突 |
| `app.js` | 视口测量与动态布局、`--bottom-inset` 只统计 fixed 条、房主条与操作条互斥、`my-turn` 脉冲、椭圆半径自适应、竖屏提示一次性、音频解锁增强 |
| `net.js` | ICE 默认改国内 STUN、`?lan=1` 纯本地候选、内部构造器外露便于测试 |
| `manifest.webmanifest` | PNG 图标（含 maskable）、`orientation: any`、`lang` |
| `sw.js` | 缓存版本 v2.6.0、缓存清单补 3 个 PNG |
| `tools/make-icons.js` | 新增（图标生成脚本，可复现） |
| `icon-180.png` / `icon-192.png` / `icon-512.png` | 新增（iOS 主屏 + manifest） |
| `test/smoke.test.js` | 补 DOM 桩（`documentElement` / `getBoundingClientRect` / `visualViewport`），新增 6 项移动端断言 |
| `test/device.test.js` | 新增 13 项断言（ICE 配置、`lan` 开关、查询参数解析） |

## 七、已知限制
- 横屏手机（视口高 390）时牌桌只能占约 270px 高，6 人局可读，9-10 人局座位会偏挤——这是物理限制，建议人多的局用竖屏或折叠屏展开。
- `?lan=1` 模式下若部分玩家用蜂窝网络而非同一 WiFi，会连不上（设计如此）。
- 聊天记录与战绩仍存本机，换设备/清缓存会重置。

---

# v2.7.0 房主切后台的处理

## 一、先说清架构限制（这是无法靠代码消除的）

P2P 模式下**房主那台手机就是服务端**。iOS Safari 与多数安卓浏览器在页面切到后台/锁屏后会**冻结页面 JS**，
期间 `setInterval`、WebRTC 回调、广播全部停摆。也就是说：

> 房主切后台的那段时间，牌局必然停在原地。这一点无法用前端代码绕过
> （Dedicated Worker 在页面冻结时同样被暂停；没有独立服务器就没有独立时钟）。

因此本版的策略不是「消除空窗期」，而是**把空窗期的代价压到最小**，分四层处理。

## 二、四层处理

### 第 1 层：让全桌知道原因（而不是以为断网）
- 房主监听 `visibilitychange`：进入后台时置 `room.hostAway = true` 并**在冻结前尽力广播**一次。
- 客户端收到 `hostAway` 后，顶栏状态变为橙色「房主暂时离开，牌局稍候…」。
- 兜底信号：房主每 5s 发心跳，客户端记录最后一次收到心跳的时间，
  连续约 16s 无心跳（3 次缺失）同样判定为房主离开 —— 比「多久没收到 state」更准，
  因为房主在等别人出牌时本来就不广播 state。

### 第 2 层：冻结牌局时钟（最关键）
行动时限按 `turnStartedAt` 计算。若不处理，房主切出去 1 分钟期间没人能收到广播、也没人能操作，
这 1 分钟会白白吃掉所有人的行动时限，**房主一回来追补就会把全桌一次性自动托管**。

新增 `Room.compensateAway(ms)`：把离开时长从 `turnStartedAt` 里扣回去。
补偿后当前行动者的剩余时间与离开前**完全一致**，不会被误托管。

这里**刻意不补偿 `showdownAt`**：摊牌结果在上一次广播里已送达，玩家是在"已看到结果"的状态下
等待下一手。若把摊牌时刻也顺延，补偿量恰好等于离开时长、差值恒为 0，
「摊牌后 8 秒自动下一手」就再也不会触发（等于把自动推进关掉）。

### 第 3 层：回到前台立即追补
冻结期间定时器不跑，因此回到前台时按固定顺序恢复（`Room.resumeFromAway(awayAt)`）：
1. `compensateAway` 冻结时钟；
2. 若已过摊牌自动下一手的期限，立即进入下一手；
3. **连续**执行超时托管直到追上当前时间（上限 24 次防死循环）——
   若只处理当前这一个，第 2 个人还要再等满 30 秒，全桌会像死掉一样；
4. 最后广播一次，全桌一次性追平。

整个恢复流程放在引擎层（而非网络层），因为它是「切后台不误伤全桌」这个承诺的核心，
必须能被测试直接证明。返回 `{ compensated, autoNextStarted, autoActed }` 便于调用方
决定是否广播，也便于断言。

### 第 4 层：玩家侧反馈
玩家点了操作但 2.5s 内没收到房主回执时，状态栏显示「已提交，等待房主响应…」，
避免玩家以为没点中而反复点击（`net.sendAction` 被包了一层，收到 state 即清除该标记）。

## 三、顺带修掉的一个真实缺陷

`autoActForCurrent` 里「挂机自动弃牌」分支会把 `timeoutCount` 清零 —— 因为 `doAction` 内部
把该字段当作「玩家主动行动 = 恢复活跃」来重置，但自动弃牌不是主动行动。
后果：「连续超时 2 次才长期挂机」的宽容策略**永远累计不到 2**，AFK 玩家每手都能自动回桌、
白占一个行动时限。现已在自动弃牌后保留累计次数。

## 四、代码复用（减少两处实现漂移）

托管规则从 `net.js` / `server.js` 各自的实现统一收敛到引擎层 `Room.autoActForCurrent(now)`：
- P2P 房主的每秒定时器与「回到前台追补」共用同一份规则；
- 局域网服务器模式（`server.js`）直接复用，不再维护第二份；
- `now` 参数便于测试构造「已冻结很久」的时间点。

## 五、如果房主真的消失了很久

超过约 15s 连接断开后，其他客户端会按原有机制以固定 id 接管房间；
原房主回来时会自动降级为普通玩家（`hostId` 仍指向原房主，因此「下一手 / 重置筹码」等
房主权限仍在，操作经当前权威节点转发执行）。牌局数据由接管者用本地快照恢复，不会丢。

## 六、根本解法（如果店里有电脑）

`node server.js` 局域网模式下，房主是那台电脑，**手机上所有人切后台都不影响牌局**
（唯一影响是被托管的玩家自己超时）。这是唯一能彻底解决该问题的方案。

## 七、验证
- 新增 ux 断言 24 项，关键几条：
  - 房主离开标记不影响任何牌局规则，快照恢复后视为已回前台
  - 冻结 95s 后**可连续追补多人**（而非只处理一人），且追平后能停止
  - **对照实验**：同样 60 秒空白，冻结时钟时 `autoActed = 0`（无人被误托管）；
    不冻结时钟时 `autoActed ≥ 1`（玩家被判超时）——把「切后台不误伤全桌」变成可证伪的断言
  - 摊牌时刻不被顺延（否则自动下一手永不触发）
  - 离开前已有的超时积压会被处理；摊牌后离开较久回来立即进入下一手
  - 自动弃牌不再清零超时计数（修复"连续 2 次才长期挂机"永不生效）
- smoke 补「渲染房主离开状态无异常」
- 全量 **250 项断言 × 5 轮**通过
