# LenDeck 源码审计与架构优化报告

> 审计对象：`/projects/len-deck-dev`，分支 `refactor/arch`，HEAD `65bcde15`（2026-12-13）
> 审计方式：全仓静态阅读 + 8 个子系统并行深挖 + 关键结论逐条回读源码复核；未运行全量测试、未改动任何代码、未触碰生产数据。
> 说明：本分支已合入前一轮 P0/P1 审计修复（`0eacd1d7`、`73b6c5cb`、`cb350478`），本文只报**仍然存在**的问题，不重复已修项。

---

## 一、实测事实与量化基线

### 1.1 规模

| 范围 | 文件数 / 行数 | 备注 |
| --- | --- | --- |
| `server/` | 601 个 `.ts`，224,267 行 | 不含 `node_modules` |
| `web/src/` | 132,298 行 | React 19 前端 |
| `desktop/` | 8,286 行 | Electron 主进程 / preload |
| `browser/` | 12,739 行 | 内置浏览器运行时 |
| `plugins/` | 318,259 行 | 含大量 vendored bundle，非全部自研 |
| `tests/` | 1,406 个 `*.test.ts` + 253 个 `.mjs`，17 MB | 单测 + 冒烟 + 集成 |
| `scripts/` | 11,756 行 | 构建、发布、守卫脚本 |

### 1.2 三个“会话上帝类”

| 类 | 文件 | 行数 | 方法/符号数 |
| --- | --- | --- | --- |
| `ClientSession`（pi 引擎） | `server/agent-service.ts:762-17906` | 17,144 | 590 |
| `UniversalSession`（claude/codex/agy/codebuddy） | `server/universal/universal-session.ts:310-8792` | 8,482 | 280 |
| `DshClientSession`（DSH 引擎） | `server/dsh/dsh-agent-service.ts:337-5933` | 5,596 | 240 |

三者的**同名方法**数量：`UniversalSession ∩ ClientSession = 163`，`UniversalSession ∩ DshClientSession = 131`，`DshClientSession ∩ ClientSession = 171`。这不是“恰好同名”，而是同一套会话职责（预设、模型、MCP、技能、终端、子代理、快照、队列）被平行实现了 2～3 份。

### 1.3 工程质量现状（先说好的）

- `tsconfig.server.json` 开启 `strict`、`noEmitOnError`；协议类型只有一个出口 `server/protocol.ts`（纯 re-export，实体按域拆分）。
- 关键不变量有单源和静态守卫：`server/session-turns.ts`（喂轮唯一出口）、`server/conversation-delivery.ts`（投递门）、`server/workspace-queue.ts`（工作区命令串行）、`server/path-boundary.ts`（路径边界）、`server/versioned-doc.ts`（版本化存储）。
- `AGENTS.md` + `docs/README.md` 的功能 → 事实源 → 文档映射非常完整，1,400+ 测试文件中有大量“守卫型”单测。
- 这说明主要风险不是“代码烂”，而是**规模增长后，单源边界之外的平行实现和跨 `await` 可变状态开始分叉**。

### 1.4 静态信号（需要结合上下文看）

| 信号 | 数量 | 说明 |
| --- | --- | --- |
| 空 `catch {}` / `.catch(() => {})` | 约 1,020 处 | 大量是清理容错，但持久化/密钥/迁移路径上的空 catch 已造成真实问题（见 P1） |
| `as any` | 145 | 集中在协议边界与插件宿主 |
| `: any` | 350 | 同上 |
| `as unknown as` | 233 | 多数是 SDK 私有字段适配 |
| `setInterval` | 70 | 核心 3 个在 `ClientSession.dispose()` 有清理；离线会话不 dispose 时仍常驻 |
| `readFileSync` / `writeFileSync` / `existsSync` | 791 | 含启动期冷路径，但部分落在请求/轮询热路径（见性能章节） |
| 运行时循环依赖 | 1 组 | `server/universal/index.ts` ↔ `universal-service.ts` ↔ `universal-session.ts` |
| 类型-only 循环依赖 | 9 组 | 编译期擦除，风险较低 |

### 1.5 变更热度（最近 300 次提交，按文件改动次数）

`server/universal/universal-session.ts` 53 次、`server/agent-service.ts` 40 次、`web/src/components/MessageList.tsx` 36 次、`web/src/App.tsx` 28 次、`server/universal/drivers/agy-acp.ts` 26 次。**改动最频繁的文件正好是三个上帝类及其驱动**，与下文的架构建议一致。

### 1.6 构建产物体积

`web/dist` 12 MB；入口 JS 914 KB、i18n 628 KB、`SettingsModal` 363 KB、`CanvasStudio` 342 KB、xterm 325 KB、CSS 576 KB（源文件 `web/src/styles.css` 30,239 行）。这是本地工作台，体积不是首要矛盾，但移动端/LAN 访问与首屏仍会受影响。

### 1.7 审计覆盖与发现分布

| 子系统 | 重点覆盖 | 发现数 |
| --- | --- | --- |
| server 核心/生命周期 | `agent-service.ts`、`engine-service.ts`、`session-turns.ts`、`protocol/`、`index.ts` | 10 |
| server 运行态 | 投递门、工作区队列、子代理、目标/计划/委派、审批、后台执行者 | 10 |
| 多引擎 | `universal-session.ts`、`drivers/*`、`agy-session-sync.ts`、`dsh/*` | 10 |
| 设备中心 | `hub.ts`、`relay.ts`、`transfer-stream.ts`、`task-recovery.ts`、bot 相关 | 9 |
| 服务端基础设施 | 终端、文件、附件、插件、MCP、LSP、远程 SSH、模型/设置 | 9 |
| 前端 | `App.tsx`、`use-chat.ts`、左栏、消息流、输入框、插件宿主、HTTP 客户端 | 10 |
| 桌面/浏览器 | 主进程 IPC、浏览器宿主、凭据库、CDP、更新器 | 8 |
| 横切/工程化 | 重复实现、死代码、配置单源、构建与测试体系 | 10 |
| **合计** | — | **76** |

> `plugins/*/vendor` 下的第三方 bundle 未逐行审计；`plugins/` 自研入口只在横切重复/边界问题中被抽样。

---

## 二、结论摘要

**总体判断**：LenDeck 的“单源 + 守卫 + 文档”工程体系在同类项目中属于上游水平；当前主要债务集中在三处：

1. **三套会话实现平行演化**：新增一个能力要改 2～3 个类，规则已经开始分叉（预设字段、默认标题、队列语义）。
2. **跨 `await` 的可变状态缺少“身份复核”**：投递队列、prompt 开轮、目标收尾、压缩、凭据读改写都出现过“await 回来对象已换”的模式。
3. **少数落盘路径仍是“读-改-写 + 空 catch + 非原子写”**：传输基线、凭据、settings、插件密钥都存在静默丢数据的可能。

本次共形成 **76 条可定位问题：17 条 P1、40 条 P2、19 条 P3**。其中 P1 全部给出代码证据；标“待复现”的需要特定交错时序，已注明条件。

### Top 10 风险（按业务影响排序）

| # | 风险 | 位置 | 级别 |
| --- | --- | --- | --- |
| 1 | 远程 Agent 页可调用桌面特权（`shell.openPath` 任意本地程序、写注册表） | `desktop/main.ts:515-519`、`browser-host.ts:366` | P1 安全 |
| 2 | 自定义新标签页可枚举/删除 passkey（凭据护栏漏 `passkeys.`） | `desktop/browser-policy.ts:87-90` | P1 安全 |
| 3 | 审查者/目标审查的只读门禁是黑名单，`worktree remove` 等未列名工具默认放行 | `server/delegate-mode.ts:105`、`goal-review-gate.ts:210` | P1 安全/行为 |
| 4 | 插件密钥读取失败即重建并覆盖，旧机密永久不可解 | `server/plugin-secrets.ts:109-126` | P1 数据 |
| 5 | 凭据/主机档案“读-改-写”无临界区，并发保存静默丢一条 | `server/model-admin.ts:912-926`、`remote-ssh-service.ts:583-613` | P1 数据 |
| 6 | 传输暂存 `baselines` 不落盘，重启后 overwrite 绕过基线校验 | `server/device-center/transfer-stream.ts:552-566,1075` | P1 数据 |
| 7 | 恢复期任意读取异常会 `rm -rf` 整份暂存目录 | `server/device-center/transfer-stream.ts:678-682` | P1 数据 |
| 8 | 投递队列 `drain()` 在 await 后按位置 `shift()`，并发 `removeKind()` 会误删下一条意图 | `server/conversation-delivery.ts:217-245` | P1 并发 |
| 9 | `prompt()` 的“单轮在飞”检查与 `promptInFlight=true` 之间隔多个 await，两条消息可同时开轮 | `server/agent-service.ts:12015-12425` | P1 并发 |
| 10 | 插件作用域是模块级变量，并发加载把 A 的注册归到 B | `web/src/plugin-host.ts:840-849` | P1 并发 |

---

## 三、P1 缺陷（17 条，逐条证据与修复）

### P1-01 投递队列 `drain()` 在 await 后按位置 shift，并发 `removeKind()` 会误删另一条意图

- **位置**：`server/conversation-delivery.ts:178-183,217-245`；触发点 `server/agent-service.ts:2903`（子代理重新开工）
- **证据**：`removeKind()` 用 `this.queue = this.queue.filter(...)` 换掉数组；`drain()` 在 `await intent.prepare()` / `await host.deliver(intent)` 之后无条件 `this.queue.shift()`。await 期间若当前意图被 `removeKind` 移出，恢复后 shift 删走的是**下一条**意图。
- **影响**：被删的 `user-prompt`/`steer` 静默丢失，且不触发 `onDropped`；已作废的子代理通知反而可能被投递。只在 worktree 收尾等长 await 窗口出现，难复现。
- **修复**：`drain()` 改为按对象身份删除：`const i = this.queue.indexOf(intent); if (i >= 0) this.queue.splice(i, 1); else return;`。`removeKind/close` 改原地 splice；`close()` 跳过 in-flight 意图，交给 drain 上报。另加“epoch/inFlight”字段，await 后复核 `!closed && this.queue[0] === intent`。
- **置信度**：已确认（代码结构可直接证明）

### P1-02 `prompt()` 的“单轮在飞”检查与 `promptInFlight` 置位之间隔多个 await

- **位置**：`server/agent-service.ts:12015,12093,12425,12577`
- **证据**：`prompt()` 只在 `:12015` 检查 `deliveryModeOf(conv) === "gated"`，而 `starting` 被 `conversation-delivery.ts:76` 判成 `live`；`conv.promptInFlight = true` 直到 `:12425` 才写，之前隔着 `dispatchToDelegate`、`dispatchToGoalExecutor`、`acquireBotChatLease`、`slash.exec`、`s.reload()` 等 await。
- **影响**：两条用户消息可同时走到 `:12577 await runTurn(s, ...)`，`runGeneration` 被后一条覆盖，前者收尾被判陈旧；Stop 只能中止后一条。
- **修复**：在 `prompt()` 首个同步段（任何 await 之前）置 `conv.promptStarting = true`，第二路按 `gated` 入 `ConversationDelivery`；或给每会话一条串行链 `conv.promptChain = conv.promptChain.then(...)`，`prompt/submitText/deliver` 共用同一把锁，`finally` 释放。
- **置信度**：待复现（代码路径成立，需构造并发消息）

### P1-03 目标收尾在 await 后不复核 generation，会清掉并发设置的新目标

- **位置**：`server/goal-service.ts:2163-2189`（同类 `:663-670`）
- **证据**：`:2163` 检查 `isCurrentDelegated(conv, goalGeneration)`，`:2176-2179` `detachRoleExec` 后 `await stopRoleAgent/dismissRoleAgent`，`:2189` 直接 `g.goal = null`，中间没有再次校验 generation。
- **影响**：收尾 await 期间用户设置新目标（WS 派发是 `void`，可并发），旧收尾会把新目标清空并标记“已通过”；新循环下一轮 `isCurrentDelegated` 失败退出且不 stop 新执行者，目标丢失并留下孤儿执行对话继续烧 token。
- **修复**：终态写入移到 detach/await 之前（先落状态再异步清理）；或每个 await 后重新 `isCurrentDelegated`，不满足直接 return。`commitGoal` 的 `:670` 后同样补判。
- **置信度**：待复现（时序成立）

### P1-04 审查者/目标审查的只读门禁是黑名单，未列名工具默认放行

- **位置**：`server/delegate-mode.ts:4-45,105-112`；`server/goal-review-gate.ts:5-40,210-217`；对照 `server/plan-mode.ts:380-479`（白名单）
- **证据**：`BLOCKED_TOOLS`/`WRITE_TOOLS` 只列了 write/edit/rm/git 等；`worktree`、`canvas`、`lsp`、`notes`、`browser_script`、MCP 工具等未列名即落到 `return undefined`（放行）。`readOnlyToolCallAllowed` 只在 `terminal` 分支被调用，不是兜底白名单。
- **影响**：reviewer 模式与 goal 审查回合可调用 `worktree(remove, force)` 删除未合并工作树、用 `canvas`/`lsp`/MCP 产生副作用；只读承诺失效。
- **修复**：抽 `server/read-only-policy.ts`：以 `readOnlyToolCallAllowed()` 为白名单，未知工具一律拒绝（fail-closed）；delegate/goal-review 改为调用它，plan-mode 复用同一实现。
- **置信度**：已确认

### P1-05 凭据与主机档案的“读-改-写”没有临界区，并发保存静默丢数据

- **位置**：`server/model-admin.ts:912-926,875-888`；`server/remote-ssh-service.ts:583-613`
- **证据**：`const data = this.readProviderKeys(); ... await this.writeProviderKeys(data);`；`const data = await this.loadProfilesData(); ... stored.encryptedPassword = await this.seal(...); await this.saveProfilesData(data);`。`serialized-json-writer` 只串行化“写”，读仍在队列外。
- **影响**：同一客户端连发两条消息（`index.ts:1994` 的 dispatch 是 fire-and-forget）或两台设备同时操作时，后写覆盖前写：新加的 API Key、刚保存的主机档案与密封口令静默消失，界面仍提示成功。
- **修复**：给 `SerializedJsonWriter` 增加 `update(mutate)`：在 chain 内先读盘、再 mutate、再写盘，同一文件共用一条队列；`setProviderApiKey` / `activateProviderKey` / `applyActiveKey` / `clearProviderApiKey` / `saveProfile` / `deleteProfile` 全部改走它。
- **置信度**：已确认（竞态结构可直接证明）

### P1-06 思考档位写入会整份覆盖损坏的 `settings.json`

- **位置**：`server/model-resolver.ts:409-429`；调用点 `server/universal/universal-session.ts:6494`
- **证据**：解析失败被 `catch {}` 吞掉后 `current` 仍是 `{}`，函数继续 `current.modelThinkingLevels = ...` 并 `writeFileSync(filePath, ...)` 整份写回；写失败又被外层 `catch {}` 吞掉。
- **影响**：`settings.json` 一旦损坏或半写，下一次切换思考档位就把 `providers/defaultModel` 等全部配置覆盖成只剩 `modelThinkingLevels`；非原子写还会在崩溃时制造下一次损坏。
- **修复**：解析失败改为备份（quarantine）后抛错、拒绝写入；写入改用 `writeJsonAtomic` 并复用 `serialized-json-writer` 串行化；删除外层 `catch {}`，失败 emit notice。
- **置信度**：已确认

### P1-07 插件密钥读取失败即重建并覆盖，旧机密永久不可解

- **位置**：`server/plugin-secrets.ts:109-126`
- **证据**：`existsSync(keyFile)` 后 `readFileSync` 抛 EACCES/EIO 被 `catch {}` 吞掉，直接 `randomBytes(32)` 并 `writeAtomic(keyFile, ...)` 覆盖；只有长度异常才告警。
- **影响**：目录可写但文件不可读（mode 000、瞬时 EIO、杀毒占用）时 rename 仍能成功，`secrets.key` 被换掉，`secrets.bin` 里全部插件密钥/TOTP 永久解不开。
- **修复**：仅 ENOENT 才生成新钥；其他错误原样抛出并保留文件；长度异常先 rename 为 `.corrupt-*` 再生成，并向 UI 告警。
- **置信度**：已确认

### P1-08 暂存传输的 `baselines` 不落盘，重启后 overwrite 绕过基线校验

- **位置**：`server/device-center/transfer-stream.ts:552-566`（`persistState`）、`:1075`（`apply`）
- **证据**：`persistState` 只写 `preview`，未写 `baselines`；`apply` 里 `const baseline = session.baselines?.[i] ?? null;`，而 `file-sync-paths.ts:154` 是 `if (baseline && baseline.identity !== identity(currentStat))` —— baseline 为 null 时直接跳过校验。
- **影响**：进程重启后 staged 会话的 `baselines` 为空，`apply` 对已存在文件调用 `saveBytesPreservingMetadata` 时跳过 identity 校验；预览之后被用户或其它进程改动的文件会被静默覆盖，造成不可逆数据丢失。
- **修复**：把 `baselines` 一并持久化到 `state.json`；或恢复后强制重跑 `makePreview`，`preview.revision` 变化则拒绝 apply；baseline 缺失一律按 conflict 处理，要求重新预览确认。
- **置信度**：已确认

### P1-09 恢复期任何读取异常都会删除整份暂存目录

- **位置**：`server/device-center/transfer-stream.ts:678-682`
- **证据**：`} catch {` → `await rm(dir, { recursive: true, force: true }).catch(() => {});` → `} catch {}`。内层 catch 包住了整个会话重建（`checkChain`、manifest 校验、配额检查），不区分“确定性损坏”和“瞬时 IO 错误”。
- **影响**：一次 EACCES/EMFILE 或瞬时 IO 错误就 `rm -rf` 可续传的 `transfer-<uuid>`，已上传字节全部丢失；外层 catch 让 `initTransfer` 在存储不可用时当作空存储继续建目录，错误不上报。
- **修复**：仅对确定性损坏（schema/version/目录名不匹配）删除目录；其余错误把 session 标 failed 并保留。`initializedPromise` 记录错误并在 `initTransfer`/恢复入口抛出，禁止空 catch。
- **置信度**：已确认

### P1-10 `deliverTask` 在 await 之后才登记 `deliveredTasks`，同一任务可被投递两次

- **位置**：`server/device-center/hub.ts:3612-3667`
- **证据**：`:3618` 检查 `deliveredTasks.has(task.id)`；`:3646` `await lockManager.acquireLocks(...)`；`:3667` 才 `deliveredTasks.add(task.id)`。检查与登记之间隔着 await。
- **影响**：带 `resourceLocks` 的任务若被 `drainConversation` 与恢复 sweep/botQueue 并发调用，两次都通过检查并各自 await；`acquireLocks` 对同一 taskId 可重入，随后两次写新 leaseToken 并 deliver，设备收到两次任务，第一次续租立刻失效，可能重复执行副作用。
- **修复**：进入任何 await 前同步占位：`if (deliveredTasks.has(id)) return; deliveredTasks.add(id);`，锁失败或提前 return 时回滚；或给 `deliverTask` 外层加按 taskId 的串行队列（与 botQueue 同一把锁）。
- **置信度**：待复现（并发调用路径成立）

### P1-11 `recordTaskStart` 读-改-写跨 await，并发启动会丢失已持久化的租约

- **位置**：`server/device-center/task-recovery.ts:637-649`
- **证据**：`:637` `const nextLeases = [...Array.from(this.activeLeases.values()), record];` → `:647` `await this.writeStateToDisk(state);` → `:649` `this.activeLeases.set(key, record);`。快照在 await 前、内存提交在 await 后，`writeStateToDisk` 只写传入的旧快照。
- **影响**：两个不同任务并发启动时各自基于旧 `activeLeases` 生成文档，后写者覆盖文件，磁盘只剩一个租约而内存有两个；重启后缺失租约的任务不会被结算为 interrupted，存在被再次执行的风险。
- **修复**：把变更+落盘整体放进按 `statePath` 的串行队列（参照 `bot-memory` 的 `ROOT_SERIAL`）；或在 writer 的排队回调内基于最新内存状态重建文档，禁止传入旧快照。
- **置信度**：待复现（并发启动路径成立）

### P1-12 `compactActiveConversation` 跨 await 复用可变 `this.driver`

- **位置**：`server/universal/universal-session.ts:6955-6976`
- **证据**：`:6957` `const targetConv = this.activeConv;`；`:6973` `const res = await this.driver.compactSession(instructions);`；`:6976` 把摘要 `push` 回 `targetConv`。压缩期间切会话/项目会换掉 `this.driver` 的 `activeSessionId`。
- **影响**：新会话被压缩、旧会话被塞进一条“已压缩”摘要且上下文实际未压缩；未实现 `compactSession` 的引擎则把 `/compact` 发进当前活动会话。
- **修复**：开头 `const driver = this.driver`，await 后校验 `driver === this.driver && activeConvId === targetConv.id`，不满足则丢弃结果并提示；把 `driver.compactSession` 改成显式接收 `sessionId` 并在内部校验未变更。
- **置信度**：待复现（切换发生在压缩窗口内）

### P1-13 CodeBuddy 完成对账在 `requestId` 缺失时会把任意历史完成消息当成本轮答案

- **位置**：`server/universal/drivers/codebuddy-acp.ts:1598-1604`
- **证据**：`return requestId ? data === requestId : true;` —— `requestId` 缺失时所有 `completed` 助手消息都进入候选，`answers.at(-1)` 取最后一条。
- **影响**：`providerData` 无 `conversationRequestId` 时，`finalDelta` 会选中该文件最后一条 completed 助手消息；若本轮尚未产出答案，会把上一轮/别的回合的答案注入当前回合并判定完成，造成答案错位。
- **修复**：`requestId` 缺失时 `finalDelta` 直接 `return null`，删除 `: true` 分支；把归属判定收敛为单一函数 `matchTurnOwnership(userMsg, turn)`，跨会话兜底强制要求 `ownRequestId` 非空且候选 `requestId` 相等。
- **置信度**：待复现（取决于 CodeBuddy 是否写 `conversationRequestId`）

### P1-14 CodeBuddy 看门狗每秒同步全量重读并解析会话历史

- **位置**：`server/universal/drivers/codebuddy-acp.ts:41,1537-1572`
- **证据**：`PROMPT_ACTIVITY_CHECK_MS = 1000`；`turn.activityTimer = setInterval(...)`；`readFileSync(path, "utf8").split(/\r?\n/)...JSON.parse(line)`。本会话无答案时还会遍历 `historyBaseDir` 下所有近期会话文件。
- **影响**：每个运行中的回合每秒同步读+逐行 `JSON.parse` 本会话 jsonl；跨会话扫描成本是 O(总历史字节)/秒/回合，多会话并发时整个 Node 主线程被占满，所有客户端卡顿。
- **修复**：改为按需对账（`lastActivityAt` 超过 15s 或 prompt RPC 超时后跑一次）；`readMessages` 加 `(path→mtime/size)` 缓存并只读文件尾部窗口；跨会话扫描按 mtime 倒序限 N 个文件并异步化。
- **置信度**：已确认

### P1-15 插件作用域用模块级变量跨 await 传递，并发挂载会把注册归到别的插件

- **位置**：`web/src/plugin-host.ts:840-849`；`web/src/components/PluginPage.tsx:75-78`；`web/src/plugin-loader.ts:329-341`
- **证据**：`let pluginScope: string | null = null;` + `withPluginScopeAsync` 在 `await fn()` 前后读写全局；`plugin-loader.ts` 用 `Promise.all(plugins.map(loadOne))` 并发加载；`PluginPage` 只把 `import()` 包进作用域，`mount()` 在 `finally` 之后。
- **影响**：两个插件并发 import 时，A 的模块体执行读到的是 B 的 id：OCR provider 被登记到错误 owner，停用 B 会清掉 A 的 provider；mount 期注册的 `onUiAction` 落到无前缀裸键，同名动作互相覆盖。
- **修复**：删掉模块级 `pluginScope`：改为 `createPluginHostApi(deps, pluginId)` 按插件实例化，注册类 API 直接闭包 `pluginId`；`mount()` 也放进同一作用域，并统一复用 `plugin-loader` 的 `createScopedImporter` 串行 gate。
- **置信度**：已确认

### P1-16 远程 Agent 页拿到桌面特权：任意本地程序执行 + 静默写注册表

- **位置**：`desktop/main.ts:515-519,1374-1377`；`desktop/browser-host.ts:366,1216-1221`；`desktop/browser-policy.ts:37-44`
- **证据**：`open-with-system` 只过 `assertTrustedDesktopRequest`；该断言对 agent 视图走 `isTrustedAgentUrl(getURL(), agentUrl)`，而 `normalizeAgentUrl` 接受任意 `http(s)` origin；preload 在视图创建时无条件挂上 `preload: this.options.agentPreload`，其中暴露 `systemIntegration.openWithSystem` 与 `system-integration-apply`。
- **影响**：把 `agentUrl` 指向远程或明文 HTTP 内核后，该站点 JS 可对任意已存在路径执行 `shell.openPath`（Windows 上即执行 exe），并可调 `system-integration-apply` 无交互写注册表，绕过用户点击。
- **修复**：特权通道加来源约束：仅当 `agentUrl` 主机为回环、或内核完成一次性 capability 握手时，才挂含 `systemIntegration/updater` 的 preload；`open-with-system` 复用 `files.*` 的 `fileGrants` 授权，禁止无 picker 的任意路径。
- **置信度**：已确认（代码路径成立；利用前提是 `agentUrl` 可被指向远程）

### P1-17 自定义新标签页可读写 passkeys：凭据护栏只挡 passwords/totp

- **位置**：`desktop/browser-policy.ts:87-90`；`desktop/browser-host.ts:385-388,1537-1546`
- **证据**：`isCustomCredentialAction` 只匹配 `passwords.list` / `passwords.*` / `totp.*`，没有 `passkeys.` 分支；`internal()` 却明确把 `custom/newtab.html` 纳入桥；`call()` 里 `case "passkeys.remove"` 直接过滤后 `savePasskeys` 落盘。
- **影响**：`newtab.html` 是 Agent/用户可写 HTML（`browser_design`），被提示注入后可枚举 rpId/账号，并逐条删除 passkey —— 不可逆凭据丢失，与文档“凭据类动作仅限内置 vault/panel”相悖。
- **修复**：凭据判定改成内置页白名单而非黑名单前缀：`isCustomCredentialAction` 补 `passkeys.`，并让 `settings.save` 对自定义页改用允许键白名单（而非只禁 `agentUrl/aiControl/allowScripts` 三项）。
- **置信度**：已确认

---

## 四、P2 问题清单（40 条，按子系统）

> 说明：P2 里标“待复现”的，代码结构成立但需要特定并发/异常时序；其余为回读源码可确认。修复方案按“最小改动优先”给出。

### 4.1 server 核心与运行态（10 条）

| 编号 | 位置 | 问题 | 影响 | 修复 |
| --- | --- | --- | --- | --- |
| C-01 | `server/agent-service.ts:979-990,6625,12623` | `get conv()` 在 activeId 失效时改写 `activeId`，却被只读比较使用 | 后台子代理事件或某轮 finally 可把用户当前对话切到子代理 | 拆 `peekActive()`（纯读）与 `ensureActive()`（显式切换），事件/比较/finally 全用 peek |
| C-02 | `server/agent-service-daemon.ts:636-655,1355-1359` | 断连的普通客户端 `ClientSession` 永不释放，3 个 `setInterval` 常驻 | 每个曾连接过的 clientId 永久保留整份会话，内存/空转 CPU 单调增长 | 离线 TTL 到点且 `sinkCount()===0` 时 `clients.delete + dispose()`；或 sink 归零即停 interval |
| C-03 | `server/multi-engine.ts:204-225` | `ensureAttached` 缓存 rejected promise，且无 catch 清理 | 一次 attach 失败后该连接上所有后续 `ensureAttached` 永久复用 rejected promise | `readyPromise.catch(err => { attached.delete(engine); throw err; })`；失败态允许下一次重试 |
| C-04 | `server/agent-service.ts:2492,12778-12798` | 压缩期排队的 user-prompt 进 `ConversationDelivery`，撤回 API 只查 SDK steering 队列 | 用户对已回执 `prompt_queued` 的消息点撤回会失败，消息仍在压缩结束后发出 | `ConversationDelivery.remove(predicate)`；撤回先查 `delivery.pending`；把 delivery 意图投影进快照队列 |
| C-05 | `server/agent-service.ts:5922-5925`；`server/index.ts:1452,1472` | `emit` 对 sink 无隔离、`ws.send` 未包 try | 一个坏连接中断整帧分发并冒泡进 SDK 事件链，留下半更新状态 | 每个 sink 单独 try/catch；`ws.send` 包 try，失败即 closed；`onEvent` 入口兜底 |
| C-06 | `server/agent-service.ts:3680,7513-7524,14479-14511` | `turnDiffsBySession` 只增不减，`removeConversation` 未清理 | 每个打开过的 session 最多 40 轮完整 diff 常驻，长跑 RSS 上涨 | `removeConversation` 按 `turnDiffKey(conv)` 删除；或容量 32 的 LRU，dispose 清空 |
| C-07 | `server/agent-service.ts:10597-10605` | `reloadSessionDirect` 跨 await 读 `this.conv`，且吞掉 reload 失败 | 技能安装/卸载期间切对话，overrides 应用到新对话；失败仍提示成功 | 开头捕获 `conv/session`，await 后校验同一对象；失败 emit error |
| C-08 | `server/agent-service.ts:8744-8761` | `planCleanHandoff` 忽略 `newChat()` 的 false 返回 | quiesce/会话上限时计划与提示词写回原对话，用户以为已开新会话 | `if (!(await this.newChat())) { emit error; return; }`，再断言 `conv.id !== sourceConv.id` |
| C-09 | `server/agent-service.ts:967,5890-5891` | `notifiedQuestions` 只增不减，dispose 也不清理 | 每个问过的问题永久占一条字符串，慢速无界增长 | question settle/cancel 时按 key delete；或 LRU；dispose 补 `clear()` |
| C-10 | `server/agent-service.ts:12123,12529,2492,6615` | 同一“待发用户消息”存在三套并行队列（deferredPrompts/queuedSteering/delivery） | 顺序无定义，撤回/关闭/计数只覆盖其中一套 | 统一到 `ConversationDelivery`，另两套降级为 SDK 只读投影 |

### 4.2 引擎与驱动（5 条）

| 编号 | 位置 | 问题 | 影响 | 修复 |
| --- | --- | --- | --- | --- |
| E-01 | `server/universal/universal-session.ts:2476-2478` | 发送前 `setModel` 失败被 `.catch(() => {})` 吞掉 | UI 显示新模型、实际用旧模型发请求，统计被误导 | 去掉空 catch；失败 emitNotice 并 `finalizeTurn({stopReason:"error"})`，或回写实际模型 |
| E-02 | `server/universal/drivers/agy.ts:730-733` | `try` 把 `JSON.parse` 与 `handleAgyEvent` 包在一起，事件处理异常被吞 | 该行事件静默丢失，回合可能缺 complete/final 事件挂到超时 | 只对 `JSON.parse` try/catch 并 warn；`handleAgyEvent` 单独 try/catch 记录 type，连续 N 次失败结束回合 |
| E-03 | `server/universal/universal-session.ts:394,3536` | `markerOrigins` 只写不删，永久持有整轮 turn | 每个输出过 `[[` 标记的会话都挂住 messages/driver/sink | 只存 `{cwd, convId}`；`finalizeTurn/deleteConversation/dispose` 删除；容量上限 32 |
| E-04 | `server/dsh/dsh-client.ts:362-367,426-427` | RPC 读缓冲无上限且逐行 `slice` 是 O(n²)，写侧忽略背压 | 超长行可无限增长至 OOM；大请求堆在流缓冲 | `chunks: Buffer[]` + 累计长度，单行上限；写侧 `false` 时 `await once(stdin,"drain")` |
| E-05 | `server/universal/agy-session-sync.ts:496-581` | agy transcript 每次全量读+逐行解析，缓存 12 份完整 steps | 流式期间几乎每次轮询都整份解析数 MB，主线程 CPU/内存上涨 | 记录 `lastOffset` 增量读；缓存只留最近 200 步；`hasAgyMessagesChanged` 比较 step_index/argumentsText 而非反复 `JSON.stringify` |

### 4.3 设备中心（5 条）

| 编号 | 位置 | 问题 | 影响 | 修复 |
| --- | --- | --- | --- | --- |
| D-01 | `server/device-center/transfers.ts:257-268,885` | 每个 32KB 分片都全量 `structuredClone`/`JSON.stringify`/fsync/rename 整个 transfers 注册表 | 256MB 传输=8192 分片，单次传输数十 GB 写放大与 fsync 风暴 | 进度改 append-only 小记录或每 transfer 独立 json；只对 staged/ready/applied 状态跃迁走全量 transact |
| D-02 | `server/device-center/transfer-stream.ts:889-914,558` | 设备端每写一个分片都重写全量 `state.json` 并复制整个 `chunkHashes` | 分片数 n 时累计写入 O(n²) 个数字，接收端 CPU/磁盘随进度平方增长 | 追加式 chunk 日志（每片一行 index+sha256），定期 compact；内存原地 add |
| D-03 | `server/device-center/transfer-stream.ts:157-161` | manifest 祖先冲突校验是 O(n²)，maxFiles=2048 时约 419 万次 `startsWith` | 大 manifest 可让设备在单次 RPC 内长时间占满 CPU | 先按路径排序只比相邻项，或把所有祖先目录放 Set 逐项 O(depth) 查询 |
| D-04 | `server/device-center/hub.ts:4138,4162` | `toolLifecycleSeqs` 只增不减 | Hub 常驻数周后 Map 按 task:attempt 无限膨胀 | 任务结算时 `delete`；或按 task 的 LRU（上限 4096） |
| D-05 | `server/device-center/hub.ts:4130-4131` | 续租 `renewLocks` 失败被空 catch 吞掉 | 锁 TTL 不再延长，sweep 释放锁后两个任务并发写同一工作区 | 记录 `task.lockRenewError` 并让 lease renew 返回 `accepted:false` 或触发停止；至少 warn 带 taskId |

### 4.4 服务端基础设施（6 条）

| 编号 | 位置 | 问题 | 影响 | 修复 |
| --- | --- | --- | --- | --- |
| I-01 | `server/mcp-bridge.ts:819-826` | progress 兜底分支用 `token` 删 pending，删的是空键 | 条目与定时器永久残留，后续进度通知无法续期 | 改为 `this.pending.delete(target.progressToken!)`，或遍历 entries 按对象删 |
| I-02 | `server/terminals.ts:1196,1247,2031-2038` | 只有 `exit()` 修剪终端历史，`detachNativeCli`/`performNativeCliStop` 绕过上限 | 反复 detach/stop 时 history 无上限增长，每条最多 2MB 输出 | 抽 `rememberHistory(entry)`，三处统一先修剪再 set |
| I-03 | `server/attachments.ts:245-251` | 视觉桥缓存键只取 base64 前 48 字符 | PNG/JPEG 固定文件头相同，同名不同图命中同一转写，模型描述错图 | key 改为解码后字节的 sha256，或至少完整 `b.raw` |
| I-04 | `server/lsp-tool.ts:428-432,524` | LSP 读缓冲无上限；每次同步文档都同步整文件读 | 超大 Content-Length 可拖垮进程；大文件阻塞事件循环 | buffer 上限 16MB；`syncDocument` 改 `fs.promises.readFile` 并先 stat 限大小 |
| I-05 | `server/files-service.ts:1158-1163,1289-1295` | 文件操作对绝对路径完全跳过边界校验，相对 `../` 却会拦 | `file_delete/file_rename/file_copy` 可删除/移动 `/`、`~`、数据目录等绝对路径 | 收敛 `resolveEntryTarget(raw,{allowAbsolute})`：写/删/移只允许工作区根或显式 `@root` 子根，绝对路径仅 open/reveal 放行 |
| I-06 | `server/plugins.ts:4736-4739` | 插件事件总线把超过 4096 字符的对象载荷截成半截 JSON 字符串 | 订阅方收到字符串而非对象，字段读取静默 undefined | 超限明确拒绝或按结构字段裁剪，不派发半截 JSON |

### 4.5 前端（6 条）

| 编号 | 位置 | 问题 | 影响 | 修复 |
| --- | --- | --- | --- | --- |
| W-01 | `web/src/components/ChatInput.tsx:659-668` | 模板回填只 `setText`，不更新 `textMirrorRef/lastEditTsRef/touchedRef` | 失焦/发送/卸载时把回填前旧文本写入 localStorage 与服务端草稿 | 抽 `applyComposerText(next,{persist:true})` 统一更新所有镜像与防抖；模板/recall 全走它 |
| W-02 | `web/src/api-client.ts:99` | `response.json().catch(() => ({}))` 把 200 非 JSON 静默降级为 `{}` | 反代登录页/截断响应被当成功，错误推迟到更难定位处 | 仅 204/205 或 content-length 0 返回 `{}`；其余抛 `ApiError(status,"invalid JSON response")` |
| W-03 | `web/src/components/RightPanel.tsx:875-888` | cwd 变化时提前 return，首次挂载/根目录不建 10s interval | 停留在根目录时列表只能靠 fileChanged 更新，轮询形同不存在 | 拆两个 effect：cwd 变化只发一次 request；轮询 effect 无条件建 interval |
| W-04 | `web/src/App.tsx:1937-1944` | 所有插件视图在首屏全部 mount，隐藏只靠 CSS | 每个插件启动即执行 `mount()`，定时器/监听/请求常驻，并制造 pluginScope 并发窗口 | 用已有 `DeferredMount` 包住，`active={view===name}`；非激活插件只保留元数据 |
| W-05 | `web/src/App.tsx:1138-1157` | 打开过的原生 CLI 面板常驻，只换 hidden class | 每个实例持有终端/xterm 与订阅，随 chat 更新重渲染 | 只渲染 `isCurrent` 一个实例，其余仅缓存 `{nativeCli,cwd}` |
| W-06 | `web/src/components/ChatInput.tsx:396-402,428-446` | @ 提及每次按键触发全量搜索，2s/3s 定时器不清理 | 快速输入时请求与定时器成倍堆积，`atReqRef` 只丢结果不取消执行 | 异步段 200ms 防抖；保存 timer id 清理；插件 search 传 AbortSignal，文件搜索只保留最后一次 |

### 4.6 桌面与浏览器（4 条）

| 编号 | 位置 | 问题 | 影响 | 修复 |
| --- | --- | --- | --- | --- |
| B-01 | `browser/runtime/manager.ts:868-877,961-982` | CDP 虚拟认证器状态跨 detach 残留，`enabled/authenticatorId` 从不复位 | 先挂 passkey 后启用脚本时该标签 passkey 登录长期不可用，失败被 catch 吞 | attach 单 owner + refcount；监听 dbg detach 清空 session；失败写 state.errors |
| B-02 | `desktop/browser-host.ts:623-627,475-481`；`browser/storage/index.ts:267-273` | 权限检查与自动填充热路径做同步整文件读 + 全量解密 | Chromium 高频回调 permissionCheckHandler，主进程被同步 IO 阻塞；密码库越大越慢 | BrowserStorage 加 mtime 内存缓存；permissionCheckHandler 只读缓存；明文迁移拆一次性 `migrate()` |
| B-03 | `browser/storage/index.ts:218-224`；`browser/runtime/manager.ts:329-331` | 每次页面加载全量重写 5000 条历史，失败被 `catch {}` 吞 | 几十次导航即几十次全量 JSON 解析/序列化落盘，历史静默缺失 | 历史改 append-only 按天分片 JSONL 或内存队列批量 flush；写失败 warn + 退避重试 |
| B-04 | `desktop/browser-host.ts:1699-1716` | `installed.json` 非原子写 + 解析失败返回空 | 半截 JSON 后下次启动返回 `[]`，再启用/停用一次就覆盖成单条，扩展状态永久丢失 | tmp+rename；解析失败改名 `.corrupt-*` 并 console.error，绝不返回空数组参与写回 |

### 4.7 横切（4 条）

| 编号 | 位置 | 问题 | 影响 | 修复 |
| --- | --- | --- | --- | --- |
| X-01 | `server/client-state.ts:1183-1194`；契约 `server/atomic-file.ts:104-107` | 客户端状态在请求路径用 `writeJsonAtomicSync` | Windows EPERM/EBUSY 退避 20/60/150/400ms 期间所有 WS/HTTP 一起卡住（最坏 630ms） | `save()` 改 async 并入单条串行队列；内存态先更新、关停时 flush |
| X-02 | `server/goal-service.ts:768-776,810,1146-1150,1313-1326` | 目标调研在 try 之外改状态，取消/异常会永久占住 `wizardRunning/wizardOwnerId` | 调研被 748 拒绝，且 `wizardAbort` 被置空后 `ac.getSignal` 抛 TypeError | 768 起整段纳入 try/finally；`abortWizard` 同时清 owner/running；1146 前判 `signal.aborted` |
| X-03 | `server/background-executors.ts:144-149` | on-failure 重启被 `health().ok` 掩盖 | `start()` 抛错后 state=failed，但 health 快照 ok 时永不重启，执行者在进程内一直缺失 | `unhealthy = state==="failed" || (health ? !health.ok : false)`，failed 单独计冷却/退避 |
| X-04 | `server/goal-service.ts:116-141` | `allBalancedJsonObjects` 对每个 `{` 向后扫到结尾，O(n²) | 32KB 输出含大量 `{` 时最坏约 10^9 次比较，阻塞 ws/HTTP | 改单趟栈扫描 O(n)，或只反向取末尾最多 20 个候选并设扫描上限 |

---

## 五、P3 问题清单（19 条，简表）

| 编号 | 位置 | 问题 | 修复 |
| --- | --- | --- | --- |
| P3-01 | `web/src/components/Message.tsx:424-430` | 编辑请求 effect 依赖缺失，`canEdit=false` 时请求被永久丢弃 | 依赖加 `canEdit`；无法应用时显式消费并回传失败 |
| P3-02 | `web/src/plugin-host.ts:864-881` | 插件注册表没有按插件批量回收，重载后旧 handler 仍在 | `clearPluginRegistrations(pluginId)`，loader 卸载/epoch 变更时调用 |
| P3-03 | `web/src/components/LeftPanel.tsx:409-423` | 无依赖 `useLayoutEffect` 每次渲染全量测量并强制同步布局 | 用“会话 key 顺序 + running 集合”签名作依赖，抽 `useRowPromotionAnimation` |
| P3-04 | `server/terminals.ts:1724-1732` | `safeCwd` 另写一套 realpath+relative 边界判定 | 改用 `isInsideRoots(raw,[workspaceRoot],workspaceRoot)` |
| P3-05 | `server/mcp-bridge.ts:429-431` | stdin 不可写时 `send()` 静默丢弃请求 | `send` 返回 boolean/抛错，`requestStdio` 立即 reject 并清 pending |
| P3-06 | `server/index.ts:168`；`terminals.ts:49`；`uploads.ts:10`；`remote-ssh-service.ts:138`；`universal-session.ts:597` | 数据目录多套解析，`--data-dir` 只对一半模块生效 | 新增 `server/data-dir.ts` 唯一 `resolveDataDir()`，入口解析后注入 |
| P3-07 | `server/index.ts:1875`；`ws-engine-routes.ts:78-90`；`client-state.ts:959-970`；`engine-probe.ts:353` | 引擎白名单在 4 处硬编码 | `engine-catalog.ts` 导出 `ENGINE_IDS` + `isEngineId()`，四处复用 |
| P3-08 | `web/src/api-client.ts:1-8`；`SettingsModal.tsx:372`；`PromptTemplates.tsx:175`；`LocaleModal.tsx:16` | 前端 16 处 `/api` 调用绕过 `api-client` | 全部迁移 `requestJson/apiFetch`；加静态守卫禁止直接 `fetch(` |
| P3-09 | `server/workspace-queue.ts:24-35`；`dispatch-sessions.ts:184-192` | 工作区命令队列无超时，单条 hang 住饿死后续命令 | 每条命令加超时+AbortSignal；`runWorkspaceCommand` 统一 catch 并 emit notice |
| P3-10 | `server/background-executors.ts:127-132`；`index.ts:2095-2099` | boot 执行者串行启动无超时，一个 hang 住拖停 probe 与后续启动 | 复用 probe 的 `Promise.race([runStart, timeout])`，`startProbing` 独立启动 |
| P3-11 | `server/subagents.ts:452-499,905-946` | 单条 spawn 复制了批量 `spawnSpec` 的第二套实现 | 单条分支改走 `spawnSpec`；展示抽 `formatSpawnResult` |
| P3-12 | `server/universal/drivers/agy-acp.ts:472`；`codebuddy-acp.ts` | 两个 ACP 驱动绕开已有 `AcpAgentDriver/AcpConnection`，重复实现传输与工具解析 | 抽 `AcpTransport` 或直接 `extends AcpAgentDriver`；统一 `extractAcpToolOutput` |
| P3-13 | `server/universal/universal-session.ts:1454-1457`；`dsh-agent-service.ts:1111-1112` | 两套会话实现的 `isDefaultTitle` 已分叉 | 抽 `session-common.ts` 共用标题/队列/快照间隔 |
| P3-14 | `server/plugins.ts:4736` | 事件总线截断对象载荷（同 I-06） | 见 I-06 |
| P3-15 | `browser/runtime/manager.ts:129,1154-1156` | `downloads` Map 只增不减，每次下载 O(n) 全表扫描 | 上限 200 + LRU，item 置 undefined；判重改 `Set<path>` |
| P3-16 | `desktop/main.ts:1374-1377`；`browser-host.ts:380-390,434-435` | 同一信任职责五套判定，`browser-*` 系列漏主帧校验 | 抽 `assertTrusted(event, kind)` 单源，所有 `ipcMain.handle` 统一走它 |
| P3-17 | `server/agent-service.ts:17801-17905` | `dispose()` 串行 await 每个 conv.runtime，且未清 `convs` | 并发 dispose + `Promise.allSettled`；最后 `convs.clear()` |
| P3-18 | `server/universal/index.ts:3`；`universal-session.ts:7` | 运行时循环依赖（barrel 反向 import） | `stripAgyEnginePrefix` 移到 `drivers/agy.ts` 叶子模块，session 直接 import |
| P3-19 | `server/agent-service.ts:2196-2201` | `uncaughtException` 只 log 不退出 | 记录后走 `shutdown(1)`；若必须保活，至少标记 `degraded` 并拒绝新轮 |

---

## 六、五维架构评估

### 6.1 复用性（Reuse）

**现状**：跨端协议、路径边界、预设字段、引擎契约都做了单源；`ConversationDelivery`、`workspace-queue`、`session-turns` 是很好的可复用原语。

**问题**：
- 三套会话实现共享 131～171 个同名方法，但**没有共享基类/组合模块**。`savePreset` 是最典型的反例：`settings-service.ts:1150-1173` 用 `structuredClone(current)` 快照全部字段，`universal-session.ts:7416-7437` 只硬编码 13 个字段；`preset-fields.ts` 已列出约 80 个可分享字段。结果是：在 claude/codex/agy 引擎保存预设时，工具开关、终端设置、UI 设置等字段被静默丢弃。
- `agy-acp.ts` / `codebuddy-acp.ts` 绕开已有 `AcpAgentDriver`，各自重写 `sendRpc/pendingRpcs/initialize/权限/elicitation`，同一协议修复要改 3 处，且已经出现分歧（agy 包了 `handleAcpMessage` 异常，codebuddy 没包）。
- 前端 16 处 `/api` 调用绕过 `api-client`，错误回执各写一套。

**建议**：
1. 抽 `server/domains/session-core/`：`ConversationRegistry`（convs/activeId/生命周期）、`SnapshotEmitter`（rev/delta/throttle）、`SettingsPresetHost`（`snapshotPreset()` + `applyPreset()` + `PRESET_FIELD_KINDS` 驱动）、`McpSkillHost`、`TerminalHost`、`SubagentHost`。三个 session 通过组合使用，不再复制。
2. 预设保存统一走 `settings-service.savePreset()` 的“全量快照 + `narrowPresetToGroups`”路径；`UniversalSession.savePreset` 删除手写字段表。
3. ACP 驱动统一继承 `AcpAgentDriver`，只覆写 session 语义；`extractAcpToolOutput` 用 `protocol-helpers` 单源。
4. 前端加静态守卫：`web/src/**` 禁止直接 `fetch(`（白名单仅 `api-client.ts`、`download.ts`、图片加载）。

### 6.2 可维护性（Maintainability）

**现状**：文档与守卫是最大优势；`AGENTS.md` 的“功能 → 事实源 → 文档”映射和 `tests/unit/*` 守卫值得保留。

**问题**：
- 上帝类：`ClientSession` 17,144 行/590 方法；`UniversalSession` 8,482 行/280 方法；`DshClientSession` 5,596 行/240 方法。最近 300 次提交中，前两个文件改动 53/40 次，是最热的热点。
- 空 `catch {}` 约 1,020 处，其中持久化/密钥/迁移路径上的空 catch 已造成 P1（settings、secrets、transfer）。
- 类型逃逸：`as any` 145、`: any` 350、`as unknown as` 233；`ClientSession` 没有显式 `implements DispatchSession`，只靠 `attach()` 返回处做结构检查，漏方法时错误位置偏远。
- `web/src/styles.css` 30,239 行/576KB 单文件；虽然有 `@layer`，但定位选择器仍需全文搜索。
- 1,406 个测试文件/17MB，全量 `npm test` 成本高；已有 `HEAVY_SUITE` 分区，但缺少“按改动面自动选测”的默认路径。
- `uncaughtException` 只 log 不退出，进程可能处于未定义状态。

**建议**：
1. 给文件设“预算”：单文件 > 3,000 行或单类 > 300 方法在 CI 报警；新代码禁止再进 `agent-service.ts`，只允许在 `server/domains/` 新增。
2. 抽 `SessionCore` 按 6.1 执行；短期先把标题规则、`SNAPSHOT_INTERVAL_MS`、followUp/steer 队列、pendingQuestion 生命周期移到 `server/domains/session-common.ts`。
3. 错误处理分级：持久化/密钥/迁移路径禁止空 catch；统一 `AppError` + `reportError(scope, err, context)`；`uncaughtException` 记录后 graceful shutdown。
4. CSS 按 `@layer` + 功能域拆成 `styles/` 源文件，构建时拼回单文件（保留现有“单文件交付”约束）。
5. 测试：保留守卫，新增 `test:changed` 为默认开发门禁；CI 分片按 `HEAVY_SUITE` 并行。

### 6.3 新增功能便利性（Feature velocity）

**现状**：协议按域拆分、工具三处联动有守卫、插件 UI 插槽成熟；新增一个工具/插件的路径是清晰的。

**问题**：
- 新增引擎要改 4 处硬编码白名单（`index.ts:1875`、`ws-engine-routes.ts:78-90`、`client-state.ts:959-970`、`engine-probe.ts:353`），漏一处 broker 不挂载或 switch 被拒，类型系统不报错。
- 新增预设字段要改 `preset-fields.ts` + `settings-service.ts` + `universal-session.savePreset()` + UI；universal 的手写表是“静默遗漏”的来源。
- 新增会话能力要在 3 个类各实现一遍；`DispatchSession` 的能力切片是接口，但没有“实现完整性”测试。
- 插件 `pluginScope` 的全局变量让“并发加载”成为隐性约束；新增插件 UI 时很容易踩到归属错乱。

**建议**：
1. `engine-catalog.ts` 导出 `ENGINE_IDS as const satisfies readonly EngineId[]` + `isEngineId()`，四处复用；新增引擎只改 catalog + driver 工厂。
2. 预设字段由 `PRESET_FIELD_KINDS` 驱动：`snapshotPreset()` 遍历该表，`applyPreset()` 用同一表，UI 从同一表生成分组；新增字段只改一处。
3. 给三个 session 加 `implements DispatchSession`；新增一个 `session-capability-matrix.test.ts`，对每个引擎跑同一套“最小能力契约”（创建/切换/删除/发消息/中止/快照/子代理）。
4. 插件宿主改为 `createPluginHostApi(deps, pluginId)` 实例化；loader 串行 gate 与 `mount()` 同作用域。

### 6.4 性能（Performance）

**现状**：已有增量快照、会话列表元信息快路径、背压阈值、`safe-exec` 硬超时等优化，方向正确。

**问题（按影响排序）**：
1. `flushSnapshot()` 每 60ms 调 `loadModelPricingConfig()`，后者每次都 `fs.statSync(filePath)`（`model-pricing.ts:185`）；有自定义计价规则时还会遍历全部消息累计成本（`:355-376`）。长会话 + 多客户端时是稳定的主线程开销。
2. 同步文件 IO 落在热路径：CodeBuddy 看门狗每秒全量读 transcript（`codebuddy-acp.ts:1537`）、agy transcript 全量读（`agy-session-sync.ts:496`）、LSP `syncDocument` 整文件读（`lsp-tool.ts:524`）、浏览器 permission handler 每次读 settings（`browser-host.ts:623`）、历史每次导航全量重写 5000 条（`browser/storage/index.ts:218`）。
3. 设备传输 O(n²)：每分片全量 state/注册表写（`transfer-stream.ts:889`、`transfers.ts:257`）、manifest 祖先校验 O(n²)（`:157`）。
4. 前端：所有插件视图首屏 mount（`App.tsx:1937`）、原生 CLI 面板常驻（`:1138`）、@ 提及每键全量搜索（`ChatInput.tsx:396`）、左栏无依赖布局测量（`LeftPanel.tsx:409`）。
5. 产物：914KB 入口 JS + 576KB CSS + 628KB i18n；本地可接受，移动端/LAN 首屏偏重。

**建议**：
1. `ModelPricingConfig` 加 5s TTL 或 `fs.watch` 失效，不在每次 snapshot 做 `statSync`；成本累计按 `(messageCount, stats.total, pricingVersion)` 记忆化。
2. transcript 改“记录 offset + 只读尾部窗口 + 异步读”；LSP/浏览器存储加 mtime 缓存；历史改 append-only。
3. 传输进度改 append-only journal，状态跃迁才全量 transact；manifest 校验排序后相邻比较。
4. 前端用 `DeferredMount` 包插件视图/CLI 面板；@ 提及 200ms 防抖 + AbortSignal；左栏按签名测量。
5. 用仓库已有的 `scripts/benchmark-*.mjs` 建立基线（会话打开、列表、transcript、加载），每次改动跑同一基准。

### 6.5 冗余设计（Redundancy）

**现状**：大部分“看起来重复”的代码其实是引擎差异（pi SDK vs ACP vs DSH），不能盲目合并。

**确认的冗余**：
- 三套会话实现 + 两套 ACP 传输 + 两套 `isDefaultTitle`。
- 同一“待发用户消息”三套队列（`deferredPrompts`、`queuedSteeringEntries`、`ConversationDelivery`）。
- 引擎白名单 4 处、数据目录 4 处、终端路径边界 2 套、前端 HTTP 客户端 17 套（1 单源 + 16 绕过）。
- 桌面信任判定 5 套（`assertTrustedDesktopRequest`/`internal`/`controller`/`isTrustedContents`/`browser-*` 裸判）。
- `downloads` Map、`turnDiffsBySession`、`markerOrigins`、`toolLifecycleSeqs`、`notifiedQuestions` 等只增不减的容器。

**建议**：
1. 先删“行为分叉”的冗余：预设字段表、引擎白名单、数据目录、终端 `safeCwd`、桌面信任判定。这些是低风险、高收益。
2. 再合并“结构重复”：会话队列统一到 `ConversationDelivery`；ACP 传输统一到 `AcpTransport`；会话公共规则统一到 `SessionCore`。
3. 对只增不减的容器统一加“生命周期钩子”：创建时登记、删除会话/任务/下载时清理、dispose 时清空；用 `tests/unit/*-lifecycle.test.ts` 守卫。
4. 不建议“一次性重写三套会话”：pi SDK、ACP、DSH 的语义差异真实存在；用 strangler 模式先抽共享 host，再逐步迁移。

---

## 七、改造路线图

### 阶段 0：止血（1～3 天，P1 安全/数据）

| 任务 | 验收 |
| --- | --- |
| 桌面信任边界：远程 agentUrl 不挂特权 preload；`open-with-system` 走 fileGrants；`passkeys.` 纳入凭据护栏 | 新增/更新 `desktop` 单测；手工验证远程 agentUrl 无法调用 `systemIntegration` |
| 只读门禁改白名单（`read-only-policy.ts`），delegate/goal-review 复用 | `worktree remove`、`canvas`、`lsp` 在 reviewer 回合被拒 |
| 凭据/主机档案 RMW 改 `SerializedJsonWriter.update()` | 并发保存两条 key，最终文件两条都在 |
| settings/secrets 解析失败 fail-closed（备份 + 抛错 + 告警） | 损坏文件不被覆盖；UI 有告警 |
| 传输 `baselines` 持久化；恢复期仅确定性损坏才删目录 | 重启后 apply 触发 baseline conflict；EACCES 不删目录 |
| 投递队列 identity splice + close/in-flight 复核 | 新增并发 `removeKind` 回归测试，消息不丢 |

### 阶段 1：并发与正确性（1～2 周，P1 并发 + 高优 P2）

- `prompt()` 串行链/`promptStarting`，补“两条消息并发”测试。
- 目标收尾每个 await 后复核 generation；`commitGoal` 同步补判。
- `deliverTask` 预占位；`recordTaskStart` 串行队列。
- `compactActiveConversation` 捕获 driver + 事后校验。
- CodeBuddy `finalDelta` requestId 缺失返回 null；看门狗改按需对账。
- `pluginScope` 改按插件实例化 + `mount()` 同作用域。

### 阶段 2：架构收敛（1～2 个月，复用/可维护性）

1. 抽 `SessionCore` 六件套（Registry/Snapshot/Preset/McpSkill/Terminal/Subagent），三个 session 组合使用。
2. 预设字段表驱动；引擎白名单单源；数据目录单源；桌面信任断言单源。
3. 传输/终端/下载/任务容器加生命周期清理。
4. 前端 `DeferredMount`、@ 提及防抖、`requestJson` 统一。
5. CSS 拆源、构建拼回；测试按 `HEAVY_SUITE` 分片 + `test:changed` 默认。

### 阶段 3：持续治理（长期）

- 文件/类预算守卫（>3,000 行或 >300 方法 CI 报警）。
- 每次修 bug 补一条“失败路径”回归测试；持久化/密钥路径禁止空 catch。
- 用 `scripts/benchmark-*.mjs` 建立性能基线，改动前后对比。
- 每季度跑一次“单源审计”：协议、路径、引擎、预设、信任边界、数据目录。

---

## 八、验证、限制与附录

### 8.1 验证方式

- 对 17 条 P1 全部回读源码，确认行号与代码摘录；其中 11 条为“代码结构可直接证明”，6 条标注“待复现”（需要特定并发/异常时序）。
- 对 P2/P3 抽检了传输、终端、MCP、浏览器存储、前端组件等关键路径；表格中的位置均来自实际 `rg -n`/`read`。
- 未运行全量 `npm test`（1,406 个测试文件，成本高且与本次只读审计目标不符）；未修改任何源码；未触发生产副作用。

### 8.2 限制

- 未逐行审计 `plugins/*/vendor` 下的第三方 bundle（mermaid、pixi、dash、xterm 等），这部分占 `plugins/` 体积的大头。
- 未做动态压测/内存剖析；“性能”结论来自代码路径与复杂度分析，建议用仓库已有 benchmark 脚本复测。
- 行号以 `65bcde15` 为准；后续提交可能偏移。

### 8.3 关键文件索引

| 主题 | 文件 |
| --- | --- |
| 会话核心 | `server/agent-service.ts`、`server/universal/universal-session.ts`、`server/dsh/dsh-agent-service.ts` |
| 投递门/队列 | `server/conversation-delivery.ts`、`server/workspace-queue.ts`、`server/session-turns.ts` |
| 引擎契约 | `server/engine-service.ts`、`server/contracts/session-slices.ts`、`server/protocol/` |
| 路径边界 | `server/path-boundary.ts`、`server/files-service.ts`、`server/terminals.ts` |
| 设备中心 | `server/device-center/hub.ts`、`transfer-stream.ts`、`task-recovery.ts` |
| 桌面/浏览器 | `desktop/main.ts`、`desktop/browser-host.ts`、`desktop/browser-policy.ts`、`browser/runtime/manager.ts` |
| 前端 | `web/src/App.tsx`、`web/src/use-chat.ts`、`web/src/plugin-host.ts`、`web/src/api-client.ts` |
| 工程化 | `package.json`、`vitest.config.ts`、`scripts/build-server.mjs`、`tests/lib/suite-partition.mjs` |

---

> 结论：LenDeck 不需要“推倒重来”。优先做阶段 0/1 的 12 个止血项（安全 + 数据 + 并发），再用阶段 2 的 `SessionCore` 收敛三套会话实现；这两步做完，复用性、可维护性与新增功能便利性会有数量级改善，性能问题也会随同步 IO/全量重写/常驻挂载的清理自然下降。
