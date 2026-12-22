# LenDeck 左侧会话列表 UI 审计报告

日期：2026-12-21（含 2026-12-21 补测更新：智能体区按钮/弹窗、项目区「+」菜单、项目/会话菜单动作与移动端适配）
仓库：`/projects/len-deck-dev`（只读排查，未修改任何仓库文件）

## 1. 排查概要

### 1.1 测试环境与隔离方式
- **代码版本**：`63d92f51c`（`git log -1`：2026-12-21 02:17）。当前 `dist/` 前端构建产物构建于 12-20 21:14，晚于它的 `LeftPanel` 拆分（23:14–23:23）为纯结构抽离，未改动行为；按只读约束未重新构建。
- **服务隔离**：独立端口 `18799`，独立 `HOME=/tmp/pw_left_audit_home`、`--data-dir /tmp/pw_left_audit_data`、`--cwd /tmp/pw_left_audit_work`，设置 `PI_WEB_INSECURE_NO_AUTH=1 PI_WEB_TOKEN="" PI_WEB_ALLOW_HOSTS="" PI_WEB_ALLOW_ORIGINS=""`；未触碰 `8787` 线上服务与 `/root/.pi-web/`，未读取任何真实密钥/Token。
- **Playwright 运行方式**：`systemd-run --scope -p MemoryMax=1G -p MemorySwapMax=0 -- env -u DBUS_SESSION_BUS_ADDRESS HOME=/tmp/pw_left_audit_home node <script.mjs>`，Chromium 启动参数 `--js-flags=--max-old-space-size=512`；所有脚本、数据、截图均在 `/tmp/pw_left_audit_*`，排查完成后已清理。
- **测试数据**：
  - 53 条历史会话（含超长标题、特殊字符 `<img src=x onerror=alert(1)> & "引号" '单引号' %s ${x} \n 换行`、无 `session_info` 的未命名会话、`[微信]` 前缀会话、40 条「批量会话 N」）；
  - 一个超长路径项目 `/tmp/pw_left_audit_work/a-very-long-project-directory-name-for-overflow-testing-0123456789-abcdefghijklmnopqrstuvwxyz`；
  - 临时环境中 pi 未配置 API 密钥（点击历史会话时可能弹出「未检测到 pi agent 配置」setup 弹窗，属环境限制，不计为左栏 Bug）。
- **视口与主题**：
  - 桌面端：`1280×800`，`white`（亮色）与 `aetheris`（暗色）主题；
  - 移动端：`390×844`，`hasTouch: true, isMobile: true`，抽屉展开态。
- **覆盖范围**：左栏头部（智能体区/项目区/折叠侧栏）、筛选框与清空、项目行与悬停操作、项目菜单、会话行与悬停操作、会话右键菜单、行内重命名/删除确认、置顶/归档/显示更多/收起、移动端抽屉与遮罩、工作区菜单、底栏抽屉关闭等，共盘点并覆盖 **30+ 个按钮/交互入口**（含菜单项）。
- **补测环境（2026-12-21 第二轮）**：独立端口 `18799`，`HOME=/tmp/pw_left_supp_home`、`--data-dir /tmp/pw_left_supp_data`、`--cwd /tmp/pw_left_supp_work/project-a`；种子 31 条会话（26 条普通 + 特殊字符/超长标题/未命名/微信）、2 个最近项目（含超长路径项目）、2 个本机 Bot（`bot-test-001` 测试助手、`bot-test-002` 超长名字智能体）。运行引擎为 `AGY ACP`（通用 universal 引擎，`capabilities.remoteSsh=false`）。在桌面/移动 × `white`/`aetheris` 四组上下文中分别实际创建了测试 Bot（`巡检新建Bot-<ctx>`）与群组，并逐一点击弹窗/菜单/关闭路径；所有脚本、截图与临时数据位于 `/tmp/pw_left_supp_*`，结束后已清理。

### 1.2 问题统计
| 级别 | 数量 | 说明 |
| --- | --- | --- |
| P0（阻断/数据不可恢复） | 0 | 未发现直接无确认丢失数据或页面崩溃的阻断问题 |
| P1（核心交互被遮挡/失效） | 7 | 原有 3 项：会话行「…」被删除按钮覆盖；项目行「…」被移除按钮覆盖；大量会话下「显示更多」点击多次不加载下一页。补测新增 4 项：通用引擎下 Bot 行点击/打开私聊静默无反应（P1-4）；Bot 删除确认弹窗被原生 `<dialog>` top layer 遮挡无法点击（P1-5）；群组弹窗/Bot 抽屉依赖设备中心懒加载 CSS 导致首次无样式、移动端溢出不可操作（P1-6）；历史会话「引用到随手问」通用引擎 404（P1-7） |
| P2（显示/可用性/一致性） | 7 | 原有 5 项：筛选只搜已加载的 20 条；未命名会话重命名初始为空；移动端触控目标过小；移动端抽屉无内部关闭按钮；暗色弱文字对比度不足。补测新增 2 项：移动端 Bot 记忆弹窗被抽屉 transform 限制在 300px 内并横向溢出（P2-6）；通用引擎下「打开远程项目」静默落回本地目录页签无提示（P2-7） |
| 静态审查（未计入动态复现） | 1 | `.lp-mobile-more` 死样式（无组件引用） |

> 说明：会话行「…」被删除按钮覆盖在桌面端可导致用户本想打开菜单却进入删除二次确认，连续点击两次会**实际删除会话且不可恢复**，因此列为 P1 最高优先项。

---

## 2. 已实测复现的 Bug 清单

### P1-1 会话行「…」更多按钮被悬停出现的删除按钮完全覆盖，点击变成删除确认
- **分类**：交互 Bug
- **影响端**：桌面（`1280×800`）；移动端 `@media (hover: none), (pointer: coarse)` 隐藏 `.lp-del`，不受影响。
- **复现步骤与实测证据**：
  1. 桌面端展开项目，将鼠标移到任意会话行（不先移动位置直接点最右侧「…」按钮，或在触控板/远程桌面等 hover 已触发的场景下点击）。
  2. 实测该行 `.lp-row-more-btn` 的 `getBoundingClientRect()` 为 `x=199..227`（宽 28），悬停后出现的删除按钮 `.lp-del` 为 `x=199..221`（宽 22），两者在右侧完全重叠。
  3. 对「…」按钮中心点执行 `document.elementFromPoint`，返回的是删除按钮内的 `<svg>`（属于 `.lp-del`），而非 `.lp-row-more-btn`。
  4. 点击后未打开上下文菜单（`document.querySelectorAll('.ctx-menu').length === 0`），而是设置 `confirmDelRows=1`，删除按钮 class 变为 `lp-del confirm`、`title="确认删除"`；再次点击会发送删除请求并移除会话（不可恢复）。
  5. 截图肉眼确认：悬停行时右侧显示红色删除按钮，与「…」位置重合。
- **源码定位与根因**：
  - `web/src/styles.css:2658-2676`：`.lp-row .lp-del { position: absolute; right: 6px; width: 22px; height: 22px; z-index: 5; display: none; }`，在 `.lp-row:hover .lp-del` / `:focus-within` 时 `display: inline-flex`（`styles.css:2682-2684`）。
  - `web/src/styles.css:2696-2701`：重命名按钮 `.lp-row .lp-del.lp-rename { right: 32px; }`，同样绝对定位覆盖在行右侧。
  - `web/src/styles.css:26365-26387`：`.lp-row-more-btn { flex: 0 0 auto; width: 28px; height: 28px; ... }` 位于行最右侧（右 0..28px）。
  - 行布局仅给会话文本预留了 `margin-right: 56px`（`web/src/styles.css:2499-2502`），但未给悬停操作按钮预留独立的占位区，导致绝对定位的 `.lp-del`（右 6px 起）正好压在「…」按钮（右 0..28px）上；`.lp-del` 的 `z-index: 5` 高于按钮，指针事件全部被删除按钮截获。同一套 `.lp-row .lp-del` 规则同时作用于历史会话行、运行中对话行和 elsewhere 行。
- **建议修复方案**：
  - 将行内悬停操作按钮（重命名/删除）改为 flex 布局中的真实占位元素，或在悬停时隐藏/移开 `.lp-row-more-btn`（如 `.lp-row:hover .lp-row-more-btn { visibility: hidden; pointer-events: none; }`），并为悬停按钮保留 `gap`，避免与「…」重叠；
  - 更稳妥的做法：把「重命名/删除」收进点击「…」打开的菜单（菜单中已有重命名/删除且带二次确认），移除行内绝对定位按钮，统一交互入口；
  - 若保留行内按钮，至少确保 `.lp-del` 的 `right` 从 `32px` 起步（避开 0..28px 的更多按钮），并给 `.lp-row-more-btn` 更高 `z-index` 或独占右侧区域。

### P1-2 项目行「…」更多按钮被悬停出现的删除/移出按钮覆盖
- **分类**：交互 Bug
- **影响端**：桌面（`1280×800`）；移动端隐藏 `.lp-project-actions`，不受影响。
- **复现步骤与实测证据**：
  1. 桌面端将鼠标移到项目标题行（如超长路径项目），点击最右侧「…」按钮。
  2. 实测项目「…」按钮 rect 为 `x=199..227`；悬停后出现的 `.lp-project-actions` rect 为 `x=143.7..221`，其中删除按钮 `.lp-project-del-btn` 为 `x=199..221`，与「…」重叠。
  3. `document.elementFromPoint(205, 214)` 命中 `lp-project-btn lp-project-del-btn`；点击未打开项目菜单，而是按钮进入 `lp-project-btn lp-project-del-btn confirm danger`、`title="确认移出"`（项目数仍为 2）。
  4. 再次点击后项目节点从 2 个变为 1 个，`/tmp/pw_left_audit_work/a-very-long-project...` 被移出最近项目列表（数据文件未删，但列表项消失）。
  5. 截图确认悬停时项目行右侧出现「新对话/新建 CLI/删除」三个小按钮，最右删除按钮与「…」重合。
- **源码定位与根因**：
  - `web/src/components/LeftPanel.tsx:1141` 渲染 `.lp-project-actions`，`:1158` 删除按钮 `.lp-project-del-btn`，`:1196` 渲染 `.lp-row-more-btn`；
  - `web/src/styles.css:2021-2031`：`.lp-project-actions { position: absolute; right: 6px; z-index: 2; display: none; }`，`styles.css:2032-2035` 在 hover/focus-within 时显示为 `inline-flex`；
  - `web/src/styles.css:2044-2060`：`.lp-project-head-row .lp-del, .lp-project-btn { width: 22px; height: 22px; }`；
  - `.lp-project-actions` 绝对定位悬浮在项目行右侧，三个 22px 按钮 + 4px gap 总宽约 77px，最右按钮与 `.lp-row-more-btn` 完全重叠；hover 时 `project-time` 被 `opacity: 0` 隐藏（`styles.css:2038-2042`），但没有为操作按钮让出「…」的位置。
- **建议修复方案**：
  - 与 P1-1 一致：悬停时隐藏「…」按钮或把项目操作按钮改为 flex 占位布局；或者将项目操作全部收进「…」菜单，避免两套入口重叠；
  - 若保留悬停按钮，将 `.lp-project-actions` 的 `right` 调整到 `36px`（避开 28px 的更多按钮），并在项目标题容器上增加对应 `padding-right`。

### P1-3 大量会话时「显示更多」连续点击多次不加载下一页，直到阈值才一次性全部展开
- **分类**：交互 Bug
- **影响端**：双端（桌面/移动共用同一按钮逻辑）。
- **复现步骤与实测证据**：
  1. 临时数据目录写入 53 条会话，桌面端加载项目（初始显示 5 条）。
  2. 连续点击「显示更多」：第 1 次 5→10 行，第 2 次 10→15 行，第 3 次 15→20 行；第 4–8 次点击后行数一直停留在 20 行（按钮仍显示「显示更多」且非加载态），没有新会话出现。
  3. 第 9 次点击后行数直接跳到 53 行（全部加载）。
  4. 移动端同样可复现；控制台无报错。
- **源码定位与根因**：
  - `web/src/components/left-panel/LeftPanelProjectChildren.tsx:210-228`：点击处理中 `const nextVisible = maxVisible + SESSION_ROWS_STEP;` 只更新本地 `projectVisibleCounts`；仅当 `if (serverHasMore && nextVisible >= (totalHistory ?? activeIdleCount))` 成立时才调用 `requestSessions({ type: "list_sessions", path: p.path, limit })`。
  - `web/src/components/left-panel/useLeftPanelProjectExpand.ts:71-75`：首次请求 `serverListLimit` 为 `Math.max(SESSION_LIST_FIRST_PAGE, visible + SESSION_ROWS_STEP)`，`left-panel-utils.tsx:148-150` 中 `SESSION_LIST_FIRST_PAGE = 20`、`SESSION_ROWS_DEFAULT = 5`、`SESSION_ROWS_STEP = 5`。因此本地只加载了 20 条，而 `totalHistory` 为 53；`nextVisible` 从 25 到 50 都小于 53，不会触发下一页请求，本地配额增长但无数据可显示。
  - `web/src/components/left-panel/project-tree-model.ts:235-238`：`totalHistory` 由服务端 `projectSessionsTotal` 减去运行中/归档/隐藏引擎数量得出。
- **建议修复方案**：
  - 只要 `serverHasMore` 且 `nextVisible > 已加载会话数`（或每次点击「显示更多」都请求下一页），就发起 `list_sessions`，请求 `limit = Math.max(SESSION_LIST_FIRST_PAGE, nextVisible + SESSION_ROWS_STEP + archivedBlocks.length)`；
  - 点击后按钮应进入 loading 态并防止重复点击，加载完成再更新可见条数；不要用 `nextVisible >= totalHistory` 作为唯一触发条件。

### P1-4 通用引擎（AGY/ACP）下左栏 Bot 行点击与「打开私聊」静默无反应
- **分类**：功能 Bug
- **影响端**：桌面 + 移动、`white` + `aetheris`（当前运行引擎为 AGY ACP / universal）。
- **复现步骤与实测证据**：
  1. 隔离环境已创建测试 Bot（如 `巡检新建Bot-desktop-white`、`巡检新建Bot-mobile-white`），左栏智能体区点击该 Bot 行 `.lp-bot-row`（`elementFromPoint` 命中 `SPAN.lp-bot-name`，`hitSelf=true`）。
  2. 等待 2.2s 后实测：`.lp-bot-row.is-active` 为空数组；无任何 notice/toast/modal；抽屉保持原状；URL hash 仍是点击前新建的空白会话 `#s=uconv-...`；输入框 placeholder 仍为 `project-a > 输入需求，Enter 发送，/ 看命令`；无 console/pageerror。
  3. 右键菜单点击「打开私聊」「新开对话」结果相同：`active=[]`、`notice=null`、`menuClosed=true`，无任何反馈。
  4. 服务端日志无异常，页面无报错——属于可选链静默跳过。
- **源码定位与根因**：
  - `web/src/bot-chat.ts:17-19`：`openBotChat(botId)` 发送 `{ type: "open_bot_chat", botId }`。
  - `server/routes/dispatch/dispatch-sessions.ts:94-97`：`void runWorkspaceCommand(cs, () => cs.openBotChat?.(msg.botId, { fresh: msg.fresh }), ...)`，`cs.openBotChat` 不存在时可选链直接返回 `undefined`，不进入 `.catch`，也不回发 notice。
  - `server/agent-service.ts:12832-12892`：仅 pi 引擎的 `AgentService` 实现 `openBotChat`；`server/universal/universal-session.ts:3644` 的 `newChat(_preset?, ephemeral?, onReady?)` 只接受 3 个参数（不接收 `botId`），全文件无 `openBotChat`、无 `botId`/`bot` 字段处理。
  - `web/src/App.tsx:984`：`activeBotId={activeGroupId ? null : (chat.state?.bot?.id ?? null)}`；而 `bot` 字段仅在 `server/agent-service.ts:7319` 的快照输出，universal 快照不输出，故即使会话建立也无法高亮。
- **建议修复方案**：
  - 在 `UniversalSession`（及 DSH）实现 `openBotChat` 与 Bot 绑定，或在 `dispatch-sessions.ts` 检测到能力缺失时显式回发「当前引擎不支持 Bot 私聊」notice，禁止静默吞掉；
  - 快照投影补齐 `bot: { id, name }`；前端在能力缺失时禁用 Bot 行并给出 tooltip。

### P1-5 Bot 编辑抽屉内点击「删除」后确认弹窗被原生 `<dialog>` top layer 遮挡，无法确认删除
- **分类**：交互阻断 Bug
- **影响端**：桌面 + 移动、`white` + `aetheris`。
- **复现步骤与实测证据**：
  1. 左栏 Bot 右键「编辑 Bot」打开 `.dc-bot-drawer`（`<dialog open>`，`showModal()`），点击底部 `.dc-bot-editor-footer .is-danger`「删除」。
  2. 页面生成 `.app-dialog-modal`，文案为「删除此 Bot？它的身份与记忆（bot-agents/<id>）会一起删除，无法恢复；工作目录不会被改动。」，按钮「确定」rect 为 `x=748 y=458 w=86 h=38`。
  3. 对该按钮中心点执行 `document.elementFromPoint(791, 477)`，返回 `LABEL.dc-field`（抽屉内「系统提示词」textarea 的 label），`btnHitSelf=false`。
  4. Playwright 点击 `.app-dialog-actions .btn.danger` 1.5s 超时；`afterClick` 仍为 `dialogOpen=true, confirmOpen=true`，Bot 未被删除。
  5. 截图 `diag_delete_confirm.png` 肉眼确认确认框被抽屉遮罩压在后方，无法交互。
- **源码定位与根因**：
  - `web/src/components/LocalBots.tsx:120`：`panel?.showModal?.()` 将编辑抽屉提升到浏览器 top layer；
  - `web/src/components/LocalBots.tsx:618-625`：删除按钮 `onClick={async () => { if (await appConfirm(...)) void mutate(true); }}`；
  - `web/src/components/AppDialog.tsx:180`：确认框使用 `Modal` 渲染到普通 DOM（`web/src/components/Modal.tsx:142` `createPortal` 到 `document.body`），即使 `useOverlayZIndex` 给出 `z-index: 100010` 也低于 top layer。
- **根因**：原生 modal `<dialog>` 的 top layer 永远覆盖普通 DOM 弹窗，`appConfirm` 未走顶层通道或未在抽屉内降级。
- **建议修复方案**：
  - `appConfirm` 改用 `showModal()` 的 `<dialog>` 实现，或把确认 UI 渲染进当前抽屉内部（内联二次确认）；
  - 统一排查所有在 `<dialog>.showModal()` 内调用 `appConfirm/appPrompt/appAlert` 的场景（如模型选择、导入等）。

### P1-6 群组弹窗/Bot 编辑抽屉依赖设备中心懒加载 CSS：首次进入样式缺失，移动端弹窗溢出不可操作
- **分类**：样式/布局 Bug
- **影响端**：桌面 + 移动、`white` + `aetheris`。
- **复现步骤与实测证据**：
  1. 全新会话未访问过设备中心，点击智能体区群组按钮 `.lp-bots-group`：桌面 `.device-group-create-dialog` rect `x=24 y=233 w=1232 h=335`（视口 1280），computed `position=static`、`background=rgba(0,0,0,0)`、`border-radius=0`、`padding=0`；截图 `desktop-white_group_modal.png` / `desktop-aetheris_group_modal.png` 肉眼确认文字与左栏、主区重叠，无卡片/边框。
  2. 移动端 390×844 同场景：rect `x=-152 y=255 w=694 h=335`（`right=542`），左右均溢出视口；复选框 rect `x=-132 y=395 w=13 h=13` 位于视口外，Playwright 无法点击；取消/建群按钮 rect `x=-27/-69 y=565 w=42 h=24` 也在视口外（只能 JS click）；截图 `mobile-white_group_modal.png` 确认弹窗被裁切、不可操作。
  3. 访问设备中心后（`device-center-DjBJvaYR.css` 已加载）再次打开：桌面 rect `x=360 y=90 w=560 h=620`、移动 rect `x=24 y=99 w=342 h=646`，不再溢出；但 `.device-group-create-dialog` 仍 `background=rgba(0,0,0,0)`、`border-radius=0`、`padding=0`（缺 `.modal` 卡片基础样式），仅内部字段/子卡片有背景。
  4. 同样依赖该 CSS 的 `.dc-bot-drawer`：未访问设备中心时点「+ → 手动填写」抽屉完全无样式（`explore_manual_bot.png` 截图）；访问设备中心后恢复为 740×800 右侧抽屉（`desktop-white_bot_manual_dialog.png`）。
- **源码定位与根因**：
  - `web/src/App.tsx:66`：`const DeviceCenter = lazy(() => import("./components/DeviceCenter")...)`；`web/src/components/DeviceCenter.tsx:1` `import "../styles/device-center.css"` 是左栏首屏未加载该 CSS 的原因（`DeviceFileTransfer.tsx:1`、`DeviceExecutionSettings.tsx:1` 也引入同文件，但同样不在左栏首屏链路）。
  - `web/src/components/DeviceGroups.tsx:47-61`：渲染 `.modal-backdrop > .device-group-create-dialog`，未加 `.modal` 类、文件顶部未引入 device-center.css；`web/src/components/LocalBots.tsx:343` 使用 `.dc-bot-drawer` 也未引入；`web/src/components/BotEditDialog.tsx:10` 只 import `./agent-bots.css`。
  - `web/src/styles/device-center.css:913-920`：`.device-group-create-dialog` 只设置 `width/min-width/max-width/max-height/overflow-y`，背景/圆角/内边距依赖 `.modal`；`.dc-bot-drawer` 样式在 `device-center.css:280-310`。
- **建议修复方案**：
  - 将 `.dc-bot-drawer`、`.device-group-create-dialog`、`.dg-*` 等左栏复用样式拆到首屏可加载的样式文件，或在 `DeviceGroups.tsx`/`LocalBots.tsx` 直接 import `device-center.css`；
  - 给 `.device-group-create-dialog` 补 `.modal` 类或补全卡片背景/圆角/内边距；
  - 移动端验证 `max-width: calc(100vw - 32px)` 与按钮换行，避免负 x 坐标。

### P1-7 历史会话右键「引用到随手问」在通用引擎下 404，弹窗显示引用失败
- **分类**：功能 Bug
- **影响端**：桌面 + 移动、`white` + `aetheris`（universal 引擎）。
- **复现步骤与实测证据**：
  1. 历史会话行右键（或「…」菜单）点击「引用到随手问」。
  2. `.quick-ask-popover` 正常弹出且定位在视口内（桌面 rect `x=944 y=515 w=320 h=269`；移动 rect `x=62 y=563 w=320 h=269`），但内容显示红色 `.quick-ask-reference-error`：「添加引用失败: Referenced conversation was not found for this owner」。
  3. 网络捕获 `HTTP_404: POST http://127.0.0.1:18799/api/quick-ask/context`，console 同步报 404；关闭按钮可正常关闭。
- **源码定位与根因**：
  - `web/src/components/left-panel/useLeftPanelSessionMenu.ts:116-124`：历史行 reference 传 `{ kind: "conversation", sessionFile: target.id }`（`target.id` 为完整会话文件路径）。
  - `server/universal/universal-session.ts:3691-3716`：`readQuickAskConversation` 只提供 `findInMemory`，未提供 `readFromDisk`；`findInMemory` 用 `/^[a-zA-Z0-9_-]+$/` 校验 id，完整路径必然被拒，且 `this.conversations.get(id)` / `store.loadConversation(cwd, id)` 也无法按路径命中。
  - `server/domains/quick-ask.ts:38-59`：`resolveQuickAskConversation` 内存未命中时必须依赖 `lookup.readFromDisk`，缺失则返回 `undefined`。
  - `server/quick-ask-context.ts:382-383`：空快照抛出 404 `Referenced conversation was not found for this owner`。
  - 对比：`server/agent-service.ts:3590-3636` 的 pi 实现提供了 `readFromDisk: (src) => conversationReadHost().readHistorySession(src.sessionFile!)`。
- **建议修复方案**：
  - 在 `UniversalSession.readQuickAskConversation` 中补齐 `readFromDisk`（复用 `createConversationReadHost(...).readHistorySession`），或让 `findInMemory` 支持按 `sessionFile` 路径反查已加载会话；
  - 补单测覆盖历史会话（完整 sessionFile 路径）引用随手问。

### P2-1 筛选框只搜索当前已加载的会话（初始 20 条），更早会话搜不到
- **分类**：交互 Bug
- **影响端**：双端。
- **复现步骤与实测证据**：
  1. 53 条会话场景下，不点「显示更多」，在「过滤项目和对话」输入 `批量会话 35`（较老的第 35 条会话）。
  2. 实测匹配行数为 0，并显示空状态「没有匹配的项目或对话」；输入 `批量` 时仅匹配已加载部分。
  3. 点击「显示更多」直到全部 53 条加载后，再输入 `批量会话 35`，匹配行数变为 1（标题「批量会话 35」）；输入 `批量` 匹配 39 条（40 条批量会话中 1 条归档）。
- **源码定位与根因**：
  - `web/src/components/left-panel/LeftPanelSearchView.tsx:50-108` 的 `computeProjectViews` 对 `m.orderedBlocks` 做本地 `toLowerCase().includes(q)` 过滤；
  - `m.orderedBlocks` 来源于 `projectSessions`（`project-tree-model.ts`），而 `useLeftPanelProjectExpand.ts:71-75` 初始只请求 `SESSION_LIST_FIRST_PAGE = 20` 条（`left-panel-utils.tsx:148-150`），筛选逻辑没有触发服务端搜索或按需分页，也未提示「仅搜索已加载会话」。
- **建议修复方案**：
  - 筛选输入时，若项目 `serverHasMore` 且当前已加载数小于总数，应触发服务端 `list_sessions`（或已有 `search_sessions` 协议）按关键词检索，并在结果返回前展示加载态；
  - 至少在 UI 上明确提示搜索范围，避免用户误以为没有该会话。

### P2-2 未命名历史会话点击行内重命名铅笔时输入框初始为空
- **分类**：交互/显示 Bug
- **影响端**：双端。
- **复现步骤与实测证据**：
  1. 对没有 `session_info` 的历史会话（展示名为「没有名称的历史会话（仅首条消息）」），悬停后点击行内重命名铅笔。
  2. 实测 `.session-rename-input` 的 `value=""`、`placeholder="输入新名称…"`、`selectionStart=0/selectionEnd=0`；行内标题在重命名时变成空输入框，用户按 Enter 不会提交（空名被忽略并退出编辑，保持原名）。
  3. 通过右键菜单「重命名该对话」打开时，输入框初始值为 `target.label`（即 `rawTitle`，未命名会话会带首条消息前缀/回退文本），与行内铅笔行为不一致。
  4. 输入新名称后回车可正常保存；超长名称与特殊字符均被正确按文本渲染并省略（`scrollWidth 793 > clientWidth 123`，无换行撑开）。
- **源码定位与根因**：
  - `web/src/components/left-panel/LeftPanelHistorySessions.tsx:342`：行内铅笔点击时 `setRenameDraft(s.name ?? "")`，未使用展示名回退；
  - `web/src/components/left-panel/LeftPanelRunningRow.tsx:398`：运行中行使用 `setRenameDraft(c.title)`（正常）；
  - `web/src/components/left-panel/useLeftPanelSessionMenu.ts:426`：菜单重命名使用 `setRenamingState(target.id, sess?.name ?? target.label ?? "")`。
- **建议修复方案**：
  - 行内重命名初始值统一走与展示名/菜单一致的 helper（如 `s.name ?? s.firstMessage ?? ""`，或与 `displayName` 保持一致），避免未命名会话打开空输入框；同时可让空输入时保持原展示名的 placeholder。

### P2-3 移动端触控目标尺寸普遍小于 44×44px
- **分类**：交互可用性 Bug
- **影响端**：移动端（`390×844`，触屏）。
- **复现步骤与实测证据**：
  - 移动端抽屉展开后测量关键按钮 `getBoundingClientRect()`：
    - 筛选清空按钮 `.lp-filter-clear`：`13.3×13.3`（`styles.css:1834-1842` 仅 `padding: 0`、`display: inline-flex`，无固定尺寸）；
    - 智能体区按钮 `.lp-bots-group` / `.lp-bots-manage`：`28.6×20.6`；`.lp-bots-import`：`30×21.8`；
    - 分区操作按钮 `.lp-section-action`：`24×24`；
    - 行「…」更多按钮 `.lp-row-more-btn`：`28×28`；
    - 项目/会话行主体高度约 28px；
    - 顶栏 `.panel-toggle`：`30×30`。
  - 补测新增实测：群组弹窗复选框 `13×13`、主 Bot 下拉 `141×19`、按钮 `82.8×24.3` / `42×24`；Bot 记忆弹窗动作按钮 `46×26`（整理/导出/关闭）、`59×26`（迁移包）；随手问头部按钮 `25×25`；项目选择器工具栏按钮 `30×22`；移动端左栏抽屉 37/40 个可点元素 <44px（其中 36 个 <32px）。
  - 均小于移动端推荐的 44×44 CSS px，误触概率高；筛选清空 13px 尤其难以点中。
- **源码定位与根因**：
  - `web/src/styles.css:1834-1842` `.lp-filter-clear` 无最小宽高与内边距；
  - `web/src/styles.css:26365-26387` `.lp-row-more-btn` 固定 28×28；
  - `web/src/agent-bots.css` 中 `.lp-bots-import`、`.lp-bots-manage`、`.lp-bots-group` 等按桌面密度设计（约 20–30px 高），移动端媒体查询未统一放大点击区域。
- **建议修复方案**：
  - 在 `@media (hover: none), (pointer: coarse)` 下为左栏可点按钮设置 `min-width/min-height: 44px`（或通过透明伪元素扩展命中区域），并适当增加行高与按钮间距；至少把筛选清空、更多、折叠、项目操作按钮扩大到 ≥40–44px。

### P2-4 移动端抽屉内没有关闭按钮，顶部开关被抽屉覆盖
- **分类**：交互 UX Bug
- **影响端**：移动端。
- **复现步骤与实测证据**：
  1. `390×844` 打开左栏抽屉（宽度 300px，`z-index: 130`），遮罩 `.lp-drawer-backdrop` 覆盖右侧。
  2. 抽屉内无任何关闭按钮（`.panel-collapse-btn` 不存在）；顶栏的抽屉开关被抽屉覆盖：对顶部历史按钮中心执行 `elementFromPoint` 命中 `BUTTON.lp-bots-toggle`，而不是抽屉开关。
  3. 只能点击右侧遮罩关闭（实测点击后 drawer transform 回到 `matrix(1,0,0,1,-315,0)` 隐藏），或点击某个会话/触发切换动作后由 `panelSend` 自动关闭。
  4. 截图肉眼确认：抽屉顶部直接从「智能体」区域开始，没有关闭/返回图标。
- **源码定位与根因**：
  - `web/src/App.tsx:964`（及 `:1607`）：移动端传入 `collapsible={!isMobile}`，导致 `LeftPanel.tsx:1292` 的 `.panel-collapse-btn` 不渲染；
  - `web/src/App.tsx:490-505`：`panelSend` 对白名单外消息会 `setDrawer(null)` 自动关闭抽屉，但纯浏览场景没有显式关闭入口；
  - 抽屉 z-index 覆盖顶栏，顶栏开关不可达。
- **建议修复方案**：
  - 在移动端抽屉头部右侧渲染一个 44×44 的关闭按钮（`onClick={onCloseDrawer}` / `onToggleCollapse`），或保留顶栏开关的 z-index 在抽屉之上；
  - 同时在抽屉内支持向左滑动关闭（现有 swipe 逻辑可确认是否已覆盖）。

### P2-5 暗色/亮色主题弱文字对比度低于 WCAG AA
- **分类**：显示 Bug（可读性）
- **影响端**：双端（亮色与暗色主题均存在）。
- **复现步骤与实测证据**：
  - `white`（亮色）主题：`--text-faint: #818b98` 在 `#ffffff` 背景上的对比度约 **3.45:1**；
  - `aetheris`（暗色）主题：`--text-faint: #5a637c` 在 `#0a0c13` 背景上的对比度约 **3.27:1**；
  - 使用 `--text-faint` 的元素包括会话时间 `.conv-time`、分区操作图标 `.lp-section-action`、筛选 placeholder、未选中/禁用状态文字；`.lp-row-more-btn` 还叠加 `opacity: 0.72`，有效对比度进一步降低。
  - 暗色 hover 时按钮可见性正常：`.lp-del`/`.lp-rename` 背景 `rgb(16,19,29)`、前景 `rgb(142,150,170)`；但常态下时间/弱图标偏暗。
  - 实测标准为 WCAG AA 普通文字 4.5:1（大号文字 3:1），当前弱文字不达标。
- **源码定位与根因**：
  - `web/src/styles.css` 主题变量 `--text-faint`（white/aetheris 定义处）取值偏暗/偏亮；相关使用点如 `.conv-time`、`.lp-section-action`、`.lp-filter input::placeholder`、`.lp-row-more-btn`（`styles.css:26365-26387`，`opacity: 0.72`）。
- **建议修复方案**：
  - 调整两个主题的 `--text-faint` 到对比度 ≥4.5:1（或至少 ≥4.0:1 的辅助文字标准），并移除/提高 `.lp-row-more-btn` 的常态 opacity；hover 态保持更高对比度。

### P2-6 移动端 Bot「记忆」弹窗被抽屉 transform 限制在 300px 内，头部按钮横向溢出
- **分类**：布局/显示 Bug
- **影响端**：移动端 390×844（`white` 与 `aetheris` 均复现）。
- **复现步骤与实测证据**：
  1. 移动端打开左栏抽屉，在 Bot 右键/菜单点击「查看记忆」。
  2. 实测 `.lp-memory-dialog` rect `x=18 y=208 w=263 h=429`，`scrollWidth > clientWidth + 1`（`overflowX=true`）；截图 `mobile-white_bot_memory_dialog.png` 肉眼确认标题被拆成多行竖排、头部「整理/导出/迁移包/关闭」挤成一行并撑出容器。
  3. 同源 `.lp-memory-dialog.lp-bot-history` 历史对话弹窗宽度同样仅 263px。
  4. 动作按钮 rect：整理 46×26、导出 46×26、迁移包 59×26、关闭 46×26（高度均 <32px）。
- **源码定位与根因**：
  - `web/src/components/BotMemoryDialog.tsx:166-172` 与 `web/src/components/BotChatHistoryDialog.tsx:71-78` 直接返回 `.lp-memory-backdrop`，未 `createPortal` 到 `document.body`；
  - 移动端抽屉 `.panel-drawer.drawer-left` 在 `web/src/styles.css:22021-22034` 使用 `transform: translateX(-105%)` / `.open { transform: translateX(0) }`；带 transform 的祖先为 `position: fixed` 后代创建包含块，`.lp-memory-backdrop`（`web/src/components/agent-bots.css:401-409`，`padding: 18px`）被限制在 300px 抽屉内，`.lp-memory-dialog` 的 `width: min(560px, 100%)`（`agent-bots.css:411-423`）因此只剩约 263px。
  - `.lp-memory-head` 为 `display: flex; justify-content: space-between`（`agent-bots.css:425-430`），`.lp-memory-head-actions` 为 `display: flex; gap: 6px; flex: none`（`:444-448`）不换行，窄容器必然横向溢出。
- **建议修复方案**：
  - 两个弹窗改用 `createPortal(..., document.body)`（与 `BotEditDialog.tsx:48` 一致），脱离抽屉 transform 包含块；
  - 移动端头部允许换行（`flex-wrap: wrap`），并把按钮高度提升到 ≥32–44px。

### P2-7 通用引擎下「打开远程项目」菜单项静默落回本地目录页签，无能力提示
- **分类**：交互一致性 Bug
- **影响端**：桌面 + 移动、`white` + `aetheris`（当前 AGY/ACP 通用引擎）。
- **复现步骤与实测证据**：
  1. 项目区「+」→「打开远程项目」，打开 `.project-picker`（桌面 rect `x=400 y=190 w=480 h=420`；移动 `x=10 y=212 w=370 h=420`，均未超视口）。
  2. 实测 `activeTab="💻 本地目录"`，页签仅有 1 个「💻 本地目录」，`sshInputs=0`，界面与「打开本地项目」完全一致；无 toast/错误提示。
  3. 当前引擎为 `AGY ACP`，`server/engine-capabilities.ts:49` `DEFAULT_UNIVERSAL_CAPABILITIES.remoteSsh=false`。
- **源码定位与根因**：
  - `web/src/components/left-panel/LeftPanelSearchView.tsx:299-312`：无条件渲染「打开远程项目」并 `setProjectPickerInitialTab("remote")`；
  - `web/src/components/DirectoryBrowser.tsx:124-134`：`supportsRemoteSsh = capabilities.remoteSsh && !localOnly`，不支持时强制 `activeTab="local"`；`:537-560` 只渲染单页签「本地目录」，没有禁用或解释文案。
- **建议修复方案**：
  - 菜单项根据 `capabilities.remoteSsh` 隐藏或置灰并提示「当前引擎不支持远程 SSH 工作区」；或在 picker 中显示禁用原因与切换提示。

---

## 3. 源码静态审查发现的潜在问题（未直接触发/非动态复现）

1. **`.lp-mobile-more` 死样式**（静态审查）
   - `web/src/styles.css:26284-26317` 定义了 `.lp-mobile-more` 及移动端 `display: inline-flex`，但全仓库没有任何组件渲染 `lp-mobile-more`（左栏行内实际使用的是 `.lp-row-more-btn`）。属于遗留死样式，不影响当前功能，建议清理以避免后续误用。
2. **移动端禁用行内悬停按钮的规则依赖媒体查询**（静态审查）
   - `web/src/styles.css:26307-26317` 在 `@media (hover: none), (pointer: coarse)` 下隐藏 `.lp-del`、`.lp-del.lp-rename`、`.lp-project-actions`。在部分「触屏 + 鼠标」混合设备（媒体查询不命中 `hover: none` 但无 hover）上，P1-1/P1-2 的重叠问题仍可能复现；建议修复布局根因而非只靠媒体查询隐藏。
3. **项目行 `confirmDel` 状态在切项目/收起时的清理**（静态审查）
   - `LeftPanel.tsx` 中项目删除确认状态按 `proj:${p.path}` 存储；若项目列表刷新或项目被移出，残留 key 不会显示但会保留到下次操作，逻辑上无安全风险，但可顺手在项目消失时清理。
4. **运行中行/Elsewhere 行的悬停按钮共享同一套 `.lp-row .lp-del` 绝对定位规则**（静态审查）
   - 虽然本次动态环境未触发真实运行中流式会话，但源码上 `LeftPanelRunningRow.tsx:492`、`LeftPanelElsewhereRow.tsx:328` 同样渲染 `.lp-row-more-btn`，且行内重命名/删除按钮沿用 `.lp-row .lp-del` 样式，因此 P1-1 的遮挡问题同样存在于运行中对话行与 elsewhere 行，修复时应统一覆盖。

---

## 4. 已验证正常的按钮与交互清单

> 下表为实测通过项（桌面 1280×800 / 移动 390×844）；「✓」表示实际点击/测量验证，「—」表示该端不适用或受限未测。

| 区域 | 按钮/交互 | 桌面 | 移动 | 备注 |
| --- | --- | --- | --- | --- |
| 左栏顶部 | 智能体区折叠/展开（`.lp-bots-toggle`） | ✓ | ✓ | 展开/收起正常，aria-expanded 同步 |
| 左栏顶部 | 智能体区群组/管理/导入按钮 | ✓ | ✓ | 三按钮中心 `elementFromPoint` 命中自身/子元素；群组弹窗样式见 P1-6，Bot 删除见 P1-5 |
| 智能体区 | 群组弹窗（打开/表单/勾选 Bot/主 Bot 下拉/新建群组/ESC/遮罩/取消） | ✓ | ✓（JS 兜底点击） | 提交创建成功并出现在左栏群组区；移动端未加载 CSS 时溢出不可点见 P1-6 |
| 智能体区 | 齿轮管理 → 设备中心（三个导航 Tab、返回对话） | ✓ | ✓ | 设备中心 `.dc-page` 无横向溢出；移动端抽屉 class 残留 `open` 但截图确认设备中心全宽无遮挡 |
| 智能体区 | 「+」内联表单（空提交校验、取消、重开） | ✓ | ✓ | 空提交提示「先写一句话描述它，或者改成手动填写。」 |
| 智能体区 | 「+ → 手动填写」Bot 抽屉（三 Tab、工具/Skills/MCP 子 Tab、创建保存） | ✓ | ✓ | 创建成功后左栏新增 Bot；未访问设备中心时无样式见 P1-6 |
| 智能体区 | Bot 行点击 / 右键「打开私聊」「新开对话」 | ✗ | ✗ | 静默无反应，见 P1-4 |
| 智能体区 | Bot 右键「引用到对话」 | ✓ | ✓ | 输入框插入 `@Bot 名` 并关闭菜单 |
| 智能体区 | Bot 右键「历史对话」弹窗 | ✓ | ✓ | 空态「还没有更早的对话。」；关闭按钮/ESC 均可关 |
| 智能体区 | Bot 右键「查看记忆」弹窗（搜索/整理/导出/迁移包/关闭） | ✓ | ✗（P2-6 溢出） | 空态与搜索正常；三个动作点击有 notice「已整理」；移动端横向溢出见 P2-6 |
| 智能体区 | Bot 右键「编辑 Bot」（加载/改名保存/复制 Bot ID） | ✓ | ✓ | 保存后列表刷新；复制 ID 剪贴板为真实 Bot UUID |
| 智能体区 | Bot 编辑抽屉「删除」+ 确认弹窗 | ✗ | ✗ | 确认弹窗被 top layer 遮挡无法点击，见 P1-5 |
| 智能体区 | Bot 行记忆图标按钮 | ✓ | ✓ | 可打开记忆弹窗并 ESC 关闭；尺寸 27×22 偏小见 P2-3 |
| 左栏顶部 | 项目区折叠/展开 | ✓ | ✓ | 高度变化正常 |
| 左栏顶部 | 项目区刷新按钮 | ✓ | ✓ | 触发 list_sessions 无报错 |
| 左栏顶部 | 项目区「+」新建菜单 | ✓ | ✓ | 实测 5 项：新建对话/新建 CLI 对话/打开本地项目/打开远程项目/新建沙盒；Escape/外点关闭 |
| 项目区 | 新建对话（项目 + 菜单与项目右键菜单） | ✓ | ✓ | 关闭菜单并聚焦输入框 |
| 项目区 | 新建 CLI 对话弹窗 | ✓ | ✓ | 选项列表、重新检测、关闭按钮与 ESC 均可关；桌面/移动均未超视口 |
| 项目区 | 打开本地项目选择器 | ✓ | ✓ | 页签、上级目录（`..` 进入 `/tmp/pw_left_supp_work`）、新建文件夹行、关闭按钮与遮罩均可 |
| 项目区 | 打开远程项目选择器 | ✓（落回本地） | ✓（落回本地） | 当前引擎无 remoteSsh，静默显示本地页签，见 P2-7 |
| 项目区 | 新建沙盒弹窗 | ✓ | ✓ | 模式卡片切换、路径/名称输入、ESC 关闭；移动端 342×613 不溢出 |
| 左栏顶部 | 面板折叠/展开按钮（桌面 `.panel-collapse-btn`） | ✓ | — | 折叠为 24×24 rail，可恢复 |
| 筛选 | 输入筛选、清空按钮、Escape 清空 | ✓ | ✓ | 过滤与空态提示正常（仅搜已加载会话见 P2-1） |
| 项目行 | 展开/收起项目 | ✓ | ✓ | 子行显隐、滚动位置正常 |
| 项目行 | 「…」按钮 / 右键菜单 | ✗（被覆盖见 P1-2） | ✓ | 移动端 28×28 可点；项目菜单含新对话/折叠或展开/上移或下移/复制路径/从最近项目移出，桌面右键可完整操作 |
| 项目行 | 项目菜单动作（新对话/折叠展开/上移下移/复制路径/打开项目/移出） | ✓ | ✓ | 上移下移可恢复顺序；复制路径剪贴板为项目绝对路径；移出无二次确认并直接移除 |
| 项目行 | 悬停新对话/新建 CLI/移出项目 | ✓（移出二次确认正常） | —（隐藏） | 新对话在隐藏引擎环境下不产生左栏行，属环境限制 |
| 项目行 | 长按 480ms 打开项目菜单 | — | ✓ | 菜单 fitsViewport，无横向溢出 |
| 会话行 | 行主点击切换会话 | ✓ | ✓ | 移动端点击后抽屉自动关闭并切换 active |
| 会话行 | 「…」更多按钮 | ✗（被覆盖见 P1-1） | ✓ | 移动端 28×28 可点，打开 9 项菜单（重命名/钉住/子代理置灰/归档/删除/复制 ID/路径/链接/引用到随手问） |
| 会话行 | 悬停重命名铅笔 | ✓ | —（隐藏） | 已命名会话正常；未命名初始空见 P2-2 |
| 会话行 | 悬停删除按钮 + 二次确认 | ✓ | —（隐藏） | 第一次变「确认删除」，mouseleave 重置，第二次实际删除 |
| 会话右键菜单 | 重命名（含超长/特殊字符） | ✓ | ✓ | 特殊字符按纯文本渲染，无 XSS |
| 会话右键菜单 | 置顶/取消置顶 | ✓ | ✓ | 置顶徽章显示，项目收起时置顶行仍显示 |
| 会话右键菜单 | 归档/取消归档 | ✓ | ✓ | 归档分组「已归档 (1)」可展开 |
| 会话右键菜单 | 删除（菜单内二次确认） | ✓ | ✓ | 菜单项变「确认删除」后生效 |
| 会话右键菜单 | 复制对话 ID / 复制会话文件路径 / 复制会话链接 | ✓ | ✓ | 剪贴板实测分别为 `sess-a-26`、完整 `.jsonl` 路径、`http://127.0.0.1:18799/#s=sess-a-26`；无 toast 反馈但无报错 |
| 会话右键菜单 | 引用到随手问 | ✓（弹窗打开但引用 404） | ✓（弹窗打开但引用 404） | 见 P1-7；引用到输入框因 universal 引擎 `conversationRef=false` 不显示，未测 |
| 会话右键菜单 | 关闭子代理项 | ✓ | ✓ | 无子代理时置灰不可点 |
| 会话行内 | 空名重命名取消/回车 | ✓ | — | 空名回车保持原名并退出编辑 |
| 会话行内 | 重命名中点击其他行 | ✓ | — | 先提交当前重命名再切换会话 |
| 项目子列表 | 显示更多 | ✗（逻辑见 P1-3） | ✗（同逻辑） | 26 条会话场景下首屏 6 行 → 点击一次 11 行；多页逻辑问题仍见 P1-3 |
| 项目子列表 | 收起按钮 | ✓ | ✓ | 行数从 53 回到 6（含置顶） |
| 文本显示 | 超长标题省略号、长路径项目名省略号 | ✓ | ✓ | 不换行、不撑开布局（ellipsis 生效） |
| 文本显示 | 特殊字符标题 | ✓ | ✓ | `<img onerror>` 等作为文本显示 |
| 大量会话滚动 | 滚动到底部、最后一行可见性 | ✓ | ✓ | 桌面 scrollHeight 1683 / client 611；移动 1689 / 725，末行 bottom 769 ≤ 844 |
| 菜单定位 | 会话/项目/工作区菜单在视口内 | ✓ | ✓ | 最后一行右键菜单 bottom 836 ≤ 844，无裁切 |
| 移动端抽屉 | 遮罩点击关闭 | — | ✓ | 点击遮罩后抽屉关闭 |
| 移动端抽屉 | 会话行点击后自动关闭 | — | ✓ | App.tsx panelSend 自动 setDrawer(null) |
| 主题 | 亮色/暗色按钮 hover 可见性 | ✓ | ✓ | 功能正常，弱文字对比度见 P2-5 |

---

## 5. 受限未测项

1. **设备中心浮层 / 远程设备**：未绑定 Hub 与远程设备，`BrandDeviceMenu` / 设备浮层未渲染，无法验证跨设备入口、远程项目切换与设备状态显示。
2. **真实模型流式与运行中对话行**：临时环境未配置模型 API 密钥，未产生真实的流式会话、子代理嵌套行、`elsewhere` 行与运行中动画；相关行样式仅做源码静态审查（确认共享 P1-1 规则）。
3. **分叉/工作树相关入口**：当前左栏未发现「分叉」按钮（会话菜单无分叉项），未测；若入口位于其他面板不在本次左栏范围。
4. **远程 SSH 工作区真连接**：当前 AGY/ACP 通用引擎 `remoteSsh=false`，仅验证了「打开远程项目」落回本地页签（P2-7），未验证支持 remoteSsh 引擎下的 SSH 表单与连接流程。
5. **Bot 删除与记忆数据落盘**：删除确认被 P1-5 阻断，未验证确认后的删除结果与 `bot-agents/<id>` 清理；记忆弹窗仅验证空态与按钮点击，未验证有记忆条目时的删除/晋升/导出文件内容。
6. **其他主题**：仅实测 `white` 与 `aetheris` 两套主题，其余主题未逐一验证对比度。
7. **真机 WebView/移动浏览器**：仅用 Playwright 模拟 `390×844` 触屏环境，未在真实 iOS/Android 设备上验证安全区、软键盘与手势返回。

---

## 6. 清理确认

- 两轮隔离服务（端口 18799）均已终止整棵进程树，`/api/health` 连接失败（端口已释放）；
- 首轮 `/tmp/pw_left_audit_*` 与补测 `/tmp/pw_left_supp_*`（脚本、隔离 HOME/数据目录/工作区、截图、结果 JSON）已全部删除；
- 仓库 `/projects/len-deck-dev` 未做任何修改，`git status -s` 为空（0 行）。
