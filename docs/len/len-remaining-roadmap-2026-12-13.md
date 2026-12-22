# LenDeck 剩余未处理项全量对账与性价比改造计划

> **对照基线**：
> - 原审计报告：`/projects/len-deck-dev/docs/len/len-source-review-2026-12-13.md`（76 条问题 + 五维架构评估）
> - 前期路线图：`/projects/len-deck-dev/docs/len/len-refactor-plan-2026-12-13.md`（已完成 4 阶段 commit：`16ed3c6f`、`a12e74b6`、`b6005186`、`e91093c6`）
> - **排序原则**：**不考虑改造风险，仅按性价比（收益 / 投入）从高到低排名**；所有高风险项均显式标记 `🔴 高风险` 并注明风险来源。
> - **编写日期**：2026-12-13

---

## 一、全量对账与漏项补齐

将原审计报告的 **76 条问题（17 P1 + 40 P2 + 19 P3）+ 5 项架构/工程专题** 逐条对照已落地的 4 个 commit，核对结果如下：

- **已完全落地**：47 条（含 15 条 P1、24 条 P2、8 条 P3）。
- **部分完成、需补齐收尾（4 条）**：
  1. **`P1-15`（插件作用域）**：阶段 0 已给 `withPluginScopeAsync` 加串行链消除并发交错，但尚未彻底删除模块级 `pluginScope` 改为 `createPluginHostApi(deps, pluginId)` 实例闭包，且 `web/src/components/PluginPage.tsx:75-78` 的 `mount()` 仍在作用域外。
  2. **`I-04`（LSP 工具）**：阶段 1 已补 32MB 读缓冲上限，但 `server/lsp-tool.ts:524` 的 `syncDocument` 仍是同步整文件读，未改异步 `fs.promises.readFile` + 大小限制。
  3. **`P3-02`（插件注册清理）**：阶段 3 已在 `web/src/plugin-host.ts` 实现并导出 `clearPluginRegistrations(pluginId)`，尚需在 `web/src/plugin-loader.ts` 卸载 / 热重载 epoch 变更路径接通调用。
  4. **`P3-17`（会话 `dispose()`）**：阶段 3 已补 `convs.clear()`，但 `server/agent-service.ts:17801-17905` 仍是串行 `await` 释放各 `conv.runtime`，尚未改 `Promise.allSettled` 并发释放。
- **旧路线图漏记、本次补齐（3 条）**：
  1. **`P3-09`**：`server/workspace-queue.ts:24-35` 工作区命令队列无超时，单条命令 hang 住会永久饿死后续切项目/建会话/切分支命令。
  2. **`P3-10`**：`server/background-executors.ts:127-132` boot 执行者串行启动无超时，单个插件/执行者卡死会拖停后续启动与探针。
  3. **`P3-11`**：`server/subagents.ts:452-499,905-946` 单条 `spawn` 复制了批量 `spawnSpec` 的第二套实现。
- **旧路线图编号笔误顺带校正**（本文一律采用原审计报告编号）：
  - `D-03`（manifest O(n²)）已完成，未处理的是 **`D-02`**（每分片重写 `state.json`）；
  - `toolLifecycleSeqs` 为 **`D-04`**，`downloads` Map 为 **`P3-15`**；
  - `terminals.ts safeCwd`（`P3-04`）已完成，未处理的是 **`P3-06`**（`server/data-dir.ts` 数据目录单源）；
  - `client-state.ts` 同步写改异步为 **`X-01`**（非 `I-04`）。

> 合计剩余：**25 项值得改**（含 4 项收尾补齐 + 3 项旧文档漏记 + 18 项原高风险/架构项）+ **5 项没必要改 / 暂不建议改**。

---

## 二、值得改的全量清单（按性价比 ROI 从高到低排名）

> 风险标记说明：`🟢 低风险` · `🟡 中风险` · `🔴 高风险`（涉及核心状态机、协议/持久化格式、大范围跨文件改造或需真机验证）。

### S 级：极高性价比（投入小、见效快，直接消除卡死/泄漏/串台隐患）

| 排名 | 编号 | 位置 | 问题与收益 | 投入 | 风险标记 |
| --- | --- | --- | --- | --- | --- |
| **1** | `D-04` ✅ (`2d70c7f4`) | `server/device-center/hub.ts:4138,4162` | `toolLifecycleSeqs` 只增不减；任务结算时 `delete` + `capEntries(4096)`，10 行代码消除 Hub 长期运行内存泄漏 | 极小 | `🟢 低风险` |
| **2** | `P3-15` ✅ (`2d70c7f4`) | `browser/runtime/manager.ts:129,1154-1156` | `downloads` Map 只增不减且每次下载 O(n) 全表扫描；补上限 200 LRU + `Set<path>` 判重 | 极小 | `🟢 低风险` |
| **3** | `P3-09` ✅ (`533f61f4`) | `server/workspace-queue.ts:24-35`、`dispatch-sessions.ts:184-192` | 工作区命令队列无超时，单条 hang 住永久饿死所有切工作区/建会话操作；加单条超时 + `AbortSignal` + notice | 小 | `🟡 中风险` |
| **4** | `P3-10` ✅ (`533f61f4`) | `server/background-executors.ts:127-132`、`server/index.ts:2095-2099` | boot 串行启动无超时，单执行者卡死拖停整个启动链和 probe；加 `Promise.race` 超时并独立启动 `startProbing` | 小 | `🟡 中风险` |
| **5** | `P3-02` ✅ (`76299c62`) | `web/src/plugin-loader.ts` | 将阶段 3 已实现的 `clearPluginRegistrations(pluginId)` 接到插件卸载/热重载路径，彻底消除热重载残留 handler | 极小 | `🟢 低风险` |
| **6** | `I-04` ✅ (`468a1dbc`) | `server/lsp-tool.ts:524` | `syncDocument` 同步整文件读改 `fs.promises.readFile` + `stat` 大小上限，消除大文件触发 LSP 时的主线程卡顿 | 极小 | `🟢 低风险` |
| **7** | `P3-17` ✅ (`c9d0ad9b`) | `server/agent-service.ts:17801-17905` | `dispose()` 由串行 `await` 各 `conv.runtime` 改为 `Promise.allSettled` 并发释放，显著加快关闭/重启速度 | 极小 | `🟢 低风险` |
| **8** | `P1-15` ✅ (`76299c62`) | `web/src/plugin-host.ts:840-849`、`web/src/components/PluginPage.tsx:75-78` | 删掉模块级 `pluginScope`，改为 `createPluginHostApi(deps, pluginId)` 实例闭包，并将 `PluginPage` 的 `mount()` 纳入同一归属 | 小 | `🟡 中风险` |

### A 级：高性价比（中等投入，根治多套平行实现、隐性并发故障与高频 IO 瓶颈）

| 排名 | 编号 | 位置 | 问题与收益 | 投入 | 风险标记 |
| --- | --- | --- | --- | --- | --- |
| **9** | `P3-16` + `P1-16` ✅ (`632b8dea`) | `desktop/main.ts:1374-1377`、`desktop/browser-host.ts:380-435` | 合并 5 套桌面 IPC 信任判定为单一 `assertTrusted(event, kind)`，`browser-*` 补主帧校验，`open-with-system` 接入 `fileGrants`；从根上防止未来新增桌面 IPC 漏校验 | 中 | `🔴 高风险`（涉及全部 Electron IPC 门禁，改错可能阻断合法桌面交互） |
| **10** | `C-04` + `C-10` ✅ (`d69a0c04`) | `server/agent-service.ts:2492,6615,12123,12529,12778-12798` | 将 `deferredPrompts` / `queuedSteeringEntries` 收口至 `ConversationDelivery`，撤回与快照投影读单一队列；根治压缩期消息无法撤回、顺序未定义与状态漂移 | 中 | `🔴 高风险`（触及核心消息入队/撤回/快照投影状态机） |
| **11** | `P3-08` ✅ (`7ad26074`) | `web/src/api-client.ts` 及 16 处前端裸 `fetch` | 统一前端所有 `/api` 请求走 `requestJson`/`apiFetch` 并加静态守卫；统一鉴权、baseUrl 与错误回执 | 中 | `🔴 高风险`（部分调用含流式/二进制/FormData，需逐接口验证） |
| **12** | `C-01` ✅ (`c7dfe746`) | `server/agent-service.ts:979-990,6625,12623` | 拆分 `peekActive()`（纯读）与 `ensureActive()`（显式切换），只读/事件/finally 全走 `peekActive()`；根治后台事件触发的“幽灵切会话” | 中 | `🔴 高风险`（`agent-service.ts` 全文件存在大量隐式依赖 `active()` 副作用的调用点） |
| **13** | `E-05` ✅ (`35691dcd`) | `server/universal/agy-session-sync.ts:496-581` | agy transcript 改为 `lastOffset` 增量读 + 截断/轮转回退，比较改用 `step_index`/`argumentsText` 替代高频 `JSON.stringify`；显著降低 agy 长会话流式期 CPU/内存 | 中 | `🔴 高风险`（涉及多行截断、文件轮转与历史同步边界） |
| **14** | `X-01` ✅ (`eb9c6e3e`) | `server/client-state.ts:1183-1194` | 请求路径的 `writeJsonAtomicSync` 改为内存先行 + 异步串行队列写盘 + 关停 flush；消除 Windows 上 EBUSY 退避阻塞整个主线程（最坏 630ms） | 中 | `🔴 高风险`（涉及高频并发状态写盘顺序与进程退出 flush 语义） |
| **15** | `D-01` + `D-02` ✅ (`871ed007`) | `server/device-center/transfers.ts:257-268`、`transfer-stream.ts:889-914` | 大文件传输每 32KB 分片不再全量重写注册表与 `state.json`，改为 append-only chunk journal + 状态跃迁再全量落盘；消除数十 GB 写放大与 fsync 风暴 | 中 | `🔴 高风险`（涉及跨重启持久化格式变更与旧 `state.json` 向下兼容） |
| **16** | `B-03` ✅ (`68c870d8`) | `browser/storage/index.ts:218-224`、`browser/runtime/manager.ts:329-331` | 内置浏览器每次导航不再全量重写 5000 条历史，改为按天分片 JSONL 追加或内存批量 flush，写失败打 warn + 退避重试 | 中 | `🔴 高风险`（涉及历史文件格式变更与旧 `history.json` 迁移兼容） |
| **17** | `P3-11` ✅ (`baae6857`) | `server/subagents.ts:452-499,905-946` | 单条子代理 `spawn` 复用到批量 `spawnSpec` 并抽 `formatSpawnResult`，消灭两套平行 spawn 逻辑分叉 | 小 | `🟡 中风险` |
| **18** | `C-02` ✅ (`e9f7c351`) | `server/agent-service-daemon.ts:636-655,1355-1359` | 离线 `ClientSession` 在 `sinkCount() === 0` 且无活跃后台任务、超过 TTL 后停 interval 或自动 `dispose()`，防止服务端常驻多周后内存与空转 CPU 持续增长 | 中 | `🔴 高风险`（涉及多端断线重连、后台运行中对话/子代理保活语义） |

### B 级：中高性价比（投入较大，但决定长期架构上限与研发提效）

| 排名 | 编号 | 位置 | 问题与收益 | 投入 | 风险标记 |
| --- | --- | --- | --- | --- | --- |
| **19** | `ARCH-01` ✅ (`d2ea3047`) | `server/agent-service.ts`、`universal-session.ts`、`dsh-agent-service.ts` | 三套会话显式 `implements DispatchSession`，补 `session-capability-matrix.test.ts` 统一验证最小能力契约；把“漏实现方法”前置到编译期 | 中 | `🔴 高风险`（暴露现有接口签名差异，需同步调整引擎适配层） |
| **20** | `P3-06` ✅ (`39210675`) | `server/index.ts`、`terminals.ts`、`uploads.ts`、`remote-ssh-service.ts` 等 30+ 处 | 抽唯一 `server/data-dir.ts`（`resolveDataDir()`），消除 `--data-dir` 只对一半模块生效的分叉 | 中偏大 | `🔴 高风险`（波及 CLI、桌面端、守护服务及大量测试的路径注入） |
| **21** | `P3-12` ✅ (`573dde3d`) | `server/universal/drivers/agy-acp.ts`（3,102 行）、`codebuddy-acp.ts`（2,134 行） | 抽取 `AcpTransport` 或统一复用 `AcpAgentDriver` 的 RPC/超时/权限/工具解析框架，仅保留引擎特有会话语义；降低新增与维护 ACP 引擎成本 | 大 | `🔴 高风险`（核心外部引擎协议驱动重写，回归面广） |
| **22** | `ARCH-02` ✅ (`0b985b31`) | `server/domains/session-core/`（对标 32,985 行三套上帝类） | 按 Strangler 模式分批抽离 6 大域 Host（`SettingsPresetHost` → `SnapshotEmitter` → `ConversationRegistry` → `McpSkillHost`/`TerminalHost`/`SubagentHost`），由三套 session 组合复用 | 大 | `🔴 高风险`（涉及最热 3 个核心文件，跨全链路状态协同） |
| **23** | `B-01` ✅ (`a7abfc47`) | `browser/runtime/manager.ts:868-877,961-982` | CDP 虚拟认证器 attach 改单 owner + refcount，监听 `dbg detach` 复位 `enabled/authenticatorId`；修复 Passkey 与页面脚本混用后长期失效 | 中 | `🔴 高风险`（强依赖 Electron 桌面 CDP 真机环境验证） |
| **24** | `E-04`（收尾） ✅ (`6168c388`) | `server/dsh/dsh-client.ts:426-427` | DSH 写侧 `stdin.write` 返回 `false` 时 `await once(stdin, "drain")` 补齐背压控制（读缓冲上限已在阶段 1 完成） | 小 | `🟡 中风险` |
| **25** | `ARCH-03` ✅ (`8d8aa6ec`) | `package.json`、`scripts/test-changed.mjs`、`scripts/benchmark-baseline.mjs`、`tests/unit/arch-hygiene-guard.test.ts` | 落地 `test:changed` 按改动面选测、建立 benchmark 性能基线对比、增加 >3,000 行新增文件/关键目录空 catch CI 提醒 | 中 | `🟢 低风险` |

---

## 三、没必要改 / 暂不建议改的清单

以下 5 项在原审计报告中被提及，但结合 LenDeck 当前架构、产品定位与投入产出比评估，**不建议投入精力改造**：

| 编号 | 位置 / 主题 | 原报告建议 | 为什么没必要改 / 暂不建议改 |
| --- | --- | --- | --- |
| **N-01** | `web/src/styles.css`（30,239 行）拆源 | 按 `@layer` + 功能域拆成 `styles/` 源文件，构建时拼回单文件 | 零运行期性能/稳定性收益；现有大量 CSS 单测守卫与“单文件 `styles.css`”约束已稳定运转，拆源反而增加构建复杂度与层叠顺序回归成本。除非出现多人高频改样式严重冲突，否则不必动。 |
| **N-02** | `P3-18`（`server/universal/index.ts` 循环依赖） | 单独重写 barrel 导出图消除 1 组运行时循环依赖 | 当前未触发初始化时序异常，单独拆图收益极低；待推进 `ARCH-02`（`SessionCore` 拆分）时顺手将 `stripAgyEnginePrefix` 迁至叶子模块即可，没必要单独列项折腾。 |
| **N-03** | `P3-19`（`uncaughtException` 改为退出进程） | `server/agent-service.ts:2196-2201` 改为记录后 `shutdown(1)` | LenDeck 是本地单机/个人长驻工作台，不是无状态多副本集群。未捕获异常时直接自杀会瞬间打断用户所有正在运行的终端 PTY、长对话与传输任务。更合适的是保持保活 + 强化告警日志 + 可选在 UI 提示 `degraded`，而非直接 `exit(1)`。 |
| **N-04** | `ARCH-05`（前端首屏 914KB JS / 628KB i18n 重度拆包） | 深度拆分入口包与语言包以压缩首屏体积 | LenDeck 已启用 brotli 预压缩（实测 7.49MB → 1.71MB）且核心场景为本地回环/Electron/局域网工作台；深度拆包对交互流畅度收益有限，远不如阶段 2 已做的 `DeferredMount` 与减少无谓重渲染划算。 |
| **N-05** | 一次性重写合并三套会话引擎 | 推倒 `ClientSession` / `UniversalSession` / `DshClientSession` 合为一个超级类 | 原审计报告 6.5 节本身也明确反对：pi SDK、ACP、DSH 存在真实协议与语义差异，强行一锅烩只会造出更难维护的分支地狱。必须坚持 `ARCH-02` 的组合式 Host 抽离。 |

---

## 四、按性价比排序的改造计划（不考虑风险，纯 ROI 驱动）

```mermaid
flowchart LR
    W1["Wave 1：快赢收尾与防卡死<br/>排名 #1–#8（8 项，全低/中风险）<br/>1–2 天"]
    W2["Wave 2：核心正确性与单源收口<br/>排名 #9–#12, #17（5 项，含 4 项🔴高风险）<br/>1–2 周"]
    W3["Wave 3：高频 IO、写放大与常驻内存<br/>排名 #13–#16, #18（5 项，全🔴高风险）<br/>1–2 周"]
    W4["Wave 4：架构上限与长期提效<br/>排名 #19–#25（7 项，含 5 项🔴高风险）<br/>按迭代节奏持续推进"]

    W1 --> W2 --> W3 --> W4
```

### Wave 1：快赢收尾与防卡死（排名 #1～#8 · 性价比最高）

- **包含条目**：`D-04`、`P3-15`、`P3-09`、`P3-10`、`P3-02`（收尾）、`I-04`（收尾）、`P3-17`（收尾）、`P1-15`（收尾）。
- **高风险项**：无（全部为低/中风险）。
- **核心产出**：消除剩余 2 处内存泄漏、堵死工作区队列与后台启动链的单点卡死、彻底根除模块级 `pluginScope`、加快服务退出与 LSP 大文件同步。
- **验收标准**：新增队列超时/启动超时/插件实例闭包/容器上限回归单测全绿，`npm run typecheck` 通过。

### Wave 2：核心正确性与单源收口（排名 #9～#12、#17）

- **包含条目**：
  - `P3-16` + `P1-16`（收尾） `🔴 高风险`
  - `C-04` + `C-10`（待发队列收口） `🔴 高风险`
  - `P3-08`（前端 16 处裸 `fetch` 统一） `🔴 高风险`
  - `C-01`（`peekActive()` vs `ensureActive()`） `🔴 高风险`
  - `P3-11`（`subagents.ts` 单条 spawn 复用）
- **核心产出**：统一桌面 IPC 安全门禁、统一用户待发队列与撤回/快照语义、消灭前端裸 `fetch`、彻底杜绝只读路径隐式切会话。
- **验收标准**：补齐压缩期撤回、并发切会话、桌面 IPC 信任矩阵单测，新增“前端禁裸 `fetch`”静态守卫。

### Wave 3：高频 IO、写放大与常驻内存（排名 #13～#16、#18）

- **包含条目**：
  - `E-05`（`agy-session-sync.ts` 增量读） `🔴 高风险`
  - `X-01`（`client-state.ts` 异步串行落盘） `🔴 高风险`
  - `D-01` + `D-02`（大文件传输分片改 append-only journal） `🔴 高风险`
  - `B-03`（浏览器历史改增量追加） `🔴 高风险`
  - `C-02`（离线 `ClientSession` 自动停表/释放） `🔴 高风险`
- **核心产出**：消灭长会话、Windows 状态写盘、256MB 跨设备传输与浏览器高频导航下的主线程卡顿和磁盘写放大，稳住常驻服务多周 RSS。
- **验收标准**：所有持久化格式变更均需通过“旧格式向下兼容 + 损坏文件拒写 + 重启恢复”测试；`scripts/benchmark-*.mjs` 对比有可观测下降。

### Wave 4：架构上限与长期研发提效（排名 #19～#25）

- **包含条目**：
  - `ARCH-01`（三套会话 `implements DispatchSession` + 能力矩阵） `🔴 高风险`
  - `P3-06`（`server/data-dir.ts` 全局单源） `🔴 高风险`
  - `P3-12`（ACP 驱动复用 `AcpAgentDriver`） `🔴 高风险`
  - `ARCH-02`（`server/domains/session-core/` 6 大域 Host 渐进抽离） `🔴 高风险`
  - `B-01`（CDP 虚拟认证器 detach 复位） `🔴 高风险`
  - `E-04`（收尾：DSH 写侧背压）
  - `ARCH-03`（`test:changed` + benchmark 基线 + 规模预算守卫）
- **核心产出**：三套会话引擎从“平行复制 3.3 万行”演进为“契约对齐 + 组合复用 Host”，ACP 驱动与数据目录收口为单源，建立长期工程防回流门禁。
- **验收标准**：`session-capability-matrix.test.ts` 覆盖全引擎，CI 跑通 `npm run ci:local`。
