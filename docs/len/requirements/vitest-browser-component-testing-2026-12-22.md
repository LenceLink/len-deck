# 需求文档：前端组件级真浏览器单测（Vitest Browser Mode）

> **日期**：2026-12-22  
> **类型**：前端测试基础设施需求（与架构优化批次解耦，独立排期）  
> **关联文档**：`rebuild/arch-optimization-plan-2026-12-21.md`（可服务批次 4A 滚动控制、批次 4B CSS 层叠/触屏 Hover）、`requirements/session-scroll-position-memory-2026-12-22.md`

---

## 一、背景与定位

当前 `len-deck` 前端测试存在中间层空白：
- **普通 Vitest + JSDOM 单测**：适合纯逻辑、状态机和 reducer，但无真实排版引擎，测不了真实 `scrollTop`、`getBoundingClientRect`、CSS `@layer` 优先级与触屏 `:hover`；
- **整栈 Playwright 冒烟**：需启动完整后端 `server`、建临时数据目录并走端到端页面，适合黄金路径回归，但针对单个前端组件写细粒度交互回归偏重。

引入 **Vitest Browser Mode（`*.browser.test.tsx`）** 的目标，是在**不启动后端**的前提下，直接把单个 React 组件挂载到无头 Chromium 中，用几十到几百毫秒验证真实 DOM 布局、滚动、手势、焦点与计算样式。

---

## 二、技术方案

1. **依赖与浏览器复用**：
   - 仓库已有 `vitest ^5.0.1`、`vite ^8.3.0`、`playwright-core ^1.63.0` 及本机 ARM64 Chromium（`/root/.cache/ms-playwright/chromium-*/chrome-linux-arm64/chrome`）；
   - 新增开发依赖 `@vitest/browser-playwright`（无需重下浏览器；组件挂载可复用 `react-dom/client` 或按需引入 `vitest-browser-react`）。
2. **独立配置与脚本隔离**：
   - 新增独立配置文件 `vitest.browser.config.ts`（`browser: { enabled: true, headless: true, provider: playwright(), instances: [{ browser: "chromium" }] }`）；
   - `package.json` 新增 `test:browser` 脚本；
   - 默认 `vitest.config.ts` / `npm test` 显式 `exclude: ["**/*.browser.test.{ts,tsx}"]`，确保日常单测零额外开销。

---

## 三、2 核 ARM64 宿主机防卡死硬约束

针对本机 `2 核 aarch64 / 11 GiB RAM` 环境，落地时必须同时配齐以下 4 条约束：

1. **彻底移出默认 `npm test`**：仅在修改滚动、布局、样式或复杂 DOM 交互组件时定向运行 `npm run test:browser -- <file>`。
2. **强制单实例串行**：配置 `fileParallelism: false`、`maxWorkers: 1`，全程复用单一无头 Chromium 实例，禁止多浏览器进程并发。
3. **系统级内存与优先级围栏**：在脚本/执行命令中默认包裹 `nice -n 10 ionice -c 3` 与 `systemd-run --user --scope -p MemoryMax=1G -p MemorySwapMax=0`（限制峰值内存 ≤ 1 GB 且禁吃 Swap，宁可测试进程自己中止也不拖垮宿主机）。
4. **严格控量（测试分层）**：只给 JSDOM 无法可靠验证的核心 DOM 场景写 **2～4 个**高价值文件，严禁把普通纯逻辑测试塞进 Browser Mode。

---

## 四、首期建议覆盖范围

1. **滚动与视口交互**（配合架构批次 4A 与阅读位置记忆需求）：
   - `ScrollGestureController` / `use-chat-scroll` 真实 `scrollTop`、内容异步撑高/塌陷补偿、触摸上滑脱离与两帧稳态对齐；
2. **CSS `@layer` 优先级与触屏 `:hover` 隔离**（配合架构批次 4B）：
   - 验证 `getComputedStyle` 层叠覆盖结果、弹窗叠栈层级与触屏模式下 `:hover` 无残留。

---

## 五、验收标准

1. `npm test` 运行时间与行为不受任何影响（完全跳过 `*.browser.test.tsx`）；
2. 在 `MemoryMax=1G` + `maxWorkers=1` 约束下实测跑通 1～2 个示例 `*.browser.test.tsx`，记录真实冷启动/热缓存耗时与峰值内存，确认宿主机无明显卡顿、无残留 Chromium 进程；
3. 若后续实测发现本机 2 核环境下 Vite Dev Server + Chromium 开销超出预期，允许回退为“直接复用既有 `playwright-core` 隔离冒烟覆盖 4A/4B 断言”。
