# 代码复查报告 · code-simplifier 视角

> 复查对象：`engine.js` / `net.js` / `app.js`（本次修复涉及的三个文件）
> 复查依据：code-simplifier 技能规范（函数长度 / 嵌套层级 / 魔法数字 / DRY / 命名 / 死代码）
> 验证：engine 39/39 + dedup 26/26 = 65 项全过；三文件 `node --check` 语法通过；运行时冒烟通过

---

## 一、已修复（按严重度排序）

### P0 · 死代码导致"重复玩家"修复存在残留缺口 —— engine.js addPlayer
- **位置**：`addPlayer()` 新玩家分支 `if (this.connected) p.lastActionAt = Date.now();`
- **问题**：`Room` 从未设置过 `connected` 属性（全工程 grep 证实，所有 `connected = true` 都发生在**玩家对象**上），因此该条件恒为 `false` —— **死代码**。
- **后果**：新加入但从未行动的玩家 `lastActionAt` 永远为 0，而 `shouldReuseSameNamePlayer` 的僵尸判定要求 `lastActionAt` 非 0 且超时 → 这类玩家**永远不会被同名新连接接管**。你截图里"老六"双实例的典型场景（一个实例加入后没行动）正好落在缺口里。
- **修复**：`if (p.connected) p.lastActionAt = Date.now();`（与入座连接状态一致）。
- **测试**：`dedup.test.js` 第 1 组断言更新为"入座 > 0 / 旁观 connected=false 保持 0 / 重连刷新"，并新增旁观者断言（25 → 26 项）。运行时确认"从未行动 + 70s → 可接管 = true"。

### P1 · 无用变量 —— engine.js doAction raise 分支
- `var self = this;` 声明后从未使用（该分支的 forEach 不需要 `this`）。已删除。

### P1 · 倒计时初始占位不一致 —— app.js
- `turnClock = { total: 60 }` 初始占位未随默认值改为 30（收到首个 state 前若短暂显示，比例/数字会按 60 渲染）。已改为 30。

### P2 · 魔法数字 → 命名常量
| 常量 | 值 | 用于 |
|---|---|---|
| `DEFAULT_TURN_TIME` | 30 | engine.js 构造函数默认行动限时（秒） |
| `ZOMBIE_STALE_MS` | 60000 | 同名玩家僵尸接管阈值（ms） |
| `MAX_NAME_LEN` | 10 | engine.js / app.js 昵称截断 |
| `POT_CHIP_STEP` | 30 | app.js 底池筹码串密度 |
| `STAKE_CHIP_STEP` | 25 | app.js 下注筹码堆密度 |

常量统一导出在 `PokerEngine` API，`net.js` 的 `STALE_MS` 改为引用 `PokerEngine.ZOMBIE_STALE_MS`（单一事实来源，不再两处各自写死 60000）。

### P2 · DRY —— engine.js 座位列表重复逻辑
- `nextParticipantSeat` 与 `nextActorSeat` 各自实现"过滤 → 取 seat → 升序"的重复逻辑。
- 新增 `Room.prototype.seatsOf(pred)` 统一提取，两方法改写为一行调用；`getParticipants()` 保持不变。
- engine.test.js 39 项机制测试全过，验证无行为回归。

---

## 二、复查过、不动的（说明理由）

| 观察点 | 结论 |
|---|---|
| app.js 大量 `innerHTML` | 所有动态内容均已 `escapeHtml()` 转义（`< > & " '`），符合技能"动态内容必须转义"的要求；改 textContent 重构成本高、收益低，不动 |
| net.js L203 错误类型长条件 | `err.type === 'unavailable-id' || ...` 可改数组 `indexOf`，纯风格收益，为控制改动面未动 |
| server.js `/api/join` 未同步合并规则 | 本地工程无 server.js 文件（仅 engine/net/app），此为你真实仓库的**已知未覆盖项**：LAN 服务器模式仍只在 waiting 阶段合并同名玩家。要补的话在 server.js 里把 join 的合并条件改为调用 `Room.shouldReuseSameNamePlayer`（与 net.js 同一规则），约一行 |
| 函数长度/嵌套 | `best7` 五重循环是组合枚举固有结构；`doAction` 4 分支守卫式早返回清晰；均未超规范红线 |

---

## 三、验证汇总

```
node --check engine.js / net.js / app.js   → 全部语法 OK
node test/engine.test.js                   → 通过: 39  失败: 0
node test/dedup.test.js                    → 通过: 26  失败: 0
合计 65 项断言，0 回归
运行时冒烟：
  入座 lastActionAt>0 ✓   旁观 connected=false=0 ✓
  从未行动+70s → 可接管 ✓（原死代码路径修复生效）
  刚活跃 → 拒绝接管 ✓
  seatsOf 升序 ✓  常量导出 ✓  turnTime 30 / 快照恢复 30 ✓
```

## 四、部署提醒

本地仓库覆盖时同步更新三个文件 + 测试：
```bash
cp engine.js net.js app.js /path/to/poker-game/
cp test/dedup.test.js /path/to/poker-game/test/
node test/engine.test.js && node test/dedup.test.js
```
