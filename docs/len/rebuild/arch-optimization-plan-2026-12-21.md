# LenDeck 前后端架构优化设计与分批改造方案（2026-12-21）

> **定位**：基于 `dev` 分支 1,161 次非 merge 提交历史与当前源码实测，按 **「正确性 > 改动风险 > 可维护性 > 可扩展性」** 原则，对前后端架构进行小批次、可独立合入、守卫锁死的渐进式改造。
>
> **前置状态**：**批次 1**（`SnapshotEmitter` 单源化 + `snapshot_delta` 去 `...ui` 粘滞：`5af40c3be` / `a60fce43f` / `4cba58a2f`）、**批次 1.5**（3 处 P0 尾项补漏：`aa8687234`）、**批次 4C**（`SCMPanel` 懒加载修复 + `lowlight.common` 瘦身：`f84954ed0`）、独立基建 **Vitest Browser Mode**（`b2c2ec35a`）、**批次 2 / Stage A**（统一 `RoomHubCore` + 跨客户端陈旧 Room 驱逐：`b99b4a25d` / `ad129bef8` / `b69cd8ae6` / `1793764fa` / `f7d3f1cd0`）、**批次 4A + 4B-1 / Stage D**（滚动只读收口 + 真浏览器回归 + 14 个域 CSS `@layer` 归层与触屏 Hover 守卫：`f0a852eea` / `198d3bbe4`）、**批次 3（上） / Stage B1**（`ScopedAgentEventSink` 替代 Proxy + `driver-session-hooks` 去引擎名 + `turn-finalizer` 解耦：`30152c0b0` / `0218c69d6` / `2f2bc5991`）及 **批次 3（下） / Stage B2**（`UniversalSession` 瘦身至 4,846 行 / 基线 4,850 + 8 个高内聚协作者 + `driver-contract.ts` 合约套件：`d6550e2fa` / `7e0161e93`）均已闭环合入；下一执行入口为 **`Stage C`（孤儿进程清扫与事件循环监控升级）** 或按需排期 **`Stage E` / `F1` / `F2`**。

---

## 一、实证基线与原方案 Review 结论

### 1.1 提交历史与现行代码画像
- **提交构成**（`dev` 分支 `linchlinck@163.com`，共 1,161 次非 merge 提交）：`fix` **679 次（58.5%）**、`feat` 212 次、`refactor` 100 次、`perf` 45 次、`revert` 15 次。
- **核心返工热点**（修改频次 / 现行行数）：
  - **后端**：`server/universal/universal-session.ts`（239 次 / 6,780 行 / 177 处 `agy` 引用）、`server/agent-service.ts`（99 次 / 17,367 行）、`server/universal/drivers/agy-acp.ts`（79 次 / 3,429 行）、`server/dsh/dsh-agent-service.ts`（64 次 / 5,235 行）、`server/universal/agy-session-sync.ts`（55 次 / 2,406 行）、`server/universal/drivers/agy-native.ts`（42 次 / 2,862 行）、`server/multi-engine.ts`（40 次 / 1,359 行 / 22 处引擎硬编码）。
  - **前端**：`web/src/styles.css`（212 次 / 13,633 行，已在 `arch-boundaries.test.ts` 冻结基线 13,634）、`web/src/components/MessageList.tsx`（116 次 / 1,367 行）、`web/src/App.tsx`（78 次 / 1,802 行）、`web/src/components/LeftPanel.tsx`（77 次 / 1,314 行）、`web/src/components/use-chat-scroll.ts`（49 次 / 741 行）。
  - **三引擎 Room 平行实现**：核心同构 `*-room-hub.ts` 合计 **1,507 行**（`server/conversation-room-hub.ts` 393 + `server/universal/universal-room-hub.ts` 501 + `server/dsh/dsh-room-hub.ts` 613）；另 DSH 专属装配/转发 helper 5 文件合计 1,057 行（不强塞进内核）。

### 1.2 对原 4 批次方案的整体 Review 与纠偏补充

| 原方案项 | 实测核对与 Review 结论 | 调整与补充 |
| --- | --- | --- |
| **批次 1 & 1.5（已完成）** | 主体与 3 处 P0 尾项均已闭环合入 `main`：<br>1. `ws-handlers-session.ts` 失配 delta 提前 `return` 零副作用；<br>2. `reducer-session.ts` 审批字段省略归零；<br>3. `agent-service.ts` 的 `subscribeConversation` 收口至 `SnapshotEmitter`。 | 已通过 `5af40c3be` / `a60fce43f` / `4cba58a2f` / `aa8687234` 交付，下文批次 1.5 留作验收基准。 |
| **批次 2（已完成 · Stage A）** | 三份 `*-room-hub.ts`（1,507 行）方法高度同构，但需防止抽象过胖把 DSH 转发/提问与 Pi 过户强塞进内核，也不宜在纯服务端重构中混入跨端协议改动；另三引擎现行冲突裁决均为“先到先得”，多临时客户端先后复用同一 `sessionFile`/`driverSessionId` 时会粘滞旧空闲 Room 导致前端看不到新轮次。 | 已通过 `b99b4a25d` / `ad129bef8` / `b69cd8ae6` / `1793764fa` / `f7d3f1cd0` 落地 `server/domains/session-core/room-hub-core.ts`（586 行、零引擎依赖），三引擎切换为薄适配器，反哺 `pruneViewers`/`onOwnerDisposed`，补齐同文件/同会话新鲜度裁决与附着前磁盘陈旧驱逐。 |
| **批次 3（解耦 Universal 与 AGY）** | 实测 `universal-session.ts` 剩 177 处 `agy` 引用；此外 `driver-base.ts:178-199` 存在 `AgentEventSink` Proxy 恒返函数陷阱（被迫靠布尔开关防 CLI 挂死）。 | 解耦 AGY 的同时：① 淘汰 `AgentEventSink` Proxy 包装；② 扩充既有协作者 + 补拆热点；③ 先在 `server/universal/` 建 `driver-contract.ts` 锁死驱动合约。 |
| **批次 4A（已完成 · Stage D）** | 实测全仓已无外部直写 `escapedRef.current =`，`chat-scroll-fsm.ts` 本身已是纯状态机，且 `npm run test:browser` 已落地；硬拆 `ScrollGestureController` 纯类 + `useSyncExternalStore` 性价比偏低。 | 已通过 `f0a852eea` 将 `stickRef`/`escapedRef` 收敛为只读返回值、删除 `readFsm()` 反向补丁，并补齐 `tests/browser/chat-scroll.browser.test.tsx` 真浏览器回归。 |
| **批次 4B（4B-1 已完成 · Stage D / 4B-2 按需）** | `styles.css` 行数冻结基线（13,634）**已在 `arch-boundaries.test.ts:85` 落地**；全仓有 661 处 `:hover`，不宜一刀切全量改造，也不宜强追 5,000 行 KPI。 | 4B-1 已通过 `198d3bbe4` 落地（5 层 `@layer` + `styles/domains.css` 归层收口 14 个域 CSS + 下调基线至 13,624 + 顶栏/操作栏 `:hover` 保护与守卫单测）；4B-2 保留按需演进。 |
| **扩展性盲区（原方案未覆盖）** | `MultiEngineBroker`（22 处 `agy-acp` 等硬编码 + 16 个松散 Map）与尚未走 `AcpAgentDriver` 的 2 个大 ACP 驱动（`codebuddy-acp` 2,019 行 + `agy-acp` 3,429 行）是新增引擎的最大阻力。 | 新增 **批次 5（可扩展性专项，P2 独立批次）**：`MultiEngineBroker` 元数据化 + 收编剩余 2 个 ACP 驱动与 AGY 驱动层解耦。 |

---

## 二、总体架构原则（防返工铁律）

1. **正确性优先于改动风险**：先消除静默状态错乱、副作用泄漏、双事实源与跨端漂移，再谈大文件瘦身与性能优化。
2. **禁止大爆炸混改**：严禁单笔跨协议层、引擎层、滚动层、样式层混改（避免重演 `3d080b983` → `364c80c63` 整笔 Revert 事故）。
3. **单源裁决 + 机械化守卫**：每批改造结束必须落一条不可绕过的单测或 `tests/unit/arch-boundaries.test.ts` 守卫，封死回流。
4. **诚实隔离引擎差异**：引擎底层协议未提供的原语通过能力声明显式降级，不在共享内核里做脆弱模拟。

---

## 三、分批架构改造设计

### 批次 1.5：Delta 失配护栏与尾项收口（P0 · ✅ 已完成 `aa8687234`，留作验收基准）
- **目标**：彻底闭环批次 1 遗留的 3 处正确性隐患。
- **具体设计**：
  1. **失配帧零副作用**（`web/src/chat/ws-handlers-session.ts:126-144`）：
     - 抽离单源准入判定 `isDeltaApplicable(cur, msg)`，同时供 `ws-handlers-session.ts` 与 `reducer-session.ts` 复用；
     - 当 `!cur`、`conversationId` 不一致、`cur.rev !== msg.baseRev` 或 `sharedOwner` 不一致时，触发 `get_state` / `scheduleResync()` 后**立即 `return`**，严禁继续执行 `dispatch`、`pruneLiveTools`、`syncPendingQuestion`。
  2. **审批字段清除语义对齐**（`web/src/chat/reducer-session.ts:212-213`）：
     - 改为与 `snapshot` 分支（`:150-153`）完全一致的覆盖语义：
       - `approval: merged.pendingApproval ?? null`
       - `approvals: merged.pendingApprovals ?? (merged.pendingApproval ? [merged.pendingApproval] : [])`
  3. **消除最后一块手写 Delta**（`server/agent-service.ts:5262-5288`）：
     - `subscribeConversation` 改为每 viewer 持有一个 `SnapshotEmitter` 实例，统一 `mutationSeq` 与 `forceFull` 判定。
- **验收守卫**：
  - 单测覆盖：`baseRev` 失配时 `liveTools` 不被裁剪、`pendingQuestion` 不被覆盖；
  - 单测覆盖：`snapshot_delta` 省略 `pendingApproval` / `pendingApprovals` / `externalWorking` / `errorMessage` 时前端全部归零；
  - `rg` 检查全仓不再存在绕过 `SnapshotEmitter` 的 `type: "snapshot_delta"` 构造点（测试夹具除外）。

---

### 批次 2：统一 `RoomHubCore`（P0 · ✅ 已完成 `b99b4a25d` / `ad129bef8` / `b69cd8ae6` / `1793764fa` / `f7d3f1cd0`，纯服务端零协议变更）
- **目标**：将三份高度同构的 `*-room-hub.ts`（`conversation-room-hub.ts` 393 + `universal-room-hub.ts` 501 + `dsh-room-hub.ts` 613，合计 1,507 行）的协议不变量收口到单源内核，消除跨端同步修三遍的问题。
- **目录与分层设计**：
  - **共享内核**：`server/domains/session-core/room-hub-core.ts`（≤ 600 行，零引擎依赖，与 `snapshot-emitter.ts` 同域）。
  - **内核职责（仅协议不变量）**：
    - 订阅表维护（`roomId ↔ viewerClientId`）、`subscriberCount` 统计；**严格区分“活跃 Room 订阅”与“只读列表/后台预取”**（预取不注册 viewer，不触发底层引擎会话保活）；
    - 将 DSH 已有的 `pruneViewers` / `onOwnerDisposed` 内存防泄漏能力沉淀进内核，反哺 Pi 与 Universal；
    - **同 `sessionFile` / `driverSessionId` 冲突裁决（根治多端/临时客户端复用同一会话时粘滞旧内存副本）**：废弃现行“旧持有方仍在内存就先到先得”的规则；当旧持有方已无活跃连接且非流式生成时，允许新打开/新写入（或消息数、时间戳更新）的会话替换 Room 归属或驱逐旧空闲 Room，避免 `pi-delegate` 等跨 `clientId` 复用会话后新轮次被旧 Room 遮蔽；
    - **附着 Room 前的磁盘陈旧度校验**：`attachConversation` / `attachRoom` 命中他端空闲 Room 时，若底层转录文件已更新（如 Pi 的 `isTranscriptStaleForConv`），先驱逐陈旧 Room 或从磁盘重载后再下发共享快照，禁止跳过陈旧检测直接推送过期内存态；
    - `viewSeq` 记录与 `decorateRoomFrame(viewerId, frame)`（注入 `viewSeq` / `origin` / `readOnly` / `subscriberCount`）；
    - 附着权限状态机（`rw` / `ro` / 自动临时只读释放，尊重 `defaultAttachMode`）；
    - 只读客户端写命令统一拦截与拒绝回执（写入口保持单点收敛；**`clientRequestId` 跨端幂等协议从本批剥离**，后续确有弱网重发痛点再单独立项，避免把纯重构变成跨端协议改造）。
  - **薄适配器 `RoomEngineAdapter`**（各引擎保留在原模块）：
    - `resolveRoom(target)`：按 `conversationId` / `roomId` / `sessionFile` / `sessionId` 定位活跃会话；
    - `getSnapshot(roomId)` / `subscribeRoom(roomId, sink)`；
    - `dispatchWrite(roomId, viewerId, msg)`；
    - 引擎特化能力（如 Pi 的 `takeOverConversation`、DSH 的 `dsh-agent-room.ts` / `dsh-room-snapshot.ts` / `dsh-room-forward.ts` / `dsh-room-question.ts`）留在各自 Adapter，不侵入内核。
- **分步提交策略（3 个独立 commit，每步独立可回滚）**：
  - Commit 1：新建 `room-hub-core.ts` + 统一契约单测，并切换 **Pi**（`server/conversation-room-hub.ts`）；
  - Commit 2：切换 **Universal**（`server/universal/universal-room-hub.ts`）；
  - Commit 3：切换 **DSH**（`server/dsh/dsh-room-hub.ts` 及相关 helper 瘦身）。
- **验收守卫**：
  - 三引擎共用同一套 `room-hub-core` 契约测试（覆盖 `viewSeq` 淘汰、临时只读自动释放、多端 `subscriberCount`、只读拦截、**同 `sessionFile`/`driverSessionId` 离线旧 Room 被新写入端替换**以及**附着命中陈旧空闲 Room 触发驱逐/重载**）；
  - `arch-boundaries.test.ts` 下调 `universal-session.ts` / `dsh-agent-service.ts` 基线（若有缩减）并锁定 `room-hub-core.ts` 零引擎依赖。

---

### 批次 3：彻底解耦 `UniversalSession` 与 AGY + 淘汰 Sink Proxy 陷阱（P1 · 止血头号热点）
- **目标**：把 239 次修改的头号热点 `server/universal/universal-session.ts`（6,780 行）中剩余 177 处 AGY 耦合彻底反转，消除驱动渗透与 Proxy 静默挂死隐患。
- **具体设计**：
  0. **先收紧防反弹基线**：`universal-session.ts` 当前已降至 6,780 行，但 `tests/unit/arch-boundaries.test.ts:90` 仍停留在 `7250`，开工前优先收紧至 `6800` 防反弹。
  1. **AGY 专属能力迁出与 `driver-session-hooks.ts` 去引擎命名化**：
     - 实测既有 `server/universal/driver-session-hooks.ts:69-139` 仍带有 `isAgyFamily`、`isAgyCoding`、`isAgyEngine`、`syncAgyWakeupForConv`、`watchAgyTranscript` 等引擎专属命名，且 `server/universal/universal-turn-finalizer.ts:23-24,63` 仍直接 `import` `agy-session-sync.ts` / `agy-session-adapter.ts` 并依赖 `agyHost`；
     - 将 `DriverSessionHooks` 清洗为**零引擎名的通用生命周期 + 能力位接口**（`onToolStart` / `onToolUpdate` / `onToolEnd` / `onTurnFinalize` / `onPostTurnSideEffects` / `onDispose`），把 `agyBgTasks`、`agyWatchers`、`agyOneShotTimers`、`agyHost`、自动标题同步、Steer 延迟与 PreInvocation Hook 因果锚点完全收归 AGY 适配实现，通过 hooks 注入；
     - `UniversalSession` 与 `universal-turn-finalizer.ts` 不再感知任何 `agy*` 字段或直连 `agy-*` 模块。
  2. **回合结束与后置副作用解耦（防卡死与收窄宿主面）**：
     - 将 `universal-turn-finalizer.ts` 的主路径收敛为“流式消息落盘 + 核心状态/队列收口”即标完成；标题同步、用量补刷、缓存预取等非关键后置动作改为独立非阻塞后置阶段，失败或慢 I/O 不得拖死回合收尾、下条队列派发或 `abort`/`dispose`；同步收窄 `UniversalTurnFinalizerHost`（现 40+ 字段/回调）。
  3. **淘汰 `AgentEventSink` Proxy 包装**（`server/universal/driver-base.ts:178-199`）：
     - 将 Proxy 包装替换为显式具名委托类 `ScopedAgentEventSink`（仅当目标实现对应处理器时才暴露方法，否则为 `undefined`）；
     - 逐步退场 `supportsApproval` / `supportsQuestion` 防呆布尔位，根除“Proxy 吞掉交互请求导致 CLI 永久死等”隐患。
  4. **扩充既有协作者并补拆剩余热点（防重复造轮子）**（近 100 次提交改 25 次，全仓第 1 热点）：
     - **复用既有模块**：`server/universal/` 下已存在 `universal-model-stats.ts`（237 行）、`universal-prompt-runner.ts`（587 行）、`universal-prompt-sink.ts`（544 行）、`universal-turn-finalizer.ts`（771 行），优先将散落在 `universal-session.ts` 中的 TTFT/用量刷新、回合运行/收口逻辑迁入这些既有模块，避免另造同名重叠协作者；
     - **确无归属时再新建**：抽离 `server/universal/universal-model-controller.ts`（模型列表、思考档位、默认模型与上下文窗口解析，原 `:1041-1150`）及 `universal-event-router.ts`（ACP/Native 驱动事件分发），把主文件逐步压至 ≤ 3,500～5,000 行；
     - **上游切分参考与粒度约束**（只读 `git show upstream/main:...`，不整仓合并）：最新 `upstream/main`（`e96692e56`）已将 `server/universal/universal-session.ts` 压至 2,689 行（按 `turn-*` + `*-ops` 拆成 15+ 个配对单测模块）。本仓借鉴其“按回合生命周期 + 领域 ops”切分思路，但**收敛粒度**，避免过度碎片化导致上下文传参爆炸——优先收敛为 4～5 个 200～500 行的高内聚协作者并各配独立单测。
- **验收守卫**：
  - `tests/unit/arch-boundaries.test.ts` 新增硬门禁：
    - 禁止 `server/universal/universal-session.ts` import 任何 `agy-*` 模块；
    - 禁止 `server/universal/universal-session.ts` 出现 `agyBgTasks` / `agyWatchers` 等 AGY 专属符号及硬编码引擎分支；
    - 下调 `LEGACY_SERVER_LINE_BASELINE["server/universal/universal-session.ts"]`（目标从 7,250 压至 ≤ 5,000）。
  - **Universal 驱动统一合约测试套件**（参考 `t3code` `packages/provider-testing/src/adapterContract.ts`）：新增 `tests/helpers/driver-contract.ts`，将单轮、多轮、`abort`/`interrupt`、`steer`、审批/提问交互、传输层 EOF/Crash 崩溃、握手超时、symlink 工作目录沉淀为共享合约套件（不支持能力须显式声明 `{ unsupported: reason }`）；批次 3 先聚焦锁定 `UniversalSession` + `BaseAgentDriver` 合约（不扩张到 Pi/DSH 主体），批次 5B 覆盖全部 ACP 驱动。

---

### 批次 3.5：后端进程治理与事件循环可观测加固（P1 · 独立轻量，可随时穿插）

- **痛点实测**：
  1. **Provider 孤儿进程残留风险**：`server/` 尚无跨重启的外部 CLI 子进程归属登记与清扫机制，Windows `JobObject` 也仅局限于 `server/device-center/local-verification-job.ts`，未覆盖通用外部引擎（Claude/Codex/AGY/Gemini 等）；服务异常退出或重启后残留子进程易耗尽 2 核 ARM64 宿主机内存；
  2. **事件循环卡顿监控盲区与缺少归因**：`server/runtime-health-log.ts:46-66` 使用 `monitorEventLoopDelay` + 周期 `reset()`，Node 在每次 `reset()` 后会丢掉跨采样窗口的首个卡顿间隙，且日志仅记录 `p99Ms/maxMs/meanMs`，出现卡顿时无法区分是 JS 主线程死算、同步 I/O 阻塞还是宿主机 CPU/内存抢占。
- **具体设计**：
  1. **Provider 孤儿进程精准清扫**（参考 `t3code` `providerProcesses.ts` + `agentScope.ts`）：
     - 新增轻量模块 `server/provider-processes.ts`（纯 Node，零外部框架依赖）：**单点接入 `server/spawn-child.ts`（`spawnChildPiped`）**（及 `agy-acp` / `codebuddy-acp` 尚未收编的 spawn 点），外部引擎/CLI 启动时原子写入 `~/.pi-web/provider-processes/<id>.json`，记录 `owner` 与子进程的 `(pid, pgid, boot_id:starttime)`，无需逐驱动散点插桩；
     - 服务启动时扫描该目录：若原 `owner` 已退出且子进程 `(pid, boot_id:starttime)` 精确匹配，则直接 `SIGKILL` 清扫；**严禁按 `argv`/进程名猜杀**，杜绝 PID 复用误杀；
     - 后续按需补齐 Linux `systemd` slice 软限制（低 `CPUWeight`/`IOWeight`/`TasksMax` 与留出 server/sshd 余量的 `MemoryMax`）及 Windows 通用 `JobObject` 托管。
  2. **事件循环监控升级**（参考 `t3code` `EventLoopMonitor.ts`）：
     - 在 `server/runtime-health-log.ts` 中用固定 1s 计时器自建 `makeLagTracker` 替代易漏报跨窗卡顿的 `monitorEventLoopDelay.reset()`；
     - 告警日志同步附带 `performance.eventLoopUtilization()`、`process.resourceUsage()` 差值（`userCPUTime`、`systemCPUTime`、`majorPageFault`、`involuntaryContextSwitches`）及 `os.loadavg()[0]`，定位卡顿根因。
- **验收守卫**：
  - `tests/unit/provider-processes.test.ts`：覆盖原子落盘、`owner` 存活不误杀、`owner` 已死 + `boot_id:starttime` 精确匹配清扫、PID 复用（`starttime` 不一致）拒绝发信号；
  - `tests/unit/runtime-health-log.test.ts`：覆盖跨采样窗口卡顿捕获及 `elu`/`resourceUsage` 差值字段输出。

---

### 批次 4：前端稳态双项（P1 · 4A / 4B 完全独立，可并行）

#### 批次 4A：滚动只读边界收口与真浏览器回归（P1 · ✅ 已完成 `f0a852eea`）
- **痛点实测**：`web/src/components/chat-scroll-fsm.ts`（249 行）已是零 React 依赖的 5 态纯状态机；全仓 `rg` 实测已无外部组件直接写 `escapedRef.current =`（`MessageList.tsx:190-191` 仅传给 `useQuestionNavActive` 与 `.anchor-live` 判定），但 `use-chat-scroll.ts:98-100,145-152` 仍保留外部传入可写 ref 参数及 `readFsm()` 反向同步补丁，存在误写风险与理解噪音。
- **具体设计（已裁剪高风险纯类搬家）**：
  1. **收敛为内部只读镜像**：`use-chat-scroll.ts` 移除外部可写 `opts.stickRef` / `opts.escapedRef` 注入，改为内部创建并仅暴露只读 `Readonly<{ current: boolean }>` 给 `MessageList.tsx` / `useQuestionNavActive`；删除 `readFsm()` 反向同步补丁（`:145-152`），使 `dispatchFsm` 成为唯一写入入口。
  2. **不硬拆 `ScrollGestureController` 纯类 + `useSyncExternalStore`**：`use-chat-scroll.ts` 剩余部分强依赖 `ResizeObserver`/触摸 DOM 事件，硬搬进纯类反而增加订阅桥接与卸载风险；改用已落地的 `npm run test:browser` 直接写组件级真浏览器回归测试。
- **验收守卫**：
  - 新增 `tests/browser/chat-scroll.browser.test.tsx`（走 `npm run test:browser`）：覆盖“流式长回复停靠 → 视口变矮 → 触摸/滚轮上滑脱离 → 切换会话复位”；
  - 复用现有桌面/移动端 Playwright 滚动回归矩阵。

#### 批次 4B：CSS `@layer` 归层收口与高频触屏 Hover 守卫（4B-1 ✅ 已完成 `198d3bbe4` · 4B-2 按需）
- **痛点实测**：`web/src/styles.css`（13,633 行，近 100 次提交改 14 次，第 2 热点）第 1 行虽已有 `@layer guard, base, theme, drawer;` 且 6 个一期域样式已用 `@import "..." layer(base);`，但仍有 **3 类未归层样式**：① `styles.css:5-10` 的 6 个 `@import`（`agy-usage.css`、`app-dialog.css`、`msg-select.css`、`message-time.css`、`message-model.css`、`work-cluster.css`）；② `web/src/main.tsx:8-15` 直接 `import` 的 8 个域 CSS（`code-content.css`、`touch-ui.css`、`quick-ask.css`、`scheduler.css`、`tpl-wizard.css`、`settings-market.css`、`tool-inspector.css`、`message-markdown.css`）；③ 组件内 17 处直引 CSS——在 CSS 规范中未归层样式优先级高于一切 `@layer`，导致频繁靠“提高选择器特异性”修 `.modal` 覆盖。另实测全仓有 661 处 `:hover`，不宜一刀切全改。
- **具体设计（分 4B-1 高收益 / 4B-2 低优按需）**：
  1. **4B-1（优先做）：沿用并收口既有 5 层阶梯（禁另起新层名体系）**：扩充为 `@layer guard, base, theme, drawer, shell;`：
     - 将 `styles.css:5-10` 的 6 个未归层 `@import` 及 `main.tsx:8-15` 的 8 个顶层域 CSS 统一迁入 `styles.css` 通过 `@import "..." layer(base);`（弹窗/抽屉归 `layer(drawer)`）零侵入归层，不破坏既有主题覆盖链；组件级按需直引 CSS 评估按需包裹 `@layer`；
     - **单测扫描边界**：实测 `tests/helpers/read-web-css.ts:32` 已天然兼容 `@import "..." layer(...);` 语法，但仅展开 `styles.css` 内 `./styles/` 导入；新增触屏 `:hover` 守卫需同时覆盖 `web/src/styles/*.css`。
  2. **4B-1（优先做）：高频触屏区 Hover 静态规范**：仅针对**顶栏、操作栏与侧栏高频触屏交互按钮**约定灰底/高亮 `:hover` 必须包裹在 `@media (hover: hover) and (pointer: fine)` 或受 `html:not(.touch-ui)` 约束（不对全仓 661 处存量桌面样式一刀切）。
  3. **4B-2（P2 低优按需，不设硬性 5,000 行 KPI）**：`styles.css` 已有冻结基线 `13,634` 防反弹；后续仅在修改弹窗/输入区/移动端高频块时顺手拆出到 `web/src/styles/`，避免为凑行数强搬稳定老样式引发隐蔽回归。
- **验收守卫**：
  - 新增静态单测守卫：扫描顶栏与操作栏 CSS，阻断无精细悬停媒体查询保护的 `:hover` 背景色规则；
  - 结合 `npm run test:browser`（`tests/browser/modal-overlay.browser.test.tsx` 等）+ Playwright 桌面/移动端（`390×844`）双视口视觉回归。

#### 批次 4C：前端首屏包体瘦身与失效懒加载修复（P1 · ✅ 已完成 `f84954ed0`，留作验收基准）
- **实测落地结果**：
  1. **修复 `SCMPanel` 混引**：`web/src/hooks/useAppScmTab.tsx:1-7` 改为 `import type` + `lazy(...)`，删除 `web/src/App.tsx:61` 冗余定义；`npm run build:web` 零 `[INEFFECTIVE_DYNAMIC_IMPORT]` warning，`SCMPanel-*.js` 恢复独立懒加载（51.62 KB / 13.0 KB br）；
  2. **`highlight.js` 按需瘦身**：新建 `web/src/markdown-highlight-bundle.ts` 具名静态导入 `rehype-highlight` 与 `{ common } from "lowlight"`，`highlight-*.js` 从 **1,051 KB 降至 337.04 KB（-68%）**，主入口 `index-*.js` 从 1.1 MB 降至 998.32 KB（225 KB br）；
  3. **`i18n` 异步分包经实测裁剪**：`tests/unit/i18n-runtime.test.ts:52` 及 19 个单测 + 6 个业务模块锁定内置 `zh`/`en` 同步可用契约，强拆仅省 ~80 KB br 却增首屏 RTT，予裁剪；
  4. **守卫与实测**：`tests/unit/first-load-highlight-split.test.ts` 新增 3 条防回流守卫，并通过 Chromium 隔离实测验证首屏零加载 `SCMPanel`/`highlight` chunk、点击 SCM 按需加载正常。

---

### 批次 5：可扩展性专项（P2 · 按需独立推进）

#### 批次 5A：`MultiEngineBroker` 引擎元数据化与纯函数归并抽离
- **目标**：消除 `server/multi-engine.ts`（1,359 行，上游已压至 897 行）中的 22 处引擎名硬编码与 16 个松散可变 Map，并将状态路由与列表归并算法解耦。
- **设计**：
  - 在 `server/engine-catalog.ts` 新增声明式元数据：`storageGroup`（同组互斥，如 `agy` / `agy-acp`）、`mountPriority`（预挂载优先级，替代 `agy-quick`/`agy-q` 特判）、`supportsElsewhere`；
  - 抽离 `server/domains/engine-routing-table.ts`，将 `convEngineMap`、`sessionEngineMap`、`nativeCliConvIds`、`nativeCliSessionKeys` 收敛为单一数据结构，统一清理与失效；
  - 借鉴上游 `server/multi-engine-merge.ts`，将多引擎列表聚合（`mergeConversationsList`、`mergeProjectsList`、`mergeSessionsList`、`mergeSearchResults`）抽离为无状态纯函数模块并补齐排序/去重单测。

#### 批次 5B：既有 `server/universal/acp/` 瘦身收编与 AGY 驱动层解耦
- **目标**：实测 `claude-acp-driver.ts`（496 行）、`codex-acp-driver.ts`（303 行）、`qoder-acp.ts`（745 行）3 个驱动已继承 `AcpAgentDriver` 且复用 `acp/connection.ts`；本批聚焦瘦身膨胀至 1,030 行的 `acp-driver.ts`、收编剩余 **2 个仍直接继承 `BaseAgentDriver` 的老 ACP 驱动**（`codebuddy-acp.ts` 2,019 行 + `agy-acp.ts` 3,429 行），并解耦 AGY 驱动层大文件（`agy-native.ts` 2,862 行、`agy-session-sync.ts` 2,406 行）。
- **设计**：
  - **基于既有目录瘦身（禁重复造第二套内核）**：将超限的 `acp-driver.ts`（1,030 行）拆出 `acp-session-slot.ts`（会话槽位与跨会话隔离键）压回 ≤ 600 行，并统一复接 `server/path-boundary.ts` 文件 RPC 边界校验及 `configOptions`/effort 串行队列与超时降级；
  - **薄 `AcpAdapterFlavor` + 初始化能力协商**：参考 `t3code` 的 `AcpAdapterFlavor` 模式，通用 ACP 内核零引擎字面量；各驱动只注入薄方言 Flavor（工具归一化、审批映射、prompt/steer 判定、子代理提取），版本差异（如 steer / eager MCP / systemPrompt append）统一在 `initialize` 阶段做声明式能力探测；高启动开销探针（如用量刷新）独立节流，不与常规健康检查混跑；
  - 按由小到大顺序（`codebuddy-acp` → `agy-acp`）收编剩余 2 个老 ACP 驱动，仅保留协议方言适配，并将全部 5 个 ACP 驱动接入 `tests/helpers/driver-contract.ts` 合约测试套件；
  - 针对高频热点的 `agy-native.ts` 及 `agy-session-sync.ts`，将协议解析 / 流式事件转换与会话状态机解耦，缩小跟进 AGY 客户端协议变动时的改动面。

#### 长期按需演进与明确不做项（低 ROI，不单独立项）
- **前端侧栏状态出表**：复用 `host-telemetry-store` 模式，将 `conversations` / `sessions` / `projects` 从根 `useReducer` 拆出为独立外部 store，减少 `App.tsx` 与 `MessageList.tsx` 无效重渲染。
- **`App.tsx`（1,802 行）与 `LeftPanel.tsx`（1,314 行）渐进瘦身**：借鉴上游将壳层组件（弹窗装配、布局外壳）与桥接 hooks 从 `App.tsx` 抽出的职责边界，在既有 `web/src/hooks/` 与 `web/src/components/` 目录下渐进拆出即可；**严禁为对齐上游 `web/src/app/` 或 `web/src/features/` 命名而全盘搬家改路径**（无收益且破坏 git blame 与既有守卫）。
- **明确不照搬上游的 3 项边界**：
  1. **不照搬 `server/core/` 大重写**：继续沿用本仓轻量 3 层（`server/contracts/` + `server/domains/` + 引擎薄层），`server/agent-service.ts`（17,367 行）与 `server/dsh/dsh-agent-service.ts`（5,235 行）均未进近 100 次前 15 热点，只对跨引擎共享机制做精准抽域，不做高风险强拆；
  2. **不回退滚动 FSM**：上游 `use-chat-scroll.ts` 仍为布尔 ref 写法，本仓保留 5 态 `chat-scroll-fsm.ts` 并按批次 4A 斩断外部可写 ref 旁路；
  3. **首屏分包独立演进**：上游 `web/vite.config.ts` 尚未做 `highlight.js` 瘦身与 `i18n` 按语言分包，批次 4C 按本仓方案独立推进。

---

## 四、标准化改造执行流程（单批 SOP）

每一批次严格执行以下 **6 步闭环**（中大型批次 2 / 3 / 4A / 5B 建议直接走 `/df` 八步研发流程）：

1. **基线锁定（动手前）**：
   - 确认 `/projects/len-deck-dev` 工作区干净、`dev` 与 `main` 同步；
   - 先补或确认本批目标模块的**行为回归单测**，保证重构前后行为可量化对比。
2. **小范围实施（单批单主题）**：
   - 严禁夹带无关 UI 微调或顺手重构其他批次模块；
   - 每批控制在 **1～3 个语义清晰的 commit**（批次 2 按 Pi → Universal → DSH 拆 3 个 commit）。
3. **补齐防回流守卫**：
   - 同步更新 `tests/unit/arch-boundaries.test.ts`（下调行数基线 / 新增依赖禁令）或新增专项契约单测；
   - **测试分层**：架构禁令优先落静态守卫；行为单测聚焦纯状态机与核心协议契约（黑盒锁输入输出与边界），克制对内部实现或薄转发层编写重 mock 碎片化单测（胶水链路交由 `typecheck` + 第 5 步黄金路径覆盖）。
4. **提交前三连验（CI 硬门禁）**：
   - `npx prettier --write <改动文件>`
   - `npm run typecheck`（6 个 tsconfig 零报错）
   - `npx vitest run <相关单测> tests/unit/arch-boundaries.test.ts`（注：`agent-service.ts` 基线 17,280 / 现 17,367 与 `dsh-agent-service.ts` 基线 5,200 / 现 5,235 存在改动前既有的存量超限，未改动这些文件时验收口径为“不新增失败、不恶化基线”）
5. **前端/跨端实测（涉及 UI、滚动或 Room 批次必做）**：
   - 隔离端口（≥ 8900，独立 `mkdtemp` data-dir）启动并运行 Playwright 黄金路径冒烟：流式发送与中止、切会话与加载历史、跨引擎切换、多端附着只读/接管、桌面+移动滚动与弹窗层级。
6. **合入、构建与推送（遵循 `len-deck-sync.md`）**：
   - 提交 `dev` → 合并 `main` → `npm run build` → 推送远端；
   - 若影响线上服务，经确认后按 `delayed-service-restart.md` 重启验证，再进入下一批次。

---

## 五、批次排期与进度追踪

| 批次 | 对应 `df` 阶段 | 主题 | 优先级 | 预计改动面 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 批次 1 | 已完成 | `SnapshotEmitter` 单源化 + `snapshot_delta` 去 `...ui` 粘滞 | P0 | 三引擎快照出口 + 前端 reducer | ✅ 已完成（`5af40c3be` / `a60fce43f` / `4cba58a2f`；另清存量假体守卫 `dd2f38a3f`） |
| **批次 1.5** | 已完成 | Delta 失配零副作用 + 审批粘滞修复 + `subscribeConversation` 收口 | **P0** | 3 个文件（< 100 行） | ✅ 已完成（`aa8687234`） |
| **批次 4C** | 已完成 | 前端首屏包体瘦身（`SCMPanel` 混引、`highlight.js` tree-shaking；`i18n` 经实测裁剪） | **P1** | `useAppScmTab` / `App` / `markdown-highlight-loader` | ✅ 已完成（`f84954ed0`） |
| **独立基建** | 已完成 | Vitest Browser Mode 最小骨架 + `Modal` 真浏览器用例 | **P1** | `vitest.browser.config.ts` + `tests/browser/` | ✅ 已完成（`b2c2ec35a`） |
| **批次 2** | **Stage A** | 统一 `RoomHubCore`（Pi → Universal → DSH，纯服务端零协议变更） | **P0** | `server/domains/session-core/` + 3 份 `*-room-hub.ts` | ✅ 已完成（`b99b4a25d` / `ad129bef8` / `b69cd8ae6` / `1793764fa` / `f7d3f1cd0`） |
| **批次 3（上）** | **Stage B1** | 收紧基线 + 清洗 `driver-session-hooks` 去 AGY 化 + 解耦 `turn-finalizer` + 淘汰 Sink Proxy | **P1** | `server/universal/`（核心解耦）+ 守卫 | ✅ 已完成（`30152c0b0` / `0218c69d6` / `2f2bc5991`） |
| **批次 3（下）** | **Stage B2** | `universal-session.ts` 协作者瘦身（4,846 行，基线 4,850）+ `driver-contract.ts` 合约套件 | **P1** | `server/universal/` + `tests/helpers/driver-contract.ts` | ✅ 已完成（`d6550e2fa` / `7e0161e93`） |
| **批次 3.5** | **Stage C** | Provider 孤儿进程 `boot_id + starttime` 清扫（挂 `spawn-child.ts`）+ 事件循环监控升级 | **P1** | `server/provider-processes.ts` + `server/runtime-health-log.ts` | ✅ 已完成（`5c1f0d5ab` / `cebfe0fcf` / `9950e780d`） |
| **批次 4A + 4B-1** | **Stage D** | 前端稳态合并：滚动只读化/真浏览器回归 + CSS `@layer` 归层与高频触屏 Hover 守卫 | **P1** | `use-chat-scroll.ts` + `styles.css`/`main.tsx` + 测试 | ✅ 已完成（`f0a852eea` / `198d3bbe4`） |
| **批次 5A** | **Stage E** | `MultiEngineBroker` 引擎元数据化 + `EngineRoutingTable` + 纯函数归并 | **P2** | `server/engine-catalog.ts` + `server/domains/engine-routing-table.ts` + `server/multi-engine-merge.ts` + `server/multi-engine.ts` | ✅ 已完成（`7d3264a64` / `df53800dc` / `09afe18c6` / `7d7d4c39a`） |
| **批次 5B（上）** | **Stage F1** | `acp-driver.ts` 瘦身 + `AcpAdapterFlavor` / `initialize` 协商 + 收编 `codebuddy-acp` | **P2** | `server/universal/acp/` + `codebuddy-acp.ts` | ✅ 已完成（`f0b0d2037` / `d2021faea` / `8b59ee47a`） |
| **批次 5B（下）** | **Stage F2** | 收编 `agy-acp.ts` + 解耦 `agy-native.ts` / `agy-session-sync.ts` | **P2** | `drivers/agy-*.ts` + `agy-session-sync.ts` | ✅ 已完成（`130f1a000` / `1b3b6bbb7` / `59305ace4` / `3460cd789`） |
| **批次 4B-2** | 不单开 `df` | `styles.css` 高频块按需拆出（无硬性 5,000 行 KPI） | **P2** | `web/src/styles/` | ⬜ 日常顺手演进 |

---

## 六、`df`（dev-flow）分阶段执行路线图

> **拆分与合并原则**（严格适配 `dev-flow` 八步流程 + 2 核 ARM64 宿主机 ≤ 2 路 worktree 并发）：
> - **拆大防炸**：将原批次 3 拆为 `Stage B1 / B2`、原批次 5B 拆为 `Stage F1 / F2`，单轮 `df` 控制在 ≤ 15 文件、diff ≤ 1,500 行，避免全砸同一巨型文件导致无法并行与步骤 5 终审失焦；
> - **合小提效**：将减脂后均偏小且文件 100% 零重叠的原批次 `4A` 与 `4B-1` 合并为 `Stage D`，一次 `df` 双路并行交付并复用单次 `build:web` + `test:browser` 终验；
> - **零冲突切分**：每轮并发子路写边界严格互斥，涉及公共巨型文件（如 `universal-session.ts`、`multi-engine.ts`）的最终接线统一收口给主 Agent 在步骤 4 完成。

### 主线阶段（P0 / P1，推荐按序推进；Stage C / D 可随时插队）

| 阶段 | 建议触发口令 | 子代理编排（≤ 2 并发）与文件边界 | 预计 Commit | 关键终验 |
| --- | --- | --- | --- | --- |
| **Stage A** ✅<br>（原批次 2 · P0 · 已完成） | `df 执行架构文档 Stage A（统一 RoomHubCore）` | **两段式**：<br>① 路 1：新建 `server/domains/session-core/room-hub-core.ts`（含 `pruneViewers`/`onOwnerDisposed`/冲突新鲜度裁决）+ 契约单测 + 切 Pi（`conversation-room-hub.ts` 与 `agent-service-daemon.ts` 附着陈旧校验）；<br>② 路 2a / 2b **并行**：分别切 Universal（`universal-room-hub.ts`）与 DSH（`dsh-room-hub.ts`），零写冲突 | 3 commits（Pi → Universal → DSH） | `typecheck` + Room 契约单测 + `arch-boundaries` + `npm run build` |
| **Stage B1** ✅<br>（原批次 3 上 · P1 · 已完成） | `df 执行架构文档 Stage B1（Universal 去 AGY 耦合与淘汰 Sink Proxy）` | **2 路并行 + 主收口**：<br>① 路 1：`driver-base.ts` 淘汰 Proxy 改 `ScopedAgentEventSink` + 单测；<br>② 路 2：清洗 `driver-session-hooks.ts` 零引擎名 + 解耦 `universal-turn-finalizer.ts`（去 `agy-*` 直连与后置副作用非阻塞）；<br>③ 主 Agent 步骤 4：收紧基线至 `6800` 并完成 `universal-session.ts` 接线 + 守卫 | 3 commits（`30152c0b0` / `0218c69d6` / `2f2bc5991`） | `typecheck` + universal 单测 + `arch-boundaries` + `npm run build` |
| **Stage B2** ✅<br>（原批次 3 下 · P1 · 已完成） | `df 执行架构文档 Stage B2（UniversalSession 协作者瘦身与驱动合约套件）` | **2 路并行 + 主收口**：<br>① 路 A：抽离 8 个协作者（`universal-model-controller.ts` / `universal-interaction.ts` / `universal-conv-ops.ts` / `universal-history-ops.ts` / `universal-settings-ops.ts` / `universal-scm-commit.ts` / `universal-subagent-helpers.ts` / `universal-subagents.ts`），主文件降至 4,846 行（基线 4,850）；<br>② 路 B：新建 `tests/helpers/driver-contract.ts` 与 `tests/unit/driver-contract.test.ts`（错误注入级/cwd 接线级）；<br>③ 守卫：补齐新协作者体积/反向引用/纯协作者零 AGY 与递归 AGY 棘轮 | 2+ commits（`d6550e2fa` / `7e0161e93`） | `typecheck` + `driver-contract` + `arch-boundaries` + `npm run build:server` |
| **Stage C** ✅<br>（原批次 3.5 · P1 · 已完成） | `df 执行架构文档 Stage C（孤儿进程清扫与事件循环监控升级）` | **2 路完全并行（零冲突）**：<br>① 路 1：新建 `server/provider-processes.ts` + 单点接入 `server/spawn-child.ts` + 单测；<br>② 路 2：升级 `server/runtime-health-log.ts`（`makeLagTracker` + `elu`/`resourceUsage` 归因）+ 单测 | 3 commits（`5c1f0d5ab` / `cebfe0fcf` / `9950e780d`） | `typecheck` + 2 个新增单测 + `npm run build:server` |
| **Stage D** ✅<br>（合并 4A + 4B-1 · P1 · 已完成） | `df 执行架构文档 Stage D（前端滚动只读收口与 CSS 归层 Hover 守卫）` | **2 路完全并行（零冲突）**：<br>① 路 1（4A）：`use-chat-scroll.ts` / `MessageList.tsx` 收敛只读 ref + 删 `readFsm()` 补丁 + 新增 `tests/browser/chat-scroll.browser.test.tsx`；<br>② 路 2（4B-1）：`styles.css` / `main.tsx` 14 个 CSS 归入 `@layer` + 顶栏/操作栏 `:hover` 静态守卫 | 2 commits（滚动收口 + CSS 归层守卫） | `typecheck` + 静态 CSS 守卫 + `npm run test:browser` + `npm run build:web`（无需重启后端） |

### 按需阶段（P2，有新引擎接入或 AGY 协议大改前推进）

| 阶段 | 建议触发口令 | 子代理编排（≤ 2 并发）与文件边界 | 预计 Commit | 关键终验 |
| --- | --- | --- | --- | --- |
| **Stage E** ✅<br>（原批次 5A · P2 · 已完成） | `df 执行架构文档 Stage E（MultiEngineBroker 元数据化与纯函数归并）` | **2 路并行 + 主收口**：<br>① 路 1：`server/engine-catalog.ts` 元数据 + 新建 `server/domains/engine-routing-table.ts`；<br>② 路 2：新建 `server/multi-engine-merge.ts` 纯函数归并 + 单测；<br>③ 主 Agent 步骤 4：`server/multi-engine.ts` 接线清理硬编码 + Stage E 守卫 + `pi max` 终审收口 | 4 commits（`7d3264a64` / `df53800dc` / `09afe18c6` / `7d7d4c39a`） | `typecheck` + multi-engine 单测 + `npm run build:server` |
| **Stage F1** ✅<br>（原批次 5B 上 · P2 · 已完成） | `df 执行架构文档 Stage F1（ACP 内核瘦身与收编 codebuddy-acp）` | **2 路串行/接力 + 终审收口**：<br>① 路 1：`acp-driver.ts`（593 行）拆出 `acp-session-slot.ts`（483 行）、`acp-flavor.ts`（245 行）、`acp-fs-rpc.ts`（137 行，复接 `path-boundary.ts`），通用内核零引擎硬编码，Qoder/Codex 接管方言；<br>② 路 2：收编 `codebuddy-acp.ts`（2,019 → 792 行，历史/用量拆分至 `codebuddy-history.ts` 473 行）至 `AcpAgentDriver` 并接入四驱动统一合约套件 `tests/unit/acp-driver-contract.test.ts`；<br>③ `pi max` 终审收口全部 4 项 P0 与 8 项 P1 缺陷 | 3 commits（`f0b0d2037` / `d2021faea` / `8b59ee47a`） | `typecheck` + 8 份 ACP 单测（205 条）+ Stage F1 守卫 + `npm run build:server` |
| **Stage F2** ✅<br>（原批次 5B 下 · P2 · 已完成） | `df 执行架构文档 Stage F2（收编 agy-acp 与解耦 AGY 驱动层）` | **2 路并行 + 终审收口**：<br>① 路 1：`agy-acp.ts`（3,429 → 925 行，永久移出 >3000 行白名单）收编至 `AcpAgentDriver` 并拆出 5 个无环单向协作者，接入五驱动统一合约 `tests/unit/acp-driver-contract.test.ts`（45 条）；<br>② 路 2：`agy-native.ts`（2,953 → 1,461 行）拆出 3 个协作者、`agy-session-sync.ts`（2,406 → 477 行）拆出 3 个协作者并保持 100% 导出兼容；<br>③ `pi max` 终审收口全部 4 项 P0、7 项 P1 与有效 P2 缺陷，新增真实路径回归套件与无环架构守卫 | 4 commits（`130f1a000` / `1b3b6bbb7` / `59305ace4` / `3460cd789`） | `typecheck` + 28 份 ACP/AGY 单测（362 条）+ Stage F1/F2 守卫 + `npm run build:server` |
