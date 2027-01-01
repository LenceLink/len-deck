# `server/agent-service.ts` 净收益拆解方案（DF-A1 ～ DF-A2）

> **编制日期**：2027-01-01  
> **状态**：`dev-flow` 改造方案（已按 ROI 与维护成本门禁裁剪，仅保留**不增加其他引擎维护成本**的净减负改造）  
> **当前基线**：`main @ d06bac6ed`，`server/agent-service.ts` 为 **9,908 物理行 / 8,946 有效行**（较初始 16,225 有效行已净减 7,279 行 / -44.9%，已拆出 29 个 `server/pi/*` 协作者）。

---

## 0. 改动目标与非目标（明确裁剪项）

### 改动目标（仅保留净收益、零新增跨引擎税的两批）
1. **DF-A1（跨 5 引擎净减负）**：
   - 将 **100% 引擎无关、零反向钩子** 的 3 组宿主级能力（`commands`、`bg-servers`、`updates`）下沉为 `ws-dispatch` 旁的共享 Host 服务，从 Pi / DSH / Universal 同步删除重复实现与空壳；
   - 将 `server/boot/ws-hello-dispatch.ts:314-400` 线性 8+10 路派发收敛为 `Map<ClientMessage["type"], Handler>` O(1) 路由表。
2. **DF-A2（纯 Pi 内部去胶水）**：
   - 引入强类型 `PiSessionCore` 状态袋，先对 `buildPiStateProjectionDeps` 单域试点，验证净收益为正后再按域逐步淘汰 `REFS_*` 字符串反射与 20+ 个 `buildPi*Deps()` 装配胶水。

### 明确非目标（已裁剪：会增加维护成本的改造，不做）
- **不做“域端口化”（原阶段 C，如 `session.goals` / `session.terminals` 嵌套子对象）**：双轨过渡期需同时维护新旧两套调用并迫使 DSH / Universal / Durable 跟随改接口与测试假体，会显著增加其他引擎维护成本，属于高成本低回报改造。
- **不强行剥离半耦合能力（如 `setSettings`）**：`setSettings` 需要同步刷新各引擎内部 `session`/`model`/`permission` 状态，硬抽到共享层反而需要向各引擎反向注入回调钩子，净增复杂度。
- **不追求“压到 2,000 行”的虚荣指标**：保留 `DispatchSession` 现有稳定扁平契约，不为凑行数做破坏性重写。

---

## 1. DF-A1：剥离纯宿主能力 + WS O(1) 路由表（`dev-flow` 计划）

### 1.1 实证问题与目标范围
当前 3 组纯宿主能力在多引擎里重复实现甚至被迫写空壳：
- `commands`（`listCommands` / `saveCommands`）：重复分布在 `server/agent-service.ts:9763-9775`、`server/dsh/dsh-agent-service.ts:3827-3836`、`server/universal/universal-session.ts:4361-4375`；调用点在 `server/routes/dispatch/dispatch-settings.ts:127,130`、`server/routes/ws-engine-routes.ts:298`、`server/boot/ws-hello-dispatch.ts:544`。
- `bg-servers`（`listBgServers` / `killBackgroundServer`）：重复分布在 `server/agent-service.ts:7892-7925`、`server/dsh/dsh-agent-service.ts:2607-2620`、`server/universal/universal-session.ts:3611-3625`；调用点在 `server/routes/dispatch/dispatch-files.ts:192,198`、`server/boot/ws-hello-dispatch.ts:549`。
- `updates`（`checkUpdatesAll` / `checkPluginUpdates`）：`server/agent-service.ts:5989-6163`、`server/dsh/dsh-agent-service.ts:4048`、`server/universal/universal-session.ts:4430`（空壳 `{}`）；调用点在 `server/routes/ws-dispatch-routes.ts:366,372-373`。
- WS 派发主链：`server/boot/ws-hello-dispatch.ts:314-400` 每条消息构造 `baseCtx/sendCtx` 后线性穿透 8 次 `dispatchHostCommand` + 10 个 handler。

### 1.2 核心设计方案
1. **新建共享宿主服务** `server/domains/host-capabilities.ts`（≤ 400 有效行，零引擎依赖）：
   - 统一承载 `handleListCommands` / `handleSaveCommands`、`handleListBgServers` / `handleKillBackgroundServer`、`handleCheckUpdatesAll` / `handleCheckPluginUpdates`；
   - 仅读取纯宿主依赖（`dataDir`、`cwd`、`pluginMgr`、`send`），**严禁反向回调引擎内部状态**。
2. **接线与清理**：
   - 将上述 `dispatch-settings.ts`、`dispatch-files.ts`、`ws-dispatch-routes.ts`、`ws-engine-routes.ts`、`ws-hello-dispatch.ts` 全部切到共享宿主服务；
   - 从 `server/agent-service.ts`、`server/dsh/dsh-agent-service.ts`、`server/universal/universal-session.ts` 及 `server/engine-service.ts`（`TerminalSession` 等切片）同步移除对应重复方法与空壳（确保全仓无外部调用点后删除；若存在公开测试调用则先迁测试）。
3. **WS O(1) 路由表**：
   - 在 `server/boot/ws-hello-dispatch.ts`（或拆出 `server/routes/dispatch/ws-dispatch-table.ts` ≤ 300 行）将 `dispatchToSession` 改为按 `msg.type` 的 `Map` O(1) 查找，保留原有全部消息处理顺序与未命中兜底语义。

### 1.3 子任务拆分与执行归属
| 路 | 负责范围 | 文件边界 | 执行归属 |
| --- | --- | --- | --- |
| **路 1（内核先做）** | 新建 `server/domains/host-capabilities.ts` + 接入 `dispatch-*` / `ws-hello-dispatch.ts` O(1) 路由表 | `server/domains/host-capabilities.ts`、`server/boot/ws-hello-dispatch.ts`、`server/routes/dispatch/*.ts`、`server/routes/ws-*.ts` | **主 Agent**（涉及 WS 主派发链与协议兼容） |
| **路 2（并行清理）** | 删除 3 大引擎重复实现与空壳、更新 `engine-service.ts` 与 `arch-boundaries` 基线、补单测 | `server/agent-service.ts`、`server/dsh/dsh-agent-service.ts`、`server/universal/universal-session.ts`、`server/engine-service.ts`、`tests/unit/arch-boundaries.test.ts`、`tests/unit/df-a1-host-capabilities.test.ts` | **`pi --worktree`**（边界清晰） |

### 1.4 验收命令与止损红线
- **验收**：
  1. `nice -n 10 ionice -c 3 npm run typecheck`（6 tsconfig 零错误）
  2. `nice -n 10 ionice -c 3 npm run check:protocol`
  3. `nice -n 10 ionice -c 3 npx vitest run --maxWorkers=1 tests/unit/arch-boundaries.test.ts tests/unit/df-a1-host-capabilities.test.ts tests/unit/engine-capability-truth.test.ts tests/unit/fake-session-sync.test.ts`
  4. `nice -n 10 ionice -c 3 npm run build:server`
  5. `pi -t max` 独立只读终审零 P0/P1。
- **收益实证与止损红线**：
  - 必须实测：Pi / DSH / Universal 三文件有效行数均净下降，且共享层**零引擎回调钩子**；
  - 若实测任一项（如 `updates`）实际强依赖某引擎私有状态而必须反向传钩子，**立即从本批剔除该项，仅交付 100% 纯宿主项**。

---

## 2. DF-A2：Pi 内部 `PiSessionCore` 状态袋试点（`dev-flow` 计划）

### 2.1 目标与范围（对其他引擎 100% 零影响）
- **目标**：消除 `server/agent-service.ts:878-917` 的 19 组字符串 `REFS_*` 反射与 `Object.defineProperty` 隐式 getter，让 Pi 协作者依赖回归编译期强类型检查，并回收装配胶水。
- **严格试点先行**：首批只迁移 `buildPiStateProjectionDeps`（`agent-service.ts:5080`，约 77 行）与 `buildPiSessionSwitchDeps`（`agent-service.ts:9266`，约 73 行），验证净收益后再决定是否分批迁完其余 17 个 builder。

### 2.2 核心设计方案
1. 新建 `server/pi/pi-session-core.ts`（Layer 1，≤ 250 有效行）：
   - 定义强类型 `PiSessionCore` 接口与创建器，显式聚合核心状态引用与窄 accessor（`convs`、`activeId`、`cwd`、`roots`、`stateStore`、`settingsSvc`、`planManager`、`markerSvc`、`goalSvc`、`files`、`emit` 等）；
   - 不改 `ClientSession` 对外任何公开签名，不动 `DispatchSession`，**对 DSH / Universal / Codex / Durable 完全不可见**。
2. 迁移 `server/pi/pi-state-projection.ts` 与 `server/pi/pi-session-switch.ts` 接收 `core: PiSessionCore` + 少量域专属操作；删除 `REFS_STATE_PROJECTION`、`REFS_SESSION_SWITCH` 及对应的两个 70+ 行 `buildPi*Deps()` 工厂。
3. 兼容 `fakeClientSession()`（`tests/helpers/fake-session.ts`），确保既有单测零破坏。

### 2.3 子任务拆分与执行归属
| 路 | 负责范围 | 文件边界 | 执行归属 |
| --- | --- | --- | --- |
| **路 1** | 新建 `server/pi/pi-session-core.ts` 并在 `ClientSession` 挂载 `getCore()` | `server/pi/pi-session-core.ts`、`server/agent-service.ts`、`tests/unit/arch-boundaries.test.ts` | **主 Agent** |
| **路 2** | 迁移 `pi-state-projection.ts` + `pi-session-switch.ts` 消费 `PiSessionCore` 并补单测 | `server/pi/pi-state-projection.ts`、`server/pi/pi-session-switch.ts`、`server/agent-service.ts`、`tests/unit/df-a2-pi-session-core.test.ts` | **`pi --worktree`** |

### 2.4 验收命令与止损红线
- **验收**：
  1. `nice -n 10 ionice -c 3 npm run typecheck`
  2. `nice -n 10 ionice -c 3 npx vitest run --maxWorkers=1 tests/unit/arch-boundaries.test.ts tests/unit/df-a2-pi-session-core.test.ts tests/unit/df15-1-pi-core-context.test.ts tests/unit/elsewhere-dedup.test.ts tests/unit/switch-conversation-fast.test.ts tests/unit/fake-session-sync.test.ts`
  3. `nice -n 10 ionice -c 3 npm run build:server`
  4. `pi -t max` 独立只读终审零 P0/P1。
- **收益实证与止损红线**：
  - 试点完成后必须核对：`agent-service.ts` 净减行数明显大于新增胶水，且未增加 `fakeClientSession()` 维护复杂度；
  - 若试点发现因单测直接 monkey-patch `cs.xxx` 导致 `PiSessionCore` 仍需大量代理包装、净收益不明显，**立即止损回退，不扩面到其余 17 个 builder**。

---

## 3. 与全仓方案的排期关系
- 建议先推进 `docs/len/len-high-roi-architecture-plan-2027-01-01.md`（`DF-16` ～ `DF-20`，直接带来用户性能与稳定性收益）；
- 随后按需执行 **DF-A1**（跨引擎净减负，零适配税），再视试点评估执行 **DF-A2**。
