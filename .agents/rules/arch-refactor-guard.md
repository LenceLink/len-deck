---
trigger: always_on
description: pi-web-ui-update 架构重构阶段的核心边界、行数预算、门禁与验证规则
---

# pi-web-ui 架构重构约束（仅当前工作区生效）

完整排期与进度见 `/root/lbrain/doc/rebuild/architecture-refactor-plan.md`，本工作区推进架构重构时须遵守以下硬约束：

## 1. 轻量 3 层架构边界与防膨胀守卫
- **轻量 3 层原则（拒绝过度分层）**：采用 `server/contracts/*`（纯类型与协议）← `server/domains/*`（跨引擎共享宿主能力，域间禁止互相 import）← 各引擎薄层（`pi` / `universal` / `dsh`）。新增或修改与具体模型协议无关的宿主能力一律下沉至 `server/domains/`，确保全引擎同步生效；**不新建零 IO `server/kernel/` 聚合根，不叠多余的 `server/adapters/` 与 `server/app/` 转发壳，不做 `ClientSession` 双轨推翻重写**。
- **新拆模块上限**：新拆分出的后端（`server/contracts/*`、`server/domains/*`）与前端（`web/src/chat/*`、`web/src/hooks/*`、`web/src/components/settings/*`、`web/src/components/left-panel/*`）单文件均 `≤ 600` 行；尚未拆完的存量超标文件按基线只降不升。
- **禁止反向依赖**：
  - 后端契约层/领域层/已解耦外围模块严禁反向引用 `server/agent-service.ts`、`server/agent-service-daemon.ts`、`server/index.ts` 及跨引擎目录（`server/universal/`、`server/dsh/`）。
  - 前端拆分出的子模块严禁反向引用 `web/src/App.tsx`、`web/src/use-chat.ts`、`web/src/components/SettingsModal.tsx`、`web/src/components/LeftPanel.tsx`。
- **守卫同步更新**：每新增拆分目录或解除反向依赖，必须同步更新 `tests/unit/arch-boundaries.test.ts`（含动态 `import("...")` 与内联类型 `import("./...").Type` 检测）。

## 2. 不可破坏的硬编码路径与协议契约
- **薄入口路径固定**：按域拆出 `server/index.ts` 中的 HTTP 路由时，必须保留 `server/index.ts`（`dist/server/index.js`）作为薄启动壳（`package.json`、`scripts/build-desktop-runtime.mjs`、`scripts/verify-desktop-runtime.mjs`、`scripts/lib/npm-pack.mjs` 均硬编码该路径）。
- **协议同步与版本单源**：拆分 `server/protocol.ts` 至 `server/protocol/*.ts` 时须保留 `server/protocol.ts` 为唯一 re-export 出口并同步扩展 `scripts/check-protocol-sync.mjs`；严禁移动或改变 `server/protocol-version.ts` 与 `server/kernel-identity.ts` 的字面量导出格式（`scripts/gen-desktop-protocol.mjs` 硬编码正则读取）。
- **双层能力边界**：`AgentEngineCapabilities` 仅表达前端 wire 协议开关，`driver-base.ts` 的 `AgentCapabilities` 仅表达后端驱动传输/执行语义；消除重叠字段并由统一映射单向派生，禁止后端实现细节泄漏到 `protocol.ts`。

## 3. 门禁、验证与里程碑节奏
- **类型门禁先行**：保持 `npm run typecheck`（全 6 个 `tsconfig`）零报错，不得带病跳过或靠短路放行。
- **分级验证**：改协议必跑 `npm run check:protocol`；改结构必跑 `npx vitest run tests/unit/arch-boundaries.test.ts` 及对应模块单测；改前端/消息状态流必在隔离端口（非 `8787`，隔离 `PI_WEB_DATA_DIR` / `PI_CODING_AGENT_DIR` / `--cwd`）做页面实测。
- **里程碑合入**：每个大阶段独立验收后再 `ff-only` 合回 `/projects/pi-web-ui-src`（`custom`）；日常业务修复优先落 `custom` 再同步至重构分支，避免长分支漂移。

## 4. 用户定制交互保护（防重构/优化静默回滚）
- **改前必查 `git log`**：修改任何既有交互行为、手势判定或体验阈值前，必须先执行 `git log -n 5 --oneline -- <file>`（及 `origin/main..HEAD`）；凡命中 `custom` 分支自有 commit 的行为均视为**用户有意定制**，严禁以“优化/重构/通用实践”名义静默改回或覆盖，必须单独点名征得用户明确确认后方可修改。
- **当前受保护的交互定制清单**（主 Agent 与派发给 `pi` 的任务单均须遵守，回归用例锁定制本身）：
  - **移动端抽屉半屏触发**：`web/src/swipe-drawer.ts` 保持 `SWIPE_EDGE_RATIO = 0.5`（左半屏划开左抽屉、右半屏划开右抽屉，源自 `65ae339f`），配合 `SWIPE_AXIS_RATIO = 2.0` 防止斜滑误触，严禁收紧为仅边缘触发。
  - **回到底部按钮防误触延时**：`web/src/components/MessageList.tsx` 与 `web/src/components/use-chat-scroll.ts` 保持 `isRecentUserScroll(400)`（400ms），严禁改回 350ms 或更短。
