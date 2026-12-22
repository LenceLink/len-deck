# LenDeck 全局会话模型（Room / View 分离）架构评审与改造方案

- **日期**：2026-12-18
- **适用仓库**：`/projects/len-deck-dev`（开发 worktree） / `/projects/len-deck`（线上 main）
- **目标**：彻底消灭“普通会话 vs 共享会话”双轨架构带来的切换失灵、丢帧、无动画、代理漏转发与多端脱钩问题，建立统一的多客户端同屏与后台会话模型。

---

## 1. 背景与现状根因

当前架构以 `ClientSession` 为会话归属单位，跨客户端查看/操作通过代理层叠加实现，导致三类结构性问题反复复发：

1. **身份模型割裂**：普通会话用局部 ID（`c1`/`c2`），跨端会撞车，被迫附加 `sharedConversation.owner` 以及 `peer:` / `peerfile:` 临时标识（`server/daemon-shared-conversation.ts:118-162`）。前端在丢帧过滤（`web/src/chat/transition-drop.ts:17-58`）、切换动画与重置（`web/src/chat/reducer-session.ts:136-188`）、增量同步（`web/src/chat/ws-handlers-session.ts:110-125`）及左栏选中态（`web/src/components/left-panel/LeftPanelElsewhereRow.tsx:100-115`）均需手写双轨分支。
2. **代理转发靠手工维护名单**：`server/shared-conversation-dispatch.ts:11-101` 手工维护 60+ 项 `SHARED_OWNER_WRITE_OPS`、12 项 `SHARED_READONLY_ALLOWED_OPS` 及数百行 `switch` 路由，新增消息类型或后台客户端（如 `pi-delegate-*`）天然易漏。
3. **生命周期特判叠床架屋且无法持续同屏**：自动观战在流式结束后触发 `releaseAutoSharedViewer` 弹回本地打开（`server/daemon-shared-conversation.ts:185-204`），多轮对话无法持续同屏；为防点空闲 `pi-delegate-*` 被弹回又叠加了 `isDelegateOwner && observedStreaming` 特判（`server/daemon-shared-conversation.ts:212-227`）；且 `open_shared_conversation` 在 `server/multi-engine.ts:996-998` 写死仅支持 `pi` 引擎，`universal`（`agy-acp`）与 `dsh` 无法同等跨端同步。

---

## 2. 方案 3+（Room / View 分离）深度评审与 7 项改进

初步方案提出“全局会话 `ConversationRoom` + 客户端视图 `ClientView` 分离 + 借 `EngineService` 门面渐进收口”。对照仓库实际代码评审后，发现 **7 个关键盲区** 必须在设计阶段一并解决：

| # | 盲区 / 潜在隐患 | 改进设计（已纳入终版方案） |
| --- | --- | --- |
| **1** | **空白草稿 → 落盘会话的身份跳变**：若新建草稿用临时 ID、落盘后换成 `sessionFile` / `uconv-*` / `agy-<uuid>`，会导致首条消息落地瞬间界面闪烁、深链失效、子代理 `parentId` 断链（参考 `server/universal/universal-session-list.ts:112` 的历史兜底）。 | **`roomId` 出生即永久不可变**（如 `conv_<ulid>`）。`sessionFile` 与底层驱动 `driverSessionId` 仅作为 Room 的外部索引字段，通过全局二级索引表 `sessionFile -> roomId`、`driverSessionId -> roomId` 反查，同时确保同一磁盘转录文件全进程最多只有一个活跃 Room，彻底杜绝双写。 |
| **2** | **跨引擎切换 + 附着时序竞态**：从 `pi` 切到手机在 `agy-acp` 开的 Room 时，先切引擎再发快照，旧引擎在途帧易与新引擎首帧打架，导致 `transition-drop.ts` 误丢或卡死。 | **引入单调递增的视图附着序号 `viewSeq`**：客户端每次切换/附着递增 `viewSeq`（服务端在 `attach_ack` / `snapshot` / 增量消息中回传）。前端 `transition-drop.ts` 淘汰多字段模糊路径匹配，改为单条硬规则：`msg.viewSeq < currentViewSeq` 直接丢弃。 |
| **3** | **`cwd` 归属冲突**：电脑在 `/projects/A` 工作时点开手机在 `/projects/B` 的 Room，或只读观战时误改工作区/沙盒/worktree，会污染另一端。 | **严格区分 `room.cwd` 与 `clientView.workspaceCwd`**：附着 Room 时文件树/SCM 随 `room.cwd` 展示；`ro` 订阅禁止修改 `room.cwd`/沙盒/worktree；点“新建对话”使用 `clientView.workspaceCwd`，互不干扰。 |
| **4** | **多端并发写与请求回执串扰**：两端都是 `rw` 时，`prompt_rejected`、报错 `notice`、历史分页若广播会污染另一端；双端同时发消息可能造成 `optimisticQueue` 重复回显。 | **明确广播 vs 单播边界**：状态变更（`snapshot_delta`/`message_delta`/`tool_delta`/`tool_status`/`prompt_queued`/审批更新）**Room 全员广播**；请求回执与按需拉取（`earlier_messages`/`prompt_rejected`/`queue_remove_result`/操作失败 `notice`）**发起端单播**。乐观队列仅对账本端 `clientTurnId`。 |
| **5** | **终端归属与手机窄屏 `resize` 踩踏**：若手机以只读/观战进入电脑会话，手机端组件自动发 `terminal_resize` 会把电脑大屏 PTY 挤成 40 列；用户自建终端与 Agent 终端混用会导致误杀。 | **用户终端归 `ClientView`，Agent 会话终端归 `ConversationRoom`**：`ownerKind === "client"` 永不跨端共享；会话终端输出广播给订阅者，但 **`ro` 订阅端禁止 `terminal_input` / `terminal_kill` / `terminal_resize`**。 |
| **6** | **断线重连瞬间误回收 Room**：浏览器刷新或手机锁屏切后台 5 秒重连，若 `subscribers.size === 0` 立刻销毁 Room 会丢失内存态。 | **三条件 + 宽限期（Grace Period）回收**：只要存在任一活跃租约（流式运行 / 未结束子代理 / `delegate` / `scheduler` / Bot 租约 / 未决审批或提问）或 `subscribers.size > 0` 永不回收；均归零后进入空闲宽限期（默认 3 分钟，叠加 LRU 上限），到期统一走 `server/session-turns.ts` 退役。 |
| **7** | **重复维护消息权限表导致漂移**：若另建一张只读白名单，会与仓库已有的 `server/domains/command-routing.ts` 脱节。 | **直接复用并升级 `CLIENT_COMMAND_ROUTING`**：将现有的编译期完备表 `Record<ClientMessage["type"], CommandRoutingScope>` 扩展为 `{ scope: "host" \| "engine", roomAccess: "global" \| "attach" \| "read" \| "write" }`，由 TypeScript 编译期保证新增任何消息类型都无法漏配权限与归属。 |

---

## 3. 目标架构设计

### 3.1 核心实体与职责边界

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                             Web / Mobile / CLI                          │
│  ClientView A (电脑, rw, autoScroll=true)    ClientView B (手机, ro)     │
│  私有状态: 草稿 / 滚动位置 / 折叠态 / 用户终端 / workspaceCwd / viewSeq   │
└───────────────────┬─────────────────────────────────┬───────────────────┘
                    │ 唯一切换指令: attach_conversation │
                    ▼                                 ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                  ConversationRegistry (全局会话总线)                     │
│  - 唯一 ID 映射: roomId <-> (sessionFile, driverSessionId)               │
│  - 统一门禁: 基于 CLIENT_COMMAND_ROUTING.roomAccess 拦截 ro 端写操作     │
│  - 分发策略: 状态流全员广播 / 历史分页与错误回执发起端单播                │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │
          ┌─────────────────────────┼─────────────────────────┐
          ▼                         ▼                         ▼
┌───────────────────┐     ┌───────────────────┐     ┌───────────────────┐
│ ConversationRoom  │     │ ConversationRoom  │     │ ConversationRoom  │
│ engine: "pi"      │     │ engine: "agy-acp" │     │ engine: "pi"      │
│ origin: "user"    │     │ origin: "subagent"│     │ origin: "delegate"│
│ parentId: null    │     │ parentId: room_X  │     │ defaultMode: "ro" │
│ subscribers: {A,B}│     │ subscribers: {A}  │     │ lease: delegate   │
└───────────────────┘     └───────────────────┘     └───────────────────┘
```

### 3.2 关键数据结构

#### 1) 会话来源与元数据（写入 Room 及持久化索引）
```ts
export type ConversationOrigin = "user" | "subagent" | "delegate" | "scheduler" | "bot";

export interface ConversationRoomMeta {
	/** 永久稳定的全局会话 ID（新建即生成，历史加载按 sessionFile/sessionId 确定性映射） */
	roomId: string;
	engine: EngineId;
	origin: ConversationOrigin;
	/** 仅 origin === "subagent" 时存在，指向父 Room 的全局 roomId */
	parentId?: string;
	/** 创建方 clientId（仅审计与展示，不参与路由或所有权判定） */
	creatorClientId?: string;
	/** 默认附着权限：delegate / scheduler 默认 "ro"，user / subagent 默认 "rw" */
	defaultAttachMode: "rw" | "ro";
	cwd: string;
	sessionFile?: string;
	driverSessionId?: string;
}
```
- **空白新建草稿可见性**：刚创建且 `messages.length === 0 && !isStreaming` 的 Room 标记 `draftOnlyForClientId = creatorClientId`，仅对发起端左栏可见；首条消息发送后清除该标记，立即向所有在线客户端广播上线。
- **区分各类来源**：
  - 人工对话：`origin: "user"`
  - `pi` / `agy` `/subagent` 子代理：`origin: "subagent"` + `parentId: <parentRoomId>`
  - `pi-delegate` 委派会话：`origin: "delegate"`（不再依赖 `owner.startsWith("pi-delegate-")` 临时前缀，跑完断开后仍可识别）
  - 定时任务：`origin: "scheduler"`
  - 设备中心 Bot 私聊：`origin: "bot"`

#### 2) 客户端订阅与只读门禁
```ts
export type RoomAccessPolicy =
	| "global" // 与当前附着 Room 无关（设置、项目列表、插件市场、用户终端等）
	| "attach" // 切换/新建/附着类指令（更新 clientView.attachedRoomId 与 viewSeq）
	| "read"   // 读取当前 Room（get_state、earlier_messages、读文件、SCM 查询、按策略放行审批）
	| "write"; // 写入/控流当前 Room（prompt、abort、改模型、写文件、会话终端输入/resize 等）
```
- 在 `server/domains/command-routing.ts` 中升级 `CLIENT_COMMAND_ROUTING`，编译期强制每条 `ClientMessage` 声明 `roomAccess`。
- 在全局 WS 入口做**唯一一道门禁**：若 `roomAccess === "write"` 且当前订阅 `mode === "ro"`，直接单播拒绝回执（`notice` / `prompt_rejected`），不再经过任何共享代理分支。
- 支持前端显式发送 `set_room_mode({ roomId, mode: "rw" | "ro" })` 一键解锁/锁定（例如手机端默认防误触 `ro`，需要接力时点一下解锁成 `rw`；`delegate` 跑偏时点一下解锁停止）。

#### 3) 视图附着协议与防串帧（`viewSeq`）
- 新增/统一指令：`attach_conversation({ conversationId, sessionFile?, engine?, mode?: "rw" | "ro", viewSeq })`。
- `UiState`（`server/protocol/base.ts`）变化：
  - **移除**：`sharedConversation?: { owner, conversationId, readOnly }`（过渡期由兼容垫片按需保留只读映射，阶段 2 彻底删除）。
  - **新增**：`origin?: ConversationOrigin`、`readOnly?: boolean`、`viewSeq?: number`、`subscriberCount?: number`（可选，用于在顶栏提示“当前有 N 个设备同屏”）。
- 前端 `web/src/chat/transition-drop.ts` 收敛为：
  - 若服务端帧携带 `viewSeq` 且小于当前 `activeViewSeq` → 丢弃；
  - 彻底移除 `targetOwner`、`sharedOwnerOf`、`matchesConversationTransition` 中与 `sharedConversation` 相关的双轨分支。

#### 4) 多端滚动与历史分页（零特判原则）
- **实时流广播**：`message_delta` / `tool_delta` / `tool_status` / `snapshot_delta` 广播给 Room 所有订阅者；每个前端仅依据自身本地 `autoScroll` 状态决定是否滚到底部，手机翻上面、电脑看底部天然互不干扰。
- **历史分页单播**：`load_earlier_messages` 仅向发起请求的 `clientId` 单播 `earlier_messages`，不影响其他订阅端的内存与视口。
- **审批/提问多端同步**：Pending 审批/提问存入 Room 状态并广播给所有订阅端；任一有权限的客户端应答后，Room 立刻清除该 pending 项并广播 `snapshot_delta`，其余端弹窗即时收起，防止重复提交。

---

## 4. 分阶段改造流程（可独立合入、渐进降险）

遵循“**先统一契约与路由，再砍掉共享代理层与前端双轨，最后逐引擎收口私有状态**”原则，分为 **4 个独立可验收阶段**：

### 阶段 0：基础契约与编译期守卫（低风险、纯增量）
- **目标**：在不改变现有运行行为的前提下，补齐单源契约与不可变 ID 基础。
- **改动清单**：
  1. `server/domains/command-routing.ts`：为 `CLIENT_COMMAND_ROUTING` 增加 `roomAccess: "global" | "attach" | "read" | "write"` 字段，补全单测校验完备性。
  2. `server/protocol/base.ts` & `server/protocol/client-messages-core.ts`：新增 `ConversationOrigin`、`viewSeq`、`attach_conversation`、`set_room_mode` 协议定义（保留旧 `open_shared_conversation` / `take_over_conversation` 作为兼容别名）。
  3. 新增 `server/conversation-registry.ts` 骨架：实现 `roomId` 分配、`sessionFile / driverSessionId -> roomId` 二级索引、订阅者表（`mode: "rw" | "ro"`）、租约计数与宽限期回收调度（复用 `armDelay` / `session-turns.ts` 退役门禁）。
- **验收标准**：`npm run typecheck`、`npm run check:protocol`、新增 `tests/unit/conversation-registry.test.ts` 与 `command-routing` 完备性单测全绿；线上行为零变化。

### 阶段 1：接入 `pi` 引擎全局 Room + 前端彻底去共享双轨（收益释放 80%）
- **目标**：消灭前端 `sharedConversation` / `targetOwner` / `elsewhere` 双轨，打通 `pi` 引擎多端持续同屏、`pi-delegate` 显式 `origin` 区分与子代理全局父子树。
- **改动清单**：
  1. **后端（`pi` 接入 Registry）**：
     - `server/agent-service.ts` & `server/agent-service-daemon.ts`：新会话/加载历史会话/子代理/`pi-delegate`/`scheduler` 全部在 `ConversationRegistry` 注册全局 `roomId` 与 `origin`；消息增量通过 Room 广播，`earlier_messages` / `prompt_rejected` / 错误回执走单播。
     - `server/routes/ws-dispatch-routes.ts` & `server/boot/ws-hello-dispatch.ts`：接入 `attach_conversation` 与 `roomAccess` 唯一门禁；旧协议 `open_shared_conversation` / `take_over_conversation` 改为薄垫片直接映射到 `attach_conversation`。
     - `server/external-running-index.ts`：退化为从 `ConversationRegistry` 直接投影全量活跃 Room 列表，不再拼 `peer:` / `peerfile:`，不再受 `releaseAutoSharedViewer` 弹回。
  2. **前端（一次性清理双轨）**：
     - `web/src/chat/transition-drop.ts` & `web/src/chat/reducer-session.ts` & `web/src/chat/ws-handlers-session.ts`：改为基于 `viewSeq` + 全局 `conversationId` 判定，删除 `targetOwner` 与 `sharedConversation` 分支及动画延时特判。
     - `web/src/components/LeftPanel.tsx` & `LeftPanelElsewhereRow.tsx` & `LeftPanelRunningRow.tsx`：统一渲染全局会话行（按 `origin` 显示 `delegate`/`scheduler` 徽章，按 `parentId` 渲染子代理树），删除 `confirmTakeover` 二次确认与 `elsewhere` 特殊点击逻辑。
     - `web/src/App.tsx` & `web/src/use-chat.ts`：根据 `state.readOnly` 展示只读条与“解锁操作”按钮；更新 `mobile-runtime.ts` / `plugin-host.ts` / `question-queue.ts` / `ToolApprovalDialog.tsx` 改发 `attach_conversation`。
- **验收标准**：
  - 双浏览器窗口 + 手机端实测：手机开新对话（空白草稿不可见，发首句后电脑立即出现）→ 电脑点开无感同屏 → 手机翻上方历史 + 电脑贴底看流式输出互不干扰 → 多轮对话不脱钩。
  - `pi` 子代理与 `pi-delegate` 实测：父子树一致、`delegate` 默认只读可一键解锁、切换动画流畅、无首帧丢失。
  - 跑 `npm run typecheck` + `npm run check:protocol` + 相关 vitest 单测 + `browser-debug` 隔离端口 E2E 验证。

### 阶段 2：删除旧共享代理层 + 补齐防复发 CI 守卫
- **目标**：彻底移除历史技术债，锁死架构不退化。
- **改动清单**：
  1. 删除 `server/daemon-shared-conversation.ts` 与 `server/shared-conversation-dispatch.ts`（及其专属旧代理单测，迁移有效用例到 `conversation-registry` / `room-access` 单测）。
  2. `server/engine-facade.ts` & `server/engine-service.ts`：移除 `openSharedConversation` / `closeSharedConversation` / `sharedConversationTarget` / `dispatchSharedConversationMessage` 契约方法。
  3. 新增架构守卫单测 `tests/unit/global-conversation-single-source.test.ts`：
     - 断言前端 `web/src/` 不再出现 `sharedConversation`、`targetOwner`、`open_shared_conversation`、`peer:`；
     - 断言 `CLIENT_COMMAND_ROUTING` 对 `ClientMessage["type"]` 100% 覆盖且每项具备有效 `roomAccess`；
     - 断言 `ro` 订阅下所有 `roomAccess === "write"` 消息均被入口门禁拦截。
  4. 同步更新 `AGENTS.md` 与 `docs/architecture-core.md` / `docs/architecture-ui.md`。
- **验收标准**：`npm run typecheck`、`npm run lint`、`npm run test:changed` 及新增守卫单测全绿。

### 阶段 3：`universal`（`agy-acp`）与 `dsh` 引擎接入全局 Room
- **目标**：打通跨引擎多端同屏，让 `agy-acp` 主会话及其 `/subagent` 子代理、`dsh` 会话享受完全一致的多端同屏与只读观战能力。
- **改动清单**：
  1. `server/universal/universal-session.ts` & `server/universal/universal-service.ts` & `server/universal/universal-session-list.ts`：
     - 将 `UniversalConversation` 与 `subagentDrivers` 的持有权从单客户端实例提升到 `UniversalService` 全局 Room 表并注册进 `ConversationRegistry`；
     - 保留 `agy-<uuid>` 与 `driverSessionId` 的二级索引映射；
     - `server/universal/agy-bg-tasks.ts` 的后台任务更新直接挂在全局父 Room 上广播给所有附着端。
  2. `server/dsh/dsh-agent-service.ts`：同样将活跃会话注册至 `ConversationRegistry`，实现多端订阅。
  3. `server/multi-engine.ts`：移除 `open_shared_conversation` 写死 `pi` 的特判，统一按 `ConversationRegistry.getEngine(roomId)` 路由引擎并附着 Room。
- **验收标准**：手机开 `agy-acp` 对话及 `/subagent` 子代理，电脑实时同屏观看与接力操作；跨 `pi` ↔ `agy-acp` 快速连点切换零串帧、动画正常。

---

## 5. 风险控制与回滚策略

1. **上游同步策略**：本改造会在会话核心层与上游 `xing-shuyin/pi-web-ui` 分叉。建议在 `len-deck` 内把 `ConversationRegistry` 保持为独立内聚模块，减少对上游业务文件（如工具实现、UI 渲染组件）的侵入，降低后续 cherry-pick 上游非会话类改动的冲突面。
2. **老客户端兼容期**：阶段 1~2 在服务端 WS 入口保留 `open_shared_conversation` / `take_over_conversation` 到 `attach_conversation` 的 20 行薄垫片，待手机 APK / 桌面壳全部更新后再择机下线。
3. **分阶段提交与隔离验证**：
   - 每个阶段单独在 `/projects/len-deck-dev`（`dev` 分支）验证通过后再合入 `main` 构建发布；
   - 严禁跳步混改：阶段 1 未经多端实测稳定前，不推进阶段 2 删旧代码、不推进阶段 3 动 `universal`/`dsh`。
4. **回滚边界**：阶段 0 为纯增量零风险；阶段 1 若发现严重回归，可直接回退阶段 1 提交恢复旧双轨，不涉及磁盘会话转录文件格式变更（`origin` 等新元数据向后兼容，缺失时默认 `"user"`）。
