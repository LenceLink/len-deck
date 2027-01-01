# `DispatchSession` 单域一次性端口化重构方案（DF-A3 ～ DF-A8）

> **编制日期**：2027-01-01  
> **前置依赖**：必须等 `DF-16`～`DF-20` 与 `DF-A1`～`DF-A2` 全部合入 `main` 且稳定上线后，再基于最新 `main` 切出执行（严禁与 `DF-A1`/`DF-A2` 并发修改）。  
> **归档目标路径**：待当前并行任务结束后移入 `/projects/len-deck-dev/docs/len/dispatch-session-domain-ports-plan-2027-01-01.md`。  
> **核心策略**：**「按单域一次性切净（零双轨 + 小爆炸半径）」**——每批只切 1 个域，在该批内一次性同步改完 `DispatchSession`、5 大引擎、`ws-dispatch` 路由与全部关联单测，并立即删除该域的旧扁平方法，合入即终态、绝不留双轨过渡税。

---

## 0. 现状实证与目标架构

### 实测 `DispatchSession` 8 切片成员分布
基于 `server/contracts/session-slices.ts` 与 `server/engine-service.ts` 静态实测：

| 切片 | 成员数 | 改造策略 | 目标批次 |
| --- | ---: | --- | --- |
| `CoreSession` | 23 | **保留在 `DispatchSession` 顶层**（核心会话生命周期：`prompt` / `abort` / `switchConversation` / `newChat` / `switchSession` / `snapshot` / `dispose` 等） | 保持不动 |
| `SandboxSession` | 10 | 切净为可选域端口 `sandbox?: SandboxPort` | **DF-A3** |
| `GoalPlanSession` | 13 | 切净为可选域端口 `goals?: GoalPlanPort` | **DF-A4** |
| `TerminalSession` | 17 | 切净为可选域端口 `terminals?: TerminalPort`（可抽标准实现复用） | **DF-A5** |
| `FileSession` | 18 | 切净为可选域端口 `files?: FilePort`（可抽标准实现复用） | **DF-A6** |
| `ModelProviderSession` | 31 | 切净为可选域端口 `models?: ModelProviderPort` | **DF-A7** |
| `CollaborationSession` + `SettingsPluginSession` | 31 + 53 | 拆为 `collaboration?: CollaborationPort` 与 `settings?: SettingsPluginPort` | **DF-A8** |

### 核心设计铁律（防增加其他引擎维护成本）
1. **整域全有或全无**：不支持某个域的引擎（如 Universal / Durable 不支持 `goals` 或 `sandbox`）只需不挂该端口属性（`undefined`），`ws-dispatch` 统一走 `DF-09` 的 `invokeSessionCapability` 兜底提示，无关引擎**零空壳、零改动**。
2. **公用公约数必填 + 单引擎特有方法标 `?`**：端口接口内，所有支持该域的引擎共有的核心方法为必填；仅单一引擎（如 Pi）特有的扩展方法（如 `createNativeCli?`）标 `?` 可选，确保新增单引擎特性时**绝不逼迫其他引擎跟着改代码**。
3. **跨引擎复用标准实现**：对于 `files`、`terminals`、`sandbox` 等低引擎耦合域，优先封装无引擎依赖的标准端口工厂（如 `createWorkspaceFilePort(host)`），让 Pi / DSH / Universal 一行挂载复用，从根源消除重复转发壳。
4. **零双轨**：每批合入前必须彻底删净该域在 `DispatchSession`、5 引擎与 `ws-dispatch` 上的旧扁平方法，不保留 `@deprecated` 兼容壳。

---

## 1. 六批次精确拆分（按爆炸半径由小到大）

### DF-A3：`SandboxSession`（10 成员）→ `session.sandbox?: SandboxPort`（首个样板批）
- **目标**：验证“单域一次性切净”全链路模板（契约 → 5 引擎 → `ws-dispatch` → `multi-engine` → `fake-session` → 单测）。
- **涉及文件**：
  - `server/contracts/session-slices.ts`（`SandboxSession` → `SandboxPort`）、`server/engine-service.ts`（`DispatchSession` 删 `extends SandboxSession`，增 `readonly sandbox?: SandboxPort`）
  - `server/routes/dispatch/dispatch-sandbox.ts`（切 `cs.sandbox?.xxx()` + 统一不支持提示）
  - `server/agent-service.ts`（删 10 个薄转发壳，挂 `readonly sandbox: SandboxPort`）、`server/dsh/dsh-agent-service.ts`、`server/universal/universal-session.ts`、`server/durable/*`、`server/multi-engine.ts`
  - `tests/helpers/fake-session.ts` 与所有调用旧 sandbox 方法的单测
- **分工**：主 Agent 改契约与 `ws-dispatch` + `fake-session`，`pi --worktree` 并行迁移各引擎与单测。
- **验收**：`typecheck` + `check:protocol` + `arch-boundaries`（下调 `agent-service.ts` 基线）+ `fake-session-sync` + `engine-capability-truth` + sandbox 相关单测 + `build:server` + `pi -t max` 终审。

---

### DF-A4：`GoalPlanSession`（13 成员）→ `session.goals?: GoalPlanPort`
- **涉及文件**：
  - `server/contracts/session-slices.ts`、`server/engine-service.ts`（增 `readonly goals?: GoalPlanPort`）
  - `server/routes/dispatch/dispatch-plan-schedule.ts` 及相关 WS 路由
  - `server/agent-service.ts`（删 13 个薄转发壳，直接透出 `pi-goal-plan` / `goalSvc` 组装端口）、其余引擎删空壳（如有）
  - `tests/helpers/fake-session.ts` 与 goal/plan 相关单测
- **验收**：同 DF-A3 + goal/plan 回归单测 + `pi -t max` 终审。

---

### DF-A5：`TerminalSession`（17 成员）→ `session.terminals?: TerminalPort`
- **设计重点**：
  - 公约数终端方法（`getTerminalManager`、`getTerminalCwd`、`listBgServers`、`killBackgroundServer`、`killAllBackgroundServers`、`setBackgroundKeep`、`cleanBackgroundLeftovers` 等）为必填；
  - Pi 特有原生 CLI 与后台脚本扩展（`newCliChat?`、`controlNativeCli?`、`getNativeCliConversation?`、`listProjectScripts?`、`startBgScript?`、`restartBgJob?`）标 `?` 可选；
  - 评估抽取公共 `createStandardTerminalPort(...)` 供 Pi / DSH / Universal 共享复用，减少三处重复壳。
- **涉及文件**：`server/engine-service.ts`、`server/routes/dispatch/dispatch-files.ts` / `dispatch-terminal*`、`server/boot/ws-hello-dispatch.ts`、Pi / DSH / Universal / Durable、`tests/helpers/fake-session.ts` 与终端/原生 CLI 单测。
- **验收**：`typecheck` + `check:protocol` + `arch-boundaries` + 终端/NativeCLI/后台任务全套单测 + `build:server` + `pi -t max` 终审。

---

### DF-A6：`FileSession`（18 成员）→ `session.files?: FilePort`
- **设计重点**：
  - 文件浏览/读写/搜索/Git/附件保存多半委托给 `WorkspaceFilesHost`，直接将其收口为标准 `FilePort` 实现，Pi / DSH / Universal 一行挂载复用，预计可同时大幅削减三大引擎文件体量。
- **涉及文件**：`server/contracts/session-slices.ts`、`server/engine-service.ts`、`server/routes/dispatch/dispatch-files.ts` / `dispatch-scm*`、Pi / DSH / Universal / Durable、`tests/helpers/fake-session.ts` 与文件/SCM/附件单测。
- **验收**：`typecheck` + `check:protocol` + `arch-boundaries` + 文件/SCM/路径边界单测 + `build:server` + `pi -t max` 终审。

---

### DF-A7：`ModelProviderSession`（31 成员）→ `session.models?: ModelProviderPort`
- **设计重点**：
  - Pi 侧直接复用已拆出的 `server/pi/pi-model-settings.ts`（`PiModelSettings`）作为 `ModelProviderPort` 主体，删除 `agent-service.ts` 上 31 个薄转发壳；
  - DSH / Universal 仅按自身支持能力实现对应端口，单引擎专有方法（如特定 auth/key 管理）标 `?` 可选；
  - **严格守卫**：换模型仍唯一走 `applySessionModel`，不破坏项目级模型与 key 恢复逻辑。
- **涉及文件**：`server/contracts/session-slices.ts`、`server/engine-service.ts`、`server/routes/dispatch/dispatch-models*`、`server/pi/pi-model-settings.ts`、Pi / DSH / Universal、`tests/helpers/fake-session.ts` 与模型/权限/供应商单测。
- **验收**：`typecheck` + `check:protocol` + `arch-boundaries` + 模型切换/持久化/多引擎隔离单测 + `build:server` + `pi -t max` 终审。

---

### DF-A8：`CollaborationSession`（31）+ `SettingsPluginSession`（53）收口
- **拆成两路并行切净**：
  - **路 1**：`collaboration?: CollaborationPort`（子代理、群组/Bot、问答、审批、画布/过户等协作接口）；
  - **路 2**：`settings?: SettingsPluginPort`（设置同步、插件桥接、MCP/技能/记忆等配置接口）；
  - 严禁触碰 `server/session-turns.ts` 唯一喂轮出口与压缩期投递门单源守卫。
- **验收**：`typecheck` + `check:protocol` + `arch-boundaries`（最终核对 `agent-service.ts`、`dsh-agent-service.ts`、`universal-session.ts` 三大文件净减行数）+ `delivery-gate-single-source` + `session-turn-single-source` + `subagent-notify` + `takeover-rollback-test` + `bot-private-execution` + `build:server` + `pi -t max` 终审。

---

## 2. 预期量化结果与止损门禁

### 预期收益
- `server/agent-service.ts` 有效行数从 ~7,500–8,900 进一步压降至 **~2,500–3,500 有效行**（彻底清除 170+ 个薄转发壳）；
- `server/dsh/dsh-agent-service.ts`、`server/universal/universal-session.ts` 同步剥离大量重复转发壳并复用 `FilePort` / `TerminalPort` 标准实现；
- `DispatchSession` 顶层从 ~180 个扁平方法收敛为 **~23 个核心会话方法 + 7 个强类型可选域端口**，彻底实现“整域全有或全无”的编译期防呆。

### 止损与安全红线（遵循 `dev-flow`）
1. **单批单域、零双轨**：每批只切 1 个域且必须在当批删净该域旧扁平方法；严禁跨批合并或留下半迁移双轨代码；
2. **动态反射排查必做**：每批开始前必须全仓 `rg` 扫描目标方法名（含 `tests/`、`plugins/`、`server/multi-engine*`、`server/agent-service-daemon.ts`、`server/device-center/*`），彻底清查 `(cs as any)[...]` 与 `fakeClientSession` 覆写点；
3. **收益/风险熔断**：首个样板批 **`DF-A3`（`sandbox`）** 跑完后，必须复盘单批改造成本、单测适配工作量与净减行数；若发现因隐性动态调用过多导致维护成本反而上升，立即暂停后续 `DF-A4`～`DF-A8` 并汇报用户重新拍板。
4. **全量终审与上线**：6 批全部合入 `main` 后，跑全量 `typecheck`、`npm run build`、核心单测套件与 `pi -t max` 跨批集成复核，确认无误后按 `delayed-service-restart.md` 延时重启 `len-deck.service` 上线。
