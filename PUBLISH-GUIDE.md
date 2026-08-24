# 发布操作说明 · 网页拖拽上传（无需任何工具）

目标仓库：https://github.com/llllzt/poker-game （main 分支）

需要上传的 5 个文件（本文件夹内已就绪）：
- 根目录 4 个：`engine.js` / `net.js` / `app.js` / `index.html`（覆盖旧文件）
- 子目录 1 个：`test/dedup.test.js`（**新文件**）

---

## 步骤（约 2 分钟）

### 第 1 步：上传 test/dedup.test.js（新文件，先进子目录）
1. 浏览器登录 GitHub，打开 https://github.com/llllzt/poker-game
2. 点进 **`test`** 文件夹
3. 点右上角 **Add file** → **Upload files**
4. 把本文件夹里 `test/dedup.test.js` **拖进**上传区
5. 下方 Commit changes 区域，选 **Create a new branch** 或直接默认 **main** 均可（建议直接 main），点 **Commit changes**

### 第 2 步：上传根目录 4 个文件（覆盖旧版本）
1. 回到仓库根目录 https://github.com/llllzt/poker-game
2. 点 **Add file** → **Upload files**
3. 把 `engine.js` / `net.js` / `app.js` / `index.html` **4 个一起拖进**上传区
4. 确认提示显示"替换已存在的文件"（这些文件远程已存在，网页会自动覆盖，无需提前删除）
5. 点 **Commit changes**

### 第 3 步：确认
1. 打开 https://github.com/llllzt/poker-game/commits/main 能看到一个新 commit
2. 或点开 `engine.js` 检查第一行注释是否有「改动记录（fix: 多盘游戏后同名玩家重复）」→ 即上传成功

---

## 常见疑问

- **会不会覆盖你 8/4 之后的改动？** 不会。远程最新提交仍是 8/4 的 `743b5b1`，本批次就是基于它做的修改，覆盖的是同一基线。
- **test/dedup.test.js 为什么先进 test 文件夹？** 网页上传不支持一次创建子目录，所以先进 `test/` 上传一次，再回根目录上传其余 4 个。
- **上传后需要本地跑测试吗？** 不必。本批次已在本机验证：engine 39/39 + dedup 26/26 = 65 项全过。

---

## 备选方式：命令行一键发布（如你本机配过 git 凭据）

```bash
bash /Users/lztian/WorkBuddy/2026-08-24-09-01-32/poker-game/publish.sh
```
脚本会：自动 clone（如无）→ 覆盖 5 个文件 → 跑 65 项测试 → 三段式提交 → push main。
