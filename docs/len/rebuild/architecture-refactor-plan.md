# pi-web-ui 后续架构重构与演进备忘（性能阶段之后）

> 本文件记录性能优化之外的**结构性架构改进项**，并汇总了上游 `origin/main`（`v0.123.0` ~ `v0.130.1`）已验证的架构实践，供后续分批推进参考。

---

## 一、待改进的结构性痛点（`custom` 分支现状）

### 1. 后端核心会话巨型上帝对象与多引擎横向重复
- **实测现状**（`custom` 分支 `f959cfd7`）：
  - `server/agent-service.ts` 共 **18,153 行**，其中 `ClientSession` 类（`1113`–`18146` 行）占约 1.7 万行、包含 **579 个方法**与 **153 个属性**（Serena LSP 实测）。
  - `server/universal/universal-session.ts`（**8,045 行**，供 `universal` 与 `durable` 共用）与 `server/dsh/dsh-agent-service.ts`（**6,111 行**）各自实现了另一套 `DispatchSession`。
  - 跨引擎反向依赖不仅限于 `dsh`：`dsh-agent-service.ts:36,45` 反向引入 `agent-service.ts`、`dsh-agent-service.ts:40-44` 与 `agent-service.ts:553` 均反向引入 `universal/universal-attachments.ts`；此外 `context-budget-runner.ts`、`subagent-helpers.ts`、`subagent-notify.ts`、`tool-host-factories.ts`、`control-socket.ts` 也直接依赖 `agent-service.ts` 的 `Conversation` / `AgentService` 类型。
  - 抽象层已存在重叠隐患：仓库同时存在 `EngineService` / `DispatchSession`、`server/universal/driver-base.ts`（`BaseAgentDriver` + `AgentCapabilities`）以及 `server/engine-capabilities.ts`（`AgentEngineCapabilities`）。
- **问题**：对话生命周期、工作区/沙盒队列、附件与 `@` 引用解析、QuickAsk、Bot 草案、后台任务、快照节流、审批桥接等**与具体 LLM SDK 无关的通用宿主能力**在多套引擎间存在重复或交叉引用，导致新特性需要多处同步且易漏；若再叠加新的适配层而不收口既有 `BaseAgentDriver` / `AgentCapabilities`，会造成多层叠床架屋。
- **改进方向**：
  - 先将 `QuiesceRejectedError`、`ProjectRunnerInfo`、`SessionOwnerInfo`、`ControlService` 窄接口及 `Conversation`（首阶段以 `import type` 引用其依赖，保持零运行时依赖，待第 4 步再对 `Conversation` 做去 Pi SDK 瘦身）从 `agent-service.ts` 迁出到独立契约层（并与既有 `server/engine-service.ts` 对齐边界），切断外围模块对 `agent-service.ts` 的反向依赖。
  - 将 `ClientSession` 按领域拆分为组合式协调器（会话生命周期、快照发射、审批与工具桥接、子代理/目标模式协调等）。
  - 把通用宿主能力下沉到共享层，明确双层能力边界（`AgentEngineCapabilities` 面向前端 wire 协议开关，`driver-base.ts` 的 `AgentCapabilities` 面向后端驱动传输/执行语义），消除重叠字段并由统一映射函数单向派生，避免后端内部实现细节泄漏到 `protocol.ts`；同时以单一适配契约覆盖 `pi` / `universal`（含 `durable`）/ `dsh`（禁止长期双轨并存）。

### 2. 前端巨型组件、全局 CSS 与状态编排解耦
- **实测现状**：
  - `web/src/styles.css`：**30,239 行**（约 651 KB），桌面端、移动端、主题与浮层样式全部混在全局作用域，改一处极易引发窄屏对齐、溢出与间距回归；
  - `web/src/components/LeftPanel.tsx`：**3,724 行**；`web/src/App.tsx`：**3,721 行**；`web/src/components/SettingsModal.tsx`：**2,753 行**（已从 7,911 行拆出）；`web/src/components/MessageList.tsx`：**2,744 行**；
  - `web/src/use-chat.ts`：**901 行**（已拆出 `ws-dispatch` / `chat-reducer`）；
  - 组件内存在多布尔组合状态判定（如 `ToolCallBlock.tsx:290-301` 用 `!view.result && view.streaming && !view.status` 拼装 `running`/`waitingModel`/`done`，多引擎事件时序略有差异即易出现转圈卡死或状态错乱）。
- **改进方向**：
  - **样式隔离与冻结 `styles.css`**：冻结 `web/src/styles.css` 行数只降不升，新组件与拆出子模块强制使用 CSS Modules（`*.module.css`）或独立作用域 CSS（延续 `drawer.css`、`scm-panel.css` 路线），优先剥离工具卡片、Markdown/KaTeX、输入栏与移动端抽屉样式。
  - **状态下沉与显式状态机**：延续 `live-tool-store.ts` / `messages-store.ts` 的轻量局部订阅 Store 模式，继续将 `App.tsx` 剩余 UI 状态（面板/浮层/草稿）下沉；将 `ToolCallBlock` 等组件的布尔组合判定在投影层收敛为显式枚举状态机（`queued | running | waiting_result | done | error`），组件只做纯展示映射。
  - **真实浏览器 + 窄屏自动化冒烟**：利用仓内 `playwright-core` 固化桌面端 + 移动端（`390×844`）自动化回归门禁，覆盖横向溢出（`scrollWidth <= clientWidth`）、流式滚动粘性、切会话/切引擎与零 `pageerror`。

### 3. 服务端入口装配与超大型协议/插件模块分层
- **实测现状**：
  - `server/index.ts`：**4,041 行**，承载 **33 处** Express 路由/中间件以及鉴权、WS 升级、引擎路由、插件重载、定时推送等。
  - `server/plugins.ts`：**5,109 行**；`server/device-center/hub.ts`：**4,312 行**；`server/protocol.ts`：**4,271 行**。
- **改进方向**：
  - 延续 `server/tts-routes.ts`、`server/file-transfer-routes.ts` 模式，把 `server/index.ts` 内的 HTTP API 按域拆出，入口只做纯装配与启动。
  - `server/protocol.ts` 保持作为唯一对外出口，内部按域拆成 `server/protocol/*.ts` 后由 `protocol.ts` 汇总 re-export；**必须同步改造 `scripts/check-protocol-sync.mjs`**（当前第 22-32 行与第 75-84 行仅扫描 `server/protocol.ts` 单文件，若不扩展到 `server/protocol/*.ts`，纯类型检查与改 wire 字段强制 bump `PROTOCOL_VERSION` 的门禁会静默失效）。

### 4. 已规划未落地项与存量技术债收敛
- **桌面壳 / 运行时双层更新**（`docs/architecture-desktop-runtime.md`）：P0（加载路径）+ P1（归档/清单/ed25519 签名/解包）+ P2（`core` 下载/切换/健康检查/回滚 + 面板双段）**已落地**；剩余 P3（macOS 壳自更新）、P4（差分/灰度）与 `natives` 载荷复用待后续排期。
- **运行时猴补丁收敛**：`server/` 存在 6 个运行时补丁文件（`patch-extension-runner.ts`、`patch-bash-process.ts`、`patch-executable-lookup.ts`、`patch-node-pty.ts`、`patch-remote-catalog.ts`、`patch-tool.ts`），需跟踪上游修复并设定退出边界。
- **集中 TODO/legacy 清理**：优先排查 `server/device-center/task-recovery.ts`（26 处）、`server/remote-ssh-service.ts`（15 处）、`server/mcp-manager.ts`（14 处）的遗留路径。

---

## 二、上游 `origin/main` 可借鉴的架构经验

上游在 `v0.123.0` ~ `v0.128.0+` 已落地了多项工程化治理与重构手段，后续动手时可直接借鉴（注意上游已更名为 `keel` / `KEEL_*` 且摘掉了 `dsh` 引擎，切忌盲目整仓 `git merge`；参考上游实现可直接 `git show origin/main:<path>` 只读查阅，实际跨文件大重构应在 `/projects/pi-web-ui-update` worktree 中先切齐最新 `custom` 基线后再执行，避免在当前旧 `perf-opt` 分支或线上 `/projects/pi-web-ui-src` 主仓就地大改）：

1. **上游五层架构的取舍：裁剪为“轻量 3 层共享架构”（2026-12-03 架构决策）**
   - 上游 `packages/keel/README-ARCH.md` 采用了五层单向依赖（`contracts` ← `kernel` 零 IO 聚合根 ← `domains` ← `adapters` ← `app`）与双轨重写 `agent-service.ts`（`da0f906d`）。
   - **本仓库决策（精简与性能优先，同时保证改一处全引擎同步生效）**：**不照搬五层零 IO 内核**，裁剪为 **轻量 3 层共享架构**：
     - **`server/contracts/`（统一类型、协议与能力声明）**：前后端事件契约与 `AgentEngineCapabilities` 单源声明；前端按统一语义与 `presentation` 元数据渲染，不写死特定引擎。
     - **`server/domains/`（跨引擎共享宿主能力中心）**：承载所有与具体模型/协议无关的宿主能力（`bg_task`、附件与 `@` 引用、会话元数据、审批规则、文件/SCM、终端、沙盒/Worktree、QuickAsk、快照广播），**域间禁止互相 import**；新能力落在此层即天然在 `pi` / `universal` / `dsh` 全引擎同步生效。
     - **各引擎薄层（`pi` / `universal` / `dsh`）**：只负责各自独有的协议通信、流式事件翻译与原生会话读写，不再重复实现宿主能力。
   - **明确砍掉的重资产项**：不做零 IO `server/kernel/` 聚合根、不做 `ClientSession` 153 字段双轨重写、不叠多余的 `server/adapters/` 与 `server/app/` 转发壳；后续改到 `agent-service.ts` 哪块顺手将对应宿主能力抽入 `server/domains/` 即可。

2. **机械化架构守卫（`tests/unit/core-boundaries.test.ts` 与前端守卫）**
   - 用单元测试强制检查：**分层依赖方向**、**域间隔离**、**单文件 ≤ 600 行预算**（如 `6658f73a`、`aed330bc`）。
   - 前端配套增加架构守卫（`d84528e8`），防止拆分后的组件与 reducer 再次回流膨胀。

3. **多引擎收口与“做减法”**
   - 跨引擎会话生命周期、搜索、交接（handoff）与项目清理统一（`fcb5cdbd`）。
   - 评估是否保留 `dsh` 引擎，或参考上游 `7d6fe6b1` 做减法并统一后台任务模型（`bg_task`）。
   - **若保留 `dsh` 并接入统一架构（2026-12-03 实测结论）**：
     - **接入方式选型**：不建议切到 `dsh acp`（`@deepseek-ai/dsh-acp` 定位为 *Automation-only*，仅推已提交语义更新，无流式 delta 且缺少 Plan/Goal/AskUser 等交互能力）；也不建议直接采用高耦合的 Cordis 进程内嵌。**推荐继续使用 `dsh-sdk-app`（`dsh-sdk-protocol` stdio JSON-RPC）**——协议已原生推送 `session.event` / `session.status` / `subagent.started|finished` 且挂载了 `tool-ask-user`、`present`、`tool-schedule` 等插件，当前缺失多为 `pi-web-ui` 侧未消费与 `DEFAULT_DSH_CAPABILITIES` 全 `false` 所致；对原生 RPC 缺失的 `approval`、`ask_user` 回传、`/compact`、`steer` 等原语，可通过 `dsh --profile sdk --patch` 注入薄 Cordis 插件扩展补齐。
     - **同层抽象原则**：将通用宿主能力（会话/项目、附件与 `@` 引用、沙盒/Worktree、`bg_task`、审批规则、快照广播）下沉为共享 `domains`，`pi` / `universal`（含 `durable`）/ `dsh` 仅保留薄适配层（在既有 `BaseAgentDriver` 与 `AgentEngineCapabilities` 基础上收口演进，不另起平行抽象层）；前端工具卡片按统一语义类别或后端 `presentation` 元数据渲染，实现宿主与 UI 改动在多引擎间同步生效。

4. **上下文预算与工具链路治理**
   - **工具按需加载**（`6936e48f`）：`onDemand` 门控 + `load_tools` + JIT 自动激活，降低工具定义对模型上下文的占用。
   - **定义 / 开关 / 注入对齐排查**（`a9b40fbb`、`fae3f35b`）：核查 `custom` 分支是否存在“定义在、开关在、AI 看不到”的遗漏工具。
   - **LSP 宿主端口化**（`5e577853`、`700a8fe2`）：将实时诊断与 `lsp` 工具收口到宿主端口。

---

## 三、推荐演进原则与风险控制

1. **前置条件已就绪与分批合入节奏**：性能 plan（P0~P3）已于 2026-12-02 落地并通过端到端验证，当前可直接按第四节顺序切入架构重构；跨文件大改动统一在 `/projects/pi-web-ui-update`（先同步到最新 `custom`）隔离开发、构建与独立端口验证，不在运行中的 `/projects/pi-web-ui-src` 就地做破坏性重构。**每个大步骤均作为可独立验收、可独立 `ff-only` 合回 `custom` 的里程碑**，避免长生命周期分支漂移冲突；日常业务修复优先落 `custom` 后再同步至重构分支。
2. **引入“防膨胀守卫”**：在动手拆大文件前，先为新拆出的模块加上依赖方向与行数上限单测，确保改一块稳一块。
3. **借功能迭代顺手拆，严禁停摆大重写**：每次改到 `ClientSession`、`use-chat.ts`、`SettingsModal.tsx` 的某块逻辑时，顺手将该域抽离为独立模块；优先从与流式状态机耦合最低的边缘域（`bg_task`、附件与 `@` 引用、会话元数据）先抽为三引擎共享。
4. **控制重构 Bug 风险的四条护栏（设计彻底换核、执行增量逐域替换）**：
   - **区分“彻底换核”与“绝不重写”**：对反复生怪 bug 的 4 个重灾区（会话目录与项目真值源、跨引擎状态归属与宿主路由、跨引擎事件/Usage 归约、`MessageList` 滚动/视口控制）**彻底废除旧缓存与分散逻辑，换单源/单状态机**；对已稳定的 `ClientSession` 原生 Pi SDK 运行态（压缩/过户/子代理，已有单源红线守卫）与现有前端组件壳**明确不推倒重写**，防止丢失历史边缘修复。
   - **改前锁行为 + 单步单变量**：动每个域前先补齐该域现有行为的回归单测，再替换实现；每次只抽/换 1 个域，**严禁在同一次提交里同时改“状态结构”和“UI 交互”**，优先旁路验证通过后再删旧路径。
   - **诚实隔离引擎差异**：`pi` / `universal`（含 `durable`）/ `dsh` 在流式粒度、中断排队、审批时机上存在本质差异，底层协议未提供的原语由 `AgentEngineCapabilities` 显式降级或隐藏，不在抽象层做脆弱模拟。
   - **防回流守卫 + 6 项黄金路径实测**：补齐后端存量巨型文件“只降不升”基线（与前端同等约束）；涉及多引擎或前端的子步，合入 `custom` 前必须在隔离端口用 Playwright 实测 6 项黄金路径（① 流式发消息与中止、② 切会话与历史加载、③ 跨引擎切换、④ 左栏刷新与项目增删、⑤ 滚动上拉与底部粘性、⑥ 审批/提问弹窗）。

---

## 四、推荐改造顺序（2026-12-03 实测排期 · 轻量 3 层版）

按 **“先建护栏 → 边缘共享域 → 恢复全量类型门禁 → 前端解耦与性能优化 → 服务端瘦身与做减法 → 宿主域持续下沉（保多引擎同步复用）→ 上下文与工具性能优化”** 推进：

0. **[已完成 2026-12-03] 建立护栏**：已在 `/projects/pi-web-ui-update`（`refactor/arch` 分支）新建机械化架构守卫单测 `tests/unit/arch-boundaries.test.ts`（强制检查 `server/contracts/*.ts` 行数 `≤ 600` 行、零运行时服务依赖，禁止已解耦模块与跨引擎目录反向 import `agent-service.ts` / `agent-service-daemon.ts` / `index.ts`）。
1. **[已完成 2026-12-03] 多引擎边缘共享域与共享契约先行**：
   - **[已完成 `e592a05c`] 共享契约迁出与反向依赖解除**：已将 `QuiesceRejectedError`、`SessionOwnerInfo`、`ProjectRunnerInfo`、`ControlService` / `ControlServiceStatus` 窄接口及 `Conversation` 迁出至 `server/contracts/agent-contracts.ts`（209 行），解除 6 个外围/跨引擎模块对 `agent-service.ts` 的反向依赖。
   - **[已完成 `dfa72757`] `bg_task` 后台任务收口**：已新建 `server/domains/bg-tasks.ts`（202 行，`BgTaskCoordinator`）接入 `pi` / `dsh` / `universal` 三引擎，并将 `server/domains/*` 纳入架构守卫。
   - **[已完成 `0e46815c`] 附件与 `@` 引用下沉 + 会话元数据收口**：已下沉 `server/domains/attachments.ts`（310 行）与 `server/domains/session-meta.ts`（80 行）接入三引擎并纳入守卫。
1.5. **[已完成 2026-12-03 `84703808`] 恢复全量 `typecheck` 零报错**：
   - 已修复 `tar` 8.0.2 兼容（`server/file-archives.ts`、`desktop/runtime-store.ts`、`tests/unit/npm-tarball-modes.test.ts`）、`tests/unit/session-meta.test.ts` 缺失字段与 `tsconfig.tests.json` 移动端类型扫描问题，全量 6 个 `tsconfig` 恢复零报错硬门禁。
   - **[已完成 2026-12-03 `a8eaca43`] 阶段里程碑合入**：已将 0–2 步全部成果（HEAD `a8eaca43`）经 `git merge --ff-only refactor/arch` 合入 `/projects/pi-web-ui-src`（`custom`）、执行 `npm run build` 并推送 `local custom`；线上 `pi-web-ui.service` 已重启生效。
2. **[已完成 2026-12-03 `00a6dc6d` / `1d341f60` / `398e0203` / `a8eaca43`] 前端巨型组件、消息局部订阅与前端守卫**：
   - `00a6dc6d`：按领域二次拆分 `ws-dispatch.ts`（964 → 28 行，拆出 6 个 handler 模块 `≤ 315` 行）、`chat-reducer.ts`（829 → 30 行，拆出 `reducer-session.ts` 441 行 / `reducer-domains.ts` 366 行）、`chat-types.ts`（713 → 2 行，拆出 `chat-state-types.ts` 414 行 / `chat-action-types.ts` 360 行）；
   - `1d341f60`：拆分 `DisplayTab.tsx`（922 → 73 行）与 `SkillsExtensionsTab.tsx`（913 → 72 行），并从 `SettingsModal.tsx`（5,740 → 2,753 行）抽离 `ModelsTab.tsx`（421 行）、`ToolsTab.tsx`（346 行）+ `ToolFlowGrid.tsx`（471 行）、`PluginsTab.tsx`（465 行）+ `PluginsMarketSection.tsx`（589 行）、`PromptTab.tsx`（463 行）+ `PromptAssemblySection.tsx`（444 行）+ `PromptDshSection.tsx`（275 行），`web/src/components/settings/*.tsx` 全部 `≤ 589` 行；
   - `398e0203`：新增 `web/src/messages-store.ts`（140 行），将高频 `message_delta` 从 `App.tsx`（3,704 行）解耦为 `MessageList.tsx` 局部订阅（性能 P3 遗留项），保留首屏窗口、切会话过渡态、`earlier_messages` 与底部锚定；
   - `a8eaca43`：`tests/unit/arch-boundaries.test.ts` 补齐 `extractImports` 对动态 `import("...")` 与内联类型 `import("./...").Type` 解析盲区，新增前端 4 个子目录反向依赖与 `≤ 600` 行守卫及 `web/src` 存量超标文件只降不升基线白名单。
3. **[已完成 2026-12-03 `e3ce79c8` / `f218973e` / `55534bdf`] 服务端薄入口路由拆分、残留反向依赖清理与做减法**：
   - **`server/index.ts` 按域拆路由（`f218973e`）**：`server/index.ts`（4,042 → 3,345 行，保留 `dist/server/index.js` 薄启动入口与 `export { setupGate }`）按域拆出 `server/routes/setup-auth-routes.ts`（275 行）、`server/routes/file-preview-routes.ts`（287 行）、`server/routes/assets-plugins-routes.ts`（273 行），并清理 35+ 处未用 import；
   - **打破循环依赖与清理跨引擎残留引用（`e3ce79c8`）**：解除 `server/agent-service.ts` 与 `server/agent-service-daemon.ts` 双向循环引用；将 `engine-idle-timeout.ts`（94 行）、`thinking-levels.ts`（25 行）、`billion-context-proxy.ts`（473 行）、`bili-samples.ts`（185 行）、`dsh-runtime-paths.ts`（27 行）下沉至 `server/domains/`；解除 `agent-service.ts`、`client-state.ts`、`settings-service.ts`、`unified-sessions-bootstrap.ts`、`engine-probe.ts`、`model-admin.ts` 对 `universal/`、`durable/`、`dsh/` 的直连并纳入 `tests/unit/arch-boundaries.test.ts`（8/8 通过）封堵 `server/routes/*` 与跨引擎边界；
   - **`server/protocol.ts` 按需拆分护栏**：保留 `server/protocol.ts`、`server/protocol-version.ts` 与 `server/kernel-identity.ts` 原状不变，`npm run check:protocol`（v62）通过；
   - **做减法评估**：核查 `server/` 已无业务 TODO/FIXME；`server/universal/drivers/*`（`agy`/`claude-code`/`codex`/`mock-driver`）均被 ACP 驱动或单测复用、5 个运行时 `server/patch-*.ts` 均仍为活跃外置依赖热补丁，暂予保留不误删。
4. **轻量 3 层共享域持续下沉与 4 大怪 Bug 重灾区彻底换核（核心目标：改一处全引擎同步生效、后续加功能低摩擦、风险可控零回归；由低风险到高风险分步推进，一次只改 1 个子步）**：
   - **[已完成 2026-12-03 `5269c259`] 4.1 能力声明收口 + `QuickAsk` 下沉（最低风险）**：在 `server/engine-capabilities.ts` 新增 `mapDriverCapabilitiesToEngine` 单向映射收口 `BaseAgentDriver` / `DurableAgentDriver` / `CodebuddyAcpDriver`（移除重复 override 并补齐 `steerAsQueue` 联动）；新建 `server/domains/quick-ask.ts`（140 行）统一 `resolveQuickAskConversation` 与 `runQuickAskStatelessPrompt`，已接入 `pi` / `universal` / `dsh` 三引擎。
   - **[已完成 2026-12-03 `91f8f452`] 4.2 终端编排下沉（低风险）**：新建 `server/domains/terminal-host.ts`（124 行），统一 `createClientTerminalManager`、`pushTerminalHostSnapshot` 与 `findTerminalManagerInHost`，已接入 `pi` / `universal` / `dsh` 三引擎。
   - **[已完成 2026-12-04 `2f95d49c` / `8adff209`] 4.3a/b 会话目录单源化、左栏刷新收敛与后端基线守卫（高痛点，优先收尾）**：
     - [x] **4.3a 服务端单源化**：废除 `ClientSession.sessionInfosCache` 30s 盲缓存与 `MultiEngineBroker.sessionsByKey` 二次缓存，新建 `server/domains/session-catalog.ts`（`PiSessionCatalog` 按 `mtime/size` 增量校验，支持 `force`），`turn_end` 改为即时按 `cwd` 推送（移除 `scheduleSessionsPush` 600ms 节流）；`UnifiedSessionIndex` 追踪 `hasMoreByEngineCwd` 并比对 `parentSessionPath`/`source`；`universal-session.ts` 补齐 `parentSessionPath` 与 `source: "web"`；
     - [x] **4.3b 协议收口与强刷**：`list_sessions` 强制必传 `path` 并新增 `force?: boolean`（`PROTOCOL_VERSION` 62 → 63），前端 `use-session-list-requests.ts` 在 `force: true` 时绕过 20s 去重，`LeftPanel.tsx` / `GlobalSearchModal.tsx` 传 `path` 且手动刷新传 `force: true`；
     - [x] **4.3b 前端单源合并**：`web/src/chat/reducer-session.ts` 以 `projectSessions[normCwd]` 为单源同步 `sessions`（覆盖 `sessions` / `snapshot` / `transition_start` / `sync_cached_sessions`），`LeftPanel.tsx` 移除 `propSessionsMatch` 四路猜测拼装；
     - [x] **后端防回流守卫**：在 `tests/unit/arch-boundaries.test.ts` 新增 `LEGACY_SERVER_LINE_BASELINE`（覆盖 `agent-service.ts`、`universal-session.ts`、`dsh-agent-service.ts`、`index.ts`、`plugins.ts`、`device-center/hub.ts`，只降不升），每完成一个 4.x 子步同步下调基线。
   - **[已完成 2026-12-04 `8adff209`] 4.3c 宿主命令直通层 + 前端三层状态归属声明表（低风险，紧接 4.3a/b 推进）**：
     - [x] **后端宿主命令直通清单**：新建 `server/domains/command-routing.ts`（编译期全量覆盖 236 个 `ClientMessage["type"]` 的 `host` / `engine` 二元归属表 + `CONCURRENT_HOST_READ_COMMANDS`），`server/multi-engine.ts` 接入 `isConcurrentHostCommand` 替代零散硬编码；
     - [x] **前端三层状态归属表（零破坏渐进落位）**：新建 `web/src/chat/state-ownership.ts`（编译期全量覆盖 `ChatState` 全部字段的 `host` / `engine` / `conversation` 归属表），导出 `resetStateForEngineSwitch` 与 `resetStateForConversationSwitch` 并接入 `web/src/chat/reducer-session.ts`，替代零散 `if (engine !== 'pi')` 手写清理。
   - **[已完成 2026-12-04] 4.4 沙盒 / Worktree 与项目真值源下沉（低-中风险）**：
     - 新建 `server/domains/workspace-sandbox.ts`（281 行），统一收口沙盒创建/重置/持久化/导出/Diff/写回/销毁与 Worktree 信息刷新、切换、移除（含删除当前 Worktree 前先切回主目录）；`pi` / `universal` / `dsh` 三引擎通过 `WorkspaceSandboxHost` 回调接口适配，不将进程或子代理销毁耦合进共享域；
     - 新建 `server/domains/project-registry.ts`（135 行），统一收口项目真值源合并（`mergeProjectLists`）、单引擎列表解析（`resolveEngineProjectList`）、删除回退（`pickFallbackCwdAfterProjectRemoval`）与 `normalizePathKey` 单源；`MultiEngineBroker` 与三引擎统一执行墓碑过滤与已销毁沙盒目录剔除，杜绝已删项目被旧缓存或活跃会话反向回填。
   - **[已完成 2026-12-04] 4.5a 跨引擎标准事件与 Usage 归约器（中风险，4.5b 前置）**：
     - 新建纯函数域 `server/domains/turn-normalizer.ts`（244 行），统一收口：① 工具调用生命周期（`upsertStreamingToolCall`、`mergeToolArgumentsText`、`reconcileHangingToolCallsOnTurnEnd` 轮次结束强制收敛残留挂起工具，根治停止/中断后工作区状态残留）；② **Usage 单源口径**（`normalizeTurnUsage`、`computeNormalizedContextUsage`、`applyTokenBillingDelta`）；③ 并行回执归属校验（`matchesTurnReceipt` 按 `sessionId`/`requestId`/`turnId` 防串台）；
     - 已旁路接入 `universal`（`server/universal/universal-session.ts`）与 `dsh`（`server/dsh/dsh-usage.ts`），保持输出字段与精度 100% 兼容。
   - **[已完成 2026-12-04] 4.5b 审批协调与前端统一语义渲染（中风险）**：
     - 新建 `server/domains/approval-coordinator.ts`（153 行），统一收口待决审批队列（`enqueue`/`resolve`/`denyAll`/`getFirstForConv`/`getAllForConv`）、无客户端自动拒绝、伪客户端无人值守超时及策略门控评估（`evaluateToolApprovalGate`），并接入 `universal-session.ts`（保留各引擎底层回传原语）；
     - 在 `web/src/tool-args.ts` 新增统一工具语义分类 `resolveToolSemanticKind` 与 `subagent`/`tool-subagent`/`present`/`grep_search` 摘要解析，并接入 `web/src/components/ToolCallBlock.tsx` 对齐 `dsh` 的 `subagent.*` / `present` 详情展示。
   - **4.6 `MessageList` 单一滚动/视口状态机（中风险，✅ 第一阶段已落地，`52a21f55` + 跳转收口）**：
     - 已抽出纯函数决策器 `web/src/components/scroll-viewport-controller.ts`（155 行，互斥 4 态：`SWITCHING` 切会话静默冻结 sweep/预加载、`PINNED_BOTTOM` 粘底跟随、`ANCHORED_PREPEND` 上拉按首条可见消息 ID 锁锚、`FREE_SCROLL` 自由浏览绝不强抢 `scrollTop`），并新增衍生配置函数 `deriveMessageWindowConfig` 从公式上保证 `virtualMin > initialWindow` 永不倒挂；
     - 已抽出 `web/src/hooks/usePrependAnchor.ts`（170 行），`MessageList.tsx` 行数由 `2803` 降至 `2695`（基线下调至 `2700`）；合并 `freshCompactionId`/`jumpTarget`/`urlJumpMessageId` 3 处跳转 `useEffect` 并接入 `JUMP_TO_MESSAGE`；新增 `tests/unit/scroll-viewport-controller.test.ts`（4/4 通过）；
     - 已在隔离端口 `18910`/`18911` 用 Playwright 实测左栏刷新、切会话与历史加载（80 条消息）、滚动上拉（`st: 6553 -> 5353` 自由停留）与点击回底粘性（`6553`）、引擎切换入口及输入区就绪（0 `pageerror`）。
   - **4.7 快照与广播节流 + `App.tsx` 弹窗/命令注册表收口（✅ 弹窗与命令注册表已落地，`8fb29dbc`，快照与广播节流按计划暂缓）**：
     - 快照与广播节流与切会话、移动端首屏窗口、并发 `bgTurns` 与断线重连强耦合，按计划暂缓；
     - 已新建 `web/src/components/app-modal-registry.ts`（122 行，`APP_MODAL_REGISTRY` + `resolveVisibleModalItems`）并接入 `AppModals.tsx`，统一管理 13 个顶层弹窗的条件挂载与 `Suspense` 包装；
     - 已新建 `web/src/hooks/app-command-registry.ts`（77 行，`APP_SHORTCUT_COMMANDS` + `matchAndRunAppCommand`）并接入 `useAppShortcuts.ts`，合并全局 `keydown` 监听器；新增 `tests/unit/app-registries.test.ts`（4/4 通过）。
   - **4.8 切引擎首屏底栏元数据原子提交（✅ 方案 A 已落地，`39d431cd`，2026-12-04）**：
     - **痛点与根因**：切引擎时服务端曾分拆 9+ 条零散 WS 消息（`ready`、`settings_state`、`dsh_presets`、`dsh_permission`、`claude_permission`、`snapshot` 等），导致仅 `pi` 拥有的 GoalBar / 预设 / 权限控件与 `snapshot` 到达错帧，引起 `.messages` 可视区高度与文字段落跳动；临时白名单冻结 hook（`useStableEngineChrome`）随引擎能力扩展易遗漏。
     - **协议与共享域收口**：在 `server/protocol.ts` 新增 `EngineChromeSnapshot` 并作为 `snapshot.engineChrome` 可选字段随全量快照原子下发（`PROTOCOL_VERSION` 63 → 64）；新建共享域 `server/domains/engine-chrome.ts`（`buildEngineChromeSnapshot` / `buildPiEngineChrome` / `buildDshEngineChrome`），接入 `pi` / `universal` / `dsh` 三引擎 `flushSnapshot` 与 `server/index.ts`（`onAfterActiveAttach` 优先发全量 `snapshot`）。
     - **前端原子提交**：`web/src/chat/state-ownership.ts` 在 `transition.kind === "engine"` 过渡期内不提前清空底栏 chrome；`web/src/chat/reducer-domains.ts` 在过渡期内屏蔽乱序先到的 `settings.goalModeEnabled` / `dsh_presets` / `dsh_permission` / `claude_permission`；`web/src/chat/reducer-session.ts` 在 `snapshot` 到达时同帧原子提交全部 `engineChrome` 并清除过渡态；彻底移除 `useStableEngineChrome.ts` 补丁，新增单测 `tests/unit/engine-chrome-atomic.test.ts`。
   - **阶段收口说明**：4.1–4.8 已全部落地；原 4.11 前端减 Bug 专项升级并细化为独立第 5 步（含前端触控乱跳根治），原 4.9（守卫基线修复）与 4.10（快照节流收口）拆入独立第 6 步。
5. **[✅ 已完成 · 2026-12-06] 前端触控乱跳根治与微创减 Bug 专项（核心原则：最小影响面、绝不引入新 Bug、逐层推进、每步独立可回滚）**：
   - **实测根因摘要**（2026-12-06 实测 `web/src/` 共 152,233 行）：
     1. 同一 `.messages` 容器存在 5 处互不知情的 `scrollTop` 写入者（`use-chat-scroll.ts`、`usePrependAnchor.ts`、`useLazyWindowSweep.ts`、`ChatInput.tsx:1143`、`MessageList.tsx:532,1876`）；
     2. `scroll-viewport-controller.ts` 与 `use-chat-scroll.ts` 内 8 个时间窗/布尔 ref 双头并存，惯性滚动 >1.8s 叠加全子树 `MutationObserver` 或 `content-visibility: auto` 会强扯回底，`handleTouchMove` 用相对起点总位移导致方向横跳；
     3. `swipe-drawer.ts:1,20` 关闭态 `SWIPE_EDGE_RATIO = 0.5`（半屏触发）+ 根容器 `{ passive: false }` `touchmove` 导致单手斜滑误拉抽屉及 `suppressNextClick` 误吞点击；
     4. `MessageList.tsx:1617-1651` 渲染期内直接 `setHidden` + 两次 `flushSync`，`ToolCallBlock.tsx:290-310` 多布尔拼状态，`App.tsx`（55 个 `useEffect`）与 `styles.css`（30,239 行）高耦合。
   - **逐层推进顺序（先微创止血 → 建触屏安全网 → 安全网保护下小步治本 → 冻结存量防膨胀）**：
     - **5.1 [✅ 已完成 · `1a02309b` · P0 · 止血层] 拦截旁路偷写 `scrollTop`**：
       - 清理 `web/src/components/ChatInput.tsx:1141-1144` 在 `syncTextareaHeight` 中绕过滚动控制器直接写 `list.scrollTop = stBefore + grew` 的冲突路径（粘底态已有 `use-chat-scroll.ts:505` 的 `ResizeObserver` 负责）；
       - 为 `web/src/hooks/useLazyWindowSweep.ts:150-166` 增加触摸滚动期护栏（触摸中延迟 sweep 补偿），且执行 `scrollTop` 补偿时统一登记程序性滚动标记，避免被 `onScroll` 误判为用户反向滚动。
     - **5.2 [✅ 已完成 · `fac053d6` · P0 · 止血层] 修复 `use-chat-scroll.ts` 3 处触控判定缺陷**：
       - 不推倒重写、不动外部接口，仅修 `web/src/components/use-chat-scroll.ts` 内部：① `handleTouchMove`（235–260 行）改用相邻两帧瞬时 `deltaY` 判定方向；② `pinToBottom`/`onScroll` 增加 `isTouchingRef.current` 硬门禁（手指按住期间严禁一切程序拉底，且 `scrollToBottom` 的 `120ms setTimeout` 遇触摸立即取消）；③ 惯性滚动接入 `scrollend` 事件确认停稳（不支持时降级现有时间窗），消除长滑 >1.8s 被强扯回底；
       - 验收锁：`tests/unit/use-chat-scroll-guard.test.ts`、`scroll-classify.test.ts`、`scroll-viewport-controller.test.ts`。
     - **5.3 [✅ 已完成 · `28f61ee9` · P0 · 止血层] 收紧移动端横滑抽屉触发边界**：
       - 调整 `web/src/swipe-drawer.ts`（55 行纯函数）：抽屉关闭态下将 `SWIPE_EDGE_RATIO = 0.5` 收紧为安全边缘触发带（避开屏幕中部单手上下滑与系统边缘返回区），抽屉打开态保持全屏可滑回关闭，减少 `suppressNextClick` 误吞点击；
       - 同步更新 `tests/unit/swipe-drawer.test.ts`。
     - **5.4 [✅ 已完成 · `6e5ccb5e` · P0 · 安全网] 固化 Playwright 桌面 + 移动端触屏自动化回归门禁（原 4.11c 升级提前）**：
       - 基于仓内 `playwright-core` 新增一键轻量前端回归脚本（`390×844` + `hasTouch: true` 与桌面端），在动治本层前先锁死：① 流式输出中单指上滑并停留 >2.5s 不被拉回底部；② 屏幕中部斜向/弧线上下滑不误拉抽屉、不吞下一次点击；③ 软键盘/输入框多行换行不导致消息区跳动；④ 长会话上拉加载更早消息不跳顶；⑤ 窄屏长路径/代码块/表格/KaTeX/工具卡头零横向溢出（`scrollWidth <= clientWidth`）；⑥ 6 项黄金路径零 `console.error` / `pageerror`。
     - **5.5 [✅ 已完成 · P1 · 治本层 · 有安全网后分步收口] 滚动写入权收口与清理渲染期副作用**：
       - **5.5a [✅ 已完成 · `442d0787`]** 在 5.4 安全网保护下完成滚动写入权与监听收口：① 在 `scroll-viewport-controller.ts` 收口唯一程序化写入出口 `writeProgrammaticScrollTop`，统一接管 `use-chat-scroll.ts`、`usePrependAnchor.ts`、`useLazyWindowSweep.ts` 全部程序化 `scrollTop` 写入并同步推进共享 `progUntilRef`；② 在 `MessageList.tsx` 增加 `.messages-content` 包装层并在 `use-chat-scroll.ts` 用单一 `ResizeObserver` 替代整棵子树 `MutationObserver`；
       - **5.5b [✅ 已完成 · `42b71b90`]** 抽离 `computeInitialHiddenSet` 消除 `MessageList.tsx` 渲染期 `setHidden` 与 `elsRef` 清理副作用；用 `pendingJumpIdRef` + `jumpNonce` + `useLayoutEffect` 彻底移除 `jumpTo` 中的 `flushSync`；桌面端保留 `.msg` 的 `content-visibility: auto`，`@media (pointer: coarse)` 触屏设备覆盖为 `visible` 消除估算高度回弹。
     - **5.6 [✅ 已完成 · `2b2b8f72` · P1 · 治本层 · 纯函数抽离] 工具调用状态显式状态机化（原 4.11b）**：
       - 新增纯函数状态机 `web/src/tool-call-state.ts`（`deriveToolCallState` + `formatToolCallStatusLabel`，封闭互斥 5 态枚举 `"queued" | "running" | "waiting_model" | "done" | "error"`），统一替换 `web/src/components/ToolCallBlock.tsx` 中 `ToolCallCapsule` 与 `ToolCallCard` 两处重复多布尔拼接，并消除 `status.isError=true` 时报错卡片仍闪烁等待光标的边缘缺陷；配齐 `tests/unit/tool-call-state.test.ts` 并同步 `tests/unit/half-ring-spinner.test.ts`（4 套单测 58/58 全绿）。
     - **5.7 [✅ 已完成 · P1 · 守卫修复 + 冻结层] 修复前端架构守卫破红并冻结 `styles.css`（原 4.9 前端部分 + 原 4.11a 降风险版）**：
       - **5.7a [✅ 已完成 · `45567238`]** 纯搬运清零 5 个前端超标文件（`Markdown.tsx` 630→482、`ModelConfigModal.tsx` 2232→2198、`SCMPanel.tsx` 2166→2061、`ChatInput.tsx` 2309→2290、`LeftPanel.tsx` 3688→3666）并棘轮下调对应基线；在 `tests/unit/arch-boundaries.test.ts` 新增 `STYLES_CSS_LINE_BASELINE = 30247` 冻结 `web/src/styles.css` 行数（只降不升，不做存量 CSS 批量迁移）；
       - **5.7b [✅ 已完成 · `2fde05d1`]** 纯辅助抽离清零最后 2 个前端超标文件（`use-chat-scroll.ts` 659→572、`MessageList.tsx` 2580→2255），`arch-boundaries.test.ts` 前端守卫彻底全绿，Playwright 移动端触屏回归 7/7 通过。
     - **5.8 [按需 · P2 · 渐进瘦身清单] 前端存量中大型模块借业务顺手拆分（原第 8 步前端清单合并至此，绝不专门停摆大拆）**：
       - 已落地：`App.tsx` 3 批 `useEffect` 拆解（`f3c4c228`/`2d045136`/`ddc19852`，3,721→2,667 行，`useEffect` 55→15 个）；`LeftPanel.tsx` 拆离 `useLeftPanelSessionMenu.ts`、`LeftPanelInlineFileTree.tsx`、`LeftPanelHistorySessions.tsx`、`LeftPanelElsewhereRow.tsx`、`left-panel-types.ts`（3,664→2,850 行）；`SettingsModal.tsx` 拆离 `LayoutTab.tsx`、`QuickRepliesTab.tsx`、`PresetsTab.tsx`、`SubagentTemplatesTab.tsx`、`PromptHistoryTab.tsx`、`ReviewVisionTabs.tsx`、`DshPresetsTab.tsx`（2,753→1,647 行）；`MessageList.tsx` 拆离 `MessageListStatusCards.tsx`、`useMessageListExtras.ts`（2,249→1,416 行，`useEffect` 26→11 个）；`ChatInput.tsx` 拆离 `useChatInputExternalSinks.ts`、`useChatInputDraftSync.ts`（2,289→2,007 行，`useEffect` 22→8 个）；`Message.tsx` 拆离 `MessageAuxCards.tsx`、`MessageContentBlock.tsx`（2,596→1,565 行）；`ModelConfigModal.tsx` 拆离 `model-config-presets.ts`、`ModelCandidatePickerModal.tsx`、`ModelConfigSidebar.tsx`（2,197→1,652 行）；`SCMPanel.tsx` 拆离 `scm-diff-utils.ts`、`scm/ScmDiffPanel.tsx`、`scm/ScmHistoryView.tsx`（2,060→1,541 行）；`TopBar.tsx` 拆离 `topbar/use-topbar-update.tsx`、`topbar/use-topbar-drag.ts`（1,813→1,273 行）；`RightPanel.tsx` 拆离 `right-panel/right-panel-utils.ts`、`SearchTreeRows.tsx`、`FilesToolbar.tsx`、`FileBrowserBody.tsx`（1,737→1,152 行）。
       - 剩余按需清单（仅在改到对应业务或修复缺陷时顺手抽离高耦合 hook / 子面板，新文件 `≤ 600` 行）：`LeftPanel.tsx`（2,850 行）、`App.tsx`（2,667 行）、`ChatInput.tsx`（2,007 行）、`ModelConfigModal.tsx`（1,652 行）、`SettingsModal.tsx`（1,647 行）、`Message.tsx`（1,565 行）、`SCMPanel.tsx`（1,541 行）、`MessageList.tsx`（1,416 行）、`TopBar.tsx`（1,273 行）、`RightPanel.tsx`（1,152 行）、`ui-slots.ts`（912 行）。
   - **第 5 步硬护栏（明确不做）**：严禁推倒重写 `MessageList.tsx` / `use-chat-scroll.ts` / 虚拟滚动，严禁在同一次提交里同时改状态结构与 UI 交互，严禁引入重型状态管理框架；每次仅提交 1 个子步并过 `npm run typecheck` + 单测 + 5.4 触屏回归。
6. **[✅ 已完成 · 2026-12-06] 原第 4 步后端剩余未处理项收尾（后端守卫基线修复与快照节流收口）**：
   - **6.1 [✅ 已完成 · P0] 修复后端架构防回流守卫破红（原 4.9 后端部分，体积棘轮拆分，严禁调高基线）**：
     - **已完成拆离**（2026-12-06，含前端 3 个微超文件一并清零，全仓 `arch-boundaries.test.ts` 达成 **10/10 全绿**）：
       - 后端：`server/agent-service.ts`（17404→17362，抽离 `server/extension-error-policy.ts`）、`server/universal/universal-session.ts`（7895→7841，抽离 `server/universal/universal-context-rebuild.ts`）、`server/dsh/dsh-agent-service.ts`（5946→5896，抽离 `server/dsh/dsh-session-helpers.ts`）、`server/index.ts`（3383→3269，抽离 `server/routes/ws-upgrade-routes.ts`）；
       - 前端：`BarItem.tsx`（1273→1203）、`InstalledPluginsPanel.tsx`（657→625）、`TopBar.tsx`（1868→1813），并同步棘轮下调 7 项只降不升基线。
   - **6.2 [已评估搁置 · 不做 · 2026-12-06] 服务端快照与广播节流统一收口（原 4.10 / 原 4.7 暂缓项）**：
     - **实测结论**：`pi`（`server/agent-service.ts:9260-9285`，15 行）、`universal`（`server/universal/universal-session.ts:1245-1256,1449-1455`，12 行）、`dsh`（`server/dsh/dsh-agent-service.ts:1490-1507`，16 行）三处真正重复的节流定时代码合计不到 45 行，但各自 `emitSnapshotNow` 内部增量判定、`lastDeltaAt` 流式动态间隔、`peerLive`/后台回合语义差异极大且共有 70+ 调用点；当前无对应线上故障，强行抽统一协调器收益极低且极易引入切会话闪旧内容/漏尾帧/增量乱序回归，明确搁置不做（仅在未来出现三引擎快照同步类真实故障时再定向治本）。
   - **6.3 [已评估暂缓 · 按产品需求触发 · 2026-12-10] 协议投影层合并 `user.attachments`（取代独立 `customType: "file"` 列表项）**：
     - **当前已落地基线（`afbe80bd`）**：已通过 `clientTurnId` + `clientAttachmentIndex` 贯穿协议、三引擎（`pi` / `universal` / `dsh`）与前端乐观对账层（`web/src/optimistic-queue.ts` + `web/src/components/MessageList.tsx` 稳定 React `key`），彻底根治带附件发送跳动、Pi 半成品快照闪跳、附件乱序落账、交接帧 DOM 重建与重名消息误匹配问题。
     - **方案内容**：在 `UiMessage` 投影层将同轮附件归并到 `user.attachments` 附属数组中，不再向前端暴露独立的 `role: "custom", customType: "file"` 列表项；老会话（Pi `session.jsonl` 与 Universal/DSH 历史持久化）在序列化投影时自动将紧跟 `user` 的相邻 `custom/file` 归并。
     - **实测改造面与复杂度**：直接耦合服务端 5 个核心文件（`server/attachments.ts`、`server/universal/agy-session-sync.ts`、`server/agent-service.ts`、`server/universal/universal-session.ts`、`server/dsh/dsh-agent-service.ts`）、前端 5 个核心文件（`Message.tsx`、`CollapsedMessage.tsx`、`lazy-window.ts`、`optimistic-queue.ts`、`question-attachments.ts`）与 16 个测试文件；且 Pi SDK 底层仍必须保留独立 `custom` entry（不能改写 `user` 文本以免破坏上下文与缓存契约），服务端编辑重问 / fork / 中止回滚仍需将合并后的 `user` 反向映射回底层最后一个附件 entry。
     - **剩余长期收益**：① 消灭编辑重问、分支截断（`universal-session.ts:4832`）、AGY 历史同步（`agy-session-sync.ts:944-985`）、安静模式折叠及 `lazy-window.ts` 分窗中“前后扫描相邻 `custom/file`”的胶水与切裂风险；② 空闲发送与流式排队/插队气泡数据结构 100% 同构；③ 天然支撑“附件视觉融入用户气泡”或“编辑历史消息自动带回原附件到输入框”。
     - **暂缓结论与触发条件**：当前性价比偏低（高改动、低体感收益），明确暂缓；仅在未来立项“UI 将附件卡片收进用户气泡”或“编辑历史消息带回原附件”等产品需求时一并落地。
   - **每步验收硬门槛**：一次只抽并提交 1 个子步，新文件 `≤ 600` 行并纳入 `tests/unit/arch-boundaries.test.ts`（域间禁止互相 import，存量巨型文件遵守只降不升基线）；动代码前先锁现行行为回归单测；每步必过 `npm run typecheck` + 对应单测；涉及多引擎的子步必须在隔离端口用 Playwright 实测 6 项黄金路径后再合入。
   - **明确不做**：不新建零 IO `server/kernel/` 聚合根、不做 `ClientSession` 153 字段全量双轨重写、不叠多余的 `server/adapters/` 与 `server/app/` 转发壳。
7. **性能与上下文预算优化（✅ 工具按需加载与多引擎对齐已落地；ACP 连接池按需保留，原第 5 步顺延）**：
   - 工具 `onDemand` 门控与 `load_tools` 按需加载（✅ 已在 `pi` 引擎出厂默认开启：`toolLazyLoading: true`，默认 7 项重型工具走延迟加载，`server/tool-manager.ts` + `server/load-tools-tool.ts` + `server/prompt-composer.ts` + `web/src/components/settings/ToolFlowGrid.tsx` 全链路对齐）；
   - 多引擎工具“定义/开关/注入对齐”遗漏核查与修复（✅ 已修复 `AgyAcpDriver` 与 `CodebuddyAcpDriver` 漏注入 `collectEnabledMcpServers` 的问题，`agy-quick` 极简模式保持零注入；`server/device-center/bot-execution.ts` 高危工具集补齐 `browser_script` / `browser_design` / `phone` / `eval`；新增 `tests/unit/multi-engine-tool-alignment.test.ts`）；
   - **同目录 ACP 单连接多会话复用（已评估暂缓 · 非高并发瓶颈不做）**：2026-12-03 已实测确认 `agy acp --stdio` 原生支持单连接多 `sessionId` 并发 `session/prompt`，但 2026-12-10 复核 `server/universal/drivers/agy-acp.ts` 后确认存在 4 项副作用：① **故障连坐**（单进程崩溃/OOM 会同时中断同目录所有共享会话）；② **中止硬兜底冲突**（现有 `abort()` 在 `session/cancel` 超时后会走 `killFallback` 直接 `SIGTERM`/`SIGKILL` 杀进程树，`agy-acp.ts:1453-1471, 2687`，复用后无法强杀否则误杀同连接其他会话）；③ **配置隔离变复杂**（MCP 开关/环境变量/启动参数不同必须按完整启动指纹分桶，漏判会串配置）；④ **生命周期与 stdio 队头阻塞**（需引入引用计数与健康检查，大回包轻微阻塞同连接其他会话）。**结论**：当前无并发连接瓶颈，保持一会话一进程隔离更稳，仅在出现同时开启大量同目录 `agy-acp` 会话导致内存或启动明显吃紧时再评估接入。
8. **后端/桌面端按业务节奏收尾与上游可借鉴能力吸收（原第 6 步顺延；前端剩余优化已全部并入第 5 步）**：
   - **存量中大型模块持续瘦身**（改到对应需求时顺手拆分）：
     - 后端（✅ `server/protocol.ts` 4,289→21 行已拆为 `server/protocol/*.ts` 17 文件；`server/index.ts` 3,383→2,611 行已拆出 `ws-upgrade-routes.ts` / `ws-engine-routes.ts` / `ws-dispatch-routes.ts`）：剩余按需 `server/index.ts`（2,611 行）、`plugins.ts`（5,109 行）、`device-center/hub.ts`（4,312 行）、`terminals.ts`（3,078 行）、`client-state.ts`（2,442 行）、`goal-service.ts`（2,412 行）、`remote-ssh-service.ts`（2,340 行）、`subagents.ts`（2,182 行）、`model-admin.ts`（2,149 行）、`files-service.ts`（2,132 行）、`universal/drivers/agy-acp.ts`、`universal/drivers/codebuddy-acp.ts`；
     - 桌面端：`desktop-runtime` 剩余 P3（macOS 壳自更新）、P4（差分/灰度）与 `natives` 复用按桌面发版需求单独排期。
   - **上游 `origin/main`（`v0.129.0`–`v0.130.1`）已验证可按需吸收的改进**（注：上游 `packages/keel` 五层重写截止 `v0.130.1` 仅推进至 W6、W7~W8 未开始且默认仍走 `legacy`，继续维持本仓轻量 3 层路线不做双轨重写）：
     1. **`bg-tasks` 终态时序与孤儿过户**（`34d43b86`、`6e933cf8`）：实测均依赖上游独立 `server/bg-tasks/registry.ts` / `packages/keel`，本仓走 `server/job-runner.ts`，不适用；
     2. **跨引擎对话导入统一管道**（`bdf23965`）：`server/conversation-import/` 通过 `ImportSource` 统一适配 `claude`/`codex`/`agy`/`opencode`/`dsh` 本地转录，保留 `driverSessionId` 实现原生续接；
     3. **多引擎运行时细节修复**：ACP 工具入参后台补齐（`42e10235`）实测本仓已通过 `onToolArgsUpdate`（`server/universal/acp/acp-driver.ts:556` + `universal-session.ts:2010`）完整实现且更优；Claude 原生子代理映射只读子会话（`8d834729`）与 `obs_recall` 切片读取（`936c331c`）按需保留；
     4. **测试体系升级**（`97bf86c9`，与 5.4 前端门禁衔接）：引入 Vitest Browser Mode 与 Playwright E2E 测试体系。

9. **[P0 与 P1 低风险项已完成 · 2026-12-10] 前端架构深化、冗余收敛与护栏收紧专项（分支：`feat/ui-agy-rules` → 已合入 `custom`）**：
   - **实测背景（2026-12-10）**：前端骨架（协议单源、WS/reducer 分域、高频 `messages-store`/`live-tool-store` 旁路、`state-ownership.ts` 归属表、UI 槽与弹窗/命令注册表、CSS `@layer` 分层）方向正确，无需推倒重做；但当前存在 4 类退化：① `tests/unit/arch-boundaries.test.ts` 12 条中 **6 条失败**；② `App.tsx`（2,706 行）与 `RightPanel`/`LeftPanel`/`ChatInput`/`MessageList` 仍存在编排过载与内联回调破坏 `memo`；③ `use-chat.ts`（892 行）充当 52 行 barrel 被 21 个模块引用，且存在 5 组循环依赖（最大 16 文件）与多套重复工具函数/`fetch` 绕过；④ `styles.css`（30,625 行）已超基线 30,247 行但因 `+5%` 缓冲未报警。
   - **9.1 [已完成 · 2026-12-10，`e5bf13c3`] P0 机械修复与护栏收紧**：
     - 后端：`server/universal/model-pricing.ts` 下沉至 `server/domains/model-pricing.ts`；`server/domains/turn-diff.ts`（622→550 行）拆出 `server/turn-diff-utils.ts`；`server/universal/universal-session.ts`（8,347→8,194 行）拆出 `server/universal/universal-model-stats.ts`。
     - 前端：`web/src/optimistic-queue.ts`（793→327 行）拆为 `-types`/`-core`/`-reconcile`；`DisplayBehaviorSection.tsx`（621→505 行）拆出 `DisplayFontScaleSection.tsx`；`DesktopAppSettings.tsx` 裸 `fetch` 改 `apiFetch`；新建 `web/src/device-center-client.ts` 收敛 6 套 `request<T>`；`web/src/format-bytes.ts` 统一 `formatBytes`/`formatBytesIec` 并补单测；`ToolCallExtras.tsx` 复用 `formatDuration`；扩展 `tests/unit/api-client-single-source.test.ts` 覆盖全 `web/src/`。
     - `use-chat.ts` 与样式基线：彻底拆除 `web/src/use-chat.ts` 52 行 barrel re-export 并加守卫；`web/src/styles.css`（30,625→30,167 行）抽离 `agy-usage.css` / `app-dialog.css` / `msg-select.css`，`STYLES_CSS_LINE_BASELINE` 收紧至 `30170` 精确零缓冲。
   - **9.2 [已完成低风险项 · 2026-12-10，`744e89af` 及后续] P1 按域渐进解耦与双端零循环依赖**：
     - **9.2a `App.tsx` 领域 hook 拆壳（已完成 4 个领域 hook）**：`App.tsx` 从 **2,706 → 2,005 行（-701 行）**，依次抽离 `web/src/hooks/useAppViewLayout.ts`（369 行）、`web/src/hooks/useAppAttachments.ts`（556 行）、`web/src/hooks/useAppUiSlots.ts`（188 行）、`web/src/hooks/useAppPluginRuntime.ts`（211 行），基线棘轮同步收紧至 `2010`；剩余 JSX 外壳（`AppChrome` / `ChatWorkspace`）按需推进。
     - **9.2b `RightPanel` `memo` 修复（已完成）**：`onAttach` / `onPreview` / `onNotice` / `onActiveTabChange` 及 `scmTab` 全部稳定化；`LeftPanel` / `ChatInput` / `MessageList` props 重塑因风险收益比偏低暂缓。
     - **9.2c 前后端运行时循环依赖双清零 + 守卫锁死（已完成）**：新建 `tests/unit/module-cycles.test.ts`（esbuild 类型擦除 + Tarjan SCC），前端 `web/src/`（抽离 `slot-icon.tsx`、`device-group-api.ts`）与后端 `server/`（抽离 `sandbox-paths.ts`、`desktop-clipboard-content.ts`、`hub-message-scrub.ts`）均已清零并锁定为 **0 组运行时循环依赖**。
     - **9.2d 样式治理（长期规范）**：新样式一律落 `web/src/styles/<domain>.css`（禁开 CSS Modules），`styles.css` 零缓冲只降不升。
   - **9.3 [P2 · 中长期 · 按业务节奏推进]**：
     - **`ChatState` 分域**：按 `web/src/chat/state-ownership.ts` 的 `host` / `engine` / `conversation` 三层逐步拆为轻量 `useSyncExternalStore` 子 store（先做 `host` 域试点），**不引入 Redux/Zustand/MobX**；
     - **Overlay 原语统一**：渐进收敛 `Modal.tsx` / `Dialog.tsx` / `AppDialog.tsx` 与 46 处 `createPortal` / 29 处手写 backdrop，仅在改动对应弹窗时迁移；
     - **`localStorage` 注册表**：新建 `web/src/storage-keys.ts` 统一导出 key 与 `readJson`/`writeJson`，改到哪块迁哪块；
     - **目录领域化**：新文件按 `chat/ composer/ markdown/ tool/ plugin/ terminal/ device/ group/ scm/ settings/` 落位，旧文件仅改动时顺手迁移；
     - **CI 接入浏览器回归**：将 `tests/mobile-touch-regression-test.mjs`（`npm run test:mobile-touch`）接入 CI nightly 或手动触发工作流；
     - **WS 运行时形状校验（可选）**：在 dev 模式对 `snapshot`/`message_delta` 等关键消息加轻量形状校验。
   - **第 9 步硬护栏（明确不做与保护项）**：
     - 严禁推倒重写 `MessageList.tsx` / `use-chat-scroll.ts` / 虚拟滚动；严禁引入重型状态管理框架；严禁整仓或新组件混入 CSS Modules；严禁在同一次提交里同时改“状态结构”和“UI 交互”；
     - 拆 `App.tsx` 与左右栏/消息区时严格保护既有定制交互（`web/src/swipe-drawer.ts` 的 `SWIPE_EDGE_RATIO = 0.5`、`MessageList` / `use-chat-scroll` 的 `isRecentUserScroll(400)`），改动前先查 `git log` 并用 `npm run test:mobile-touch` 实测验收。

10. **[P0、P1 10.2a 与 P2 低风险项已完成 · 2026-12-10] 后端架构深化、契约切片与宿主命令总线专项（分支：`feat/ui-agy-rules`）**：
    - **实测背景（2026-12-10）**：后端骨架（`protocol` → `contracts` → `domains` → 各引擎 → `routes` → `index`、零运行时循环依赖、`server/index.ts` 路由外置、`durable` 薄引擎样板）方向正确；当前存在 4 类结构性债务：① `DispatchSession`（195 成员/95 可选）与 `EngineService`（51 成员/33 可选）契约过胖；② 三引擎同名方法 121 个中 25 个完全同体、44 个薄包装，172/241 个 `ClientMessage` 实为宿主级但仍经 `cs.*` 转发；③ 三大巨型文件在 `+5%` 缓冲内“合法”漂移（`agent-service.ts` 17,830、`universal-session.ts` 8,194、`dsh-agent-service.ts` 6,146）；④ 存量兼容壳、重复小工具与生产零调用模块未清。
    - **10.1 [已完成 · 2026-12-10] P0 低风险机械清理与棘轮收紧**：
      - 删除 8 个死代码/兼容壳：`context-budget-runner.ts`、`context-budget.ts`、`skill-maintenance.ts`、`universal/turn-diff.ts`、`universal/billion-context-proxy.ts`、`universal/universal-attachments.ts`、`universal/engine-idle-timeout.ts`、`tests/unit/context-budget.test.ts`；
      - `workspace-sandbox` / `project-registry` / `quick-ask-context` 改从 `server/sandbox-paths.js` 取 `isSameOrSubpath`；
      - 收敛 `isRecord` / `compareVersions` / `clampThinkingLevelToAvailable` / `samePath` / `extractTargetPath` 至 `server/json-utils.ts` / `server/version-utils.ts` / `server/path-utils.ts` 并补 `tests/unit/shared-utils.test.ts`；
      - `LEGACY_SERVER_LINE_BASELINE` 收紧为精确小缓冲（+30 行）棘轮。
    - **10.2 [10.2a / 10.2b 沙盒试点已完成 · 10.2c 待推进] P1 契约切片与宿主命令总线**：
      - **10.2a [已完成] `DispatchSession` / `EngineService` 纯类型能力切片**：`DispatchSession` 拆为 8 个切片（`server/contracts/session-slices.ts` + `server/engine-service.ts`）、`EngineService` 拆为 3 个切片，扩展 `tests/unit/engine-interface-conformance.test.ts` 分组门禁；
      - **10.2b [沙盒单域试点已完成] 引入 `HostCommandContext` 宿主命令总线**：新增 `server/contracts/host-command-context.ts`（纯类型）、`server/routes/dispatch/host-command-bus.ts` 与 `server/routes/dispatch/dispatch-sandbox.ts`（承接沙盒 7 个命令）及 `tests/unit/host-command-sandbox.test.ts`；后续按序迁移模型/Provider → 文件 → 终端/后台 → 设置；
      - **10.2c [待推进] 切断 `agent-service.ts` 对 `device-center` 的反向依赖与净化 `contracts`**。
    - **10.3 [低风险项已完成 · 高风险项按业务顺手拆] P2 巨型对象拆分**：
      - **已完成**：`server/dispatch-domain-handlers.ts`（1,332 → **31 行**，拆为 8 个 `server/routes/dispatch/*.ts`）；`server/agent-service-daemon.ts`（1,792 → **1,400 行**，拆出 `daemon-shared-conversation.ts` / `daemon-plugin-chat.ts` / `daemon-scheduler.ts`，基线同步下调至 `1400`）；
      - **按业务顺手拆（暂不动）**：`server/device-center/hub.ts`、`server/plugins.ts`、`agy-acp.ts` / `codebuddy-acp.ts`。
    - **第 10 步硬护栏（明确不做）**：
      - 严禁推倒重写 `ClientSession` / `UniversalSession` / `DshAgentSession` 的流式、压缩、子代理核心逻辑；仅抽离有单测保护的边缘域，每步独立可回滚。
