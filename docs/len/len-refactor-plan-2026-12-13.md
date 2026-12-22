# LenDeck 总体改造流程与实施路线图

> **依据**：`len-source-review-2026-12-13.md` 及基于 `/projects/len-deck-dev`（分支 `refactor/arch`，HEAD `65bcde15`）的逐条源码复核结果。
> **适用范围**：LenDeck 服务端、多引擎驱动、设备中心、前端、桌面端与内置浏览器。
> **编写日期**：2026-12-13

---

## 一、改造原则与前置校正

### 1.1 核心原则

1. **先止血，后还债**：优先消灭“静默丢数据、安全越权、高确定性逻辑 Bug”，再处理跨 `await` 并发竞态与热路径性能，最后按需推进架构收敛。
2. **小步闭环，独立可回滚**：每个 Batch 聚焦 1 个故障域，控制在可单次 Review 与独立 `git revert` 的粒度，不把止血项与大重构混在同一个提交里。
3. **增量收敛，绝不推倒重写**：pi SDK、ACP、DSH 三套引擎存在真实语义差异，采用绞杀者模式（Strangler Pattern）逐步抽离共享能力，不中断日常功能迭代。
4. **测试与守卫先行**：所有数据/安全/并发修复必须补写“失败路径或竞态复现”单测；涉及架构约束的收敛同步补静态守卫（`tests/unit/*.test.ts`）。

### 1.2 复核阶段的前置校正（相对原审计报告）

- **提级项**：原 P2 `I-03`（`server/attachments.ts:245-251` 视觉桥缓存键仅取 base64 前 48 字符，同格式截图极易撞车导致模型描述错图）修复成本极低、业务误伤高，**提级至阶段 0**。
- **路径校正**：原报告 6.4 节 `model-pricing.ts:185` 的实际路径为 `server/domains/model-pricing.ts:185`。
- **产品边界保留**：原 P2 `I-05`（`server/files-service.ts:1158-1164` 绝对路径跳过工作区边界）与 LenDeck 本机文件管理（`MACHINE_ROOT`）能力强相关，**不按多租户路径穿越一刀切封死**，改为在阶段 2 评估高危删改二次确认或显式根授权。

---

## 二、总体改造流程

```mermaid
flowchart TD
    S0["阶段 0：安全与数据止血（1-3 天）<br/>Batch 0A 持久化防丢 · Batch 0B 安全门禁 · Batch 0C 确定性 Bug"]
    G0{"门禁 0<br/>回归单测 + typecheck + 关键守卫全绿"}
    S1["阶段 1：并发正确性与热路径性能（1-2 周）<br/>Batch 1A 跨 await 一致性 · Batch 1B 同步 IO 与 O(n²) 治理"]
    G1{"门禁 1<br/>并发单测 + Benchmark 基线对比"}
    S2["阶段 2：单源收敛与行为分叉清理（2-3 周）<br/>预设/引擎白名单/数据目录/桌面信任/前端 API 统一"]
    G2{"门禁 2<br/>新增单源静态守卫 + ci:local 通过"}
    S3["阶段 3：架构渐进收敛与长期治理（持续）<br/>SessionCore 抽离 · ACP 统一 · 容器生命周期 · 工程门禁"]

    S0 --> G0
    G0 -->|通过| S1
    S1 --> G1
    G1 -->|通过| S2
    S2 --> G2
    G2 -->|通过| S3
```

### 阶段总览

| 阶段 | 目标 | 包含批次 | 状态 | 核心产出 |
| --- | --- | --- | --- | --- |
| **阶段 0** | 安全与数据止血 | Batch 0A / 0B / 0C | ✅ 已完成（`16ed3c6f`） | 消除静默丢数据、补齐桌面/只读边界、修高确定性 Bug |
| **阶段 1** | 并发稳定性与热路径性能 | Batch 1A / 1B | ✅ 低/中风险已完成（`a12e74b6`），高风险项已标记未处理 | 消除跨 `await` 状态错乱与高频同步 IO/O(n²)/OOM 风险 |
| **阶段 2** | 单源收敛与行为分叉清理 | Batch 2A / 2B / 2C | ✅ 低/中风险已完成（`b6005186`），高风险项已标记未处理 | 消灭多处硬编码与平行实现导致的功能分叉 |
| **阶段 3** | 架构渐进收敛与持续治理 | Batch 3A / 3B / 3C | ✅ 低/中风险已完成（`e91093c6`），高风险架构项已标记未处理 | 抽离轻量公共规则、补容器上限/清理、修错误吞没与扩展清单原子写 |

---

## 三、分阶段详细实施清单

### 阶段 0：安全与数据止血（最高优先级）— ✅ 已完成（commit `16ed3c6f`）

> 目标：用最小改动堵住最危险的失血点，所有项均已通过源码实证。

#### Batch 0A：持久化与防静默丢数据

| 对应项 | 目标文件 | 改造要点 | 必补回归测试 |
| --- | --- | --- | --- |
| `P1-07` | `server/plugin-secrets.ts:109-127` | 仅在 `ENOENT` 时生成新密钥；`EACCES`/`EIO` 等异常原样抛出并保留原文件；长度异常先重命名为 `.corrupt-<ts>` 再重建并告警 | 模拟 `readFileSync` 抛 `EACCES`，验证原 `secrets.key` 未被覆盖 |
| `P1-06` | `server/model-resolver.ts:409-430`、`server/universal/universal-session.ts:6494` | `settings.json` 解析失败时禁止以 `{}` 写回，改为备份隔离并抛错；写入改用原子写 + 串行队列；移除外层空 `catch {}`，失败发 notice | 写入损坏 JSON 后调 `saveModelThinkingLevelToSettings`，验证原文件未被清空覆写 |
| `P1-05` | `server/model-admin.ts:871-926`、`server/remote-ssh-service.ts:578-614`、`server/serialized-json-writer.ts` | 为 `SerializedJsonWriter` 新增 `update(mutate)`，把“读盘 → 修改 → 原子写盘”整体纳入同一文件串行链；`applyActiveKey` 同步去掉 `auth.json` 解析失败的空 `catch {}` | 并发调用两次 `setProviderApiKey` / `saveProfile`，验证最终磁盘保留全部两条记录 |
| `P1-08` `P1-09` | `server/device-center/transfer-stream.ts:551-564,678-682,1075` | `persistState` 持久化 `baselines`（兼容旧 `state.json`：缺失 `baselines` 时 `apply` 按 conflict 拒写并要求重新预览）；恢复期仅对确定性格式/目录损坏删目录，IO 异常标记 `failed` 保留现场并上报 | 重启恢复后目标文件被修改，`apply` 必须报 conflict；模拟 `EACCES` 验证暂存目录不被 `rm -rf` |

#### Batch 0B：安全与只读门禁边界

| 对应项 | 目标文件 | 改造要点 | 必补回归测试 |
| --- | --- | --- | --- |
| `P1-17` | `desktop/browser-policy.ts:87-90`、`desktop/browser-host.ts:385-388,1537-1546` | `isCustomCredentialAction` 补 `passkeys.`（或改为凭据类动作仅内置 vault/panel 白名单放行）；`settings.save` 对自定义新标签页改为允许键白名单 | 自定义 `newtab.html` 调用 `passkeys.list` / `passkeys.remove` 被拒绝 |
| `P1-04` | `server/delegate-mode.ts:4-113`、`server/goal-review-gate.ts:5-40,210-217`、`server/plan-mode.ts` | 抽取共享 `server/read-only-policy.ts`，统一以白名单 `readOnlyToolCallAllowed()` 为准，未知工具默认 fail-closed 拒绝；delegate、goal-review、plan 三处复用 | reviewer 与 goal-review 回合调用 `worktree`、`canvas`、`lsp`、任意 MCP 工具均被拒 |
| `P1-16` | `desktop/main.ts:515-519,1374-1377`、`desktop/browser-host.ts:366,1216-1221`、`desktop/browser-policy.ts` | 非回环 `agentUrl` 不注入含 `systemIntegration`/`updater` 的特权 preload（或要求完成一次性 capability 握手）；`open-with-system` 接入 `fileGrants` 授权校验，禁止任意路径直调 `shell.openPath` | 远程 `agentUrl` 发起 `open-with-system` / `system-integration-apply` 被拒 |

#### Batch 0C：高确定性逻辑 Bug（含提级项）

| 对应项 | 目标文件 | 改造要点 | 必补回归测试 |
| --- | --- | --- | --- |
| `P1-01` | `server/conversation-delivery.ts:178-245` | `drain()` 移除元素改为按对象身份 `indexOf(intent) + splice(i, 1)`，并在 `await` 后复核 `!this.closed && this.queue[0] === intent`；`removeKind` 改原地移除，`close()` 避免与 in-flight 冲突 | 构造 `prepare()` 挂起期间并发 `removeKind()`，验证队尾 `user-prompt` 不被误删 |
| `I-03`（提级） | `server/attachments.ts:245-251` | 视觉桥缓存键 `batchHash` 从 `b.raw.slice(0, 48)` 改为基于完整内容（或解码后字节）的 `sha256` | 两张前 48 字符 base64 相同但内容不同的图片，验证不命中同一缓存 |
| `P1-15` `W-04` | `web/src/plugin-host.ts:840-862`、`web/src/components/PluginPage.tsx:70-90`、`web/src/plugin-loader.ts:329-341`、`web/src/App.tsx:1937-1944` | 删除模块级 `pluginScope`，改为按 `pluginId` 实例化的 `createPluginHostApi(deps, pluginId)`，将 `m.mount()` 纳入同一归属上下文；`App.tsx` 中 `pluginViews` 套用已有 `DeferredMount` | 并发加载两个插件，验证注册的 OCR/UI Action 归属互不串台；停用 B 不影响 A |

---

### 阶段 1：并发正确性与高频热路径治理 — ✅ 低/中风险已完成（commit `a12e74b6`，高风险项标记未处理）

> 目标：解决跨 `await` 状态覆盖、重复投递，以及会拖慢主线程或放大磁盘 IO 的热路径。

#### Batch 1A：跨 `await` 状态一致性

1. ✅ **`prompt()` 入口串行化（`P1-02`）**：已在 `server/contracts/agent-contracts.ts` 与 `server/agent-service.ts` 增加 `promptStartGate` 前置异步准备门禁，串行化非流式 `prompt()` 启动阶段而不阻塞流式期间的 steer/followUp。
2. ✅ **目标收尾代次复核（`P1-03` + `X-02`）**：已在 `server/goal-service.ts` 改为 `finishDelegated` 终态先行并在 `await` 后以 `isCurrentGoalRequest` 复核代次；`startGoalWizard` 全程纳入外层 `try/finally` 确保释放 `wizardRunning`/`wizardOwnerId`。
3. ✅ **设备中心任务投递与租约持久化（`P1-10` + `P1-11` + `D-05`）**：`server/device-center/hub.ts` 在 `await acquireLocks` 前同步占位 `deliveredTasks`（失败回滚）并为 `renewLocks` 失败补告警日志；`server/device-center/task-recovery.ts` 通过 `serializeMutation` 串行化全部 6 个落盘方法。
4. ✅ **会话切换与只读探针加固（`P1-12` + `C-03` + `C-05` + `C-07` + `C-08`）**：已完成 `universal-session.ts` 压缩前锁定 `driver`/`driverSessionId`、`multi-engine.ts` `ensureAttached` 失败清缓存、`agent-service.ts` `emit` 单 sink 异常隔离、`reloadSessionDirect` 绑定引用、`planCleanHandoff` 校验 `newChat()` 结果。
   - ⚠️ **未处理（高风险）**：`C-01`（`ClientSession` 拆分 `peekActive()` 与 `ensureActive()` 涉及 `server/agent-service.ts` 全文件大量 `active()` 隐式切换语义，需单独专项评审后推进）。

#### Batch 1B：同步 IO、写放大与 O(n²) 热路径

1. ✅ **CodeBuddy 对账正确性与看门狗改造（`P1-13` + `P1-14`）**：`server/universal/drivers/codebuddy-acp.ts` 缺 `conversationRequestId` 时 `finalDelta` 直接返回 `null`；看门狗改为 `idleMs >= 5s` 且节流 5s 异步对账 + `(path -> mtimeMs/size)` LRU 缓存。
2. ✅ **定价配置 `statSync` 缓存（6.4）**：`server/domains/model-pricing.ts` 增加 5s TTL（env/路径变更立即失效）+ `accumulateConversationCost` `WeakMap` 记忆化。
3. ✅ **设备传输 manifest 祖先冲突 O(n²) 消除（`D-02`）**：`server/device-center/transfer-stream.ts` 改用祖先目录 `Set` O(n) 查表。
   - ⚠️ **未处理（高风险）**：`D-01` / `D-03`（分片进度改 append-only journal 涉及跨重启持久化协议变更与兼容性风险，待单独评审）。
4. ✅ **其他同步 IO 与内存/复杂度热路径（`B-02` + `E-04` + `E-05` + `X-01`）**：
   - `browser/storage/index.ts` 增加 `mtimeNs:size:ino` 内存缓存（写盘立即失效）；
   - `server/goal-service.ts` `allBalancedJsonObjects` 改为 O(n) 单趟栈扫描；
   - `server/dsh/dsh-client.ts` 与 `server/lsp-tool.ts` 为 stdio/RPC 读缓冲增加 32MB 上限保护防 OOM。
   - ⚠️ **未处理（高风险）**：`B-03`（浏览历史改增量追加格式变更）、`I-04`（`server/client-state.ts` 同步写改异步队列涉及高频请求顺序语义）、`server/universal/agy-session-sync.ts`（transcript offset 增量读取涉及多行截断与轮转边界）。

---

### 阶段 2：单源收敛与行为分叉清理 — ✅ 低/中风险已完成（commit `b6005186`，高风险项标记未处理）

> 目标：消除已导致功能分叉或高维护成本的多份平行定义，并配套静态守卫防止回流。

#### Batch 2A：配置、引擎与安全单源

1. ✅ **预设保存单源（6.1）**：在 `server/preset-fields.ts` 抽取泛型 `buildPresetFromSettings`，统一 `server/settings-service.ts`、`server/universal/universal-session.ts`、`server/dsh/dsh-agent-service.ts` 三套引擎的 `savePreset(name, groups)`。
2. ✅ **引擎白名单单源（`P3-07`）**：在 `server/engine-catalog.ts` 导出只读冻结 `ENGINE_IDS` + `isEngineId()`，已替换 `server/index.ts`、`server/routes/ws-engine-routes.ts`、`server/client-state.ts`、`server/engine-probe.ts` 四处硬编码，并更新 `tests/unit/codex-engine-wiring.test.ts`。
3. ✅ **终端路径边界单源（`P3-06`）**：`server/terminals.ts` 的 `safeCwd` 已复用 `server/path-boundary.ts` 的 `isInsideRoots()`。
   - ⚠️ **未处理（高风险）**：`P3-04`（全项目 30+ 入口/CLI/测试统一抽 `server/data-dir.ts` 注入），需单独专项评审。
4. ⚠️ **未处理（高风险）**：`P3-16`（合并 `desktop/main.ts` 与 `desktop/browser-host.ts` 的 5 套桌面 IPC 信任判定；核心特权口已在阶段 0 加固）。
5. ✅ **本机文件管理高危根路径保护（`I-05`）**：`server/files-service.ts` 保留已认证用户的 `MACHINE_ROOT` 本机管理能力，在 `deleteEntry` 与 `copyEntry(move)` 增加 `protectedRootKind()` 保护，禁止直接删改系统根目录、用户主目录及数据目录本身。

#### Batch 2B：前端单源与交互稳定性

| 对应项 | 目标文件 | 实施状态与要点 |
| --- | --- | --- |
| `W-02` | `web/src/api-client.ts` | ✅ 仅 204/205/空 body 返回 `{}`，2xx 非法 JSON 抛 `ApiError(INVALID_JSON)` |
| `P3-08` | 16 处前端裸 `fetch` 迁移 + 全局禁 `fetch` 守卫 | ⚠️ **未处理（高风险）**：部分接口涉及流式/二进制/FormData 响应，需逐接口评审迁移 |
| `W-01` `W-06` | `web/src/components/ChatInput.tsx` | ✅ 抽 `applyComposerText` 统一写入口；`@` 文件搜索加 200ms 防抖与 `AbortController` 取消过期等待 |
| `W-03` `W-04` `W-05` `P3-01` `P3-03` | `RightPanel.tsx`、`App.tsx`、`Message.tsx`、`LeftPanel.tsx` | ✅ 拆开 cwd 拉取与 10s 轮询；`pluginViews` 套 `DeferredMount` 且原生 CLI 仅挂激活实例；补齐 `Message` 编辑依赖；`LeftPanel` 测量改按轻量签名触发 |

#### Batch 2C：基础设施小修

- ✅ `server/mcp-bridge.ts`（`I-01` + `P3-05`）：修正 progress 兜底分支删除 pending 的键（改用 `target.progressToken`）及 stdin 不可写时立即 reject。
- ✅ `server/terminals.ts`（`I-02`）：抽 `rememberHistory(entry)`，让 4 处写 history 统一受 `MAX_TERMINAL_HISTORY` 约束。
- ✅ `server/plugins.ts`（`I-06`）：事件总线超长对象载荷显式拒收告警，不再截成半截 JSON 字符串。
- ✅ `server/background-executors.ts`（`X-03`）：`on-failure` 重启判定显式包含 `state === "failed"`。
- ⚠️ **未处理（高风险）**：`B-01`（CDP 虚拟认证器 detach 复位，需 Electron 桌面真机验证）；`B-04`（`installed.json` 原子写防覆写已移至阶段 3 低风险批次处理）。

---

### 阶段 3：架构渐进收敛与长期治理 — ✅ 低/中风险已完成（commit `e91093c6`，高风险架构项标记未处理）

> 目标：在日常需求迭代中按 Strangler 模式逐步偿还结构债，不单独停业务大重写。

#### Batch 3A：三套会话实现渐进收敛（`SessionCore`）

1. ✅ **第一步（轻量规则抽离，`P3-13`）**：新建零依赖 `server/domains/session-common.ts`（导出 `SNAPSHOT_INTERVAL_MS`、`isDefaultTitle`、`capEntries`、`deletePrefixedEntries`），已替换 `server/agent-service.ts`、`server/universal/universal-session.ts`、`server/dsh/dsh-agent-service.ts` 及 `server/pi-session-helpers.ts` 的重复定义。
   - ⚠️ **未处理（高风险）**：`P3-18`（改写 `server/universal/index.ts` 模块导出图消循环依赖）。
2. ⚠️ **未处理（高风险）**：**第二步（契约对齐）**（三套 session 显式 `implements DispatchSession` + 能力矩阵）。
3. ⚠️ **未处理（高风险）**：**第三步（按域抽 Host 组合）**（拆分 `SettingsPresetHost`/`SnapshotEmitter`/`ConversationRegistry` 等 6 个大域 Host）。
4. ⚠️ **未处理（高风险）**：**第四步（待发消息队列收口，`C-04` + `C-10`）**（收口 `deferredPrompts`/`queuedSteeringEntries` 至 `ConversationDelivery`）。

#### Batch 3B：ACP 驱动、错误吞没与容器生命周期治理

1. ✅ **错误吞没修复（`E-01` + `E-02`）**：
   - `server/universal/universal-session.ts` `setModel` 失败记录 `console.warn` 并向前台发 `warning` notice；
   - `server/universal/drivers/agy.ts` 事件处理异常记录带 `eventType` 的 `console.warn` 日志，不再静默空 catch。
   - ⚠️ **未处理（高风险）**：`P3-12`（重构 `agy-acp.ts`/`codebuddy-acp.ts` 复用 `AcpAgentDriver` 大型重写）。
2. ✅ **只增不减容器补容量上限与清理（`C-06` + `C-09` + `E-03` + `P3-02` + `B-04`）**：
   - `server/agent-service.ts`：`dispose()` 补 `convs.clear()` 及容器清空；`notifiedQuestions`（上限 2000）与 `turnDiffsBySession`（上限 200）接入 `capEntries` 并在 `closeConversation`/`dismissConversation`/`removeProject` 同步清理；
   - `server/universal/universal-session.ts`：`markerOrigins`（上限 500）接入 `capEntries` 与会话清理；
   - `web/src/plugin-host.ts`：新增并导出 `clearPluginRegistrations(pluginId)` 按归属台账清理顶栏动作/菜单/快捷键/提供方/钩子，防止热重载残留；
   - `desktop/browser-host.ts`（`B-04`）：`installed.json` 改 `tmp + rename` 原子写，解析损坏（非 ENOENT）抛错阻断写回。
   - ⚠️ **未处理（高风险/跨模块留待专项）**：`C-02`（`ClientSession` 离线超时自动 `dispose()` 涉及多端重连/后台任务语义）、`toolLifecycleSeqs`（位于 `server/device-center/hub.ts:4151`）、`D-04` `downloads` Map（位于 `browser/runtime/manager.ts:129`）。

#### Batch 3C：工程化与长期守卫

- ⚠️ **未处理（低优/高风险长期演进）**：`styles.css` 拆源、`P3-19`（`uncaughtException` 改为 graceful shutdown 涉及线上守护进程重启语义）、以及长期 CI 预算策略与 `benchmark-*.mjs` 定期基线对比。

---

## 四、单次改造标准执行流（SOP）

每个 Batch 在 `/projects/len-deck-dev` 落地时，严格执行以下闭环：

1. **改前核对**
   - 查阅 `AGENTS.md` 与对应 `docs/` 文档，确认唯一事实源与既有红线守卫。
   - 若改动涉及内置插件（`plugins/<id>`），按规范同步递增 `manifest.json` 版本号。
2. **编写代码与回归测试**
   - 优先补写失败路径/并发竞态单测；会话/守护假体统一复用 `tests/helpers/fake-session.ts`，禁止手搓 `Object.create`。
   - 涉及 `state.json` / `settings.json` / `secrets.key` / 历史文件格式变更时，必须显式编写“旧格式兼容”和“损坏文件拒写”两类用例。
3. **提交前三连验（CI 硬门禁）**
   ```bash
   npx prettier --write <本次改动文件>
   npm run typecheck
   npx vitest run <相关单测及受影响的守卫单测>
   ```
4. **阶段门禁（每个阶段收尾执行）**
   ```bash
   npm run lint
   npm run test:smoke
   # 涉及跨端/协议/多模块收敛时补跑：
   npm run ci:local
   ```
5. **文档与映射同步**
   - 若新增事实源文件（如 `server/read-only-policy.ts`、`server/data-dir.ts`、`server/domains/session-core/*`）或新守卫单测，同步更新 `AGENTS.md` 与对应 `docs/` 文档。

---

## 五、关键风险与防踩坑提示

1. **串行队列重入死锁风险**（`P1-05`、`P1-02`、`P1-11`）：
   - `SerializedJsonWriter.update(mutate)` 回调内严禁再调用会进入同一条队列的方法（例如 `setProviderApiKey` 内调 `applyActiveKey` 时，不同文件用不同队列，同一文件拆内部无锁 `_write` 辅助函数）。
2. **持久化格式向下兼容风险**（`P1-08`、`D-01`、`D-02`、`B-03`）：
   - 升级后磁盘上可能残留旧版 `state.json` 或 `history.json`。读取端必须把新增字段设为可选，并在缺失时走安全降级（如 `baselines` 缺失按 conflict 处理，不静默覆盖）。
3. **测试隔离要求**：
   - 所有新增集成/冒烟测试遵循 `docs/development.md` 规范：端口 `>= 8900`、数据目录使用 `mkdtemp`、禁止 `pkill -f`、禁止在测试内自跑 build。
4. **依赖顺序提醒**：
   - 先完成 `Batch 0A`（`SerializedJsonWriter.update`）再动 `P1-06` 与其他配置写路径；
   - 先完成 `Batch 0C`（`plugin-host` 实例作用域 + `DeferredMount`），可一并消除插件加载并发窗口；
   - 先完成 `Batch 1A` 的 `ConversationDelivery` 与 `prompt()` 稳定化，再在阶段 3 收口三套待发队列。
