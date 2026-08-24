# 稳定性 / 性能 / 功能增强（v2.2.0）

> 在 v2.1.0（修复多盘重复玩家 + 行动倒计时 30s）基础上，本次新增「稳定性 quick-win 包」「时钟统一与连接健康」「可配置房间与战绩」三类能力。
> 测试：`node test/engine.test.js && node test/dedup.test.js && node test/stability.test.js` → 全部通过（94 项断言）。

## 一、稳定性 quick-win 包

### 1. 加注金额守卫（防状态腐化）
- 文件：`engine.js` `Room.prototype.doAction` raise 分支
- 改动：raise 分支开头增加 `if (typeof amount !== 'number' || isNaN(amount)) return { error: '加注额无效' }`
- 原因：非常规/被篡改客户端若发出 `undefined`/`NaN` 加注额，`Math.floor(undefined)=NaN` 会使 `pay=NaN`，污染该玩家筹码为 `NaN` 并沿全局状态扩散。
- 验证：`test/stability.test.js` 用例 1（undefined / NaN / "abc" 均报错且筹码保持有限值）。

### 2. 玩家上限（防布局/内存膨胀）
- 文件：`engine.js` 新增常量 `MAX_PLAYERS = 10`；`addPlayer` 在 `this.players.length >= MAX_PLAYERS` 时返回 `null`。
- 改动：房主建房读取可配置人数上限（当前固定 10，标准德州一桌）；客户端满员时收到 `房间已满员` 错误。
- 验证：用例 2（第 11 人返回 null，玩家数保持 10）。

### 3. 广播合并（防网络风暴）
- 文件：`net.js` `broadcast()`
- 改动：同 tick 内多次状态变更（如链式自动弃牌）合并为一次广播（`setTimeout(0)` 合并）；`serializeFull()` 每帧只计算一次，复用于本地备份与各客户端视图。原实现每步调用 `serializeFull()` 两次且每次自动弃牌都触发一次新广播。
- 收益：减少 WebRTC 数据量、避免客户端连环重渲染。

### 4. serialize 防御
- 文件：`engine.js` `serialize`
- 改动：`timeLeft` 计算加 `isFinite` 兜底，`NaN` 时间戳时返回 `0`，避免客户端倒计时圆环异常。
- 验证：用例 3（`turnStartedAt=NaN` 时 `timeLeft` 仍为有限非负）。

## 二、时钟统一与连接健康

### 5. 倒计时抗时钟漂移
- 文件：`engine.js` `serialize`（新增 `turnDeadline`、`serverNow`）；`app.js` `renderTurnTimer` / `updateActionBar`
- 改动：房主广播绝对到期时间戳 `turnDeadline = turnStartedAt + turnTime*1000` 与 `serverNow`；客户端以 `剩余 = (turnDeadline - serverNow)/1000 - (客户端现在 - 收到时刻)/1000` 计算，抵消房主/客户端时钟差，避免漂移导致的不公平超时与误托管。
- 验证：用例 4（`turnDeadline = serverNow + turnTime*1000`，容差 <60ms）。

### 6. 死连接清理 + 心跳
- 文件：`net.js`
- 改动：
  - `conn.on('error')` 复用与 `close` 相同的 `dropConn` 逻辑（原 error 为空操作，会残留死连接）。
  - 新增每 5s 心跳：房主向各客户端发 `ping`，客户端回 `pong`；`lastSeen` 记录最近一次收到数据时刻；超过 15s 未回应（WebRTC 静默死链）则标记玩家离线，后续轮到该玩家时由引擎自动弃牌，避免卡局。
  - `lastSeen` 在 join / reconnect / 任意数据到达 / pong 时刷新；`leave` 与 `dropConn` 时清理。

## 三、可配置房间与战绩

### 7. 可配置房间参数
- 文件：`index.html`（大厅新增「房间参数」折叠区：起始筹码 / 小盲 / 大盲）、`app.js` `readRoomConfig` + 建房流程、`net.js` 房主建房读取 `opts.config`
- 改动：建房表单可设起始筹码 / 小盲 / 大盲（非法值回退引擎默认 1000/10/20）；配置随 session 保存，房主刷新恢复时复用；服务器模式经 `/api/create` body 下传 `config`（服务端未实现时忽略）。

### 8. 战绩统计
- 文件：`engine.js` 新增 `Room.stats = { [playerId]: { hands, wins, won } }`
- 改动：
  - `startHand`：每位参与者 `hands +1`
  - `awardUncontested` / `showdown`：赢家 `wins +1`、`won += 赢得金额`
  - 经 `serialize`（每玩家 `hands/wins/won`）与 `serializeFull`/`fromSnapshot`（整体 `stats`）往返保留
- 展示：`app.js` 座位卡新增 `X胜 · 入Y · 赢Z`
- 验证：用例 5（hands≥1、本手恰好 1 胜、赢家 won>0、序列化与快照均保留）。

## 文件改动清单
| 文件 | 改动 |
|------|------|
| engine.js | raise 守卫、MAX_PLAYERS、serialize 防御 + turnDeadline/serverNow、stats 累计与序列化、导出 MAX_PLAYERS |
| net.js | broadcast 合并、dropConn、心跳 ping/pong + 超时、可配置 blinds、满员错误 |
| app.js | 抗漂移倒计时、readRoomConfig、建房下传配置、座位战绩展示 |
| index.html | 版本号 v2.2.0、大厅「房间参数」折叠区 |
| test/stability.test.js | 新增（29 项断言） |
