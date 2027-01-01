# `server/agent-service.ts` 深度拆解架构方案（压至 ≤ 2,000 行路线）

> **编制日期**：2027-01-01  
> **状态**：架构规划（待按 `dev-flow` 分批拍板实施，**不与全仓性能优化混排**）  
> **当前基线**：`main @ 31a20ea23`，`server/agent-service.ts` 为 **9,908 物理行 / 8,946 有效行**（较初始 16,225 有效行已净减 7,279 行 / -44.9%，已拆出 29 个 `server/pi/*` 协作者）。

---

## 1. 现状实证：为什么单纯继续往 `server/pi/` 搬函数已经收益骤降

对 `server/agent-service.ts` 全量 622 个类成员方法做静态统计，当前体积由三块构成：

| 分区 | 数量 | 物理行数 | 占比 | 性质 |
| --- | ---: | ---: | ---: | --- |
| 顶部 imports / 类型 / 19 组 `REFS_*` 常量 | — | 919 | 9.3% | 依赖声明与缓存键 |
| **≤ 15 行的薄转发壳 / getter / setter** | **465** | **2,947** | **29.7%** | **结构性硬地板**（`DispatchSession` 扁平契约 + 单测兼容） |
| 16～59 行中等编排 + 20+ 个 `buildPi*Deps()` 胶水 | 135 | 3,840 | 38.8% | 其中 Deps 装配胶水约 ~1,000 行 |
| ≥ 60 行大方法（生命周期 + 投递门 + 少量残留业务） | 22 | 2,193 | 22.1% | `constructor`(268L) / `create`(230L) / `dispose`(118L) / 投递门等 |

### 核心结论
1. **继续按现有非破坏方式搬函数**：把剩余独立业务块（更新检查、设置同步、快照调度、`removeConversation` 等）搬完，扣除新增的 `buildPi*Deps()` 胶水后最多再净减 1,500～2,000 行，最终会撞在 **~6,500 行的硬地板**上。
2. **造成硬地板的两个根因**：
   - **根因 A（扁平大契约）**：`server/engine-service.ts:110-121` 的 `DispatchSession` 拍平了 8 个域共 ~180 个方法（`server/contracts/session-slices.ts:19-381`），`ws-hello-dispatch.ts` 把所有命令都经 `DispatchSession` 转发，导致 Pi/DSH/Claude/Codex/Durable 五大引擎被迫各自维护数百个薄转发壳；
   - **根因 B（反传闭包胶水）**：`ClientSession` 状态字段私有，导致 29 个外部纯函数模块只能靠 19 组 `REFS_*` 字符串 + 20 多个 `buildPi*Deps()`（`agent-service.ts:878-917` 等）反传几十个闭包与 `Object.defineProperty` 隐式 getter（字段改名无法在编译期报错）。
3. **严禁一次性硬切**：一次性改写 `DispatchSession` + 5 大引擎 + 全仓单测风险极高、回滚面大，必须走**三阶段渐进演进**，每阶段独立可回滚、有可度量正向收益。

---

## 2. 三阶段渐进拆解路线

### 阶段 A（低风险、Pi 内部治胶水）：`PiSessionCore` 显式状态袋替代 `buildPi*Deps()`
- **目标**：消除 `REFS_*` 字符串与 `Object.defineProperty` 隐式 getter，让字段契约回归编译期强类型检查，并回收 ~1,000+ 行胶水代码。
- **方案**：
  1. 新建 `server/pi/pi-session-core.ts`（Layer 1），收敛 `ClientSession` 核心运行态字段（`convs`、`activeId`、`cwd`、`roots`、`stateStore`、`settingsSvc`、`planManager`、`markerSvc`、`goalSvc`、`files`、`emit` 等）为显式强类型对象 `PiSessionCore`；
  2. 首批只选依赖面最宽的 1～2 个域试点（如 `buildPiStateProjectionDeps` 77L、`buildPiSessionSwitchDeps` 73L），将其改造成直接接收 `core: PiSessionCore`；
  3. 其余 17 个 builder 保持原有 `cachedPiDeps` 兼容不变，验证通过后再按域分批迁完并删掉 `REFS_*` 与 `pi-core-context.ts` 的 `Object.defineProperty` 反射逻辑。
- **预期效果**：
  - `agent-service.ts` 净减 **~1,000～1,200 行**（降至 ~7,700 行）；
  - 单测可直接构造轻量 `PiSessionCore` 对象，逐步降低对 `Object.create(ClientSession.prototype)` 假体的耦合；
  - 字段重命名/类型变更 100% 编译期捕获。
- **风险与止损**：低风险；若试点域迁移导致 `fake-session-sync` 或既有单测适配成本明显高于省下的胶水行数，立即止损不扩面。

---

### 阶段 B（最高跨引擎复利）：WS O(1) 路由表 + 剥离“引擎无关能力”出 `DispatchSession`
- **现状证据**：
  - `server/boot/ws-hello-dispatch.ts:314-400` 每条消息线性构造 `baseCtx/sendCtx` 并依次穿过 8 次 `dispatchHostCommand` + 10 个 handler；
  - 诸如更新检查（`checkUpdatesAll`、`checkPluginUpdates`）、自定义命令配置（`listCommands`、`saveCommands`）、部分通用设置与文件浏览能力本质上**与具体 LLM 引擎无关**，却被塞进 `DispatchSession` 让 5 个引擎各自实现/转发一遍。
- **方案**：
  1. **WS 消息派发 O(1) 路由表化**：将 `ws-hello-dispatch.ts:314-400` 的线性分支收敛为按 `msg.type` 注册的 `Map<ClientMessage["type"], Handler>`，仅构造窄 Context，新增消息域只注册不改主链；
  2. **逐项剥离引擎无关能力**：按“每次 1 个子域”的节奏，将引擎无关能力下沉到 `ws-dispatch` 旁的共享 Host 服务直调，同时从 `DispatchSession` 及 5 个引擎中删除对应转发方法（首推：`updates` 更新检查、`commands` 自定义命令）。
- **预期效果**：
  - 不仅 `agent-service.ts` 瘦身，**DSH / Universal / Codex / Durable 四大引擎同步瘦身**；
  - 后续新增引擎接入契约面明显缩小。
- **风险与止损**：中低风险；每个剥离项必须保持 WS 协议字段与回包顺序 100% 兼容，不 bump `PROTOCOL_VERSION`。

---

### 阶段 C（冲刺 ≤ 2,000 行）：按单域渐进“域端口化”并清理薄转发壳
- **前提**：仅在阶段 A、B 全部稳定落地且团队确认有长期多引擎维护收益时启动。
- **方案**：
  1. `DispatchSession` 仅保留核心会话内核（~25 个方法：`prompt`、`abort`、`switchConversation`、`newChat`、`switchSession`、`snapshot`、`dispose` 等）；
  2. 其余重域以**可选域端口属性**挂在会话上（如 `session.goals`、`session.terminals`、`session.sandbox`、`session.plugins`、`session.files`）；
  3. 迁移采用**双轨过渡（每次仅切 1 个域）**：
     - 第 1 步：在 `DispatchSession` 增加可选端口（如 `goals?: GoalPort`），`ws-dispatch` 优先走 `cs.goals?.xxx()`，回退旧扁平方法；
     - 第 2 步：5 引擎逐个挂出该端口实现，并迁完该域对应单测；
     - 第 3 步：删除该域在 `DispatchSession` 与 `ClientSession` 上的全部薄转发壳。
- **预期效果**：全部重域迁完后，`server/agent-service.ts` 可稳定收敛至 **1,500～2,200 有效行**（仅保留生命周期装配、投递门单源与核心内核入口）。

---

## 3. 实施排期建议与硬门禁

| 阶段 | 建议时机 | 收益评级 | 风险 | 止损红线 |
| --- | --- | :---: | :---: | --- |
| **阶段 A**：`PiSessionCore` 试点 + 渐进清胶水 | 中期（独立 `df` 批） | A（可维护性/类型安全） | 低 | 试点域净减行数 < 新增 core 行数时止损 |
| **阶段 B**：WS O(1) 路由表 + 引擎无关能力下沉 | 中期（跨引擎复利最高） | S（可扩展性/5 引擎减负） | 低-中 | 任何引擎协议回归或 `check:protocol` 失败立即回退 |
| **阶段 C**：单域渐进域端口化 | 远期（按需逐域推进） | A（架构终态） | 中 | 单批严禁超过 1 个域；禁止跨 5 引擎大重写 |

**通用验收门禁**：每批须满足 `npm run typecheck`（6 tsconfig 零错误）、`npm run check:protocol`、`tests/unit/arch-boundaries.test.ts`（同步下调 `agent-service.ts` 零缓冲基线）、`fake-session-sync` / `delivery-gate-single-source` / `session-turn-single-source` 全绿，以及 `pi -t max` 独立只读终审零 P0/P1。
