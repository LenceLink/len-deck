# Phase 1 · 全平台操控体验与输入协议升级（含 P0 后端快修）

> 所属总规划：[`README.md`](./README.md) · **优先级：P0（立即实施）**
> 目标：在不破坏现有桌面架构与向后兼容性的前提下，一次性补齐**手机浏览器触控、PC 浏览器操控、未来 App 能力桥、鼠标侧键（3/4）与横向滚轮（`deltaX`）**，并顺带修复 **Linux `xdotool` 高频移动卡顿**与 **macOS H.264 编码 Profile** 两处 P0 后端短板。

### 本阶段核心参考与取舍边界

| 优先级                 | 参考项目（协议）                                              | 精确参考路径                                                                                    | 本阶段借鉴要点                                                                                                                                                                                                                        | 明确不要学 / 禁令                                                |
| ---------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **主参考 · 手机交互**  | **`alma`**（MIT）                                             | `/projects/remote-desktop-refs/alma/android-native/app/src/main/java/me/yetone/alma/artifacts/` | `ScreenMouse.kt`（竖屏下置触控板、smoothstep 滤波加速、跟光标、惯性滑行+触停、1× 吸附、首次引导、阴影光标）、`AnchorDrag.kt`、`ScreenScrollStrip.kt`、`ScreenTapMark.kt`、`ScreenQuickRow.kt` & `ScreenKeys.kt`、`ScreenWindowOrb.kt` | 不搬其 GDI/JPEG 或 XGetImage 底层；不做虚拟显卡竖屏驱动          |
| **主参考 · PC 浏览器** | **`selkies`**（MPL-2.0 · 仅参考思路，独立实现）               | `/projects/remote-desktop-refs/selkies/web/selkies-web-core/lib/input.ts`                       | 无参 `navigator.keyboard.lock()`、`requestPointerLock({ unadjustedMovement: true })`、统一 IME 组合态、分数滚轮累积、捏合防误缩放                                                                                                     | 不拷贝原文件；不搬其容器后端协议                                 |
| **微算法补充**         | **`guacamole-client`**（Apache-2.0） / **`noVNC`**（MPL-2.0） | `guacamole-common-js/.../Mouse.js:852-1150`；`noVNC/core/input/gesturehandler.js`               | 1/2/3 指点击、250 ms 双击按住拖拽、50 ms 双指夹角防捏合/滚轮误判                                                                                                                                                                      | 不搬 VNC/Guacd 协议栈                                            |
| **参数对照**           | **`sunshine`**（GPL-3.0 · ⚠️ 仅参考参数，禁拷源码）           | `/projects/remote-desktop-refs/sunshine/src/platform/macos/vt_encoder.mm`                       | macOS VideoToolbox High/Main Profile 参数核对                                                                                                                                                                                         | **严禁拷贝源码**；不引入 RustDesk 悬浮虚拟鼠标（防手机 UI 臃肿） |

---

## 1. 设计红线与架构原则

1. **按输入源实时分流，PC 端零回归**：鼠标/触控笔（`pointerType !== 'touch'`）零延迟直通，不经过触控手势延迟或防抖；手机专属 UI 默认仅在触屏环境（`pointer: coarse` 或收到 `touch` 事件）显示，桌面端保持清爽（支持在设置中手动开关以兼容触屏笔记本）。
2. **协议与旧版 Windows 系统服务严格向后兼容**：
   - 前端仅在服务端 `ready` 声明 `extendedInput: true` 时才发送 `button: 3/4` 和 `wheel.deltaX`；即使支持，`deltaX === 0` 时也省略 `deltaX` 字段。
   - **保持存量 `ready` 载荷零破坏**：`Capture` 句柄新增可选只读属性 `extendedInput?: boolean`，仅当后端实际支持时为 `true`（`desktop.ts` 按 `...(capture?.extendedInput ? { extendedInput: true } : {})` 条件输出，未声明该字段的模拟/旧后端不附加该键，避免破坏 `tests/unit/device-desktop-relay.test.ts:341` 的精确 `toContainEqual({ type: "ready", dynamicQuality: false })` 断言）。
   - Windows 后台服务 `PiDesktopService.exe` 新增与二进制 SHA-256 绑定的能力文件 `extended-input-v1`（沿用 `cursor-v1` / `display-options-v1` 机制，`install.ps1:51` 的 ReparsePoint 校验白名单须同步加入 `'extended-input-v1','extended-input-v1.new'`，并以 `.new` 原子落盘）。未升级旧服务时，Node 端 `desktop-native.ts` 自动裁剪降级且 `extendedInput` 为 `false`；`windows-desktop-service.ts` 与 `desktop-video-encoder.ts`（`startEncodedServiceDesktop` 内部异步启动 `source`）均须同步派生 `extendedInput`，避免首帧前读取未初始化的 `source`。
3. **自包含单工厂函数注入规范（规避 `.toString()` 闭包丢失）**：
   - `desktop.ts:278` 的 CSP 决定前端脚本全部内联。落位 `shared/device-center/` 的 4 个新纯模块必须遵循 `desktopPreferences` / `desktopKeyboard` 既有规范：**导出单一零外部顶层依赖的自包含工厂函数**，注入时配合 `const __name = fn => fn;`，并用 `new Function` 单测验证 `fn.toString()` 独立求值无 `ReferenceError`。
4. **安全、防空、沙箱对齐、存量单测守卫与双语完整**：
   - **沙箱对齐（P0）**：保持 opaque sandbox（无 `allow-same-origin`）与来源校验不变；现网 `server/device-center/path-portal.ts:50`（HTTP CSP `sandbox` 指令）与 `:115`（`<iframe sandbox>`）均缺失 `allow-pointer-lock`（仅 `RemoteDesktopWindow.tsx:260-261` 具备），导致经 Hub/LAN/P2P 门户打开的远程桌面 `requestPointerLock()` 必报 `SecurityError`，须两处同步补齐 `allow-pointer-lock`；同时 `desktop-page.ts:14` 与 `path-portal.ts:115` 的 `<meta name="viewport">` 补 `viewport-fit=cover` 使 `env(safe-area-inset-*)` 在刘海屏/边到边 WebView 生效。
   - **手机浏览器防系统手势劫持（P0）**：`html, body` 与非 `.native` 态 `#screen` / 触控板面板设置 `overscroll-behavior: none; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none`（仅 `#screen.native` 保留 `overflow: auto; touch-action: pan-x pan-y`），彻底阻断 Android/iOS Chrome 下拉刷新断连与画布黑边拖拽误触发页面回弹。
   - **偏好隔离与防空**：新增纯前端 UI 偏好（`touchMode`、`touchPadDock`、`autoHideToolbar`、`pointerLock`、`touchHintSeen`）全部入 `shared/device-center/desktop-preferences.ts` 白名单并带 DOM 防空保护，**严禁混入发往服务端的 WS `configure` 载荷**（现网 `desktop.ts:787` 严格校验 `configure` 仅 5/6 个画质键，多字段会被直接断连）。
   - **存量单测硬边界守卫**：
     - `tests/unit/desktop-video-decoder.test.ts:70-102` 与 `tests/unit/desktop-statistics.test.ts:36` 通过精确函数名切片（`async function decodeFrames()` → `function startVideo(` → `function updateStatistics(` → `function connect()`）在 `node:vm` 中独立执行，**严禁**在这些函数之间插入无关逻辑或在切片内直接读取未做 `typeof !== 'undefined'` 保护的新页面级变量；
     - `tests/unit/device-desktop-relay.test.ts:293-303` 断言 `1166×700` 下 `#toolbar <= 48px`、`390×740` 下 `#toolbar <= 72px` 且 `#screen.height >= viewport.height - maxToolbarHeight`，因此桌面指针环境（未触发触控）不得新增换行工具栏按钮或展示分体触控板压缩 `#screen`。
   - 前端指针事件严格按 3 条互不交叉路径分流：① `pointerType === 'touch'` 独占走 `desktop-touch.ts`；② `document.pointerLockElement === canvas` 独占走增量累加 `(lockX, lockY)` + 本地光标同步（绕开 `point(event)` 与 `setPointerCapture`，因 Pointer Lock 下 `clientX/clientY` 冻结）；③ 常规 PC 鼠标/笔独占走零延迟直通 `pointer()`。
   - 新增 UI 文案全部补齐中英双语字典。

---

## 2. 前端统一操控模块设计

### 2.1 统一视口变换层：`shared/device-center/desktop-viewport.ts`

- **状态模型**：`{ scale: number (1..4), tx: number, ty: number, anchor: 'center' | 'top' | 'bottom' }`。
- **坐标系与 `#cursor-plane` / `.native` 兼容**：
  - `#screen` 内引入 `#stage`（`width: 100%; height: 100%; transform-origin: 0 0`）**仅包裹 `#canvas`** 并施加 `transform: translate3d(tx, ty, 0) scale(scale)`；`#cursor-plane` **保持与 `#stage` 同级**，因 `canvas.getBoundingClientRect()` 天然含 CSS 变换，现有 `imageRect()`、`point()`、`renderCursor()` 坐标系完全一致无二次缩放错位；每次视口更新后同步 `renderCursor()`。
  - **与 `.native`（取消适应窗口）互斥及防滚动条漂移**：适应窗口态（`#screen:not(.native)`）下 `#screen` 改为 `overflow: hidden`（防止 `#stage` 放大后触发原生滚动条改变 `scrollLeft/scrollTop`）；仅进入 `.native` 1:1 滚动模式时恢复 `overflow: auto`、重置视口为 `1×` 并暂停手势缩放；双指缩放时自动切回适应窗口模式。
  - **防下置触控板/软键盘/捏合压低或抖动画质**：`updateQuality()`（`desktop-page.ts:128`）取扣除下置触控板与软键盘前的容器基线尺寸计算 `viewportEdge`，且**绝不在捏合缩放过程中或软键盘弹出时触发 `configure`**（避免频繁重启编码器产生黑屏/IDR 抖动）；横竖屏切换时自动重置/重新钳制视口至 `1×` 居中，并在横屏自动收起分体触控板以让 16:9 画面满屏显示。
- **核心能力**：
  - `zoomAt(nextScale, pivotX, pivotY, vw, vh)`：围绕双指中点/鼠标点缩放并边界钳制。
  - `endPinch()`（对标 Alma `ScreenMouse.kt:492`）：松手时若 `scale < 1.06`，自动吸附回 `1.0×` 居中；快捷栏支持一键 `1× ↔ 2×` 快切。
  - `followNormalizedPoint(nx, ny, ...)`（对标 Alma `ScreenMouse.kt:376-390`）：`scale > 1` 且触控板移光标逼近可视区边缘（`min(56px, viewport/4)`）时平滑平移跟随。
  - `alignForKeyboard('top' | 'bottom')`（对标 Alma `ScreenQuickRow.kt:7-8`）：软键盘弹出时一键翻转对齐画面上半部或下半部。

### 2.2 触控与触控板状态机：`shared/device-center/desktop-touch.ts`

深度融合 `alma`（`ScreenMouse.kt` / `AnchorDrag.kt` / `ScreenScrollStrip.kt` / `ScreenTapMark.kt`）、`guacamole-client`（`Mouse.js`）、`noVNC`（`gesturehandler.js`）与 `selkies`（`input.ts`）：

1. **双模式切换**（偏好 `touchMode?: 'trackpad' | 'direct'`，手机端默认 `'trackpad'`）：
   - **触控板模式（Trackpad）**：
     - 维护归一化虚拟光标 `(vx, vy)`，渲染带柔阴影双色描边指针（黑白底均清晰；开远程指针时复用远程指针）。
     - **平滑低通速度加速 + 缩放精细化**（`ScreenMouse.kt:312-316,396-405`）：
       - 速度一阶低通滤波 `speed = speed * 0.5 + instSpeed * 0.5`；
       - smoothstep 曲线 `SLOW_SPEED=300`、`FAST_SPEED=1400`、`MAX_GAIN=2.5`（`k = clamp((speed-300)/1100, 0, 1)`、`gain = 1 + 1.5*k*k*(3-2*k)`）；
       - 最终位移除以当前视口 `scale`，放大自动变细腻。
     - **手势矩阵**：
       - 单指滑动 → 移动虚拟光标（触发视口跟光标）
       - 单指轻点 → 左键（`button: 0`）；双指轻点（`< 300ms`）→ 右键（`button: 2`）；三指轻点（`< 300ms`，对标 Guacamole `Mouse.js:904-908`）→ 中键（`button: 1`）
       - 双指同向滑动 → 滚轮（支持 `deltaX`）+ **抬手惯性滑行 + 轻触即停**（`requestAnimationFrame` 指数衰减，任意手指落下立刻刹停，对标 `ScreenMouse.kt:409-410,493-496`）
       - 双指捏合 → 视口缩放（`zoomAt` + `endPinch` 1× 吸附）
       - **两种无冲突互补拖拽**（精简掉触控板态的“单指 350ms 长按拖”，避免与双手锚点拖 `>180ms` 静止等待碰撞及拇指停靠误触发）：
         1. **零延迟单指双击按住拖拽（Tap-and-Drag）**（对标 Guacamole `Mouse.js:936-958`，优化点击延迟）：第 1 次轻点抬手**立即**发送左键 `down + up`（单击零 250ms 延迟）；若 `250ms` 内第 2 次按下则发 `down`，迅速抬手即自然完成双击，若移动超出阈值则保持按住进入拖拽直至抬手发 `up`；
         2. **双手锚点接力拖拽（AnchorDrag）**（Alma `AnchorDrag.kt:6-35`）：一指按住 `> 180ms` 锚定左键，二指滑动拖拽且中途可抬起再放回（`MoverBack`）接力，一指抬起才发 `up`（竖屏分体触控板模式下，底部的实体「左键」按钮按住同样可配合另一指直接拖拽）。
     - **首次手势引导浮层**（对标 `ScreenMouseHint`）：首次进入触控板在角落浮现简短手势速查卡片，点击或 5 秒自动消隐并写入 `touchHintSeen: true`。
   - **竖屏分体「上画面 + 下触控板」**（偏好 `touchPadDock?: boolean`，触屏竖屏默认开，横屏自动收起）：下半区独立触控板面板（带左/右键与关闭 `×`，底边适配 `var(--rd-safe-bottom, env(safe-area-inset-bottom, 0px))`），手指不挡画面；关闭后全屏直接作触控板。
   - **直点模式（Direct）**：单指轻点左键（带涟漪提示）、长按 450ms（圆环进度）右键、按住拖动左键拖拽、双指缩放与惯性滚轮。
2. **双指防误判 + 防系统返回冲突的边缘滚轮条带 + 全端分数滚轮余数累积**：
   - 50ms 判定窗口区分捏合 `spread` 与滚轮 `travel`（对标 `noVNC/gesturehandler.js` + `ScreenMouse.kt:515-526`）。
   - **边缘滚轮条带避让系统手势**（对标 `ScreenScrollStrip.kt`）：Android/iOS 全屏右边缘 20px 属于系统侧滑返回热区，因此默认仅内嵌在**竖屏分体触控板右侧内边缘**启用；全屏浮层模式可选开启并要求纵向斜率门控（`|dy| > 1.5 * |dx|`）防误触浏览器返回。
   - 触控滚轮与**桌面端精密触控板双轴滚轮**统一启用 `deltaX/deltaY` 分数余数累积（对标 `selkies/input.ts:58-62`，反向或静置 300ms 清零），防小步长触发 Linux 整数格跳屏。
3. **生命周期清理**：`reset()` 接入 `release()`、`stop()`、`pointercancel`、模式切换与只读切换，取消惯性滑行并强制补发拖拽 `up` 防左键卡死。

### 2.3 虚拟快捷键盘与统一 IME 宿主：`shared/device-center/desktop-virtual-keys.ts`

1. **贴键盘悬浮玻璃快捷栏 + 「更多键」折叠面板**（对标 Alma `ScreenQuickRow.kt` & `ScreenKeys.kt`）：
   - 同时监听 `window.visualViewport` 的 `resize` 与 `scroll` 事件动态计算键盘抬升量 `keyboardInset = Math.max(0, window.innerHeight - visualViewport.height - visualViewport.offsetTop)`（适配 `var(--rd-safe-bottom, env(safe-area-inset-bottom, 0px))`），当 `visualViewport.scale === 1 && offsetTop > 0` 时主动归零页面滚动避免顶栏被顶出屏；同步暴露 CSS 变量 `--quickbar-height` 使 `#clipboard-transfer-status` 抬高不遮挡。
   - **主栏**：呼出/收起键盘、触控板/直点切换、`1× ↔ 2×` 缩放快切、软键盘顶/底视图翻转、**一键粘贴本机剪贴板**（**重要沙箱约束**：远程桌面处于 opaque iframe `origin === 'null'` 时 Chrome 必然拒绝直接调用 `navigator.clipboard.readText()`，故优先走 `DesktopHostCapabilities.readClipboardText()` 经可信外层 / Capacitor / Electron 读取后发 `{ type: "text" }`，仅在顶级安全上下文直调 Clipboard API；均不可用时自动触发既有 `desktop-clipboard-show` 或展开 `#text-panel`）、粘滞修饰键（`Ctrl/Alt/Shift/Win·⌘`，单击一次生效、双击常驻锁定）、高频键（`Esc/Tab/Enter/Backspace/Del/↑↓←→`，**方向键/`Backspace`/`Del` 支持 380ms 首延迟 + 60ms 长按连发**，抬手/取消/失焦必清）、常用组合（`Ctrl/⌘ + C/V/Z`、`Alt/⌘ + Tab`）。
   - **「更多键」折叠面板**：补齐 `F1–F12`、`Home`、`End`、`PgUp`、`PgDn`、`Ins` 及全选/剪切/保存/查找/重做。
2. **PC 与手机统一 IME 上屏（含 Android 空框退格哨兵与 iOS 防自动缩放）**：
   - `#screen` 内放置隐藏 `<textarea id="ime-proxy">`，固定 `position: fixed; top: 0; left: 0; width: 1px; height: 1px; opacity: 0; pointer-events: none; font-size: 16px`（**`font-size: 16px` 严禁缩小**，否则 iOS Safari/Chrome 聚焦时强制放大页面；固定在 `top: 0` 并用 `focus({ preventScroll: true })` 防视口跳动），关闭 `autocapitalize/autocorrect/spellcheck`。
   - **PC 端**：点击画布直接聚焦 `#ime-proxy`，物理键走 `desktopKeys.key(...)`，中文组合态由浏览器原生激活并在 `compositionend` 发 `{ type: "text" }` 后重置代理框（注意对 `inputType === 'insertCompositionText' / 'insertFromComposition'` 去重，避免与 `compositionend` 重复上屏）；保留 `#canvas` 监听兼容存量单测，`release()` 仅在焦点离开 `{canvas, imeProxy}` 时触发。
   - **手机端**：触碰画布绝不弹键盘，仅点「键盘」键聚焦；兼容安卓软键盘（`code === ""` / `Unidentified` / `keyCode === 229`）：
     - **哨兵字符保退格**：非组合态下在 `#ime-proxy` 内常驻 1 个哨兵空格（`" "`，光标置位 `1`），解决 Android Chrome / Gboard 在空输入框按 Backspace 不触发 `beforeinput(deleteContentBackward)` 的经典坑；删除哨兵即发 `Backspace` 并立即回填哨兵，新增字符扣除哨兵差值发 `{ type: "text" }`，`insertLineBreak` 发 `Enter`。

### 2.4 PC 浏览器端商业级增强（合入 `desktop-page.ts`）

1. **全屏全键 Keyboard Lock（顶级生效 + iframe 诚实降级）+ 实用系统快捷键菜单**：
   - 监听 `fullscreenchange`：全屏且非只读时调用无参 `navigator.keyboard?.lock()`（对标 `selkies/input.ts:8238`，覆盖全部可锁系统键）；**仅在 Promise resolve 后**展示“键盘已锁定，长按 Esc 退出”，iframe 中拒绝时静默降级并在快捷键菜单提示“点独立标签页全屏可锁系统键”；退出全屏、切只读或 `stop()` 时调用 `navigator.keyboard?.unlock()` 并隐藏提示。
   - 实用快捷键菜单仅放三端/目标系统真实有效组合：`Alt+Tab`（Mac `⌘+Tab`）、`Win/⌘`、`Ctrl+Shift+Esc`、`Alt+F4`、`Win+D`（不含无效的 `Ctrl+Alt+Del` 与无三端映射的 `PrtSc`）。
2. **修复现网 PC 同鼠标多键并发按下 Bug + 侧键防误后退 + 可选 Pointer Lock**：
   - 修复 `desktop-page.ts:505` 的 `if (activePointer !== null) return;` 导致的左键按住时吞掉右键/中键/侧键问题：对鼠标仅在 `activePointer === null` 时建立 capture，允许同 `pointerId` 多键并发直到 `event.buttons === 0` 才释放。
   - **防 Chrome 鼠标侧键（3/4）触发浏览器前进/后退断连**：除 `pointerdown` 允许 `button ∈ [0..4]`（受 `extendedInput` 门控）外，还必须在画布的 `mousedown`、`mouseup`、`auxclick` 上对 `event.button === 3 || event.button === 4` 执行 `event.preventDefault()`，彻底拦截桌面 Chrome 默认历史翻页。
   - 「桌面设置」新增可选「锁定鼠标在画面内（Pointer Lock）」（默认关）：开启后点击画面请求 `Promise.resolve(canvas.requestPointerLock({ unadjustedMovement: true })).catch(...)`（降级无参并吸收 Chrome 退出后 ~1.3s 冷却期 `SecurityError`，不自动关掉用户开关）；进入锁定瞬间从**当前已知归一化坐标**初始化 `(lockX, lockY)` 防光标跳变，将 `movementX/movementY` 按 `imageRect()` 尺寸归一化累加发绝对坐标；监听 `pointerlockchange` 与 `pointerlockerror`，退出时自动 `release()` 防按键卡死。
3. **修饰键失步自愈（兼容跨系统映射与存量单测）**：PC 切窗回来后，每次普通键 `keydown` 前仅当浏览器事件对应布尔位**显式为 `false`**（`typeof event.ctrlKey === 'boolean' && !event.ctrlKey`，兼容 `tests/unit/desktop-keyboard.test.ts` 未传这些字段的入参）时，按 `desktopKeys` 内部 `held` 记录的**物理键侧**（转换前 `Control*/Meta*/Alt*/Shift*`）核对并补发 `up` 纠偏。
4. **标签页切后台再切回后的 WebCodecs 自动恢复（P1 关键稳定性）**：现网 `desktop-page.ts:533` 仅在切回前台时跑 `scheduleRecovery()`（断线重连），但 Chrome 切后台或手机锁屏切回时可能挂起/回收硬件 `VideoDecoder` 导致画面假死甚至触发服务端 15s `ackMs` 断连；须在 `visibilitychange` 回到 `!document.hidden` 且处于 `videoMode` 时检查 `videoDecoder?.state !== 'configured'` 则直接 `startVideo(videoCodec, true, videoState.framed)` 重建解码器，否则调用 `videoState.recover()` 主动拉取新 IDR 帧恢复播放。
5. **全屏自动隐藏工具栏 + 手机悬浮球（报错必显）**：PC 全屏收起 `#toolbar` 为顶部细拉手（同步 `--toolbar-height: 0px` 防 `#statistics` 悬空）；任意 `<details>` 展开、焦点在工具栏内或报错时**锁定禁收起**；手机窄屏/横屏收起为可拖拽悬浮球（对标 `ScreenWindowOrb.kt`），连接报错或重连中时自动为悬浮球打红点并展开顶部轻提示条，避免手机端静默卡画面。
6. **触控板捏合防误缩放 & 偏好扩展**：拦截 `wheel` 中 `event.ctrlKey === true` 转为画布缩放（可勾选透传给远端）；`desktop-preferences.ts` 白名单新增 `touchMode`、`touchPadDock`、`autoHideToolbar`、`pointerLock`、`touchHintSeen`。

### 2.5 预留未来原生客户端（Capacitor 手机 App / Electron 壳）能力桥：`shared/device-center/desktop-host-bridge.ts`

> **架构关键点**：远程桌面页（`desktop-page.ts`）在大多数场景下运行于 **opaque sandbox iframe（`origin === 'null'`）** 中，既无法直接访问 `window.Capacitor` / `window.piDesktop`，也会被浏览器拦截 `navigator.clipboard.readText()` 与 `navigator.wakeLock.request()`。因此宿主桥采用「**统一接口 + 两种传输实现**」：独立标签页（`parent === window`）直走 Web 默认实现；嵌套在 `RemoteDesktopWindow.tsx` / `path-portal.ts` 内时走来源校验的 `postMessage`（`desktop-host-request` / `desktop-host-response` / `desktop-host-event`），由可信外层在 Web / Capacitor（`mobile/src/main.tsx`）/ Electron（`desktop/preload.cts`）中分别落地。

```ts
export interface DesktopSafeAreaInsets {
	top: number;
	right: number;
	bottom: number;
	left: number;
}
export interface DesktopHostCapabilities {
	haptics(kind: "tap" | "context" | "toggle" | "lock"): void;
	setImmersive(enabled: boolean): Promise<boolean>;
	setKeepAwake(enabled: boolean): Promise<void>;
	/** 经可信宿主读取本机剪贴板纯文本（突破 opaque iframe 限制；Capacitor/Electron 可直读系统剪贴板）。 */
	readClipboardText(): Promise<string | null>;
	/** 锁定/释放屏幕方向（Web 全屏走 screen.orientation.lock，Capacitor 走原生插件；不支持返回 false）。 */
	lockOrientation(mode: "any" | "landscape" | "portrait"): Promise<boolean>;
	/** 订阅宿主安全区与返回键事件（解决 Android WebView env(safe-area-inset-top)==0，见 mobile/src/main.tsx:46，以及 Android 物理返回键逐层关闭）。 */
	getSafeAreaInsets(): DesktopSafeAreaInsets;
	onHostEvent(
		listener: (event: { type: "safe-area"; insets: DesktopSafeAreaInsets } | { type: "back" }) => void,
	): () => void;
	/** 可选：Electron 壳捕获系统快捷键/鼠标侧键（抑制 Ctrl+W/Ctrl+R/app-command 后退）；纯 Web 为空操作。 */
	setShortcutCapture?(enabled: boolean): Promise<boolean>;
}
```

Web 默认：`navigator.vibrate?.(...)` / Fullscreen API / `navigator.wakeLock?.request('screen')`（仅安全顶层或已授权上下文） / `navigator.clipboard?.readText()`（仅安全顶层） / `screen.orientation?.lock?.(...)` / 零值安全区回退到 CSS `env(safe-area-inset-*)`。未来接入 Capacitor App 或 Electron 壳时，**零改动 `desktop-page.ts` 与所有 `shared/device-center/` 交互模块**，仅在 `RemoteDesktopWindow.tsx` / `mobile/src/main.tsx` / `desktop/preload.cts` 实现宿主侧适配器即可。

---

## 3. 服务端输入协议升级 + P0 后端快修

### 3.1 鼠标侧键（3/4）与横向滚轮（`deltaX`）及兼容协商

- **`server/device-center/desktop.ts`**：`parseDesktopInput` 放宽 `pointer.button ∈ [0,1,2,3,4]`、`wheel` 支持可选 `deltaX`（有限数且 `|deltaX| <= 10000`，允许纯水平滚动 `deltaY: 0, deltaX != 0`）；`ready` 仅当 `capture?.extendedInput === true` 时附带 `extendedInput: true`。
- **`server/device-center/desktop-native.ts`、`windows-desktop-service.ts` & `desktop-video-encoder.ts`**：`validatedInput` 对 `deltaX` 做 `[-1200, 1200]` 裁剪且仅非 0 时保留；新增服务能力 `"extended-input-v1"`，旧版 Windows 服务自动裁剪降级（丢弃 `button >= 3` 与 `deltaX`，纯水平滚动丢弃后不再下发空包）且 `extendedInput` 为 `false`。
- **三端注入与 Windows 服务同步**：
  - **Windows**（`native-desktop/windows.ts` + `scripts/build-desktop-service-source.mjs` 生成 `bin/desktop-service/NativeDesktop.cs` + `Service.cs` + `install.ps1`）：`Mouse()` 补 `b==3`（`XDOWN 0x0080/XUP 0x0100`, `mouseData=1`）与 `b==4`（`mouseData=2`）并接入 `Release()`；`Apply()` 中垂直滚轮仅 `dy != 0` 时发 `0x0800`，水平滚轮仅 `dx != 0` 时发 `MOUSEEVENTF_HWHEEL (0x01000)` 且 **`mouseData = +deltaX`（不取反）**；`Service.cs` 放宽 `button ∈ [0,4]` 与 `wheel` 2~3 键（`e.Count==2 || (e.Count==3 && Number(e,"deltaX",-1200,1200))`）；`install.ps1` 同步把 `'extended-input-v1','extended-input-v1.new'` 加入 ReparsePoint 检查清单并以 `.new` 原子落盘 SHA-256 绑定文件。
  - **macOS**（`native-desktop/macos.ts`）：`button >= 3` 走 `.otherMouseDown/.otherMouseUp`、`CGMouseButton(rawValue: UInt32(button))` 并设 `.mouseEventButtonNumber`；`action == "move"` 拖拽态同步覆盖侧键（`.otherMouseDragged` + `.mouseEventButtonNumber`）；滚轮使用饱和转换 `Int32(clamping: Int((-dy).rounded()))` 与 `wheelCount: dx != 0 ? 2 : 1, wheel2: Int32(clamping: Int((-dx).rounded()))`。
  - **Linux X11**（`desktop-linux.ts`）：按钮映射表 `{ 0:"1", 1:"2", 2:"3", 3:"8", 4:"9" }`；`wheel` 仅当 `deltaY` 与 `deltaX` 同时为 0 时忽略（修复现网 `:253` `deltaY === 0` 早退吞掉纯横滚的问题），斜向滚动链式拼接垂直（`5/4`）与水平（`7右/6左`）。

### 3.2 P0 后端快修（高收益、低风险，并入 Phase 1）

1. **Linux X11 `xdotool` 高频输入风暴修复（`server/device-center/desktop-linux.ts:180-280`）**：
   - **问题实证**：现网每次 `pointer move` 都 fork 一个新的 `xdotool mousemove --sync` 子进程且串行排队，不合并连续移动；手机触控板或高刷鼠标快速滑动会迅速打满 `MAX_QUEUE = 128` 直接报错断连。
   - **修复方案**：
     - **连续 `move` 覆盖合并（Coalescing）**：若队列尾部已经是纯 `mousemove` 事件，新来的纯 `move` 直接原地更新尾部坐标，不增加队列长度（点击、按键、滚轮等离散事件绝不合并、严格保序）。
     - **双路严格保序执行（防注入、防竞态失序、防死锁与孤儿进程）**：
       - 高频且参数均为纯白名单 ASCII（整数坐标/按钮号/映射键名，显式拒绝 `\r`/`\n`/`\0`）的 `pointer`、`wheel`、`key`、`release` 走单一长驻 `xdotool -` 进程 stdin 按行写入（去掉纯 `mousemove` 阻塞 `--sync`，点击时 `mousemove X Y mousedown/mouseup B` 同行顺序提交同一 X11 连接），彻底消除每帧 `fork/exec`；监控 `stdin.writableLength <= 64 KiB` 背压与 4 KiB 有界 stderr，进程意外退出时按需重建，无法启动时退回 `execFile`。
       - 低频但含任意 Unicode / 换行 / 引号 / 特殊字符的 `text` 事件**严禁拼进 `xdotool -` stdin 脚本行**（防断行截断或脚本命令注入），保持通过 `execFile(control, ["type", "--clearmodifiers", "--delay", "0", "--", event.text], { shell: false })` 以操作系统 `argv` 直传；**防双进程 X11 竞态失序**：执行 `text` 前先关闭当前 `xdotool -` 的 `stdin` 并等待其 `close`（2s 超时 + `SIGKILL` 兜底），确保先前所有点击聚焦与按键已刷新到 X11 后再打字，下一条高频事件再按需重建 `xdotool -`。
       - **退出防孤儿与防卡键**：`close()` 时先终止长驻 `xdotool -`（`stdin.end()` + `SIGTERM` + 1s `SIGKILL`）并待其退出后再执行 `releaseAfterStop()` 释放全部已记录 `keys`/`buttons`。
2. **macOS H.264 编码清晰度提升（`server/device-center/native-desktop/macos.ts:70` & `desktop.ts:76`）**：
   - **问题实证**：`macos.ts:70` 硬编码 `kVTProfileLevel_H264_Baseline_AutoLevel` 且未检查 `VTSessionSetProperty` 返回码（无 CABAC 熵编码，文字边缘压缩率显著低于 Main/High Profile）。
   - **修复方案**：按顺序调用 `VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, ...)` 并显式检查 `status == noErr`：优先 `kVTProfileLevel_H264_High_AutoLevel` → 失败回退 `Main` → 再回退 `Baseline`；保持 `kVTCompressionPropertyKey_AllowFrameReordering = false`（零 B 帧低延迟不变），`annexB()` 中已自动从真实 SPS 推导 `codec` 字符串（`desktop-native.ts` 的 `h264Codec()`），`desktop.ts:76` 默认占位同步微调，浏览器 WebCodecs 100% 兼容。

---

## 4. 实施批次与验证清单

### 批次 1A：服务端协议 + P0 后端快修 + 沙箱对齐 + 共享视口/触控/宿主桥模块

- **改动**：`desktop.ts`、`desktop-native.ts`、`windows-desktop-service.ts`、`desktop-video-encoder.ts`、`desktop-linux.ts`、`path-portal.ts`（补 `allow-pointer-lock` 与 `viewport-fit=cover`）、`native-desktop/windows.ts`、`native-desktop/macos.ts`、`bin/desktop-service/{Service.cs,install.ps1,NativeDesktop.cs}`、新增 `shared/device-center/{desktop-viewport,desktop-touch,desktop-host-bridge}.ts`、更新 `shared/device-center/desktop-preferences.ts`。
- **验证**：新增 `tests/unit/desktop-viewport.test.ts`、`tests/unit/desktop-touch.test.ts`、`tests/unit/desktop-host-bridge.test.ts`（含 `new Function` 独立求值守卫），更新 `tests/unit/device-desktop-linux.test.ts`（覆盖 `xdotool -` 双路保序、move 合并、纯横滚与侧键、退出防孤儿），旧 Windows 服务降级单测，更新 `tests/device-desktop-windows-service-test.mjs` 与 `tests/unit/desktop-macos-helper.test.ts`。

### 批次 1B：虚拟快捷键盘 + 统一 IME + `desktop-page.ts` / `RemoteDesktopWindow.tsx` 集成与浏览器实测

- **改动**：新增 `shared/device-center/desktop-virtual-keys.ts`、更新 `server/device-center/desktop-page.ts`、`server/device-center/desktop-keyboard.ts`（修饰键失步自愈）、`web/src/components/RemoteDesktopWindow.tsx`（接入 `DesktopHostCapabilities` 外层桥接）、`docs/device-desktop.md`。
- **验证**：
  - 新增 `tests/unit/desktop-virtual-keys.test.ts`（粘滞修饰、长按连发、安卓哨兵退格与 `beforeinput`/组合态去重、`.toString()` 独立求值）。
  - 全跑存量关联单测：`device-desktop-relay.test.ts`（重点校验 `ready` 兼容、`390×740` / `1166×700` 工具栏与 `#screen` 高度）、`desktop-statistics.test.ts`、`desktop-video-decoder.test.ts`（校验切片锚点零破坏）、`desktop-preferences.test.ts`、`desktop-keyboard.test.ts`、`web-server-boundary.test.ts`。
  - Playwright 真实浏览器（手机竖屏/横屏 + PC 桌面双视口，验证防下拉刷新、侧键拦截、WebCodecs 切后台恢复）端到端验证 + 复跑 `tests/device-current-desktop-test.mjs`、`tests/device-desktop-window-test.mjs`、`tests/device-desktop-quality-test.mjs`。
  - `prettier` + `npm run typecheck` + 按 `len-deck-sync.md` 提交合入构建推送。
