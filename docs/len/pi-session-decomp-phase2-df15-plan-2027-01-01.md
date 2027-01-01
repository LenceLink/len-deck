# Pi 引擎 `ClientSession` 二期深度拆层与 `DispatchSession` 分域重构方案（`DF-15.1` ～ `DF-15.4`）

> 编写日期：2027-01-01
> 基线提交：`ec174ab5d`（`DF-00` ～ `DF-14` 全部完成合入后）
> 前置文档：`docs/len/pi-session-decomp-plan-2026-12-31.md`
> 适用流程：严格按 `dev-flow` 八步研发流程逐批执行（`DF-15.1` → `DF-15.2` → `DF-15.3` → `DF-15.4`）

---

## 一、目标与设计原则

在一期 `DF-13.0` ～ `DF-13.8` 将 `server/agent-service.ts` 从 `16,213` 有效行压降至 `10,189` 有效行（拆出 26 个 `server/pi/*` 协作者，单文件均 ≤ 586 有效行、零反向引用、零循环）的基础上，二期目标是在**同时兼顾可维护性、可扩展性与运行时性能**的前提下，彻底解决剩余大块业务逻辑、闭包胶水与扁平转发壳问题，将 `server/agent-service.ts` 收口为 **`≤ 2,000` 有效行的纯薄门面**。

核心设计原则（拒绝“为了拆而拆”）：
1. **可维护性**：把剩余高复杂度、高竞态方法（会话切换/创建/重置、快照与列表投影、后台事件桥接）拆成职责单一、单文件 ≤ 600 有效行、可独立单测的协作者。
2. **可扩展性**：通过 `DispatchSession` 按域暴露只读子服务句柄，根治“每新增一个模型/设置/MCP/插件命令都要同步改 `ClientSession` / `UniversalSession` / `DshClientSession` 三个巨型类”的结构性痛点。
3. **性能**：以构造期只读 `PiCoreContext` 替换 15 个每次调用动态分配闭包对象的 `buildPi*Deps()`，并让 `ws-dispatch` 绕过门面薄转发壳直调子服务，减少调用栈层级与 GC 压力。

---

## 二、当前实测底数（基线 `ec174ab5d`）

对 `server/agent-service.ts`（`11,201` 物理行 / `10,189` 有效行）的 AST 与源码分布实测如下：

| 组成模块 | 规模（物理行） | 说明 |
| --- | --- | --- |
| 顶部 import 与历史兼容 re-export（L1–L882） | `882` 行 | 包含部分已无外部引用的历史转发导出 |
| 会话创建 / 切换 / 重置 / 目录 / 队列 / 投递 | `5,106` 行 | 最大头；含 `switchSession`（432L）、`newChat`（269L）、`performForceResetConversation`（170L）、`switchConversation`（98L）、`removeConversation`（96L） |
| 快照 / 轻状态 / 消息窗口 / 后台通知 / 子代理交接 | `2,523` 行 | 含 `emitConversations`（173L）、`buildLightState`（160L）、`handoffSubagent`（159L）、`notifyBackgroundJobDone`（74L） |
| `buildPi*Deps()` / `get pi*` 胶水（20 个方法） | `706` 行 | 每次调用动态分配含 20～40 个箭头函数闭包的依赖对象 |
| 构造 / 销毁 / 终端 / 插件审批 / 模型设置薄转发壳 | `~1,980` 行 | `constructor`（259L）、`static create`（223L）、`dispose`（118L）及 200+ 个 3～15 行转发壳 |

关联影响面实测：
- 实现 `DispatchSession` 的跨引擎类共 3 个：`server/agent-service.ts`（`ClientSession`）、`server/universal/universal-session.ts`（`UniversalSession`）、`server/dsh/dsh-agent-service.ts`（`DshClientSession`）。
- 直接引用 `ClientSession` 的测试文件共 `118` 个（部分使用 `Object.create(ClientSession.prototype)` 假体）。

---

## 三、四批次 `dev-flow` 实施蓝图

> 每批必须独立走完 `dev-flow` 步骤 1～8：干净工作区记录 `BASE_SHA` → 计划深审 → 核心主做 + 边界清晰的并行 `pi --worktree` → 主 Agent 逐路精读 diff 并单独 commit → `pi -t max` 独立只读终审（受限于通道不可用时严格按 `dev-flow` 硬门禁执行）→ 修复再审 → `typecheck` + 守卫与回归单测 + 构建 → `dev` 合入 `main`（`--ff-only`）并推送。

### 批次 `DF-15.1`：共享 `PiCoreContext` 去胶水 + 清理无用顶部 re-export
- **目标**：消除 `buildPi*Deps()` 临时闭包分配，收口无外部引用的历史 re-export。
- **允许改动边界**：
  - 新建 `server/pi/pi-core-context.ts`（Layer 1，≤ 600 有效行）：定义稳定只读核心上下文接口与惰性构造辅助，兼容未走构造函数的 `Object.create` 测试假体；
  - 更新 `server/pi/*` 既有 26 个协作者接收 `PiCoreContext`（或其只读子视图），删除 `server/agent-service.ts` 中 15 个 `buildPi*Deps()`；
  - 扫描全仓引用，清理 `server/agent-service.ts` L1–L882 中零外部引用的历史 re-export（有外部调用的保持不变）；
  - 同步下调 `tests/unit/arch-boundaries.test.ts` 中 `agent-service.ts` 基线并登记 `pi-core-context.ts` 至 `PI_LAYER1`。
- **执行分流**：
  - 主 Agent：`pi-core-context.ts` 设计落盘与 `ClientSession` 接线（单独 commit）；
  - `pi --worktree`（≤ 2 路）：批量迁移 26 个 `server/pi/*` 协作者签名与调用点。
- **预计收敛**：`10,189 → ~9,100` 有效行；消除热路径临时依赖对象分配。

---

### 批次 `DF-15.2`：拆出会话切换/创建引擎 & 会话目录管理
- **目标**：抽离剩余复杂度与竞态最高的会话生命周期路由及目录管理逻辑。
- **允许改动边界**：
  - 新建 `server/pi/pi-session-create.ts`（Layer 2，≤ 600 有效行）：承载 `newChat`、`performForceResetConversation` 及新建会话模型/思考级别/工作区校验；
  - 新建 `server/pi/pi-session-switch.ts`（Layer 2，≤ 600 有效行）：承载 `switchSession`、`switchConversation`、`removeConversation` 及跨会话切换状态清理；
  - 新建 `server/pi/pi-session-catalog.ts`（Layer 2，≤ 600 有效行）：承载会话列表加载/缓存、重命名、置顶、归档、外置运行态汇总；
  - 同步登记至 `PI_LAYER2` 并压低 `arch-boundaries.test.ts` 零缓冲基线。
- **执行分流**：
  - 主 Agent：`pi-session-create.ts` 与 `pi-session-switch.ts`（涉及 `workspace-queue`、会话退役与 `fork-session-rollback` 核心红线）；
  - `pi --worktree`（1 路）：`pi-session-catalog.ts` 拆出与定向单测。
- **预计收敛**：`~9,100 → ~6,200` 有效行。

---

### 批次 `DF-15.3`：拆出快照/状态投影 & 后台通知/投递桥接
- **目标**：分离高频只读投影与外部任务/终端/子代理回流通知。
- **允许改动边界**：
  - 新建 `server/pi/pi-state-projection.ts`（Layer 2，≤ 600 有效行）：承载 `buildLightState`、`emitConversations`、`snapshotForConversation`、`streamingSummariesAll` 与消息窗口投影；
  - 新建 `server/pi/pi-background-bridge.ts`（Layer 3，≤ 600 有效行）：承载 `notifyBackgroundJobDone`、`notifyTerminalBashDone`、`notifyTerminalIdle`、`handoffSubagent`、`recycleFinishedSubagents`、`recordSubagentRunStart`、`syncSubagentLedger`；
  - 可选同步拆出 `server/pi/pi-delivery-gate.ts`（Layer 2，≤ 600 有效行）：若外迁投递门（`deliverFromOutside` / `commitIntent` / `parkGatedPrompt` / `reportDroppedIntent`），必须同步更新 `tests/unit/delivery-gate-single-source.test.ts` 与 `tests/unit/session-turn-single-source.test.ts` 的单源扫描范围，确保 `isCompacting` 与喂轮出口守卫计数严格不变；
  - 同步登记至 `PI_LAYER2` / `PI_LAYER3` 并压低 `arch-boundaries.test.ts` 基线。
- **执行分流**：
  - 主 Agent：`pi-background-bridge.ts` 与投递门外迁（强关联并发状态机与单源守卫）；
  - `pi --worktree`（1 路）：`pi-state-projection.ts` 拆出与快照一致性单测。
- **预计收敛**：`~6,200 → ~3,800` 有效行。

---

### 批次 `DF-15.4`：`DispatchSession` 按域拆接口 + 清理 200+ 转发壳（收官）
- **目标**：重构 `DispatchSession` 扁平接口为按域子句柄，根治三引擎重复转发壳问题。
- **允许改动边界**：
  - `server/engine-service.ts`：定义按域只读子接口并挂载至 `DispatchSession`：
    - `readonly models: ModelDispatchApi`（provider / model / OAuth / key 管理）
    - `readonly settings: SettingsDispatchApi`（settings / preset / approval rules / subagent templates）
    - `readonly mcp: McpDispatchApi`（MCP server CRUD / OAuth / reload）
    - `readonly plugins: PluginDispatchApi`（插件启停 / 工具开关）
    - `readonly terminals: TerminalDispatchApi`（终端查询 / 控制 / 原生 CLI 控制）
    - `readonly files?: WorkspaceFilesSessionApi`（按需保留或统一挂载）
  - `server/boot/ws-dispatch*.ts` 与相关路由文件：改由 `session.<domain>.*` 直接分发；
  - 同步适配 3 个实现类：
    - `server/agent-service.ts`（`ClientSession`）：移除 200+ 个 3 行机械转发壳，仅保留门面构造/销毁、核心状态持有与会话主生命周期；
    - `server/universal/universal-session.ts`（`UniversalSession`）：暴露同构分域句柄；
    - `server/dsh/dsh-agent-service.ts`（`DshClientSession`）：暴露同构分域句柄；
  - 迁移存量单测中直接调用旧扁平方法的调用点（预计 30～50 个测试文件）；
  - 同步压低 `arch-boundaries.test.ts` 中 `agent-service.ts` 基线至 **`≤ 2,000` 有效行**。
- **执行分流**：
  - 主 Agent：`server/engine-service.ts` 契约定义 + `ws-dispatch` 路由层切换（先提交为基线）；
  - `pi --worktree`（2 路并行）：
    - 路 A：`ClientSession` + `UniversalSession` + `DshClientSession` 三引擎分域实现与转发壳清理；
    - 路 B：受影响存量单测批量迁移适配。
- **预计收敛**：`~3,800 → ≤ 2,000` 有效行。

---

## 四、通用工程红线与验收清单

### 1. 2 核宿主机执行纪律
- `pi-delegate` 并发 worktree 严格 `≤ 2` 路；
- **禁止** worktree 子代理在 worktree 内运行全量 `npm run typecheck`（仅跑 `prettier` 与定向 `vitest`），全量 `typecheck` 统一由主 Agent 在步骤 4 合入后利用缓存串行运行；
- 重型命令（`typecheck` / `vitest` / `build`）严禁并发，均加 `nice -n 10 ionice -c 3`，`vitest` 必须带 `--maxWorkers=1`。

### 2. 每批必跑硬门禁
```bash
# 1. 全量类型检查（6 个 tsconfig 零错误）
nice -n 10 ionice -c 3 npm run typecheck

# 2. 架构边界与单源红线守卫
nice -n 10 ionice -c 3 npx vitest run --maxWorkers=1 \
  tests/unit/arch-boundaries.test.ts \
  tests/unit/delivery-gate-single-source.test.ts \
  tests/unit/session-turn-single-source.test.ts \
  tests/unit/tool-registration.test.ts \
  tests/unit/permission-persistence.test.ts \
  tests/unit/workspace-queue.test.ts \
  tests/unit/takeover-rollback-test.test.ts \
  tests/unit/subagent-notify.test.ts \
  tests/unit/fork-session-rollback.test.ts \
  tests/unit/bot-private-execution.test.ts \
  tests/unit/df13-8-pi-decomp-summary.test.ts

# 3. 构建验证（DF-15.1～15.3 跑 build:server；DF-15.4 额外跑 check:protocol + 跨引擎单测 + 全量 npm run build）
nice -n 10 ionice -c 3 npm run build:server
```

### 3. 独立终审与降级门禁
- 每批步骤 5 必跑 `pi-run.mjs -D -T read,grep,find,ls -t max` 独立只读终审；
- 若子代理通道全部不可用：
  - 单批交互执行：停在步骤 5 询问用户，严禁静默降级自审；
  - 预先授权的连续多批执行：按「强制 5 项清单自审」推进，并将 `{ batch, base_sha, head_sha, reason }` 写入 `/tmp/dev-flow-pending-audit.json`，待通道恢复后统一补审。

---

## 五、预期最终收益汇总

| 维度 | 改造前（`ec174ab5d`） | 改造后（`DF-15.4` 完成） |
| --- | --- | --- |
| `server/agent-service.ts` 有效行数 | `10,189` 行 | **`≤ 2,000` 行** |
| `server/pi/*` 协作者体系 | 26 个模块 + 15 个动态闭包 `buildPi*Deps()` | ~32 个职责单一模块（全 ≤ 600L）+ 零闭包分配 `PiCoreContext` |
| 跨引擎扩展成本 | 新增设置/模型/MCP 命令需改 3 个引擎主类转发壳 | `ws-dispatch` 按域直调子服务，零引擎主类改动 |
| 运行时热路径 | 每次调用重建依赖闭包 + 门面二次转发 | 共享只读上下文 + 路由直调子服务 |
