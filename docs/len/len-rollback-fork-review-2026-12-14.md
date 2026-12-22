# 回滚 / 编辑 / 分叉功能审查报告（修订版）

审查范围：agy-acp、codebuddy-acp、claude-acp、claude-code、codex-acp、durable、pi 七条引擎，以及 universal 公共层与前端入口。
方式：只读代码审查 + 现有单测核对；**未修改任何代码**。
基线：/projects/len-deck-dev，v0.122.0。

> **本版修订**：对照首版逐条复核，修正 6 处错误/过度推断，新增 10 个缺陷，调整 3 处严重度。所有行号以当前工作区为准。

## 0. 结论（先看这里）

1. **内置 UI 的「回滚」按钮并不发送 `rollback_session`**：`host:msg-rollback` 在 `Message.tsx:946-955` 被拦截，实际调用 `rollbackEdit()` → `editMessage`（编辑重发）。服务端 `rollbackSession`、`RollbackDialog`、`restoreWorkspace` 复选框在默认 UI 中不可达（证据见 §1）。因此：
   - **实际在用**：`editMessage`（编辑重发）、`forkSession`（分叉）、pi 的 `deleteMessage`。
   - **休眠但仍有缺陷**：`rollbackSession`（universal/pi）、弹窗、工作区还原。
2. **活跃路径的确认缺陷**：
   - durable 分叉失败返回伪造 id → 新分支从 `harness.root` 开始，上下文丢失（P1）。
   - agy 原生回滚成功后 `session/load` 失败 → 底层已回退、本地不截断，模型与界面分叉（P1/P2）。
   - universal 原生编辑分支未 `await` 落盘（P2）；`edit_message` 分发无 `.catch`（P3）。
   - claude `.jsonl` 文本兜底取全局首个匹配，可能多删（P2）。
   - agy 分叉不预 resume，进程重启后静默退化为重建（P3）。
3. **休眠路径的高影响缺陷**（一旦把弹窗接回入口就会生效）：
   - universal 早退不置 `pendingContextRebuild` → 压缩摘要/保留历史丢失（P1）。
   - pi 工作区还原的并发保护比较基准错误，可能覆盖新改动（P1）。
   - universal 丢弃目标消息、pi 保留目标消息，与弹窗文案不一致（P2）。
4. **首版需修正的判断**：
   - ~~分叉丢 lastModel/lastThinking/lastPermissionMode~~ → 只有 `lastThinking` 会丢；model/permission 会从复制消息回溯（§3 P3-5）。
   - ~~parentSessionPath 失配导致功能问题~~ → 仅语义分叉，无功能影响（§4 P4）。
   - ~~agyNativeRollback 死配置~~ → universal 不再读，但 DSH 仍读（§4 P4）。
   - ~~agy 越界当成功是 P2 bug~~ → 是有意为之且有单测，降为 P3 设计风险（§3 P3-1）。
   - ~~agy fork 会多起子进程~~ → agy 用现有进程，不起子进程；问题是缺预 resume（§3 P3-2）。
   - ~~`syncAgyTranscript` + force 调用~~ → 函数名是 `syncAgyWakeupForConv`，且当前无 `force=true` 调用（§3 P2-3）。

## 1. 入口事实（本版新增，决定严重度）

证据链：

- `panels.ts:30-36`：`host:msg-rollback` 属于 `message.actions`，且 `hidden: true`。
- `Message.tsx:946-955`：该 id 在消息动作渲染时被拦截，点击调用 `rollbackEdit()`。
- `MessageList.tsx:567-574`：`rollbackEdit` 取 `precedingQuestions.get(messageId)`，`jumpTo(id)` + `setEditRequest(...)`；即“跳到前置 user 消息并进入编辑”，最终发送 `edit_message`。
- `useAppUiSlots.ts:137-145`：唯一的 `openRollbackDialog` 调用点；但 `message.actions` 里的同名 id 已被 `Message.tsx` 拦截，永远到不了 `onUiAction`。
- `LayoutTab.tsx:240-250`：布局设置只允许在 `topbar.primary / bottombar / sidebar.left / sidebar.right` 之间移动；`setUiSlot` 仅在此处调用，**无法**把 `message.actions` 的条目移到 `contextmenu.message`。因此“移到右键菜单后打开弹窗”的路径在 UI 上也不存在。
- `rollback-state.ts:48`：`rollback_session` 的唯一发送点，只能由上述弹窗触发。

结论：默认 UI 下，`RollbackDialog` 与服务端 `rollbackSession`（pi/universal）是**孤儿代码**；只有插件/旧布局/直接 WS 客户端能触发。首版把它们当作普通用户可达，严重度需要区分“active”与“latent”。

同一 id 还有行为分叉：`Message.tsx:448` 的内置分叉用 `position:"at"`，`useAppUiSlots.ts:131-136` 用 `position:"before"`。当前 `message.actions` 被 `Message.tsx` 拦截，所以 `before` 分支同样不可达；一旦未来改由 `onUiAction` 统一处理，同一按钮的语义会变。

## 2. 实现矩阵（修正版）

| 引擎 | treeFork 声明 | messageEdit 声明 | 原生回滚实现 | 分叉实现 |
| --- | --- | --- | --- | --- |
| pi | true | true | `SessionManager.branch()` + `reload()` | `createBranchedSession()` / `newSession({parentSession})` |
| agy-acp | true | true | `RevertToCascadeStep` ConnectRPC + `session/load` 对齐 | ACP `session/fork`（现有进程） |
| codebuddy-acp | true | true | `_codebuddy.ai/session/rollback` | ACP `session/fork`（必要时先 resume） |
| claude-acp | true | true | 裁剪磁盘 `.jsonl` + `resetPersistent()` | 继承 ACP 基类 `session/fork` |
| claude-code | true | **false（与实现矛盾）** | 裁剪磁盘 `.jsonl`（`claude-code.ts:346`） | CLI `--fork-session`（在历史末尾分叉） |
| codex-acp | true | **true（无实现）** | 无 `revertToTurn` | 继承 ACP 基类 `session/fork` |
| agy / codex 原生 | false | false | 无 | 无 |
| durable | true | **true（无实现）** | 无 `revertToTurn` | `harness.conversation(id).fork()` |

关键事实：universal 判断“是否原生回滚”用的是 `typeof driver.revertToTurn === "function"`（`universal-session.ts:5181`、`:5368`），不是能力声明；前端 `Message.tsx:276/441/450` 也不读 `engineCapabilities.messageEdit`（`messageEdit` 在 web/src 仅出现在 `app-globals.ts:19-20` 的默认值里）。能力声明、UI 入口、实际实现是三套事实源。

## 3. 活跃路径的 Bug（编辑 / 分叉真正会走到）

### P1-1 durable 分叉失败返回伪造 sessionId，上层当成真实会话

位置：
- `durable-driver.ts:195-196`、`:199-200`、`:222`（三处 `return \`durable-${Date.now()}\``）。
- `universal-session.ts:5266-5276`（拿到非空字符串就 `setDriverSessionId`，随后跳过 `pendingContextRebuild`）。
- `durable-driver.ts:255-268`（`sendPrompt` 对非数字 id 回落到 `harness.root(...)`）。

后果：分叉会话被写入 `driverSessionId="durable-1750..."` 并持久化；下一轮 `resumeSession()`（`durable-driver.ts:171-191`）对非数字 id 只赋 `currentConversationId`、不加载任何会话；`sendPrompt` 于是从 `harness.root` 起一条**根会话**，而不是父分支。`pendingContextRebuild` 又因 id 非空未设置，重建逻辑也不会触发。用户看到“分叉成功”，实际上下文为空。

**待实测（优先级最高）**：universal 调 `driver.forkSession(sid)` 时从不传 `atEntryId`（`universal-session.ts:5267`），durable 把它原样传给 `parentConv.fork(atEntryId, ...)`（`durable-driver.ts:212-214`）。本机未安装 `pi-durable`（`node_modules/@earendil-works` 下无此包），无法确认 `fork(undefined)` 是否等价于“当前头部”。**若 SDK 要求数字 entry id，则所有 durable 尾部分叉都会走伪造 id → root 回退**，严重度升为 P0。

修复建议：失败统一返回 `""`（universal 已有 `""` 降级路径，会置 `pendingContextRebuild`）；universal 对 driver 返回的 id 做格式/存在性校验；实测并显式传 `atEntryId`。

### P1-2 agy 原生回滚成功后 `session/load` 失败：底层已回退、本地不截断

位置：`agy-acp.ts:1160-1175`（200 成功后 `await reloadSessionCursorSilently(...)`，异常落入外层 catch 返回 `{ ok: false }`）；`universal-session.ts:5140-5148`（失败时直接 `flushSnapshot(true)` 返回，不截断）。

后果：`RevertToCascadeStep` 已经截断底层 cascade，但 `session/load` 刷新游标失败 → 上层认为“回滚失败”，本地消息保持原样。下一轮 `prompt()` 用同一 `driverSessionId` 继续，底层上下文已经少了尾部，而界面还显示着——模型与用户看到的历史分叉，且无任何提示。越界分支（`agy-acp.ts:1150-1160`）同样：cascade 已截断，reload 失败时也返回失败。

修复建议：区分“回滚已生效、游标刷新失败”。此时应：截断本地消息 + 置 `pendingContextRebuild`（或清 `driverSessionId`），而不是原样保留；至少发 warning 告知“底层已回退、界面未同步”。

### P2-1 claude `.jsonl` 裁剪的文本兜底取“首个匹配”，可能多删历史

位置：`claude-session-jsonl.ts:151-160`（注释说“在邻近轮次兜底匹配一次”，代码却是 `userLineIndices.find(...)` 全局扫描），写入在 `:161-169`。

场景：同一句文本重复出现（如多次发送“继续”），而 `userTurnIndex` 因系统注入 user 记录/附件文本发生偏移，`targetEntry.text !== expectedText` 触发兜底；`find()` 命中**最早**的一条，`keepCount` 随之前移，目标轮次之后的大量历史被删除。写入是原子的（`writeAtomic`），但**没有备份**，删掉即不可恢复。

修复建议：改为按 `|lineIdx - targetEntry.lineIdx|` 取最近匹配（可参考 `codebuddy-acp.ts:1826-1861` 的 `pickNearest`）；限制匹配窗口；裁剪前把原文件尾部备份到 sidecar 或 `.bak`。

### P2-2 universal 原生编辑分支未 `await` 落盘

位置：`universal-session.ts:5393`（`this.store.saveConversation(this.cwd, conv);` 无 `await`、无 `.catch`），对照同函数非原生分支 `:5416` 是 `await`。

后果：`session-store.ts:617-626` 明确要求“调用方必须 `await`，或在无法 await 的同步回调里用 `queueWrite`”。这里两者都没做，磁盘错误会变成 unhandled rejection；同时 `prompt()` 紧随其后，落盘与新一轮写入靠 `enqueueWrite` 串行，顺序虽不乱，但失败无人接收。

修复建议：改为 `await` 或 `this.store.queueWrite(this.cwd, conv)`。

### P2-3 agy 回滚后 `agySyncedStep = -1`，下一次同步可能复活已删除的尾部

位置：
- `universal-session.ts:5152`（原生回滚成功后置 `conv.agySyncedStep = -1`）。
- `universal-session.ts:1702`（每轮 `prompt` 前对 agy/agy-acp 调 `syncAgyWakeupForConv(targetConv, effectiveCwd)`）。
- `universal-session.ts:8568-8651`（非 `agy-` 会话：水位 <0 时用 `findAgyTurnWatermark` 按“最后一条保留 assistant 文本”重校准，再 `collectAgyWakeupMessages` 把其后的步骤全部 `push` 回来）。
- `agy-session-sync.ts:657-693`（`step_index` 回退时才清理更大步号的旧分支；若 agy 以追加方式写新步号，旧尾部仍在）。

现有唯一保护是 `agyTranscriptFingerprint`（`universal-session.ts:8493-8505`）：文件指纹不变则提前返回。当前**没有** `force=true` 调用（全仓库 grep 只有默认/false），所以回滚后指纹未变时是安全的；但一旦 `session/load`/外部进程改动了 `transcript.jsonl` 或 `transcript_full.jsonl` 的 mtime/size，指纹变化 → 同步运行 → 把尚未被新回合覆盖的旧尾部重新带回。

修复建议：回滚成功后不要留 `-1`。把 `agySyncedStep` 设为“保留区最后一条消息的 step”，或把 `agyTranscriptFingerprint` 设为当前文件指纹，并加一次性 `suppressAgySyncUntilNextTurn` 标志；`agy-` 全量重建路径同样加保护。

### P2-4 `edit_message` 分发无 `.catch`，且绕过 `runWorkspaceCommand`

位置：`dispatch-sessions.ts:106-107`（`void cs.editMessage(...)`），对照同文件 `rollback_session`（`:128-145`）与 `fork_session`（`:109-127`）都包了 `runWorkspaceCommand(...).catch(...)`。

后果：universal 的 `editMessage` 没有整体 try/catch（pi 的有，见 `agent-service.ts:17155-17162`），driver 抛错（如 claude-acp 的 `resetPersistent()` 失败）会变成 unhandled rejection，用户只看到界面停住、没有错误回执；同时它与 `set_cwd/new_chat` 不串行，存在工作区切换竞态。

修复建议：与 rollback/fork 对齐，包 `runWorkspaceCommand` 并补 `.catch`。

### P3-1 agy 把 `step_index out of bounds` 当成功（有意为之，但无法区分真 desync）

位置：`agy-acp.ts:1150-1160`；`resolveRevertStepIndex` 的 `"noop"` 分支在 `:922-933`、`:1078-1080`。

`step_index out of bounds` 有两种语义：底层 cascade 已经比目标短（上次回滚过，幂等成功合理）；或步号解析错误/底层丢步（底层并未回退，本地却截断）。当前代码无法区分，只 `session/load` 后返回 `{ ok: true }`。单测 `agy-acp-revert-out-of-bounds.test.ts:32-60` 明确把“幂等返回 ok”作为预期，所以这不是实现疏漏，而是设计风险；`noop` 同样可能把“目标已写入但文本/时间戳未匹配”误判为“未写入”，跳过底层回滚。

建议：越界时读一次底层当前最大 step（或 `session/load` 后的回放结果），仅当 `底层最大 step <= revertStepIndex` 时视为幂等成功；`noop` 至少校验目标时间戳与最后一条 USER_INPUT 的关系。保留现有单测，另加“真 desync”用例。

### P3-2 agy 分叉不预 resume，进程重启/非活跃会话会静默退化为重建

位置：`agy-acp.ts:1200-1220`（`ensureAcpReady()` 后直接 `session/fork`，不检查 `loadedSessions`）；对照 `codebuddy-acp.ts:1869-1887` 会在 `!loadedSessions.has(sessionId)` 时先 `session/resume`。

后果：`stopPersistentProcess()` 会清空 `loadedSessions`（`agy-acp.ts:1527-1550`）；进程重启后或对非活跃会话尾部分叉时，`session/fork` 可能返回 “run state not found” → 返回 `""` → universal 走上下文重建。功能仍可用，但丢失原生前缀缓存，且用户无感知。

建议：镜像 codebuddy 的预 resume；顺带补 `sessionCapabilities.fork` 检查（基类 `acp-driver.ts:283-322` 有，agy 覆盖后没有；失败会多一次 RPC，功能可接受）。

### P3-3 claude-acp `resetPersistent()` 抛错时，磁盘已裁剪、本地未截断

位置：`claude-acp-driver.ts:447-468`（`revertClaudeSessionJsonl` 成功后才 `await this.resetPersistent()`；后者抛错会直接冒泡）；`universal-session.ts:5130-5148` 对 `driver.revertToTurn` 没有 try/catch。

后果：`.jsonl` 已被裁剪，但上层收到异常 → 不截断本地消息；若进程还保留旧上下文，下一轮可能继续用旧历史，或反之。属于低频的部分失败状态。

建议：`revertToTurn` 内把 `resetPersistent` 的异常转成 `{ ok:false, reason }`，并让上层在“磁盘已改”时清 `driverSessionId` + 置 `pendingContextRebuild`。

### P3-4 能力声明与实际实现不一致（无行为影响，但误导）

- `codex-acp-driver.ts:77-78`：`supportsTreeFork/supportsHistoryEdit = true`，全文无 `forkSession`/`revertToTurn`；分叉靠基类 ACP（可能支持），编辑永远走非原生重建。
- `durable-driver.ts:19-21`：`supportsHistoryEdit: true`，但无 `revertToTurn`；编辑走重建。
- `claude-code.ts:173`：`supportsHistoryEdit: false`，却实现了 `revertToTurn`（`:346`），且 `sendPrompt` 用 `--resume`（`:439`）从裁剪后的 `.jsonl` 继续——实现看起来是有效的，声明反而过期。
- universal 只看 `typeof driver.revertToTurn`，所以上述声明对编辑/回滚行为**没有影响**；`treeFork` 也只在前端 dsh 分支被读（`Message.tsx:441`）。

建议：选定单一事实源（推荐 driver 能力对象），由服务端下发；要么让 universal 读能力，要么从实现推导能力；删除未消费的 `messageEdit` 或真正接入 UI。

### P3-5 universal 分叉只丢 `lastThinking`

位置：`universal-session.ts:1093-1112`（`createEmptyConversation` 不复制 `lastModel`/`lastThinking`/`lastPermissionMode`）；`universal-session.ts:1728`（`const rawTurnThinking = conv.lastThinking || this.thinkingLevel`）。

事实校正：
- `lastModel` 有兜底：`resolveConversationModelId` 会回溯最后一条 assistant 消息的 `model`（`universal-model-stats.ts:21-35`），分叉复制的消息能恢复模型。
- `lastPermissionMode` 有兜底：`resolveConversationPermissionMode` 会回溯消息上的 `permissionMode`（`permission-mode-state.ts:12-27`），分叉也能恢复。
- `lastThinking` **没有**消息级兜底，直接回落到 driver 的 `this.thinkingLevel`；该值可能已被其他会话或全局设置改过。

后果：分叉后思考强度可能与父会话不一致；模型/权限通常能恢复。建议分叉时显式复制 `lastThinking`（顺带 `lastModel`/`lastPermissionMode` 作为显式值，避免依赖回溯）。

## 4. 休眠路径的 Bug（`rollbackSession` / 弹窗；当前默认不可达）

### P1-3 universal 原生回滚的“早退”路径不设置 `pendingContextRebuild`

位置：
- `universal-session.ts:5094-5098`（`revertIdx < 0` → `setDriverSessionId(conv, undefined); return true`）。
- `universal-session.ts:5105-5108`（`!inclusive && userTurnIndex === 0` → 同样清空并返回 true）。
- `universal-session.ts:5188-5196`（只有 `else if (targetConv.driverSessionId)` 分支才置 `resetDriverSession = true`，并在 `:5194` 置 `pendingContextRebuild`）。

复现：消息为 `[compactionSummary, user u-1, assistant a-1, ...]`，回滚到 u-1。`revertIdx=1`、`userTurnIndex=0`、`inclusive=false` → 走 `:5105` 早退，底层会话解绑；截断后仍保留 `compactionSummary`，但 `pendingContextRebuild` 未置位。下一轮条件 `!conv.driverSessionId && conv.pendingContextRebuild && messages.length > 0`（`:1810`）不成立 → 直接 `createSession()` 新建空会话（`:1881-1889`）——压缩摘要与保留历史全部丢失，且无提示。

修复建议：把“是否需要重建上下文”收敛到截断后的统一判断：
```ts
if (!targetConv.driverSessionId && targetConv.messages.length > 0) {
  targetConv.pendingContextRebuild = true;
}
```
或让 `applyNativeRollbackBeforeCut` 返回 `{ ok, resetSession }`，由调用方统一处理。需覆盖 `revertIdx < 0` 与首条 user 消息两种早退。

### P1-4 pi 工作区还原的并发保护比较基准错误，可能覆盖新改动

位置：`agent-service.ts:16813-16815`（`sessionLenAtRollback` 在 `branch()` **之前**取值）、`:16826`（`branch(entry.id)` 截断）、`:16870-16874`（`sessionLenNow > sessionLenAtRollback` 才跳过还原）。

问题：回滚正常会把长度从 10 截到 5；若回滚期间后台轮次追加 1 条，`sessionLenNow = 6`，`6 > 10` 为假 → 仍执行 `restoreWorkspaceSnapshot`（`:16883`），把新轮次刚写的文件改动覆盖掉。保护只在“新增条数超过被截断条数”时才生效，基本失效。

修复建议：在 `branch()` 之后（或 `reload()` 之后）重新取基线，再比较 `sessionLenNow > baseline`；更稳妥的是比较 leaf entry id / 最后一条消息 id，而不是长度。

### P2-5 pi 对 assistant 目标还原的是“轮前”快照，消息保留但改动被撤销

位置：`agent-service.ts:16867` → `workspace-snapshot.ts:285-300`；快照的 `entryId` 来自轮次开始时的最后一条 user 消息（`agent-service.ts:11321-11330`）。

后果：回滚到 assistant 消息时，pi 的 `branch(entry.id)` 保留该 assistant 消息（`:16826`），但 `findMatchingWorkspaceSnapshot` 按 `entryTs` 选中的是**本轮开始前**的快照 → 该 assistant 消息描述的改动被撤销，历史与工作区不一致。若目标是 user 消息则一致（保留问题、撤销该轮改动）。

修复建议：非 user 目标改用“下一条快照”（下一轮开始时的状态），或直接跳过工作区还原并提示。

### P2-6 回滚语义跨引擎不一致，且与弹窗文案不符

- universal：`slice(0, cutIdx)`（`universal-session.ts:5205`），回滚到 assistant 会**删除该条回复**，保留前面的 user；回滚到 user 会**删除该条 user**。
- pi：`branch(entry.id)`（`agent-service.ts:16826`），保留目标条目本身，只丢弃其后的内容。
- 弹窗文案：“确定要回滚到此消息吗？该消息之后的所有对话将被丢弃”（`web/src/i18n/messages/core/zh.json:442`），只匹配 pi。
- 前端乐观截断 `reducer-session.ts:292-301` 从目标消息处 `slice(0, cutIdx)`，匹配 universal 而非 pi（pi 会在服务端快照后把目标消息加回来，产生一次闪动）。

建议：统一语义（推荐“保留目标消息”，与 pi/文案一致），或按引擎调整文案；前端乐观截断同步调整。

### P2-7 “还原工作区”对 universal/durable 是空操作

- `RollbackDialog.tsx:11` 默认 `restoreWorkspace=true`，`:83-111` 始终显示复选框。
- `universal-session.ts:5156` 参数名 `_restoreWorkspace`，函数体内完全未使用；durable 也没有工作区快照。
- 只有 pi 真正执行 `restoreWorkspaceSnapshot`（`agent-service.ts:16883`）。

后果：universal 用户勾选后以为文件已还原，实际只回滚了对话。建议增加 `engineCapabilities.workspaceRestore`，false 时隐藏复选框并说明；默认值改为 false 更安全。

### P3-6 universal 回滚不通知 peer viewers

位置：`universal-session.ts:5206-5210`（只 `flushSnapshot(true)` + `refreshSessions()`，无 `notifyPeerViewers`）。`editMessage` 后续会 `prompt()`，在 `:1879` 通知 peer；`rollbackSession` 没有后续 prompt，其他标签页/设备会一直显示回滚前的消息，直到刷新。

建议：截断落盘后补 `this.notifyPeerViewers?.(this.cwd, targetConv.id, { refreshSessions: true })`。

### P3-7 回滚/编辑后未清理 `turnDiffs`

位置：`universal-session.ts:5197-5202`、`:5385-5395` 只 `delete turnTiming`，未按 `anchorUserMessageId` 过滤 `turnDiffs`；`TurnReviewDrawer.tsx:144` 直接列出全部 `turnDiffs`（消息流内 `MessageList.tsx:776-798` 会因 anchor 不存在而不显示）。

后果：已丢弃轮次的文件变更仍出现在“轮次审查”抽屉里，且还能对孤儿轮次执行 `revert_turn_files`。建议截断后按 `anchorUserMessageId` 过滤。

### P3-8 非活跃会话的流式轮次回滚无 abort

位置：`universal-session.ts:5164-5170` 只有在 `targetConv.id === this.activeConvId` 时才 `abort()`。若目标会话正在 `bgTurns` 中运行，回滚会直接截断并落盘，后台轮次仍可能继续写入。`abort()` 本身已支持本地 bg turn 与 peer（`:4119-4155`）。建议对目标会话自身的流式状态一律先 abort。

### P3-9 弹窗默认值与 Enter 键

`RollbackDialog.tsx:11` 默认勾选“还原工作区”，`:26-34` 在焦点不在按钮/输入框时按 Enter 直接 `confirmRollback(true)`。一旦弹窗被接回入口，误按 Enter 会触发“回滚历史 + 还原文件”双重破坏。建议默认 false，或 Enter 不直接确认。

### P4 其它小问题

- `agyNativeRollback`：universal 已不读（只看 `typeof revertToTurn`），快照里硬编码 `true`（`universal-session.ts:7208`），前端无编辑入口（仅 `SettingsShared.tsx:242` 类型）；但 **DSH 仍读**（`dsh-agent-service.ts:3893`、`:4135`），所以不是全局死配置，只是对 universal 失效。建议删除 universal 侧字段或恢复为真实开关。
- `universal-session.ts:5269-5272`：`forkSession` 的 `catch {}` 静默吞掉 driver 异常，建议至少 `console.warn`。
- `universal-session.ts:5256`：分叉标题硬编码 `" (分支)"`，英文界面不本地化。
- `universal-session.ts:5304`、`:736`：`revertTurnFiles` 与 `agy-usage` 回调同样未 `await`/未 `queueWrite`，与 `session-store.ts:617-626` 的契约不符。
- `universal-session.ts:5257`：`parentSessionPath` 填的是会话 id；pi 侧是文件路径（`session-parser.ts:129-145`）。消费方只当布尔用（`LeftPanelHistorySessions.tsx:167`），**无功能影响**；建议改名 `parentConversationId` 或注明语义。
- `applyNativeRollbackBeforeCut` 的“当前驱动不支持原生回滚”分支（`universal-session.ts:5104-5112`）在 `nativeRollbackEnabled` 前提下不可达，属于防御性死代码。

## 5. 做得好的地方（避免误伤）

- universal 原生回滚失败时不截断本地消息，直接 `flushSnapshot(true)` 返回（`universal-session.ts:5140-5148`），fail-closed 正确。
- agy-acp 对 `run state not found` 做 300/600ms 退避并重新 resume（`agy-acp.ts:1133-1149`）；回滚成功后强制 `session/load` 并抑制历史重放（`:1176-1192`）。
- claude `.jsonl` 裁剪使用 `writeAtomic`（`claude-session-jsonl.ts:169`），避免写一半损坏会话。
- pi 分叉失败时清理 runtime/terminals/临时文件（`agent-service.ts:16775-16792`），不留孤儿资源；编辑/回滚有完整 try/catch 与错误回执（`:17155-17162`）。
- universal 只在 `isTailFork` 时调用 driver 分叉（`universal-session.ts:5264`），正好规避 claude-code “只能在历史末尾分叉”的限制（`claude-code.ts:240-246`）。
- codebuddy 的 `resolveUserMessageId` 先校验索引项文本，再按距离取最近匹配（`codebuddy-acp.ts:1826-1861`），是 claude 应参考的实现。
- universal 会话按 clientId 隔离（`universal-service.ts:79-105`），`edit_message` 不带 conversationId 不会跨标签页串会话；但分发层仍应补 `.catch`（§3 P2-4）。

## 6. 验证与未验证项

已核对：上述行号均来自当前工作区源码；相关单测（`tests/unit/universal-rollback.test.ts`、`agy-acp-fork-session.test.ts`、`agy-acp-revert-out-of-bounds.test.ts`）已阅读。

单测缺口：
- `universal-rollback.test.ts:17` 仍 mock `agyNativeRollback`，但生产已不读；`:166-182` 的“未开启”用例之所以通过，只是因为 mock driver 没有 `revertToTurn`。建议改名为“driver 不支持原生回滚”并删掉设置 mock。
- `:125-142` 的早退用例只断言 `messages.length === 0`，没有覆盖 `[compactionSummary, u-1]` 前缀，也未断言 `pendingContextRebuild`。
- 没有 durable 分叉失败用例（应断言返回 `""` 而非伪造 id，并置 `pendingContextRebuild`）。
- 没有 agy “回滚成功但 session/load 失败”的 native/local 一致性用例；`agy-acp-revert-out-of-bounds.test.ts:165` 只断言返回失败。
- 没有 universal 分叉 `lastThinking` 继承用例。

未实测（受环境限制，属于推断）：
- **durable `fork(undefined)` 语义**：本机未安装 `pi-durable`（`node_modules/@earendil-works` 下无此包），无法读 SDK 类型；若必须传数字 entry id，则所有 durable 尾部分叉都会触发 P1-1。
- agy `RevertToCascadeStep` 的 `stepIndex` 是包含还是排除语义；agy 在新回合是否重写/截断 transcript 旧尾部；`session/load` 是否会改动 transcript 指纹。这三点决定 P2-3 的实际触发概率。
- codex-acp 的 ACP 实现是否真的支持 `session/fork`（只能运行时探测）。
- claude-code `supportsHistoryEdit:false` 是刻意保守还是过期声明。

## 7. 建议的修复顺序

1. **先实测 durable 分叉**（`fork(undefined)` 是否合法）；若非法，立即修 `atEntryId` + 失败返回 `""` + universal 校验 id（P1-1）。
2. **agy 回滚后置水位/指纹**，并区分“回滚成功但游标刷新失败”（P1-2、P2-3）。
3. **universal 编辑分支补 `await`/`queueWrite`，`edit_message` 补 `runWorkspaceCommand` + `.catch`**（P2-2、P2-4）。
4. **claude 文本兜底改最近匹配 + 备份**（P2-1）。
5. **若决定保留弹窗入口**：先修 universal 早退 `pendingContextRebuild`（P1-3）、pi 工作区并发保护（P1-4）、语义/文案/复选框（P2-5~P2-7）；否则直接删除孤儿弹窗与 `rollback_session`，减少死代码。
6. 能力声明单源化 + UI 按能力隐藏入口（P3-4）。
7. 补测试：durable 失败、agy reload 失败、universal 早退+压缩摘要、claude 重复文本、fork 继承 `lastThinking`。
