# 手机浏览器 UI 稳定性精简改进方案

> 状态：草案（已按源码 review 与 Android Chrome / iOS Chrome 主场景精简修订，尚未实施）
> 目标：在不更换前端框架、不迁移 Tailwind、不动 `themes/` 主题文件的前提下，用最小改动解决手机浏览器（主力 Android Chrome + iOS Chrome）上最影响体验的两类问题：**触屏开弹窗抢焦点**与**输入/软键盘视口稳定性**。

## 1. 背景与原则

- **主场景**：日常主力为 **Android Chrome**，iOS 侧同样使用 **iOS Chrome**（底层为 WKWebView / WebKit，聚焦 `< 16px` 输入框同样会触发整页缩放）；不以 iOS Safari 全屏 PWA 为主场景。
- **实施原则**：**只做高 ROI、低回归风险的改动**；分两批独立交付与回滚；严格遵守仓库既有单源与守卫单测，不做无收益的大范围样式重构。

## 2. 实测现状（基线）

| 检查项                    | 现状证据                                                                                                                                                                                                                                                                                                                                           | 结论                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| 1. 弹窗触屏打开抢焦点     | 已有单源 `web/src/touch-device.ts:7-27`（`detectTouchFirstDevice` / `isTouchFirstDevice`，含 `tests/unit/touch-device.test.ts` 守卫）与动态触屏类 `html.touch-ui`（`web/src/main.tsx:183-197`）。但 15 处弹窗/模态框入口仍无条件 `autoFocus` 或 `.focus()`；另有 2 处（`TermXterm.tsx:113,405`、`LeftPanel.tsx:1010`）仍写裸 `(pointer: coarse)`。 | **高痛点，须优先收口**                    |
| 2. 触屏输入框字号 ≥16px   | `web/src/styles.css:9067` 已有 `.inputbox textarea { font-size: calc(16px * var(--ui-font-scale, 1)); }`（`--ui-font-scale < 1` 时仍会低于 16px），弹窗/搜索/设置页输入框缺少 `>= 16px` 兜底；同时存在紧凑控件（如 `33px` 高双行盒 `.goalbar-round input`，受 `tests/unit/goalbar-mobile-css.test.ts:119-145` 守卫）。                             | **高痛点（影响 iOS Chrome），须精准兜底** |
| 3. 软键盘弹起时的弹窗高度 | `web/index.html:6` 已有 `interactive-widget=resizes-content`，`web/src/hooks/useAppHostBridges.ts:202-205` 已写入 `--vv-height`，`web/src/styles.css:9108` 的 `.fp` 已使用 `var(--vv-height, 100dvh)`；但 `web/src/styles.css:8946,9094,9103` 的 `.dd-menu` / `.dialog-inline` / `.modal` 仍写死 `55vh` / `94vh`。                                 | **顺手可修，低风险高收益**                |

## 3. 分批实施计划

### 批次 A（P0，极低风险）：触屏打开弹窗不抢焦点

- **目标**：避免在 Android Chrome / iOS Chrome 中点击打开弹窗、模型选择器、目录浏览器、插件输入框等时自动拉起软键盘遮挡半屏。
- **方案**：
  - 统一复用 `web/src/touch-device.ts`（`detectTouchFirstDevice()`），**不要**误用 `web/src/use-coarse-pointer.ts:8`（含 `max-width: 640px`，会在桌面窄分栏误禁聚焦）。
  - **在弹窗打开时机实时判定**（不要在模块顶层写死 `const IS_TOUCH = detectTouchFirstDevice()`），并在封装函数（如 `shouldAutoFocus()`）中同时检查 `document.documentElement.classList.contains("touch-ui")`（兜底误报 `hover`/`pointer` 媒体查询的手机浏览器，并允许外接鼠标后恢复聚焦）。
  - **需覆盖的 `autoFocus` / `autoFocusSearch` / `ref.focus()` 入口**：
    - `web/src/components/Dialog.tsx:338`
    - `web/src/components/ModelPickerModal.tsx:115`
    - `web/src/components/ModelCandidatePickerModal.tsx:90`
    - `web/src/components/LocalBots.tsx:682`
    - `web/src/components/SandboxModal.tsx:294`
    - `web/src/components/NativeCliCreateModal.tsx:313`
    - `web/src/App.tsx:1416`（插件输入弹窗 `pluginDialog.kind === "input"`）
    - `web/src/components/GroupWebhooks.tsx:750`（新建/编辑 Webhook 弹窗）
    - `web/src/components/TerminalPanel.tsx:795`（快捷命令表单）
    - `web/src/components/AppDialog.tsx:129`（仅 `current.kind === "prompt"` 输入框）
    - `web/src/components/scm/ScmCommandPalette.tsx:48`
    - `web/src/components/DirectoryBrowser.tsx:214`
    - `web/src/components/QuickAskPopover.tsx:425`（打开浮窗时）
    - `web/src/components/TuiOverlayModal.tsx:90`（`term.focus()`）
    - `web/src/components/GroupSteerModal.tsx:57,67`（移除模块顶层 `IS_TOUCH`，统一改用实时 `shouldAutoFocus()`）
  - **顺手统一既有散落判定**：将 `web/src/components/TermXterm.tsx:113,405` 的裸 `(pointer: coarse)` 统一收敛到 `touch-device.ts`，避免 Windows 触屏本被误判。
  - **明确排除（保持自动聚焦，不应屏蔽）**：
    - `web/src/components/Dialog.tsx:389`：用户主动点「带说明拒绝」后才渲染；
    - `web/src/components/ChatInput.tsx:1064`、`web/src/components/AppDialog.tsx:135`：聚焦 `<button>`，不弹软键盘；
    - `web/src/components/SettingsModal.tsx:754,762`：`Ctrl/Cmd+K` 与 `/` 键盘快捷键回调；
    - `web/src/components/canvas/CanvasToolbar.tsx:126,133`：用户主动点重命名/新建画布；
    - `web/src/components/DevicePanel.tsx:219`：备注保存失败后的纠错回焦；
    - `web/src/components/DeviceGroupManager.tsx:700`：用户主动点重命名群组（`isRenaming`）后才渲染；
    - `web/src/components/DirectoryBrowser.tsx:743,1184`：用户主动点新建目录；
    - `web/src/components/QuickAskPopover.tsx:233,432`：用户主动点重置/展开输入框；
    - 其他用户主动触发的内联编辑/重命名输入框。

### 批次 B（P1，低风险）：触屏主输入框 `>= 16px` + 弹窗高度对齐 `--vv-height`

- **目标**：
  1. 防止 iOS Chrome（WKWebView）聚焦 `< 16px` 输入框时触发页面自动放大。
  2. 防止 Android Chrome 弹起软键盘时，写死 `vh` 的弹窗/下拉菜单高度超出可视视口。
- **方案**：
  1. **精准版输入框 `>= 16px` 兜底**：
     - **禁止**在 `@layer shell` 下用宽泛元素选择器 `input, textarea, select`——`shell` 层高于 `base`/`theme`/`drawer`，会直接压爆 `@layer base` 的紧凑控件（如 `33px` 高双行盒 `.goalbar-round input`，受 `tests/unit/goalbar-mobile-css.test.ts:119-145` 守卫）及内联重命名框，也会误伤非文本 `input`。
     - 在触屏条件下（`html.touch-ui` 或 `@media (pointer: coarse)`）仅对弹窗、搜索栏、设置页等主文本输入框（白名单选择器或精确排除非文本 `input` 与 `.goalbar-round` / `.term-tab-rename-input` 等紧凑控件）应用 `font-size: max(16px, calc(... * var(--ui-font-scale, 1)))`。
     - 将 `web/src/styles.css:9067` 的 `.inputbox textarea` 同步升级为 `max(16px, calc(16px * var(--ui-font-scale, 1)))`，避免 `--ui-font-scale < 1` 时在 iOS Chrome 下重新跌破 16px。
  2. **弹窗高度对齐 `--vv-height`**：
     - 将 `web/src/styles.css:8946`（`.dd-menu { max-height: 55vh }`）、`web/src/styles.css:9094`（`.dialog-inline { max-height: 55vh }`）、`web/src/styles.css:9103`（`.modal { max-height: 94vh }`）参照 `web/src/styles.css:9108` 的 `.fp` 写法，改为基于 `var(--vv-height, 100dvh)` 计算上限。

## 4. 明确不做（精简裁撤项）

- **不做 `viewport-fit=cover` 与四边安全区改造**：Android Chrome 与 iOS Chrome 浏览器模式下地址栏/系统栏本就在安全区外，非 iOS Safari 全屏 PWA 收益极低；强开会引入 `.app` 横屏左右安全区、20+ 全屏 `fixed` 容器（`.modal-backdrop`、`.img-lightbox`、`.file-diff-fullscreen-backdrop` 等）及 `black-translucent` 浅色状态栏文字对比度等大面积回归风险。
- **不做 `::after` 伪元素统一扩热区**：全站顶栏/按钮已大量占用 `[data-tip]::after`（`web/src/styles.css:1217-1295`），伪元素方案易冲突且存在相邻热区重叠风险；后续遇到具体难点的按钮直接调整其自身 `padding`/尺寸即可。
- **不做批量 `:hover` 迁入 `@media (hover: hover)`**：仓库 `web/src` 实测裸 `:hover` 629 处（全部 `:hover` 721 处中含 68 处已在媒体查询内与 `touch-ui.css` 20 处），且 `themes/` 另有 157 处裸 `:hover`（位于 `@layer theme`）；顶栏/底栏/状态栏/侧栏 dock 已由 `web/src/styles/touch-ui.css`（61 行）兜底。后续遇到具体粘手按钮按需单点补修，且须注意不破坏 `tests/unit/composer-pressed-css.test.ts:114-118` 与 `tests/unit/topbar-overflow-menu.test.ts:24-26`。
- **不做 Tailwind 迁移 / 独立 RN App / 引入 `@base-ui/react`**。

## 5. 验证与验收标准

每批改动完成后按以下清单验证：

1. **静态检查与守卫单测**：
   - `npx prettier --write <改动文件>`
   - `npm run typecheck`
   - `npx vitest run tests/unit/touch-device.test.ts tests/unit/css-layers.test.ts tests/unit/css-tokens.test.ts tests/unit/goalbar-mobile-css.test.ts tests/unit/text-wrap.test.ts tests/unit/overlay-stack.test.ts tests/unit/messages-behind-composer.test.ts`（及改动直接关联的单测）
2. **Playwright 自动化验证**（桌面 1440×900、桌面窄分栏 ≤640px、触屏模拟 `hasTouch: true` + `(pointer: coarse)` + `(hover: none)`）：
   - 桌面宽屏与窄分栏下，弹窗/模型选择器打开后 `document.activeElement` 仍自动落入输入框；
   - 触屏模拟下，打开批次 A 所列弹窗后 `document.activeElement` 不落入输入框；点击「带说明拒绝」或主动新建/重命名后仍正常聚焦；
   - 触屏模拟下，批次 B 覆盖的主输入框 `getComputedStyle(el).fontSize >= 16px`，且 `--ui-font-scale` 设为 `0.85` / `1.2` 时 `.goalbar-round` 与工具栏无溢出、不裁切。
3. **真机抽查**（Playwright 无法替代）：
   - **Android Chrome**：打开上述弹窗不自动弹软键盘；弹起软键盘时 `.modal` / `.dd-menu` / `.dialog-inline` 不被顶出可视区；
   - **iOS Chrome**：聚焦弹窗、搜索与设置页主输入框时不触发整页自动放大。
