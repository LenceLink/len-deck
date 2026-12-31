# Pi 引擎 `server/agent-service.ts` 彻底拆层专项计划（2026-12-31）

> **所属总手册**：[`len-architecture-df-batches-2026-12-31.md`](len-architecture-df-batches-2026-12-31.md)（本专项取代原 `DF-13a/b/c`，扩展为 **`DF-13.0`～`DF-13.8` 共 9 次独立 `df` 流程**）  
> **关联总方案**：[`len-architecture-optimization-plan-2026-12-30.md`](len-architecture-optimization-plan-2026-12-30.md)（`OPT-H1b` 彻底治本版）  
> **核对基线**：`server/agent-service.ts` 当前 **17,509 物理行 / 16,225 有效行 / 600 个类成员**；宿主机 `oracle-arm`（2 核 / 11 GiB）  
> **最终目标**：将 `server/agent-service.ts` 压缩为 **~1,800～2,800 物理行**的 `ClientSession` 薄门面（压缩 84%～90%），拆出 **18～25 个 200～550 行、单向无环、可独立单测**的 `server/pi/*` 协作者模块（总代码量保持持平或微增 5%～12%）。

---

## 一、三维度架构设计原则（可维护性 × 可扩展性 × 性能）

### 1.1 可维护性硬约束（杜绝“50 字段 God Context 假拆”）

1. **所有权单一，禁止跨层乱改共享字段**：
   - `convs` Map 与 `activeId` 的**写入权**只归 `pi-session-ops`（会话表管理），其余模块只能通过只读查询接口访问；
   - 严禁把 `ClientSession` 上的 50 个私有方法塞进巨型 `ctx` 回调袋；每个协作者的依赖接口成员数硬上限 **≤ 20 个**（参考既有 `server/domains/session-core/`：`snapshot-scheduler-host.ts` 10 个、`settings-preset-host.ts` 11 个）。
2. **严格单向分层，零反向依赖**：
   - `server/pi/*` **严禁**任何形式导入 `../agent-service.js`（含 `import type` 与动态 `import()`）；
   - 单文件硬上限 **≤ 600 有效代码行**（大域自然拆成 2～4 个内聚文件），由 `tests/unit/arch-boundaries.test.ts` 强制守卫。
3. **跨层解耦靠窄生命周期事件，不滥用 pub/sub**：
   - `pi-client-events.ts` 只承载 **≤ 8 种低频生命周期事件**（`conv_created`、`conv_disposed`、`active_changed`、`turn_started`、`turn_finished`、`model_changed`、`cwd_changed`、`compaction_state_changed`）；
   - 禁止把业务控制流、返回值依赖或审批/投递同步决策塞进事件总线。

### 1.2 可扩展性硬约束（对接多引擎与插件生态）

1. **声明式注册取代巨型 `if/switch` 拼接**：
   - `makeRuntimeFactory`（当前 732L）拆分为“SDK runtime 构造 + 声明式工具提供者注册表 `PiToolContributor[]`”，新增内置/插件工具只需登记贡献者，不再改工厂主函数；
   - `onEvent`（当前 754L）按 `AgentSessionEvent["type"]` 拆分为表驱动处理器，新增事件类型零侵入主循环。
2. **跨引擎共性优先上收 `server/domains/session-core/`**：
   - 凡与 `server/universal/`、`server/dsh/` 共享的模式（如审批/提问队列、工具门控、历史操作抽象），在拆离时预留零引擎名接口，满足条件直接沉淀进 `server/domains/session-core/`（延续 `RoomHubCore` / `SnapshotEmitter` / `WorkspaceFilesHost` 范式）。
3. **继续严守既有唯一单源**：
   - 喂一轮唯一出口仍走 `server/session-turns.ts`；
   - 压缩期投递仍走 `server/conversation-delivery.ts`；
   - 工作区写操作仍走 `server/workspace-queue.ts`；
   - 外部调用方与历史测试通过 `server/agent-service.ts` 既有导出签名保持 **100% 向后兼容**。

### 1.3 性能硬约束（零回退，为单点优化铺路）

1. **高频流式热路径直连，禁走通用事件总线**：
   - `message_delta`、`thinking_delta`、`tool_call_delta` 等逐 token 回调直接走窄函数引用（`onStreamDelta` / `emit`），禁止经由 `EventEmitter` 广播、禁止在逐片回调里创建临时闭包或浅拷贝大对象。
2. **零额外深拷贝与序列化**：
   - 协作者之间传递 `Conversation`、`UiMessage[]`、快照帧一律传只读引用（`Readonly<...>`），严禁为“隔离”引入 `structuredClone` 或 `JSON.parse(JSON.stringify(...))`；
   - 保留 `DF-06` 落地的多 viewer 快照共享（`snapshotForConversation` 按 `conv + rev` 缓存）。
3. **消除全局静态共享导致的内存残留与锁竞争**：
   - 移除 `agent-service.ts:726` `static mcpProjects` 与 `:14419` `static convFileMtimeCache` 全局静态状态，改为实例级生命周期管理，在 `dispose()` 时确定性释放。
4. **性能回归红线**：
   - 每涉及 Layer 2（`pi-event-sink`、`pi-prompt-runner`、`pi-session-ops`）的批次，必须跑 `tests/unit/serialize-streaming-performance.test.ts` 并对比流式序列化耗时，**严禁出现可观测退化**。

---

## 二、目标分层与目录蓝图（`server/pi/`）

```text
Layer 4  server/agent-service.ts（目标 ~1,800～2,800 物理行）
         └─ ClientSession 薄门面：依赖装配、create()/dispose()、DispatchSession 接口薄转发、兼容 re-export

Layer 3  垂直业务编排层（仅依赖 Layer 1/2，同层模块禁止互相 import）
         ├─ pi-interaction.ts          （工具审批、提问队列、pageCall/phoneCall、TUI overlay）
         ├─ pi-native-cli.ts           （NativeCli 绑定、事件、控制与远程清理）
         ├─ pi-goal-plan.ts            （Goal / PlanMode / DelegateMode 编排）
         ├─ pi-subagent-spawn.ts       （子代理模板装配、spawn、预算控制）
         ├─ pi-subagent-lifecycle.ts   （账本同步、完成回收、批量关闭）
         └─ pi-subagent-comm.ts        （父子通知、通信工具宿主、consult）

Layer 2  核心会话与轮次引擎层（仅依赖 Layer 1，严禁依赖 Layer 3）
         ├─ pi-runtime-factory.ts      （SDK AgentSessionRuntime 创建与绑定）
         ├─ pi-tool-registry.ts        （声明式工具贡献者装配，拆自 makeRuntimeFactory）
         ├─ pi-event-sink.ts           （AgentSessionEvent 主路由与流式热路径）
         ├─ pi-event-handlers.ts       （工具/压缩/重试/错误等非热路径事件处理器）
         ├─ pi-prompt-runner.ts        （附件/引用/视觉桥接/投递门/喂轮编排）
         ├─ pi-session-lifecycle.ts    （newChat / switchSession / persist / forceReset）
         ├─ pi-session-dismiss.ts      （dismissConversation / vacateActive / 退役清理）
         ├─ pi-session-takeover.ts     （过户事务回滚 / 共享观战 / attach_conversation）
         └─ pi-history-ops.ts          （forkSession / rollbackSession / editMessage / deleteMessage / compacted）

Layer 1  共享状态与基础服务容器（最底层，零业务逻辑）
         ├─ pi-client-state.ts         （收口 ClientSession 核心状态容器与只读查询视图）
         ├─ pi-client-events.ts        （≤ 8 种低频生命周期事件的强类型内部总线）
         ├─ pi-mcp-host.ts             （实例级 MCP 管理，去除 static mcpProjects）
         ├─ pi-housekeeper.ts          （3 个定时清理器与 file mtime 实例缓存，支持确定性 dispose）
         └─ pi-model-settings.ts       （模型/思考级别/设置/命令/技能/扩展错误计数）
```

---

## 三、结合 `dev-flow` 的 9 批次执行路线（`DF-13.0`～`DF-13.8`）

> **排期定位**：所有性能与稳定性高 ROI 批次（`DF-01`～`DF-06`、`DF-08`）完成后启动本专项；**每次严格走完 `dev-flow` 步骤 1～8、独立验证、合入 `main` 并推送**，绝不跨批堆积 diff。  
> **通用宿主机纪律**：继承主手册 §1.2（2 核机器，子代理并发 ≤ 2 路，`vitest --maxWorkers=1`，重型命令串行且 `nice -n 10 ionice -c 3`，后端批次构建用 `npm run build:server`，交付时提示手动重启 `len-deck.service`）。

| 批次        | 所属阶段 | 拆离目标                                                                                                             | 预计 `agent-service.ts` 物理行 | 风险 / 步骤 2 门禁                           | 实施分工                                                                             |
| ----------- | -------- | -------------------------------------------------------------------------------------------------------------------- | -----------------------------: | -------------------------------------------- | ------------------------------------------------------------------------------------ |
| **DF-13.0** | Phase 0  | 建 `server/pi/*` 架构守卫 + 补齐黑盒回归网（不拆生产代码）                                                           |                 17,509（不变） | 🟢 低 / 默认直通                             | 子代理 worktree 写守卫与回归测试，主 Agent 复核                                      |
| **DF-13.1** | Phase 1  | Layer 1：`pi-client-state`、`pi-client-events`、`pi-mcp-host`、`pi-housekeeper`（去 `static` 全局单例）              |                        ~16,800 | 🟢 低 / 确认状态边界                         | 主 Agent 定 `PiClientState`/`PiClientEvents` 契约，子代理拆 `mcp-host`/`housekeeper` |
| **DF-13.2** | Phase 1  | Layer 1：`pi-model-settings`（模型/思考/设置/插件命令/扩展错误计数）+ 收口剩余 `TurnDiff`/`Snapshot` 胶水            |                        ~15,800 | 🟢 低 / 默认直通                             | 子代理 worktree 实施，主 Agent 审合并                                                |
| **DF-13.3** | Phase 2  | Layer 3：`pi-interaction`（审批/提问/pageCall/phoneCall/TUI overlay）+ `pi-goal-plan`                                |                        ~14,700 | 🟡 中 / 确认交互队列接口                     | 主 Agent 审状态机契约；2 路子代理分模块实施（无写冲突）                              |
| **DF-13.4** | Phase 2  | Layer 3：`pi-native-cli`（终端/NativeCli 驱动与远程清理）                                                            |                        ~14,000 | 🟡 中 / 确认终端生命周期                     | 主 Agent 亲自实施或单路子代理 + 主审                                                 |
| **DF-13.5** | Phase 2  | Layer 3：`pi-subagent-spawn` + `pi-subagent-lifecycle` + `pi-subagent-comm`（借 `PiClientEvents` 切断反向耦合）      |                        ~12,300 | 🟡 中高 / **暂停拍板子代理事件流与回收边界** | **主 Agent 亲自实施**（涉及并发预算与父子生命周期）                                  |
| **DF-13.6** | Phase 3  | Layer 2：`pi-runtime-factory` + `pi-tool-registry`（拆 732L 工厂为声明式工具注册表）                                 |                        ~11,100 | 🔴 高 / **暂停拍板工具门控注册顺序**         | **主 Agent 亲自实施**（工具门控顺序极敏感）                                          |
| **DF-13.7** | Phase 3  | Layer 2：`pi-event-sink` + `pi-event-handlers` + `pi-prompt-runner`（拆 754L `onEvent` + 721L `prompt`，热路径直连） |                         ~8,600 | 🔴 高 / **暂停拍板热路径与投递门边界**       | **主 Agent 亲自实施** + 性能基准对比                                                 |
| **DF-13.8** | Phase 4  | Layer 2：`pi-history-ops` + `pi-session-lifecycle` + `pi-session-dismiss` + `pi-session-takeover` + 门面收口         |              **~1,800～2,800** | 🔴 高 / **暂停拍板过户回滚与切会话原子性**   | **主 Agent 亲自实施**（按 2～3 笔独立提交逐个迁出）                                  |

---

## 四、各批次核心验收与门禁明细

### DF-13.0（Phase 0：守卫与回归安全网）

- **启动口令**：`df 执行 DF-13.0，参照 docs/len/pi-session-decomp-plan-2026-12-31.md`
- **交付**：
  1. 在 `tests/unit/arch-boundaries.test.ts` 新增 `Pi 引擎拆层守卫`：
     - `server/pi/*.ts` 单文件有效代码行 **≤ 600**；
     - `server/pi/*` **禁止**导入 `../agent-service.js`（含 `import type`）；
     - 严格层级单向：Layer 1 禁引 Layer 2/3；Layer 2 禁引 Layer 3；Layer 3 同层互不直连；
     - 模块间零循环依赖（复用 `tests/unit/module-cycles.test.ts`）。
  2. 补齐并确认现有 `ClientSession` 关键黑盒回归单测全绿，覆盖：切会话、流式中断、`fork`/`rollback`、审批超时、子代理创建/回收、过户回滚。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/arch-boundaries.test.ts tests/unit/module-cycles.test.ts tests/unit/agent-service-lifecycle.test.ts tests/unit/fork-session-rollback.test.ts tests/unit/force-reset-session.test.ts tests/unit/approval-coordinator-and-tool-semantics.test.ts`。

### DF-13.1～DF-13.2（Phase 1：Layer 1 底座与去全局静态）

- **核心门禁**：
  - `agent-service.ts:726` `static mcpProjects` 与 `:14419` `static convFileMtimeCache` 彻底转为实例持有并在 `dispose()` 清理；
  - 3 个 `setInterval`（`:5839`/`:5890`/`:5897`）统一收口至 `pi-housekeeper.ts`，提供单测验证 `dispose()` 后零句柄泄漏；
  - 每批合入前同步下调 `arch-boundaries.test.ts` 中 `agent-service.ts` 有效行数基线（0 缓冲）。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/engine-mcp-config.test.ts tests/unit/bot-mcp-execution.test.ts tests/unit/agent-service-lifecycle.test.ts tests/unit/arch-boundaries.test.ts` + `npm run build:server`。

### DF-13.3～DF-13.5（Phase 2：Layer 3 垂直业务域）

- **核心门禁**：
  - 每个新拆出的业务模块必须附带**脱离 `ClientSession` 的独立单元测试**（验证真解耦，而非伪搬家）；
  - `DF-13.5`（子代理）必须保证 `subagent` 完成通知、父会话退役清理、并发预算回收与既有行为 100% 等价；
  - 每批步骤 5 必须跑 `pi max` 只读全量 diff 终审，重点核查异步竞态与泄漏。
- **验收**：`npm run typecheck` + 对应域单测（`approval-*.test.ts`、`goal-*.test.ts`、`native-cli` 相关、`subagent` 相关、`session-turn-single-source.test.ts`、`delivery-gate-single-source.test.ts`、`arch-boundaries.test.ts`）+ `npm run build:server`。

### DF-13.6～DF-13.7（Phase 3：Layer 2 工厂、事件流与喂轮）

- **核心门禁**：
  - `DF-13.6` 工具门控注册顺序（`withPlanModeGate` / `withGoalReviewGate` / `withDelegationGate` / `lateToolGuard` / 沙盒门控）必须有显式顺序单测锁定（防止重演 `27d86aab2` 类门控顺序回归）；
  - `DF-13.7` 流式 delta 热路径直连回调（禁经 `PiClientEvents`），实测 `tests/unit/serialize-streaming-performance.test.ts` 耗时无退化；
  - 全部喂轮出口继续通过 `tests/unit/session-turn-single-source.test.ts` 与 `tests/unit/delivery-gate-single-source.test.ts` 守卫。
- **验收**：`npm run typecheck` + `npm run check:protocol` + `npm test` + `npm run test:smoke:core` + `npm run build:server`。

### DF-13.8（Phase 4：会话/历史编排与门面收口）

- **核心门禁**：
  - 事务性过户回滚必过 `takeover-rollback-test`；工作区队列必过 `tests/unit/workspace-queue.test.ts`；
  - `server/agent-service.ts` 有效行数降至 **≤ 2,800** 并在 `arch-boundaries.test.ts` 永久锁死新基线；
  - 检查 `tests/helpers/fake-session.ts` 与 `fake-session-sync.test.ts` / `fake-session-adoption.test.ts` 全绿。
- **验收**：`npm run typecheck` + `npm run check:protocol` + `npm test` + `npm run test:smoke:core` + `npm run build:server`，交付提示用户手动重启 `len-deck.service`。

---

## 五、回滚与止损策略

1. **按批止盈**：`DF-13.0`～`DF-13.8` 每批独立合入 `main`；即便中途暂停（例如做完 `DF-13.5` 后暂缓 Phase 3/4），代码库始终处于“更干净、单向守卫常绿、可随时发布”的稳态。
2. **单项回滚**：任意单批出现隐性生产问题，可直接 `git revert` 该批在 `main` 上的提交范围，不影响前置已合入批次。
3. **禁止顺手改行为**：本专项全程严格定位为 **行为等价重构（Behavior-Preserving Refactor）**——除 `DF-13.1` 去除静态全局单例外，禁止在拆层过程中夹带协议变更、UI 改版或顺手改业务语义。
