# pi-web-ui 性能优化实施计划

> 范围约定：本计划**聚焦首屏加载速度、外网/弱网传输效率与移动端渲染流畅度**；后端 `ClientSession` / 多引擎等大架构重构暂不纳入本阶段，确保改动可独立验证、风险可控、可随时回滚。

---

## 一、实测基线（2026-12-02 `custom` 分支）

当前 `web/dist/assets/` 首屏核心产物实测体积（原始 / gzip）：

| 资源 / Chunk | 原始体积 | gzip 体积 | 主要来源与问题 |
| --- | ---: | ---: | --- |
| `index-*.js` | 1,164.5 KiB | 327.6 KiB | `web/src/App.tsx` 仍静态同步导入多个非首屏弹窗/抽屉 |
| `index-*.css` | 762.3 KiB | 113.8 KiB | `web/src/styles.css`（42,140 行）在 `web/src/main.tsx:6` 全量同步引入 |
| `fi-*.js` | 651.3 KiB | 209.2 KiB | `react-icons/fi` 打包体积异常膨胀（疑似全量打入或未有效 tree-shake） |
| `markdown-*.js` | 485.8 KiB | 145.2 KiB | `web/src/components/Markdown.tsx:10` 直接引入 `rehype-highlight`（含大量语言包） |
| `react-*.js` | 213.7 KiB | 65.8 KiB | React 19 运行时基础分包 |
| **合计（含上述 5 项）** | **3,277.6 KiB** | **861.6 KiB** | 首屏仍需下载与解析大量冷门面板、图标及高亮语言包 |

已有基础（不重复建设）：
- `TerminalPanel`、`ScmPanel`、`CanvasStudio`、`SettingsModal`、`DeviceCenter`、`NativeCliPanel` 已做 `React.lazy` + `DeferredMount`。
- `KaTeX` 已通过 `web/src/markdown-math-loader.ts` 按内容按需加载。
- 服务端已具备 `server/message-window.ts`（300 条 / 150 万字符窗口化）、`snapshot_delta` / `message_delta` 增量通道及 WS `permessage-deflate`。

---

## 二、分阶段优化计划

### P0：高性价比首屏 JS 瘦身（目标：首屏 JS gzip 降低 35%~50%）

1. **排查并消除 `fi-*.js` 异常膨胀（651.3 KiB → 目标 < 30 KiB）**
   - **定位**：检查 Vite/Rolldown 构建产物构成（`fi-*.js` 为何达到 651 KiB），核查 `web/src/host-icon.tsx`、`web/src/components/IconEditor.tsx` 及 `react-icons/fi` 的引入方式是否导致整套 Feather 图标或冗余索引被打包。
   - **改造**：改为精确按需引入或内联高频 SVG 图标；若确有全量图标选择器需求，仅在对应设置弹窗懒加载时按需获取。

2. **补齐 `web/src/App.tsx` 剩余非首屏弹窗/面板的懒加载**
   - **现状**：`web/src/App.tsx:15-78` 仍静态同步导入以下非首屏组件：
     - `RemoteDesktopWindow`、`SandboxModal`、`TurnReviewDrawer`、`ToolDiffDrawer`
     - `ProjectPickerHost`、`NativeCliCreateModal`（及 `native-cli.css`）、`IconEditor`、`QuickAskPopover`
   - **改造**：统一改为 `React.lazy` + 触发显示时挂载（沿用 `DeferredMount` 或条件渲染），将它们从主入口 `index-*.js` 剥离。

3. **裁剪 `markdown-*.js` 代码高亮语言包（485.8 KiB → 目标 < 180 KiB）**
   - **现状**：`web/src/components/Markdown.tsx:10` 直接使用 `rehype-highlight`，默认捆绑上百种 `highlight.js` 语言。
   - **改造**：参考 `web/src/markdown-math-loader.ts` 的按需模式，基础分包只内置高频语言（`typescript`/`javascript`/`python`/`bash`/`json`/`css`/`markdown`/`diff`/`yaml` 等），遇到冷门语言时按需异步注册并触发局部重渲染（加载前先显示纯文本代码块）。

---

### P1：单体 CSS 按域拆分与按需加载（目标：首屏 CSS gzip 降低 50%+）

1. **拆分 `web/src/styles.css`（42,140 行 / 762.3 KiB）**
   - **改造策略**：保持 `styles.css` 作为核心基础样式（变量令牌、基础布局、消息列表、输入框），将非首屏模块的样式逐一剥离到独立文件（如 `settings.css`、`canvas.css`、`scm.css`、`device-center.css`、`plugins-ui.css`、`terminal.css`），并由对应的懒加载组件直接 `import`，利用 Vite 自动生成按需 CSS chunk。
   - **风险守卫**：每次拆分后必须跑 `npm run audit:themes` 与样式对比度/布局单测（`accent-contrast`、`semantic-contrast`、`theme-text-contrast`、`messages-behind-composer`），确保主题切换与深浅色对比度零回归。

---

### P2：外网弱网传输与建连瀑布优化

1. **消除“JS 下载解析 → WS 建连 → 首帧快照”串行瀑布**
   - **现状**：外网访问时，浏览器需等主 JS 下载解析并挂载 React 后才在 `use-chat.ts` 建立 `/ws` 连接并请求 `get_state`。
   - **改造**：在 `web/index.html` 的轻量入口脚本（或独立极小预连模块）中，读取本地认证态后**提前并行发起 `/ws` 连接与 `hello`/`get_state`**，在主 JS 下载解析期间并行完成 TLS/WS 握手与首帧快照传输；React 挂载后直接接管该连接与首帧缓冲。

2. **静态资源启用 Brotli（`.br`）压缩**
   - **现状**：`server/index.ts:1436` 仅配置 Express `compression()`（gzip）。
   - **改造**：在 `npm run build:web` 后置步骤为 `web/dist/assets/*.{js,css}` 预生成 `.br` 静态压缩文件（或配置静态服务中间件优先识别 `Accept-Encoding: br` 返回预压缩文件），外网传输体积可再降 **15%~25%**。

3. **移动端 / 弱网自适应消息窗口**
   - **现状**：`server/message-window.ts` 默认窗口 300 条 / 150 万字符，移动网络切后台重连若触发全量 `get_state` 依然偏重。
   - **改造**：允许客户端在 `hello` / `get_state` 携带建议窗口大小（如移动端视口首屏默认 50 条），上滑接近顶部再通过 `load_earlier_messages` 分页拉取，降低移动网络重连卡顿。

---

### P3：移动端运行时与长列表渲染流畅度

1. **长消息列表渲染加速（`content-visibility` / 虚拟化）**
   - **改造**：在 `web/src/components/MessageList.tsx` 对屏幕外历史消息卡片启用 CSS `content-visibility: auto`（配合 `contain-intrinsic-size` 预估高度，避免滚动条跳动），显著降低手机端包含大量代码块/工具调用时的布局与绘制开销。
   - **注意**：需结合 `docs/streaming-stability.md` 验证流式消息不发生卸载或阅读位置漂移。

2. **降低移动端高频流式重渲染开销**
   - **改造**：检查 `web/src/App.tsx` 与 `web/src/components/LeftPanel.tsx` 在流式输出期间的非必要重渲染（如把仍透传的瞬态回调稳定化），减少手机端软键盘弹出与流式输出并发时的 CPU 占用。

---

## 三、验证与验收标准

每完成一个阶段（P0 / P1 / P2 / P3），按以下清单实测验收：

1. **构建体积对比**：运行 `npm run build:web`，脚本统计 `web/dist/` 首屏 HTML 直接引用资源的总原始体积与 gzip/br 体积（以本计划“一、实测基线”为对照基准）。
2. **静态与主题门禁**：
   - `npm run typecheck` 零错误
   - `npm run audit:themes` 与相关 `vitest` 单测全绿
3. **无头浏览器实测（`browser-debug` / Playwright + Chromium）**：
   - 在隔离端口（≥8900 + 独立临时 `data-dir`）启动服务，模拟桌面端与移动端（含弱网节流）首屏加载，记录首屏请求数、总传输字节、首帧可见耗时（FCP / WS `snapshot` 到达时间），并确认零 `console.error` / `pageerror`。
4. **交付节奏**：按 P0 → P1 → P2 → P3 分批提交，每阶段独立验证通过后再进入下一阶段，不在正在运行的线上 `/projects/pi-web-ui-src` 端口做破坏性试验。

---

## 四、已落地实测结果（2026-12-02）

- **P0（JS 瘦身与懒加载）**：
  - `web/src/components/extra-icons.tsx` 替换 `react-icons/{pi,lu,go}`；`web/src/markdown-highlight-loader.ts` + `web/vite.config.ts` 拆出 `highlight` 分包与按需语言注册；`web/src/App.tsx` 补齐非首屏弹窗/抽屉 `React.lazy`。
  - 实测：`index-*.js` `1,164.5 KiB → 950.27 kB`（gzip `327.6 KiB → 274.85 kB`）；`fi-*.js` `651.3 KiB → 45.80 kB`（gzip `209.2 KiB → 6.38 kB`）；`markdown-*.js` `485.8 KiB → 348.98 kB`（gzip `145.2 KiB → 99.32 kB`）。
- **P1（CSS 按域拆分）**：
  - `web/src/styles.css`（`42,140 → 30,147` 行）拆出 `web/src/styles/{canvas,settings,device-center,scm,terminal,plugins,group,turn-review}.css`；首屏 `index-*.css` 从 `762.3 KiB` 降至 `575 KiB`（未压缩文件大小），39 主题审计与 321 条对比度/布局单测全绿。
- **P2（传输与建连瀑布）**：
  - `web/index.html` + `web/src/use-chat.ts` 实现 `__piPreWs` 并行预连与接管；`scripts/precompress-assets.mjs` + `server/index.ts` 实现 `/assets/*.{js,css}` Brotli（`.br`）预压缩返回。
  - **P2-3 核实免改**：实测 `server/message-window.ts:4-6` 当前已默认收紧为 `DEFAULT_HISTORY_WINDOW = 80`、`DEFAULT_HISTORY_CHARS = 500_000`、`DEFAULT_HISTORY_PAGE = 30`，无需改动协议层。
- **P3（移动端运行时与渲染流畅度）**：
  - `web/src/styles.css` 对 `.msg:not(.msg-streaming)` 启用 `content-visibility: auto; contain-intrinsic-size: auto 180px;`。
  - `web/src/live-tool-store.ts` + `web/src/use-chat.ts` + `web/src/components/MessageList.tsx` 将 `tool_delta` / `tool_status` 抽离为 `useSyncExternalStore` 局部订阅，并固定 `EMPTY_ARCHIVED_SESSIONS` 引用，消除高频工具流式期间对 `App.tsx` 的全树重渲染；`App.tsx` 中 `messages` 顶层状态解耦留待后续架构重构阶段顺手拆离。
- **端到端验证（`https://ai2pi.lence.top:21018/`）**：
  - Playwright 实测桌面端 42 个资源命中 `br`、总传输 `772.2 KiB`、`__piPreWs` 正常接管、零 `pageerror`；移动端 `390x844` 无横向溢出（`overflowX: false`）、零 `pageerror`。
