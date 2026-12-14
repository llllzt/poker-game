# 德州扑克 · 多盘重复玩家 Bug 修复总结

**仓库**：github.com/llllzt/poker-game  
**Bug**：多盘游戏后，玩家列表里出现重名玩家（截图可见"老六"同时占 SB 座位和 Dealer 座位）  
**修复分支**：`fix/dedup-same-name-multi-hand`  
**验证**：engine.test.js 39/39 + dedup.test.js 25/25 ✅  

---

## 根因

`net.js` 中 P2P 房主的 `handle('join')` 合并条件只覆盖 2 种"原玩家不再活跃"场景：

```js
if (room.stage === 'waiting' || !conns[pp.id]) { dup = pp; break; }
```

| 场景 | 原代码 | 改进后 |
|---|---|---|
| `stage === 'waiting'` 等待阶段 | ✅ 合并 | ✅ 合并 |
| 原 `conns[pp.id]` 已 close（连接正常断开） | ✅ 合并 | ✅ 合并 |
| 原玩家已点"挂机"（`pp.sitOut === true`） | ❌ 不合并 | ✅ 合并 |
| 原玩家 60s 无任何操作（WebRTC 僵尸连接） | ❌ 不合并 | ✅ 合并 |
| 恰恰轮到该玩家（turnSeat === pp.seat） | ❌（默认走 else 分支） | ✅ 严格不合并（防误抢） |

**遗漏的真正场景**：玩家手机切后台/网络抖动/标签页 sleep — WebRTC 的 `data connection` 没发 `close`，但连接已死。此时同名的"第二台设备/新标签"加入 → 走到 `else` 分支直接 `addPlayer` 创建新条目。**多盘游戏后这类条目反复累积，5 个座位出现 6 个对象，重名但不同 id / 不同筹码**。

---

## 修复方案

### 1. `engine.js`：玩家对象加 `lastActionAt` 字段
- `addPlayer()` 新建玩家时 `lastActionAt: 0`
- `doAction()` 4 个分支（fold/check/call/raise）成功 → `p.lastActionAt = Date.now()`
- `serialize()` / `serializeFull()` / `fromSnapshot()` 全部带上 `lastActionAt`，确保快照往返保留

### 2. `engine.js`：把合并判定抽成 `Room.prototype.shouldReuseSameNamePlayer(pp, opts)`
- 单一事实来源，便于单测覆盖 4 种合并路径
- `opts = { conns, stage, staleMs }`，测试可注入不同阈值
- 严格保护：原玩家 `seat === turnSeat` 时返回 `false`（避免抢牌）

### 3. `net.js`：P2P 房主 `handle('join')` 调用 `room.shouldReuseSameNamePlayer(pp, { conns })`
- 同时维护僵尸连接清理：`conn.on('close')` 时清零 `p.lastActionAt`，让其他设备的同名新连接触发僵尸接管

### 4. `app.js`：`layout()` NaN 隐患修复
- 原代码 `others.forEach((p, i) => positions[i+1])`，当 `myId` 不在 `players` 中（旁观/刷新初始态），n 个玩家访问 `positions[n] = undefined → NaN → 座位漂走`
- 改：根据 `me` 是否存在决定 `startIdx`（0 或 1），并在越界时回卷

### 5. `test/dedup.test.js`：新增 25 项断言
- 覆盖 `lastActionAt` 写入、4 种合并路径、严格保护、序列化往返、3 局游戏 + 同名第二连接不累积

---

## 文件改动清单

| 文件 | 类型 | 说明 |
|---|---|---|
| `engine.js` | 改 | 加 `lastActionAt`；新增 `shouldReuseSameNamePlayer()`；序列化/快照带上字段 |
| `net.js` | 改 | join 合并委托给 Room 方法；僵尸连接 close 时清零 lastActionAt |
| `app.js` | 改 | `layout()` 偏移修复；renderSeat/chip stakes 防御性判空 |
| `test/dedup.test.js` | 新增 | 25 项断言，专门验证去重逻辑 |

---

## 部署建议

```bash
# 在本地 clone 的 poker-game 仓库
cd /path/to/poker-game

# 1. 备份原文件
cp engine.js engine.js.bak
cp net.js    net.js.bak
cp app.js    app.js.bak

# 2. 覆盖修改版（来自本目录）
cp /Users/lztian/WorkBuddy/2026-08-24-09-01-32/poker-game/engine.js .
cp /Users/lztian/WorkBuddy/2026-08-24-09-01-32/poker-game/net.js    .
cp /Users/lztian/WorkBuddy/2026-08-24-09-01-32/poker-game/app.js    .
cp /Users/lztian/WorkBuddy/2026-08-24-09-01-32/poker-game/test/dedup.test.js ./test/

# 3. 跑回归
node test/engine.test.js   # 应通过 39/39
node test/dedup.test.js    # 应通过 25/25

# 4. 提交
git add -A
git commit -m "fix: 多盘游戏后同名玩家重复（覆盖僵尸连接/挂机/久未操作场景）"
git push
```

---

## 复现测试场景

要让这个 bug 在生产中复现，关键操作步骤：

1. 房主（lzt）创建房间，邀请 4 个朋友（其中 1 个叫"老六"）
2. 所有人开局，打一手，`老六` 跟注后轮到下一家
3. "老六" 那台设备的浏览器 **标签页 sleep**（iOS Safari 后台 30s 自动 sleep，或手动开 DevTools 节流网络到 Offline 5s 再恢复，模拟 WebRTC 死连接但不发 close）
4. "老六" 用 **第二台手机**开浏览器，输入同一房间码 + 同样昵称"老六" 加入
5. 房主视角：players 数组从 5 个变成 6 个，两个"老六"不同 id

修复后：场景 4 加入时，`lastActionAt` 早已超过 60s 阈值，新连接合并到老条目，玩家数保持 5 不变。

---

## 对照高 star 项目（参考笔记）

| 项目 | star | 合并策略 | 启示 |
|---|---|---|---|
| vampserv/node-poker-stack | 143 | server 权威 + redis 去重 id→socketId | 服务端架构可天然规避，本项目 P2P 没这待遇 |
| wzdwc/TexasPokerGame | 97 | Egg.js + mysql + socket.io，user_id 主键唯一 | 同上，DB 主键保证；本项目无 DB |
| Tehes/poker | 私有 | QR-code join + 本地 server，没合并逻辑（每人自管） | 单桌简单场景不需合并 |

结论：本项目的 P2P + 房主权威架构下，"客户端名 + 时间窗"判定是当前最务实的方案。彻底更优需重构为 SFU/MCU 信令服务（成本太高）。
