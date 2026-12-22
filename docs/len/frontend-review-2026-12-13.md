# LenDeck 前端源码审查报告

审查时间：2026-12-13 · 范围：`web/src` 全部前端源码（532 个 `.ts/.tsx`，约 13.2 万行；另有约 4.5 万行 CSS）
审查方式：22 个逐文件代码批次 + 5 个 CSS 批次并行通读；关键结论均回到源码逐行复核；另跑了 `tsc`、`oxlint`、`i18n:check` 做客观基线。

## 0. 基线结果

| 检查 | 结果 |
| --- | --- |
| `npx tsc -p web/tsconfig.json --noEmit` | 0 错误 |
| `npx oxlint web/src` | 0 错误，17 条 warning（多为未使用变量/冗余 spread，例如 `Message.tsx:54` 未使用的 `formatTime`、`CostUsage.tsx:32` 未使用的 `zh`） |
| `npm run i18n:check` | **失败**：12 个语言包全部缺少 `showSubagentsDesc`，CI 门禁会红 |

> [!IMPORTANT]
> 审查期间工作区被另一个外部进程提交了两次（HEAD 从 `010feb58` 变为 `4761a372`，包含 `App.tsx` 后台任务列表高度与 `topbar-fit` 的改动）。本次审查全程只读，没有修改或提交任何文件；下文行号以当前 HEAD 为准。

## 1. 必修（P0，安全 / 崩溃 / 破坏性误操作）

### 1.1 HTML 预览把主口令拼进 iframe URL，可被预览文件外泄

- 位置：`web/src/components/FilePreview.tsx:392`、`web/src/components/FilePreview.tsx:657`、`web/src/workspace-file-url.ts:75`（聊天里的 HTML 链接同样拼 token）、`web/src/auth-token.ts:64-74`、`server/routes/file-preview-routes.ts:30`
- 事实：预览 URL 由 `withToken(appUrl(...))` 生成，`withToken` 会把 localStorage 里的 `PI_WEB_TOKEN` 追加为 `?token=`；iframe 使用 `sandbox="allow-scripts"`，服务端对应 CSP 也是 `sandbox allow-scripts`（无 `connect-src`/`form-action` 限制）。
- 影响：工作区内任意带脚本的 HTML（AI 生成、下载、他人提交）在被预览时，脚本可读取自身 `location.search` 并把主口令发到任意外部地址，等于泄露完整 API/WS 凭据。`referrerPolicy="no-referrer"` 挡不住这一点。
- 建议：预览改用服务端签发的一次性/短期、仅限该路径的票据；或让 `/api/preview` 只接受 HttpOnly cookie，不接受 query token，并补 `connect-src`/`form-action` 限制。

### 1.2 `SplitDiffView` 在条件 return 之后调用 Hook，流式 diff 会崩溃

- 位置：`web/src/components/FileChangeCard.tsx:481`（空 hunks 提前 return）、`web/src/components/FileChangeCard.tsx:513`（`useMemo`）
- 事实：`parseFileMutationArgs` 在参数未解析完时返回 `hunks: []`（`web/src/file-diff.ts:721-729`）；流式结束后同一实例收到非空 hunks。用户在流式中切到 split 后，组件从 3 个 Hook 变 4 个，React 抛 “Rendered more hooks than during the previous render”。
- 建议：把 `parsedHunks` 的 `useMemo` 提到所有提前 return 之前，或把空态判断移到父组件。

### 1.3 确认对话框的全局 Enter 会绕过焦点，Cancel 被当成批准

- 位置：`web/src/components/Dialog.tsx:252-294`（Enter 分支在 282）、Cancel 按钮在 414
- 事实：监听挂在 `window`，只排除 `INPUT/TEXTAREA`，不排除 `BUTTON`。Cancel 按钮获得焦点时按 Enter，处理器先 `preventDefault()` 吃掉原生 click，再 `respond(true)`。
- 影响：用户想取消，实际批准了操作；`select` 分支同样用 hover/方向键维护的 `sel` 而不是焦点项。
- 建议：target 为 `BUTTON/A` 等可激活元素时直接 return；select 分支读 `document.activeElement` 对应索引。

### 1.4 回滚确认对话框的回车处理会直接执行回滚

- 位置：`web/src/components/RollbackDialog.tsx:24-36`，Cancel 按钮在 112-114
- 事实：`document` 级 keydown 只判断 target 是否在 dialog 内；焦点在 Cancel 或 `restoreWorkspace` 复选框上按 Enter，都会 `preventDefault()` 后调用 `confirmRollback(restoreWorkspace)`（默认 true，会恢复/覆盖工作区）。
- 建议：排除 button/input/textarea/select 目标，或只在提交按钮上绑定 Enter；破坏性操作不要用 document 级 Enter 直接确认。

### 1.5 分支名未加引号拼进 shell 命令，恶意仓库可命令注入

- 位置：`web/src/components/SCMPanel.tsx:512`、`:514`、`:538`
- 事实：`switchBranch` / `deleteBranch` 直接拼 `git checkout ${name}`、`git branch -D ${name}`；`name` 来自 `scm_data.branches`（`server/scm.ts:217` 只去掉 `refs/heads/` 前缀，原样下发）。`runGitCommand` 最终把命令写入交互式 PTY（`server/terminals.ts:1385`）。`git check-ref-format` 允许 `$()`、`;`、反引号等字符；同文件其它路径都用了 `quotePath`，唯独这里没有。
- 影响：克隆/打开一个带构造分支名的仓库后，点击分支菜单即可执行任意 shell 命令。
- 建议：`name`/`localName` 统一走 `quotePath()` 或与 `isValidBranchName` 同级的严格 ref 校验。

### 1.6 审批规则空 value 会匹配所有命令，allow 时等于全放行

- 位置：`web/src/components/settings/ApprovalRulesTab.tsx:207-219`、`server/approval-rules.ts:224-243`、`:372-379`
- 事实：保存前只校验 label 非空与 regex 语法；`new RegExp("")` 合法。`contains` 用 `indexOf("")` 恒为 0，`prefix` 用 `startsWith("")` 恒为 true。服务端 `normalizeApprovalRule` 也接受空 value，并把空 tools 兜成 `["*"]`。
- 影响：用户新建规则只填名称、match 选 contains/prefix、action 选 allow、value 留空，会生成对所有工具、任意单条命令自动放行的规则。
- 建议：`match !== "outside_workspace"` 时强制 `value.trim()` 非空；服务端同步拒绝空 value + contains/prefix；空 tools 改为显式提示而不是静默 `["*"]`。

### 1.7 Turn Review 抽屉写死 z-index 1200，压住确认弹窗导致撤回不可用

- 位置：`web/src/styles/turn-review.css:172`、`web/src/styles.css:19136-19139`、`web/src/components/TurnReviewDrawer.tsx:205/235`
- 事实：抽屉遮罩 `z-index:1200`；`appConfirm` 走的 `.modal-backdrop` 是 `z-index:300`。确认框被抽屉遮罩盖住，点击落在抽屉遮罩上会关闭抽屉，`appConfirm` 的 Promise 永不 resolve。
- 影响：点“撤回”后抽屉莫名关闭、什么也没发生；同时违反项目“叠栈浮层禁写死 z-index”的红线。
- 建议：删除写死的 1200，改用 `useOverlayZIndex(open)` 注入；`ToolDiffDrawer` 同样处理。

### 1.8 画布节点抽屉“最大化”样式挂在不存在的父类上

- 位置：`web/src/styles/canvas.css:638`
- 事实：选择器是 `.canvas-drawer-backdrop .canvas-drawer-panel.is-maximized`，但全仓 DOM 没有 `canvas-drawer-backdrop`；真实结构是 `CanvasNodeDrawer.tsx:302` 的 `.canvas-drawer-overlay.is-maximized` 与 `:316` 的 `.canvas-drawer-panel.is-maximized`。
- 影响：点“最大化”/双击标题栏后，只有 `padding:0` 生效，面板仍保持 `1240px × 88vh`，看起来“按钮没反应”。
- 建议：改为 `.canvas-drawer-overlay.is-maximized > .canvas-drawer-panel`。

### 1.9 浅色主题下插件页激活 Tab 白字白底

- 位置：`web/src/styles.css:21787`
- 事实：`.smart-tab-pill.active` 背景 `var(--bg-elev)`、文字硬编码 `#fff`；`themes/white.css:6` 的 `--bg-elev` 是 `#ffffff`，`themes/paper.css:6` 是 `#fffdf6`。
- 影响：白色/纸色主题下“已安装 / 市场 / 官方 / 社区”激活标签文字完全不可见。
- 建议：文字改 `var(--text)`，或背景/前景改用 `--accent` / `--accent-contrast`。

### 1.10 私聊→群投递提示条在深色主题下几乎不可见

- 位置：`web/src/components/group-share.css:12`
- 事实：`color: var(--accent-contrast)` 配 `background: var(--accent-soft)`。多个深色主题的 `--accent-contrast` 是深色（nord `#2e3440`、catppuccin `#24273a`、tokyo-night `#1a1b26`），`--accent-soft` 只是 14% tint，实际对比度约 1.3–1.6:1。
- 影响：`GroupConversation.tsx:596` 的投递状态文本在这些主题下看不见。
- 建议：软底提示条改用 `var(--text)`；需要强调时用 `var(--accent)` 并保证 ≥4.5:1。

### 1.11 Webhook 弹窗输入框在浅色主题下深底深字

- 位置：`web/src/styles/group.css:1330`、`:1500`
- 事实：`background: var(--bg-input, #18191f)`，但 `--bg-input` 在 Web 主题中从未声明；fallback 恒为近黑 `#18191f`，文字是 `var(--text)`（浅色主题下为深色）。
- 影响：Webhook 新建/编辑弹窗的名称、URL、事件 chip 在浅色主题下不可读。
- 建议：改为 `var(--bg-input, var(--bg))` 或直接用 `var(--bg)`。

## 2. 应修（P1，功能 / 数据 / 安全 / 明显性能）

### 2.1 `i18n:check` 失败，CI 门禁红

- 位置：`web/src/i18n/messages/core/en.json:392`、`zh.json:392`；12 个语言包缺 `showSubagentsDesc`；门禁在 `.github/workflows/ci.yml:49` 与 `scripts/ci-local.mjs:60`。
- 影响：当前 HEAD 无法通过 CI；非 en/zh 语言下该设置项回落到英文。
- 建议：`npm run i18n:sync` 后提交语言包，或在功能提交时同步补齐。

### 2.2 未定义 CSS 变量成片出现

- `--text-muted`：41 处 CSS（`styles.css` 22、`turn-review.css` 11、`group.css` 2、`device-center.css` 2、`native-cli.css` 1、`canvas.css` 1、`msg-select.css` 1、`message-time.css` 1）外加 `CanvasNodeDrawer.tsx:1015` 1 处内联样式；Web 主题与 `web/index.html` 都没有声明它。无效值会让 `color` 回退为继承色（正文色），弱化层级消失。
- `--border-subtle`：`styles.css:16281`、`:16449` 无 fallback；`--muted`：`styles.css:19812` 无 fallback。
- 建议：在 `:root` 补别名 `--text-muted: var(--text-dim); --border-subtle: var(--border); --muted: var(--text-dim);`，或逐处改回已存在的令牌。

### 2.3 `openFolder` 之后 `isFilePreviewOpen()` 永久为真

- 位置：`web/src/hooks/useAppHostBridges.ts:339-346`、`web/src/file-preview-bridge.ts:35-37`、`PresentedFiles.tsx:56`、`ToolDiffDrawer.tsx:142`
- 事实：`openFolder` 把 `previewFiles` 设为 `[]` 而不是 `null`；`previewOpenRef` 按 `previewFiles !== null` 计算，因此永久为 true，但界面并没有预览（`previewFile` 为 null）。
- 影响：之后点击文件卡片不会自动打开预览；TurnReview/ToolDiff 的 Escape 也会被这个假“打开中”状态挡住。
- 建议：`openFolder` 改为 `setPreviewFiles(null)`，或在 ref 计算里把空数组视为关闭。

### 2.4 多图消息的每个附件 chip 都预览第一张图

- 位置：`web/src/components/Message.tsx:1373-1375`
- 事实：`questionAttachments.find((qa) => qa.name === att.name || qa.imageData || qa.imageUrl)`，`|| qa.imageData` 让第一个带图数据的附件匹配所有 chip。
- 影响：多图消息里点第 2、3 张缩略图都打开第一张。
- 建议：先按 `name` 精确匹配，找不到再按索引/URL 匹配；不要用 truthy 字段做通配。

### 2.5 设置弹窗 Escape 会丢草稿、并吞掉搜索框的清空

- 位置：`web/src/components/SettingsModal.tsx:1065-1112`、`:1125`；`SettingsShared.tsx:65-68`
- 事实：`flushAllDrafts` 只处理 `promptTemplate` / `promptOverrides` / `customSystemPrompt`；`scmMsgDraft`、`planModeDraft` 只在输入框 `onBlur` 提交。Escape 走 document 捕获监听直接关窗，输入框不 blur 就被卸载。
- 影响：SCM 提交信息/计划模式提示词输入后按 Escape 会丢失；搜索框有内容时按 Escape 也会直接关整个设置，`handleSearchKeyDown` 的清空分支永远收不到事件。
- 建议：把两类草稿纳入 `flushAllDrafts`；Escape 先让搜索框/当前编辑控件处理，再决定是否关窗。

### 2.6 diff 解析会误删真实内容行

- 位置：`web/src/file-diff.ts:271`、`:300`、`web/src/components/turn-review-diff.ts:95`
- 事实：统一 diff 解析无条件跳过 `---` / `+++` 行；hunk 内以 `--- ` / `+++ ` 开头的内容行会被当成文件头丢弃；SDK 显示式 diff 正则还会误吞标准 unified diff 的行首数字。
- 影响：包含 `---`/`+++` 内容的 diff 少行、后续行号错位，审查/回滚判断跟着错。
- 建议：只在 hunk 之外识别文件头；hunk 内按行首 `+`/`-`/空格 的严格格式解析。

### 2.7 插件渲染器缓存只按语言清理，禁用插件后仍用旧缓存

- 位置：`web/src/plugin-fence.ts:69-76`
- 事实：`syncFenceRenderers` 只删除 `next` 中不存在的语言缓存，不按 `pluginId` 清理；同一语言换了插件、或插件被禁用后，`cache` 仍保留旧 `{pluginId, renderer}`，并继续向旧插件发 `plugin_message`。
- 影响：插件被禁用/替换后仍会渲染旧组件并收到数据，属于权限边界与状态不一致。
- 建议：缓存键改为 `pluginId + lang`，同步时按当前插件集合整体失效。

### 2.8 SSH 请求没有超时/断线清理

- 位置：`web/src/remote-ssh-client.ts:78`
- 事实：请求 Promise 只依赖 socket 消息结算；socket 断开后没有 reject/cleanup，监听器也不移除。
- 影响：断线后调用方永久 pending，监听器泄漏；连续操作会累积。
- 建议：绑定 socket `close/error`，超时 reject，并在 finally 移除监听。

### 2.9 `settings-sync` 连续 patch 沿用旧基线，后一次修改可能被误判为已保存

- 位置：`web/src/settings-sync.ts:228-238`
- 事实：同一字段第二次 patch 时 `prev` 仍取第一次的发送前基线；第一次回执到达后，`isPatchConfirmed` 用“值相对旧基线变了”判定，会把第二次尚未回执的值当成已生效。
- 影响：快速连续修改同一设置时 UI 显示“已保存”，实际服务端可能只落第一次。
- 建议：每次 patch 更新基线为当前服务端值，或按发送序号做严格回执匹配。

### 2.10 回滚确认忽略 `appSend` 失败

- 位置：`web/src/rollback-state.ts:47`
- 事实：`confirmRollback` 直接 `appSend(...)`，不检查 false 回执；断线时对话框关闭但回滚没有发出。
- 影响：破坏性操作静默丢失，用户以为已回滚。
- 建议：检查 `appSend` 返回值，失败时保留对话框并提示。

### 2.11 `useChat` 的 `useReducer` 初始状态每次渲染都重新求值

- 位置：`web/src/use-chat.ts:59-162`
- 事实：`useReducer(reducer, { ... sessions: readCachedSessions(), projects: readCachedProjects(), ... })` 的对象字面量在每次渲染都会执行；`readCachedSessions/readCachedProjects` 会读 localStorage 并 `JSON.parse`。流式期间每次 delta 都触发渲染。
- 影响：持续的主线程 JSON 解析与内存分配，长会话/大缓存下明显卡顿。
- 建议：用 `useState` 惰性初始化或 `useMemo(() => initialState, [])` 只构造一次。

### 2.12 HTML 预览 URL 未规范化 `..`

- 位置：`web/src/workspace-file-url.ts:64-75`、`normalizeTargetFilePath` 在 39-57
- 事实：路径只做分隔符/前缀处理，不折叠 `..`；拼成 `/api/preview/../...` 后浏览器按 RFC 3986 折叠，可能逃出 `/api/preview/` 前缀。
- 影响：预览可能命中其它同源 API；至少会造成预览 404/行为不一致。
- 建议：对路径做 `path.posix.normalize` 并拒绝逃出工作区的 `..`。

### 2.13 自定义提示词模板含非 token 文本时会被整段覆盖

- 位置：`web/src/components/settings/PromptAssemblySection.tsx:176-204`
- 事实：`templateCustom` 存在时，切换/排序来源直接用 `toks.map(...).join()` 重建整段模板，丢掉用户写的非 token 文本。
- 影响：静默数据丢失。
- 建议：只替换 token 段落，保留自定义文本；或先提示确认。

### 2.14 附件删除只按 path 匹配，会误删同路径其它模式

- 位置：`web/src/hooks/useAppAttachments.ts:321-338`
- 事实：有 `key` 时按 key，没有 key 时只比 `a.path === pathOrKey`；同一路径的 `reference`/`lines`/`quote` 等多个附件会一起被删。
- 影响：删一个附件连带删掉其它引用。
- 建议：与添加时的去重口径统一（path + mode + lines），或始终生成 key。

### 2.15 自定义思考预设读取不校验数组，弹窗会崩

- 位置：`web/src/components/model-config-helpers.ts:15-23`
- 事实：`JSON.parse(raw)` 直接返回，未校验 `Array.isArray`；localStorage 被写成 `{}` / 字符串后，调用方 `.map/.filter` 崩溃。
- 影响：模型配置弹窗白屏。
- 建议：解析后 `Array.isArray` 校验并过滤非法项。

### 2.16 文件传输终态后仍按 1.5s 无限轮询

- 位置：`web/src/components/DeviceFileTransfer.tsx:132-156`
- 事实：`finally` 里用当前渲染闭包的 `transfers` 判断 `hasActive`；effect 依赖只有 `transfers.length`，状态从 active 变 done 但长度不变时 effect 不重启，闭包一直认为有活跃任务。
- 影响：页面停留期间每 1.5s 发一次请求，永不停止。
- 建议：用 `useRef` 保存最新 transfers，或把 active 状态作为 effect 依赖。

### 2.17 Relay “重置”按钮用旧闭包值重新保存

- 位置：`web/src/components/GroupWebhooks.tsx:282-285`、`handleSaveHubRelay` 在 107-116
- 事实：`setRelayConfigInput("")` 后立即调用 `handleSaveHubRelay()`；handler 读的是本次渲染的 `relayConfigInput`，仍是旧值。
- 影响：点“重置”后自定义 Hub 地址清不掉。
- 建议：让 handler 接受显式值，或先 `await` 状态更新后再保存。

### 2.18 切换 Bot 不重置预设文本框

- 位置：`web/src/components/GroupBotPresets.tsx:33`、`:60`、`:90`
- 事实：`preset` state 只在保存/手动输入时变化，`selected` 变化时 effect 只重载 bot，不清空 `preset`。
- 影响：把上一个 Bot 的预设写进当前 Bot。
- 建议：`selected` 变化时 `setPreset("")`，或按 bot 保存草稿。

### 2.19 底部标签 1↔2 时终端子树换位重建

- 位置：`web/src/components/BottomDock.tsx:177-187`
- 事实：`multi` 为 false 时直接渲染 `active.element`，为 true 时渲染 `.bd-panes` 包裹的同一 element；切换标签数量会让 TerminalPanel 从原位卸载/重挂。
- 影响：xterm/PTY 视图重置，scrollback 和绑定丢失。
- 建议：始终使用同一层 `.bd-panes` 容器，只切换 hidden 类。

### 2.20 硬编码中英文，非对应语言界面直接露原文

- 中文硬编码：`BarItem.tsx:650/655/667/677/690/696/701`（生成速率面板 7 处）、`BgTasksModal.tsx:336/358`（会话/日志）、`MessageListStatusCards.tsx:713/728`（最新一次调用/本轮累计）、`UniversalPathPicker.tsx:142/159`（工作区根目录/推荐子目录）、`PromptTemplates.tsx:820`（插入变量）、`SettingsModal.tsx:1588`（暂无指令内容）、`App.tsx:1618/1754/1789`（详情/前往/只读提示）。
- 英文硬编码：`useAppViewLayout.ts:256`（只读提示）。
- 影响：英文界面出现中文、中文界面出现英文，语言包切换不完整。
- 建议：全部改为 `t("...")` 并补语言包；已有 i18n 守卫可加规则拦截 JSX 文本。

### 2.21 拖拽/缩放监听缺少 `pointercancel` 与卸载清理

- 位置：`web/src/App.tsx:184-208`（ResizeHandle）、`web/src/components/LeftPanel.tsx:1204-1222`（分隔条）
- 事实：只监听 `pointermove/pointerup`，没有 `pointercancel`，也没有在组件卸载时移除；`body.panel-resizing` / `lp-resizing` 可能永久残留。
- 影响：触摸中断或拖拽中切换会话后，鼠标样式卡住、监听器泄漏。
- 建议：统一封装 pointer drag hook，`pointercancel` 与 cleanup 都走同一个收尾函数。

### 2.22 终端长按定时器未在卸载清理

- 位置：`web/src/components/TermXterm.tsx:246`、cleanup 在 364-378
- 事实：`longPressTimer` 只在 `onTouchCancel` 清除；卸载 cleanup 没有 `clearTimeout`。
- 影响：480ms 内卸载终端，回调仍会读取已 dispose 的 Terminal / 打开已删除终端的菜单。
- 建议：cleanup 里清除 longPressTimer。

### 2.23 终端右键菜单键盘不可达

- 位置：`web/src/components/TerminalContextMenu.tsx:90`
- 事实：`tabIndex={-1}`，打开后没有 `focus()`；`onKeyDown` 只有菜单自身获焦才触发，焦点仍在 xterm。
- 影响：方向键/Enter 导航是死代码，键盘用户只能用鼠标。
- 建议：挂载后 `ref.current.focus()`，关闭时把焦点还给 xterm。

### 2.24 目录浏览路径输入框无条件劫持 Tab

- 位置：`web/src/components/DirectoryBrowser.tsx:303-309`
- 事实：只要有目录补全就 `preventDefault()` 并循环补全，Tab/Shift+Tab 都无法离开输入框。
- 影响：键盘用户无法到达工具栏和目录列表。
- 建议：Tab 只在补全菜单显式打开时拦截，或提供“按 Esc 退出补全”的提示。

### 2.25 移动端终端抽屉默认高度失效

- 位置：`web/src/drawer.css:14`、`:1195`
- 事实：`.term-drawer { --td-h: 318px }` 无条件写入变量，手机端 `height: var(--td-h, 64dvh)` 的 64dvh 回退永远不生效。
- 影响：移动端抽屉固定 318px，无法按 64dvh 展示。
- 建议：默认值只作为 `height` 的 fallback，不要先给 `--td-h` 赋值；或用媒体查询覆盖。

### 2.26 SCM 单文件操作仅靠 `:hover` 显示

- 位置：`web/src/styles/scm.css:307-315`
- 事实：`.scm-file-actions { display:none }`，唯一显示条件是 `.scm-file:hover`；没有 `:focus-within`，也没有 `@media (hover:none)` 兜底。
- 影响：键盘用户无法聚焦/看到 stage/unstage/discard；触屏设备没有 hover，同样不可用。
- 建议：补 `:focus-within` 与 `@media (hover:none)` 常显规则。

## 3. 附录 A：全部高/中危问题清单（93 条）

> 下表来自 22 个逐文件审查批次的产出，按严重度与文件排序；“confidence” 为代理自评（certain/likely）。P0 的 11 条与 P1 的 26 条已在正文人工复核；表中其余条目为代码审查候选，未逐条做运行时复现。

| 级别 | 置信 | 位置 | 问题 |
| --- | --- | --- | --- |
| 高 | certain | `web/src/components/Dialog.tsx:282` | 确认对话框全局 Enter 无视焦点，Cancel 按钮聚焦时仍回传 true |
| 高 | certain | `web/src/components/FileChangeCard.tsx:513` | SplitDiffView 在提前 return 之后调用 useMemo，hunks 由空变非空时 hooks 数量变化导致崩溃 |
| 高 | likely | `web/src/components/FilePreview.tsx:392` | HTML 预览把主口令拼进 iframe URL 且沙箱允许脚本，预览文件可外泄 PI_WEB_TOKEN |
| 高 | certain | `web/src/components/RollbackDialog.tsx:27` | 回车键处理劫持取消按钮，按 Enter 会直接执行回滚 |
| 高 | certain | `web/src/components/SCMPanel.tsx:512` | 分支名未加引号拼进 shell 命令，恶意仓库可实现命令注入 |
| 高 | certain | `web/src/components/group-share.css:12` | 私聊→群投递提示条用 accent-contrast 配 accent-soft，深色主题下文字几乎不可见 |
| 高 | certain | `web/src/components/settings/ApprovalRulesTab.tsx:211` | 审批规则只校验 label/正则语法，空 value 落库后会对任意命令生效（allow 时等于全放行） |
| 高 | certain | `web/src/styles.css:21787` | 浅色主题下插件页激活 Tab 白字白底不可读 |
| 高 | certain | `web/src/styles/canvas.css:638` | 画布节点抽屉“最大化”样式挂在并不存在的父类上，最大化状态失效 |
| 高 | certain | `web/src/styles/group.css:1330` | Webhook 弹窗输入框使用未声明的 --bg-input，浅色主题下深底深字不可读 |
| 高 | certain | `web/src/styles/turn-review.css:172` | Turn Review 抽屉写死 z-index:1200，压住应用确认弹窗（z-index:300）导致撤回确认不可见且不可点 |
| 中 | certain | `web/src/App.tsx:195` | ResizeHandle 只监听 pointerup，pointercancel/卸载后监听器与 body.panel-resizing 残留 |
| 中 | certain | `web/src/App.tsx:1789` | 只读观战提示、后台任务「详情」「前往」为硬编码中文，英文界面漏译 |
| 中 | certain | `web/src/chat/ws-handlers-session.ts:25` | 首次握手 autoReload 回退为 true，忽略安装默认的关闭设置 |
| 中 | likely | `web/src/compacted-history-state.ts:44` | 压缩历史请求失败/响应丢失后永久停在 loading，error 状态也无法重试 |
| 中 | likely | `web/src/components/BarItem.tsx:155` | 每个 BarItem 每次渲染都全量估算流式 token，开销随输出长度放大 |
| 中 | likely | `web/src/components/BottomDock.tsx:177` | 标签数 1↔2 时终端子树换位重建，xterm/PTY 视图被重置 |
| 中 | certain | `web/src/components/CollapsedMessage.tsx:68` | 折叠消息的键盘处理劫持了导出勾选框（Space 无法勾选并误触展开） |
| 中 | certain | `web/src/components/ContextMenu.tsx:96` | 右键菜单打开时抢走焦点、关闭后不归还，键盘焦点丢失 |
| 中 | likely | `web/src/components/DesktopSplitResizer.tsx:123` | pointercancel 被当作正常拖动结束提交，可能误切到 browser 模式 |
| 中 | certain | `web/src/components/DeviceCenterSetup.tsx:173` | Hub 更新成功后的刷新被 locked 守卫吞掉，安装状态永远不刷新 |
| 中 | certain | `web/src/components/DeviceFileTransfer.tsx:143` | 轮询闭包读过期 transfers，终态后仍按 1.5s 无限轮询 |
| 中 | certain | `web/src/components/DeviceGroupEditDialog.tsx:49` | Escape 绕过 busy 守卫关闭弹窗，保存失败回执被丢弃 |
| 中 | certain | `web/src/components/DeviceGroupEditDialog.tsx:153` | 跨作用域迁移先建新群再删旧群，删除失败无回滚会残留重复群组 |
| 中 | certain | `web/src/components/DirectoryBrowser.tsx:303` | 路径输入框无条件劫持 Tab，键盘焦点无法离开输入框 |
| 中 | likely | `web/src/components/DirectoryBrowser.tsx:420` | loadRemoteDir 无请求序号，旧目录的慢响应会覆盖新目录 |
| 中 | certain | `web/src/components/DirectoryBrowser.tsx:795` | SSH 已保存配置卡片用 div+onClick，键盘无法激活 |
| 中 | likely | `web/src/components/GlobalSearchModal.tsx:387` | 键盘导航下标与渲染顺序不一致：file/dir 结果交错时高亮项与回车打开项错位 |
| 中 | certain | `web/src/components/GoalBar.tsx:175` | 在 setState updater 内发送协议消息，StrictMode 下 set_goal_prefs 重复下发 |
| 中 | certain | `web/src/components/GroupBotPresets.tsx:33` | 切换 Bot 不重置预设文本框，可把上一个 Bot 的预设写入当前 Bot |
| 中 | certain | `web/src/components/GroupConversation.tsx:606` | 隐藏工具架 display:none 仍挂载实时面板：常驻 canvas WS 与 transfers 轮询，抽屉打开后重复 |
| 中 | likely | `web/src/components/GroupNativeInteractions.tsx:81` | 全局单例 mutation 会中断其它卡片的回答请求，并把 AbortError 当错误展示 |
| 中 | certain | `web/src/components/GroupWebhooks.tsx:283` | “重置”Relay 地址按钮用旧闭包值重新保存，永远清不掉自定义 Hub |
| 中 | likely | `web/src/components/GroupWebhooks.tsx:333` | 直连模式 webhook URL 用 window.location.origin 拼接，丢失应用挂载前缀 |
| 中 | likely | `web/src/components/LeftPanel.tsx:1215` | 分隔条拖拽的 window 监听缺少 pointercancel/卸载清理，可卡在 lp-resizing |
| 中 | certain | `web/src/components/Message.tsx:1373` | 多图消息的每个附件 chip 都解析到第一张图 |
| 中 | certain | `web/src/components/MessageListStatusCards.tsx:713` | 工作聚类/缓存面板存在硬编码中英文，未走 i18n |
| 中 | certain | `web/src/components/ModelCandidatePickerModal.tsx:121` | 候选模型复选框是死控件：onChange 空实现且 onClick 阻止冒泡 |
| 中 | likely | `web/src/components/ModelConfigModal.tsx:319` | enrich/fetch 模型请求未绑定服务商，切换服务商后结果写入另一家的草稿 |
| 中 | certain | `web/src/components/ModelConfigModal.tsx:526` | 保存服务商后立即清空 API Key 输入并标记已保存，未等服务端确认 |
| 中 | certain | `web/src/components/ModelConfigSidebar.tsx:51` | 服务商列表项是不可聚焦的 div，键盘无法选择服务商 |
| 中 | certain | `web/src/components/ModelThinking.tsx:126` | 自定义思考预算只映射到最近命名等级，却按用户输入值展示“自定义 N tokens” |
| 中 | certain | `web/src/components/PlanBoard.tsx:120` | 清空步骤描述被静默忽略：patch.description=undefined 过 JSON 时被丢弃，服务端回退旧值 |
| 中 | certain | `web/src/components/PresetShareModal.tsx:248` | 忽略 appSend 的 false 回执：断线时 importing/exporting/sharing/browsing 永久为 true，整块面板卡死且无报错 |
| 中 | certain | `web/src/components/PromptTemplates.tsx:497` | 模板卡片「编辑」是 button 内嵌 span[role=button]，不可聚焦：键盘用户无法编辑/删除模板 |
| 中 | likely | `web/src/components/QuickAskPopover.tsx:200` | 关闭“当前对话”开关不取消在途快照请求，晚到结果会把上下文重新塞回并随下一条消息发送 |
| 中 | likely | `web/src/components/RightPanel.tsx:138` | 搜索结果只按 reqId 匹配，输入新关键字后会短暂渲染上一个关键字的命中 |
| 中 | certain | `web/src/components/RightPanel.tsx:883` | 文件面板折叠/抽屉关闭后仍每 10 秒轮询 list_files |
| 中 | certain | `web/src/components/SCMPanel.tsx:373` | diff/commit 的 loading 只在收到回包时清除，断线或切 cwd 后会永久转圈 |
| 中 | certain | `web/src/components/SchedulerPanel.tsx:759` | “补跑”开关是纯 div + onClick，键盘不可达 |
| 中 | likely | `web/src/components/SettingsModal.tsx:1110` | 关闭设置弹窗（Escape）丢失 SCM 提交信息 / 计划模式提示词草稿 |
| 中 | certain | `web/src/components/SettingsModal.tsx:1125` | 搜索框按 Escape 关闭整个设置弹窗，清空搜索的分支永远不执行 |
| 中 | certain | `web/src/components/SubagentInspectorView.tsx:596` | 子代理详情的折叠区头是 clickable div，键盘无法展开 |
| 中 | certain | `web/src/components/TermXterm.tsx:246` | 长按定时器未在卸载清理，可能在已 dispose 的 Terminal 上取值 |
| 中 | certain | `web/src/components/TerminalContextMenu.tsx:90` | 终端右键菜单从不获取焦点，方向键/Enter 键盘导航不可用 |
| 中 | certain | `web/src/components/TurnReviewDrawer.tsx:178` | 审查抽屉在 diff 列表长度变化时重置全部展开态，流式更新会折叠用户刚打开的文件 |
| 中 | certain | `web/src/components/TurnReviewDrawer.tsx:409` | 尾部未改动行的行号推导在末行为新增/删除时取错起点，展开后会重复或错标行号 |
| 中 | certain | `web/src/components/UniversalPathPicker.tsx:142` | 路径下拉菜单的分组标题硬编码中文，非中文界面出现中文 |
| 中 | certain | `web/src/components/canvas/CanvasNodeDrawer.tsx:134` | 抽屉最大化和画布都监听 window keydown Esc，最大化时按 Esc 会直接关闭抽屉 |
| 中 | certain | `web/src/components/canvas/CanvasNodeDrawer.tsx:146` | 每次渲染新建空的 Map 作为 Message 的 props，击穿 Message 的 memo |
| 中 | certain | `web/src/components/canvas/CanvasStudio.tsx:435` | 每次 pointermove 拖动/平移/缩放都会做整图指纹 + localStorage 全量写入 |
| 中 | likely | `web/src/components/canvas/CanvasStudio.tsx:953` | afterSaveRef 是单槽位，多节点重试/连点运行会丢掉前面排队的动作 |
| 中 | likely | `web/src/components/canvas/CanvasStudio.tsx:1088` | 焦点在抽屉/工具栏按钮上时按 Delete/Backspace 会删除画布节点 |
| 中 | certain | `web/src/components/chat-input/ChatInputAttachmentsBar.tsx:93` | 附件 chip 的 keydown 劫持内部删除按钮，键盘无法删除图片/文件附件 |
| 中 | certain | `web/src/components/model-config-helpers.ts:19` | 自定义思考预设读取不校验数组类型，localStorage 被写成非数组时模型配置弹窗渲染崩溃 |
| 中 | likely | `web/src/components/scm/ScmChangesList.tsx:221` | SCM 文件行用 div onClick 选中，键盘用户无法打开任何文件 diff |
| 中 | certain | `web/src/components/settings/ModelsTab.tsx:174` | 引擎卡片是 button role="radio"，内部又嵌套多个 button（非法 HTML 且破坏 ARIA 语义） |
| 中 | certain | `web/src/components/settings/PromptAssemblySection.tsx:180` | 自定义提示词模板含非 token 文本时，切换/排序来源会静默清掉整段自定义文本 |
| 中 | certain | `web/src/components/settings/PromptTab.tsx:112` | 提示词模板 active 判定漏比 promptMode/customSystemPrompt，预设会被判为“当前使用”且 Apply 按钮消失 |
| 中 | certain | `web/src/components/settings/RulesPanel.tsx:77` | 规则读取失败被静默吞掉，点击编辑无任何反馈 |
| 中 | likely | `web/src/components/tool-inspector/BashInspectorDialog.tsx:136` | 检查器弹窗只声明 role=dialog/aria-modal，无焦点移入、焦点陷阱与关闭后焦点恢复 |
| 中 | likely | `web/src/components/tool-inspector/inspector-shared.tsx:52` | 检查器把 statusClass="idle"（排队/未开始）当作已完成，显示 ✓ 与“执行完成” |
| 中 | certain | `web/src/components/turn-review-diff.ts:95` | diff 解析在 hunk 内把以 "--- "/"+++ " 开头的内容行当成文件头丢弃，导致缺行和后续行号错位 |
| 中 | certain | `web/src/composer-insert.ts:34` | 提及去重正则把 \s 双重转义，空格前的 @提及永远判不重 |
| 中 | likely | `web/src/desktop-updater.ts:299` | 旧壳增量事件在 state 为 null 时被丢弃，getState 缺失/失败会让更新面板永久停在 checking |
| 中 | certain | `web/src/drawer.css:14` | 移动端抽屉默认高度失效：--td-h 被无条件写成 318px，64dvh 回退永远不生效 |
| 中 | certain | `web/src/drawer.css:502` | 仅悬停显形的图标按钮没有 :focus-visible，键盘焦点完全不可见 |
| 中 | certain | `web/src/file-diff.ts:271` | 统一 diff 解析无条件跳过 --- / +++ 行，误删真实内容行 |
| 中 | certain | `web/src/file-diff.ts:300` | SDK 显示式 diff 正则误吞标准 unified diff 行首数字内容 |
| 中 | certain | `web/src/hooks/useAppAttachments.ts:326` | 附件删除只按 path 匹配，与添加时 path／mode／lines 去重口径不一致，会连带删掉同路径其它模式附件 |
| 中 | certain | `web/src/hooks/useAppHostBridges.ts:340` | openFolder 把 previewFiles 置为 [] 后永不归零，isFilePreviewOpen() 永久为真 |
| 中 | likely | `web/src/hooks/useChatInputExternalSinks.ts:254` | pi-web:fill 填词未同步 textMirrorRef/touchedRef，草稿系统把已填内容当成空正文 |
| 中 | likely | `web/src/plugin-fence.ts:69` | 渲染器/消息组件缓存只按语言清理，插件被禁用后仍用旧插件的缓存渲染并给它发数据 |
| 中 | likely | `web/src/portal-environment.ts:96` | 沙箱 portal 的主题消息用 location.origin（"null"）做 origin 校验和 targetOrigin，与承载页的 '*' 回包不匹配 |
| 中 | certain | `web/src/remote-ssh-client.ts:78` | SSH 请求无超时/断线清理：socket 断开后 Promise 永不结算并泄漏监听器 |
| 中 | certain | `web/src/rollback-state.ts:47` | 回滚确认忽略 appSend 失败，破坏性操作静默丢失 |
| 中 | likely | `web/src/settings-sync.ts:236` | 同一字段连续 patch 沿用旧基线，前一次回执会把后一次未确认补丁误判为已生效 |
| 中 | likely | `web/src/styles/group.css:162` | 任务详情浮层 z-index 100 低于群抽屉 1200，抽屉打开时详情弹窗被完全盖住 |
| 中 | certain | `web/src/styles/scm.css:308` | SCM 单文件操作按钮仅靠 :hover 显示，键盘用户完全无法触达（含丢弃改动） |
| 中 | certain | `web/src/ui-slot-items/panels.ts:263` | host:goal-execmodel 声明进 goalbar.actions，但没有任何渲染方 |
| 中 | certain | `web/src/use-chat.ts:59` | useReducer 初始状态在每次渲染重新求值，导致每次流式渲染都做 localStorage 读取 + JSON.parse |
| 中 | likely | `web/src/workspace-file-url.ts:70` | HTML 预览 URL 未规范化 .. 段，浏览器按 RFC 3986 折叠后会逃出 /api/preview/ 前缀 |
| 中 | certain | `web/src/styles.css 等 8 个 CSS 文件` | --text-muted 全仓未声明：41 处 CSS（另 1 处内联）弱化文字退化为正文色 |

## 4. 附录 B：低危与提示（98 条）

低危主要集中在四类，未逐条展开：

- **i18n 硬编码/漏译**（约 21 条）：例如 `ChatInput.tsx:1147` 快捷短语 tooltip 的全角括号、`DisplayFontScaleSection.tsx:27` 整段中英文硬编码、`TurnDiffSummaryCard.tsx:39` 用 `zh ? t(...) : 英文` 绕过语言包。
- **可访问性**（约 10 条）：clickable div、缺少 `:focus-visible`、弹窗无焦点陷阱、`role=radio` 内嵌 button 等。
- **状态/边界**（约 20 条）：`reducer-session.ts:38` 原地删除上一状态 Map（污染前一 state）、`optimistic-queue-reconcile.ts:65` 墓碑 index 前移后删错排队项、`formatDuration` 出现 `1m 60s`、`theme.ts:217` 切换主题未重置重试计数等。
- **性能**（约 8 条）：`tool-time`/`tool-inspector-state` 渲染期读 `getComputedStyle`、`device-group-messages.ts:222` 循环内全量 find、`Message.tsx:458` 每次渲染重复 markdown→纯文本转换等。

> [!NOTE]
> 低危清单里的 `reducer-session.ts:38`（reducer 原地改 Map）和 `optimistic-queue-reconcile.ts:65`（按墓碑 index 删除）值得优先从低危里提出来修：前者违反 React 不可变状态约定，后者会造成排队消息误删。

## 5. 验证与限制

- 已实测：`tsc` 0 错误；`oxlint` 0 错误/17 warning；`npm run i18n:check` 失败；CSS 变量扫描（41 处 `--text-muted` 无回退 + 2 处 `--border-subtle` + 1 处 `--muted` + `--bg-input` 未声明）。
- 已人工回读源码确认：P0 全部 11 条；P1 的 2.1–2.26 中大部分（FilePreview、SplitDiff、Dialog、RollbackDialog、SCMPanel、ApprovalRules、turn-review z-index、canvas 选择器、smart-tab、group-share、Webhook 变量、openFolder、多图 chip、Settings Escape、diff 解析、plugin-fence、remote-ssh、settings-sync、rollback-state、useChat 初始化、workspace-file-url、PromptAssembly、附件删除、思考预设、文件传输轮询、Relay 重置、Bot 预设、BottomDock、拖拽清理、长按定时器、终端菜单、Tab 陷阱、移动端高度、SCM hover）。
- 未做：真实浏览器逐项复现、主题截图对比、恶意仓库/恶意 HTML 的端到端攻击演练。P0 的安全结论来自代码路径与 CSP 配置，建议修复后补一条集成测试。
- 未覆盖：`web/public` 静态资源、`mobile/` 壳、`desktop/` Electron 前端；本次只审查 `web/src`。

## 6. 建议修复顺序

1. **安全**：1.1 预览 token、1.5 分支名注入、1.6 审批空值、2.7 插件缓存、2.8 SSH 超时。
2. **崩溃/破坏性误操作**：1.2 Hook 顺序、1.3 Dialog Enter、1.4 回滚 Enter、2.3 openFolder 状态、2.10 回滚失败静默。
3. **门禁/数据丢失**：2.1 i18n、2.5 设置草稿、2.6 diff 解析、2.13 提示词模板、2.14 附件删除、2.9 settings 回执。
4. **可见 UI**：1.7–1.11、2.2 CSS 变量、2.4 多图、2.20 硬编码、2.25 移动端高度、2.26 SCM hover。
5. **性能/可访问性**：2.11 useChat 初始化、2.16 轮询、2.21–2.24、2.26，以及附录 B 的 reducer 不可变与队列墓碑问题。
