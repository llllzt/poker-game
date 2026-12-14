# 高 Star 德州扑克项目对比报告

> 对比目的:验证两个决策是否有行业参照——
> ① 行动倒计时默认 30s 是否合理;
> ② "多盘重复玩家"修复方案(同名+活跃时间窗合并)是否与主流架构一致。
> 数据来源:2026-08-24 实际抓取各仓库源码/README 核实,非凭记忆。

---

## 一、行动倒计时:各项目取值一览

| 项目 | Star | 技术栈 | 行动倒计时 | 超时行为 | 证据 |
|---|---|---|---|---|---|
| **wzdwc/TexasPokerGame** | 97★ | TypeScript + Egg + MySQL + socket.io | **默认 30s**(`ACTION_TIME = 30 * 1000`),可延迟 3 次 × 60s | 超时自动弃牌(fold),回调通知外部 | `server/src/app/core/PokerGame.ts` `startActionRound()` |
| **zihanlei/hokus-pokers** | —(新人项目) | Node + Socket.IO | **20s**,服务端强制 | 超时自动弃牌 + 可视倒计时 | dev.to 系列文章 + README |
| **rtihomir/mcp_poker** | — | Node + TS | 默认 **120s**(`HAND_DURATION`,可配 0=关闭) | 超时自动弃牌 | README 环境变量说明 |
| **Khel-fun/poker-solana** | — | React + Express + Socket.io | **15–120s 可配置** | 行动面板 + 倒计时 | README Game Configuration |
| **bramkoot/reactive-poker** | 1★ | Scala + Akka | 10s | 超时轮空 | README |
| **golden-mane-labs/Web3-Poker-Game** | — | React + Node + Socket.io + ethers | 有倒计时(未注明秒数) | 超时自动弃牌 | README Features |
| **本项目(改后)** | — | 原生 JS + PeerJS(P2P) | **30s** | 超时自动 check/call/fold + 标记挂机 | engine.js `turnTime` |

**结论**:30s 是主流区间(10–30s 为快节奏休闲局,120s 为慢节奏/机器人局)。
wzdwc/TexasPokerGame(本领域知名度最高的中文开源多人德州)默认就是 **30s**,
你的改动与它完全一致;且你保留了 `opts.turnTime` 覆盖能力,想调 20/45/60 都只需一行。

---

## 二、玩家身份与去重:主流做法 vs 本项目

| 项目 | 玩家唯一标识 | 断线重连 | 能否出现"同名重复玩家" | 架构本质 |
|---|---|---|---|---|
| **wzdwc/TexasPokerGame** | **DB 主键 `userId`**(账号) + `socketId`(当前连接),socket 中间件做鉴权 | socketId 变化、userId 不变 | **不可能**:身份绑定账号,同名只是昵称 | 服务端权威 + MySQL + Redis |
| **vampserv/node-poker-stack** | 注册账号 + 文件存储持久化 | 支持(账号登录) | **不可能**:身份绑定账号 | Pomelo 服务端 + 文件存储 |
| **golden-mane-labs/Web3-Poker-Game** | **钱包地址**(MetaMask 签名登录) | 钱包即身份 | **不可能**:密码学身份 | Web3 签名鉴权 |
| **claudijo/poker-ts / ca110us/poker-ts** | `seatIndex`(纯引擎,不入网络层) | 引擎不负责 | 由上层网络层保证 | 纯牌桌状态机 |
| **本项目(P2P 无 DB)** | **昵称 name(无账号体系)** | 无持久身份 | **修复前会**:同名新连接直接 addPlayer 累积 | 房主权威 + PeerJS |
| **本项目(修复后)** | 昵称 + 活跃时间窗合并(`shouldReuseSameNamePlayer`) | 断连/挂机/60s 无操作 → 新连接接管原座位 | 修复后同一房间不再累积 | 房主权威 + 客户端兜底 |

**结论**:高 star 项目全部是 **"服务端/区块链账号 = 身份"** 的架构,从根上杜绝重复,
因为它们都有持久化身份层。你的项目是**无后端、无 DB、PeerJS 直连**的轻量部署,
没有账号体系可用,所以只能走"昵称 + 活跃时间窗"的客户端兜底判定——
**这是当前架构约束下的最优解**,不是方案缺陷。若未来要彻底根治,
方向是把身份层补起来(房主签发 session id + 本地存储,断线重连用 session 恢复),
而不是照抄服务端项目的账号体系。

---

## 三、对我们两个决策的最终裁决

1. **行动倒计时 30s**:有高 star 直接参照(wzdwc 默认 30s),✅ 放心用。
2. **同名合并修复**:架构定位正确(客户端兜底),且本次把倒计时压到 30s 后,
   超时玩家会更快被标记 sitOut → 更快满足合并条件,**间接强化了去重修复**。
   唯一已知未覆盖:server.js 的 LAN 服务器模式 join 分支尚未同步同一合并规则(一行调用可补)。

---

## 四、本次变更清单(60s → 30s)

| 文件 | 改动 |
|---|---|
| `engine.js` L128 | `this.turnTime = opts.turnTime \|\| 60` → `\|\| 30` |
| `engine.js` L597 | `turnTime: snap.turnTime \|\| 60` → `\|\| 30`(快照恢复) |
| `app.js` L474 | `turnClock.total = state.turnTimeTotal \|\| 60` → `\|\| 30`(客户端兜底) |

验证:engine 39/39 + dedup 25/25 = 64 项全过;运行时确认默认 30、快照恢复 30、自定义 45 可覆盖。
