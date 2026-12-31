# LenDeck 架构优化与重构落地改造方案（2026-12-30）

> **编制依据**：综合两轮独立只读架构审计（量化扫描 + 源码深审 + 关键热路径二次交叉实证复核）并对照 `docs/len/len-remaining-roadmap-2026-12-13.md` 的已完成基线编制。  
> **排序原则**：以 **用户体验直接影响 × 投入产出比（ROI）** 综合排序，先止血、后根治、再长期解债；严禁推倒重写，全部方案均遵循 LenDeck 既有红线与渐进演进约束。  
> **状态**：V2 复核修订（2026-12-31，已基于 `pi max` 只读深审与源码实测校正 12 处基线/设计偏差；待执行）  
> **分批 `df` 执行手册**：[`len-architecture-df-batches-2026-12-31.md`](len-architecture-df-batches-2026-12-31.md)（全量 16 个 `OPT-*` 项拆分为 `DF-00`～`DF-14` 共 25 次独立流程，具体实施与验收一律以手册 V2 校正口径为准）  
> **Pi 拆层专项计划**：[`pi-session-decomp-plan-2026-12-31.md`](pi-session-decomp-plan-2026-12-31.md)（`OPT-H1b` 彻底治本版：`DF-13.0`～`DF-13.8` 共 9 批，将 `server/agent-service.ts` 压至 ~1,800～2,800 行）

## 目录

- [一、两轮排查交叉复核与取舍原则](#一两轮排查交叉复核与取舍原则)
- [二、值得改造项全景总览（按优先级排序）](#二值得改造项全景总览按优先级排序)
- [三、专题详细改造方案](#三专题详细改造方案)
  - [专题 A：首屏瘦身、启动去阻塞与 HTTP 传输修复](#专题-a首屏瘦身启动去阻塞与-http-传输修复)
  - [专题 B：长对话流式渲染隔离与大状态树降载](#专题-b长对话流式渲染隔离与大状态树降载)
  - [专题 C：后端多引擎队列解堵、同步 FS 异步化与缓存收敛](#专题-c后端多引擎队列解堵同步-fs-异步化与缓存收敛)
  - [专题 D：设备中心持久化去深拷贝与内存止血](#专题-d设备中心持久化去深拷贝与内存止血)
  - [专题 E：多引擎能力单源注册与消除静默降级](#专题-e多引擎能力单源注册与消除静默降级)
  - [专题 F：跨端共享契约收口、协议校验与移动端无感续期](#专题-f跨端共享契约收口协议校验与移动端无感续期)
  - [专题 G：插件与重型子系统运行态护栏](#专题-g插件与重型子系统运行态护栏)
  - [专题 H：核心巨石渐进拆解与防膨胀棘轮](#专题-h核心巨石渐进拆解与防膨胀棘轮)
- [四、分阶段执行路线与验收门禁](#四分阶段执行路线与验收门禁)
- [五、明确暂不改造清单（防过度工程）](#五明确暂不改造清单防过度工程)

---

## 一、两轮排查交叉复核与取舍原则

### 1.1 交叉实证确认的基线与偏差校正

1. **已验证扎实的存量基建（改造时直接复用，不重复建设）**：
   - 运行时 0 循环依赖已由 `tests/unit/module-cycles.test.ts` 锁定；
   - `web/src/messages-store.ts` 与 `web/src/live-tool-store.ts` 已承接高频流式增量，`StreamMarkdown.tsx` 已实现段落冻结与 32ms 长尾节流；
   - `server/client-state.ts:1253-1292` 已完成异步串行合并落盘；
   - `server/workspace-queue.ts`、`server/session-turns.ts`、`server/conversation-delivery.ts`、`server/versioned-doc.ts` 等核心运行态单源与棘轮守卫均运转良好。
2. **交叉复核后的关键事实校正**：
   - **关于 `MultiEngineBroker.routeTail` 阻塞源（2026-12-31 二次实证修正）**：`server/boot/ws-hello-dispatch.ts:73-77` 的 `BROKER_ROUTED_MSG_TYPES` 仅含 **19 类命令**；`abort`、`abort_bash`、`terminal_input`、`terminal_resize`、`list_files`、`get_state` 及握手 7 条初始化命令**从未经过 `routeTail`**；真正隐患是 `switch_engine`（`:173`）绕过 `routeTail` 直接改 `activeEngine` 与队列内 `switch_session`/`prompt` 并发交错，且 `multi-engine.ts:1114` 的 `list_projects` 分支在生产 WS 路径不可达。
   - **关于首屏体积反弹（2026-12-31 实测更新）**：当前 `web/dist/index.html` 含 47 条 `href`/`src`（去重 46 个本地文件），合计 **3,372.6 KiB raw / 866.8 KiB br**（含 `icons/icon-512.png` 149.1 KiB；纯 JS/CSS 中 `index.js` 1,048.9 / 242.1 KiB、`i18n.js` 639.8 / 161.4 KiB、`index.css` 750.6 / 86.1 KiB）。实测 `SCMPanel` 已懒加载（`useAppScmTab.tsx:3-5`）；残余静态引用为 `ProjectPicker`→`DirectoryBrowser`、`server/tool-manager` 6 处、`server/text-quote` 8 处、`server/engine-catalog` 5 处、`RemoteAccessPopover`；且 `compressible("text/event-stream") === true`，前移 `compression()` **必须显式 filter 跳过 SSE**。
   - **关于前期 `N-04` 结论重估**：`docs/len/len-remaining-roadmap-2026-12-13.md` 中的 `N-04` 曾评估暂不重度拆包，但半个月后首屏资源已反弹 45.7%，且外网远程访问/移动端场景已成为常规入口；本次采用**低风险精准止漏 + 按语言/按懒域拆分**，避免重度重构同时拿回 40%+ 首屏收益。

### 1.2 筛选「值得改」的四条准绳

- **体感优先**：优先消除白屏慢、吐字掉帧、点击停止无反应、切引擎按钮失灵、久开内存上涨等直接体验痛点。
- **根因优先**：优先修结构性泄漏与单源缺失，拒绝给局部表象打补丁。
- **守卫固化**：每一类根因改造都配套 1 条轻量单测或静态守卫，防止 2 周后回退反弹。
- **风险分级**：高风险架构拆解（如 `agent-service.ts` 拆域、第三方插件隔离）严禁与首屏/热路径速赢项混在一个批次里交付。

---

## 二、值得改造项全景总览（按优先级排序）

| 优先级 | 编号     | 改造专题                                                         | 核心痛点（实测证据）                                                                                                                                                              | 预期收益                                                                 | 投入 / 风险  |
| ------ | -------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------ |
| **P0** | `OPT-A1` | 首屏止漏与传输修复                                               | 4 条静态 import 泄漏（`SCMPanel`/`DirectoryBrowser`/`server/tool-manager`/`RemoteAccessPopover`）；`compression()` 晚于 `/api/*` 与 `/themes/*`；`/themes/:id.css` 无缓存同步读盘 | 首屏 JS 立减 ~150+ KiB；`/api/*` 与主题/插件静态资产获得 gzip + 缓存命中 | 小 / 🟢 低   |
| **P0** | `OPT-A2` | i18n 按当前语言按需 + 移出运行期正则校验                         | `web/src/i18n/catalog.ts:1-71` 静态打入全 6 模块 `zh+en`（639.6 KiB）且启动主线程同步 `matchAll`                                                                                  | 首屏减少 ~350~450 KiB JS 与启动主线程同步校验阻塞                        | 小中 / 🟢 低 |
| **P0** | `OPT-A3` | 插件并发加载 + 主题非阻塞渲染                                    | `plugin-host.ts:843-868` 全局 `pluginScope` 强制串行 `import()` 全部视图插件；`main.tsx:111` 阻塞最多 400ms                                                                       | 消除首屏串行瀑布与冷启动白屏等待                                         | 小 / 🟢 低   |
| **P0** | `OPT-B1` | 流式热路径孤岛化与 `O(1)` 判重                                   | `MessageList.tsx:174-180` 顶层订阅流式 store 致每 delta 重跑 1,375 行；`useMessageCardRenderers.tsx:145,160` 击穿历史 memo；`messages-store.ts:102` 每 delta 扫全数组             | 流式吐字期间历史消息 **0 重渲染**，长会话吐字帧率显著提升                | 中 / 🟡 中   |
| **P0** | `OPT-C1` | `MultiEngineBroker` 队列精准放行 + WS 缓存收敛                   | `multi-engine.ts:781-805` 200+ 命令单队列阻塞 `abort`/`terminal_input`/`list_files`；`message-window.ts:11` 缓存 64 会话大于 LRU 上限 12                                          | 切引擎/慢查询期间停止与终端输入立即可响应；释放已淘汰会话堆内存          | 小 / 🟢 低   |
| **P0** | `OPT-D1` | 设备中心 `store.ts` 消除冗余深拷贝与补 retention                 | `device-center/store.ts:284-306,656-754` 每次事务 3~4 次 `structuredClone` 且 `conversationMessages` 无上限                                                                       | Hub 写入 CPU/内存大幅下降，彻底消除 `conversationMessages` 无限增长      | 小中 / 🟡 中 |
| **P1** | `OPT-A4` | 懒域 CSS 按需拆包 + 服务端启动异步预热                           | `styles/domains.css` 748 KiB 单体同步阻塞；`server/index.ts` 启动顶层串行 `await`；`plugins.ts:1667` `alwaysOn` 串行无超时                                                        | 首屏 CSS 压缩 40%+；服务重启更快就绪，单插件卡死不拖垮启动               | 中 / 🟡 中   |
| **P1** | `OPT-B2` | 长历史视口降载、热路径 CSS 瘦身与多 viewer 快照共享              | `MessageList` 无视口降载；CSS 含 118 个 `:has()` 与 88 个 `transition: all`；`agent-service.ts:7470` 多 viewer 重复构造快照                                                       | 千条历史搜索/上翻不卡顿；多端看同一会话服务端 CPU 成倍下降               | 中 / 🟡 中   |
| **P1** | `OPT-C2` | Universal/热路径同步 FS 全面异步化                               | `universal/session-store.ts` 全同步 FS；`dsh-agent-service.ts` / `session-open.ts` / `canvas-store.ts` / `agent-service.ts` 残余热路径同步读盘                                    | 消除使用 Claude/Codex/Agy 或开大历史时拖卡全局事件循环的问题             | 中 / 🟡 中   |
| **P1** | `OPT-E1` | 多引擎能力单源注册表 + 禁静默吞可选调用                          | 125/248 契约方法可选；`engine-capabilities.ts` 4 张静态表漂移；`dispatch-interactive.ts:84` 静默吞审批回执；新增引擎需改 4 处 `if/switch`                                         | 消灭「按钮能点没反应」；新引擎接入从散弹修改降为单点注册                 | 中 / 🟡 中   |
| **P1** | `OPT-F1` | 跨端共享层 `shared/` 收口 + 协议/IPC 强类型守卫 + 移动端无感续期 | `web/src` 35+ 处直引 `server/` 内部模块；`ws-dispatch.ts` 宽泛 `string` 键；桌面 36 IPC 三处手工镜像；移动端 7.5h 硬 reload 丢现场                                                | 彻底隔离前后端打包边界；编译期拦截漏接消息/IPC；移动端不丢现场           | 中 / 🟡 中   |
| **P2** | `OPT-B3` | `useChat` 拆域外部 store + 收敛滚动控制器                        | `use-chat.ts`（947 行）单一 reducer 耦合全产品域；`App.tsx` 大量内联回调；滚动补偿分散 4 模块                                                                                     | 消除无关域更新引发的整树协调与滚动回归                                   | 中大 / 🟡 中 |
| **P2** | `OPT-G1` | 插件激活超时/错误隔离、PTY/MCP 全局配额与画布事件化              | 插件无激活超时；热重载 ESM 泄漏；PTY/MCP 无全局配额且透传全量 `process.env`；画布 `sleep(1200)` 轮询 + 全局容量 1 锁；SSH 全局单例                                                | 单插件/多任务不再拖垮内核；缩小凭据暴露面；画布响应与并发提升            | 中大 / 🟡 中 |
| **P2** | `OPT-D2` | 设备中心弱网容错与在途任务版本快照                               | 断线恢复最坏链路 >2 分钟；修改 Bot 配置打断在途任务；Hub/Relay 常量反向依赖                                                                                                       | 弱网切换与编辑 Bot 不再误杀在途协作任务                                  | 中 / 🟡 中   |
| **P3** | `OPT-H1` | 防膨胀棘轮锁死 + `agent-service.ts` 宿主能力渐进抽离             | `arch-boundaries` 仍留 `+5%/50行` 缓冲；`agent-service.ts` 17,486 行含多处 `static` 状态；三引擎近 3 万行平行实现                                                                 | 遏制热点文件继续膨胀，跨引擎能力统一维护                                 | 大 / 🔴 高   |
| **P3** | `OPT-G2` | 第三方/社区插件可选 `worker_threads` / 子进程沙箱                | `server/plugins.ts:3945` 主进程直接 `import()` 第三方代码，可绕过 `host.*` 权限门                                                                                                 | 真正落地第三方插件故障隔离、内存回收与权限边界                           | 大 / 🔴 高   |

---

## 三、专题详细改造方案

### 专题 A：首屏瘦身、启动去阻塞与 HTTP 传输修复

#### 1. `OPT-A1`：切断 4 条首屏静态泄漏链 + HTTP 压缩前移与主题缓存

- **实测现状**：
  - 静态打包泄漏链（`web/src/main.tsx` 静态可达 421 文件 / 3,340.8 KiB 源码）：
    1. `web/src/App.tsx` → `web/src/hooks/useAppScmTab.tsx` → `web/src/components/SCMPanel.tsx`（1,747 行 / 54.6 KiB）；
    2. `web/src/App.tsx` → `web/src/components/LeftPanel.tsx` → `web/src/components/ProjectPicker.tsx` → `web/src/components/DirectoryBrowser.tsx`（1,245 行 / 38.8 KiB）；
    3. `web/src/App.tsx` → `web/src/components/TopBar.tsx` → `server/tool-manager.ts`（867 行 / 25.8 KiB）；
    4. `web/src/App.tsx` → `web/src/components/RemoteAccessPopover.tsx`（771 行 / 24.9 KiB）。
  - `server/routes/assets-plugins-routes.ts:289` 的 `app.use(compression())` 在 `server/index.ts:686` 才挂载，晚于 `registerHttpCoreRoutes`（`server/index.ts:295`）与全部 `/api/*`、`/themes/:id.css`、`/plugins/*` 路由。
  - `/themes/:id.css`（`server/routes/assets-plugins-routes.ts:166-176`、`server/themes.ts:113`）每次请求同步 `readFileSync` 展开 `@import`，返回 `Cache-Control: no-cache` 且无内存缓存/ETag。
- **具体改造设计**：
  1. **切断 4 条泄漏链**：
     - `web/src/hooks/useAppScmTab.tsx`：改为 `const LazySCMPanel = lazy(() => import("../components/SCMPanel").then(m => ({ default: m.SCMPanel })))`，仅在右栏激活 SCM 标签时渲染（外包 `<Suspense>`）。
     - `web/src/components/LeftPanel.tsx` / `ProjectPicker.tsx`：抽离目录弹窗触发态，将 `DirectoryBrowser` 改为点击「浏览目录」时才 `lazy` 加载（复用 `AppModals.tsx` 已有懒加载入口，彻底消除静态 import）。
     - `web/src/components/TopBar.tsx` / `BarItem.tsx` / `ToolCall*.tsx`：将前端仅需的常量（`BROWSER_PAGE_TOOL_NAME`、`PRESENT_FILES_TOOL_NAME` 等）下沉到 `shared/tool-names.ts`（零逻辑纯常量），彻底切断 `TopBar.tsx` 对 `server/tool-manager.ts` 的静态引用。
     - `web/src/App.tsx`：`RemoteAccessPopover` 改为 `lazy`，仅当用户打开远程访问弹窗时加载。
  2. **HTTP 压缩与主题缓存**：
     - 将 `app.use(compression({ filter: ... }))` 从 `server/routes/assets-plugins-routes.ts:289` 提至 `server/index.ts` 创建 `app` 后、所有业务路由注册之前（挂载位置参考 `registerWebDistRoutes` 的 `server/index.ts:692`）。实测 `compressible("text/event-stream") === true`，**必须显式传入 `filter` 跳过 `text/event-stream` 与 `no-transform`**，否则会压坏 `local.ts:613`/`group-events.ts:46`/`shared-rooms.ts:253`/`path-portal.ts:320`/`quick-ask.ts:290` 全部 SSE 流；
     - `/themes/:id.css`（已有 Express 弱 ETag）缓存 `mtimeKey` **必须覆盖递归 `@import` 的所有 base 文件**，并同步统一 `/themes/bases/:name.css`（`:151-164`）缓存策略；
     - `SCMPanel` 已懒加载（非泄漏）；下沉 `shared/tool-names.ts` 需覆盖全部 6 处消费方（`BarItem`/`SettingsModal`/`TopBar`/`SkillsPanel`/`ToolCallCapsule`/`ToolCallCard`），并同步梳理 `server/text-quote` 8 处引用；
     - `OPT-A2` 需保留同步最小 `core` 词典、全量 type-only `MessageKey` 与测试导出 `createCatalog`；
     - `OPT-A3` 保留全局 `pluginScope` 兼容锁（`plugin-sdk/client.mjs` 无 `host` 参数），仅将非 `preload` 插件改为按需加载并移除 `main.tsx:121` 的 400ms 等待（**复用 `web/index.html:48-109` 既有 14 token 内联脚本**）。

     _2026-12-31 复核注记_：本节 `OPT-A1`～`OPT-H1` 的最新可执行约束（含 `DF-00` 处置 `arch-boundaries` 5 项存量失败、`OPT-C1` 聚焦 19 类 broker 命令与 `switch_engine` 入队、`OPT-D1` 禁顶层浅拷贝与禁套会物理删盘的 `PartitionedAppendLog.retention`、`OPT-A4` 禁写不存在的 `@layer domains`、`OPT-C2` 只清残余同步点、`OPT-F1` 迁 `protocol-version` 与改 `ws-hello-dispatch.ts`/`set_settings`、`OPT-G1` `expandEnvVars` 同步收口、`OPT-G2` 降为最小纯 JS 插件 spike）已完整固化在 [`len-architecture-df-batches-2026-12-31.md`](len-architecture-df-batches-2026-12-31.md) §1.4 及各 `DF-*` 执行卡中。
     - 在 `server/themes.ts` 新增 `Map<string, { mtimeKey: string; css: string; etag: string }>` 异步缓存：启动或首次请求时用 `fs.promises` 异步读取展开 `@import` 并生成弱 ETag；响应返回 `ETag` + `Cache-Control: public, max-age=0, must-revalidate`，命中 `If-None-Match` 直接返回 `304`。
- **新增守卫与验收**：
  - 新增 `tests/unit/entry-bundle-leaks.test.ts`：扫描 `web/src/main.tsx` 静态可达依赖图，禁止出现 `SCMPanel.tsx`、`DirectoryBrowser.tsx`、`RemoteAccessPopover.tsx`、`SettingsModal.tsx`、`CanvasStudio.tsx`、`ModelConfigModal.tsx` 及 `server/tool-manager.ts`。
  - 验收：`npm run build:web` 后核对 `web/dist/index.html` 资产总 raw 体积与 `curl -I -H 'Accept-Encoding: gzip'` 验证 `/api/health`、`/themes/default.css` 返回 `Content-Encoding: gzip` 与 `ETag`。

#### 2. `OPT-A2`：i18n 按当前语言与模块按需加载 + 移出运行期校验

- **实测现状**：`web/src/i18n/catalog.ts:1-71` 静态导入全部 6 个模块（`core`、`canvas`、`canvas-runtime`、`desktop`、`agent-bots`、`native-cli-session`）的 `zh + en` 双份 JSON（打包后 `i18n-*.js` 639.6 KiB），并在浏览器启动期同步执行 `createCatalog()` 对全量词条跑 `matchAll` 占位符校验。
- **具体改造设计**：
  1. 将 `web/src/i18n/catalog.ts` 拆为：
     - **首屏最小词典 loader**：根据 `detectInitialLang()`（仅 `"zh"` 或 `"en"`）动态 `import("./messages/core/zh.json")` 或 `en.json`；另一门语言仅在用户切语言时按需加载。
     - **域词典按需注册**：新增 `ensureI18nDomain(domain: "canvas" | "desktop" | "agent-bots" | "native-cli-session", lang)`，在对应 `React.lazy` 模块入口（如 `CanvasStudio`、`DesktopAppSettings`、`BotEditDialog`、`NativeCliPanel`）挂载前并入运行期词表并触发 `LanguageContext` 版本递增。
  2. **移除运行期校验**：删除浏览器运行期 `createCatalog()` 内的 `assertPlaceholderParity` 全量 `matchAll` 循环；保留该校验函数给 `npm run i18n:check` 与 `tests/unit/i18n-*.test.ts` 在 CI/单测期执行。
- **验收**：首屏加载仅拉取单个语言 `core` JSON（预期 `i18n` 首屏体积从 639.6 KiB 降至 ~200 KiB raw / ~55 KiB br），切换中英文与进入 Canvas/Desktop/Bot 弹窗无缺词回退。

#### 3. `OPT-A3`：消除客户端插件全局串行锁 + 非阻塞主题启动

- **实测现状**：
  - `web/src/plugin-host.ts:843-868` 使用模块级全局 `pluginScope`，导致 `web/src/plugin-loader.ts:201-214,334-348` 虽然写了 `Promise.all`，实际被 `createScopedImporter` 的全局 `gate` 强制逐个串行 `import()`，且首屏把所有 `view !== false || preload` 插件全部拉取。
  - `web/src/main.tsx:111-121` 挂载 React 前 `await applyThemeAndWait(loadTheme(), 400)` 串行阻塞首屏渲染。
- **具体改造设计**：
  1. **消除全局 `pluginScope` 锁**：
     - 改造 `web/src/plugin-host.ts`：对外提供 `createScopedPluginHost(pluginId)`（闭包绑定 `pluginId`，不再读写全局 `pluginScope`）；
     - 插件入口约定支持接收显式 `host` 参数（向下兼容老插件：仅当检测到老插件未采用工厂签名且直接读 `window.__piPluginHost` 时才回退带锁路径）；
     - `web/src/plugin-loader.ts`：**首屏仅并发加载 `p.preload === true` 的插件**，普通 `view !== false` 视图插件推迟到用户点击进入该插件视图或命令触发时按需加载。
  2. **非阻塞主题加载**：
     - 首屏主题关键 CSS 变量（背景色/前景色/强调色 6~8 个 token）缓存到 `localStorage` 并由 `web/index.html` 内联极小 `<script>` 在首帧前同步写入 `document.documentElement.style` 防白屏闪烁；
     - 移除 `web/src/main.tsx:111` 的 `await applyThemeAndWait(loadTheme(), 400)`，改为并行触发主题 CSS 拉取并立即 `createRoot(...).render(...)`。
- **验收**：首屏网络瀑布中不再出现非 `preload` 插件串行请求；弱网下首帧不再被主题 CSS 阻塞 400ms。

#### 4. `OPT-A4`：懒域 CSS 拆包 + 服务端启动异步预热

- **实测现状**：
  - `web/src/styles/domains.css` 将 64 个 CSS 文件 / 51,846 行同步打入 747.8 KiB 单体 CSS（含 `device-center.css` 3,565 行、`settings.css` 2,416 行、`canvas.css` 2,095 行、`plugins.css` 2,081 行、`settings-prompt-tools.css` 1,876 行、`model-management.css` 1,838 行、`group.css` 1,611 行）。
  - `server/index.ts:231,332,485,546,548` 启动链路顶层 `await` 串行阻塞 `server.listen()`；`server/plugins.ts:1667-1671` 对 `alwaysOn` 插件串行 `activate` 且无单插件超时。
- **具体改造设计**：
  1. **懒域 CSS 拆包（保留层序不变性）**：
     - 将确认只属于懒加载视图的 CSS 组（第一批：`canvas.css`、`device-center.css`、`group.css`、`settings.css`、`settings-prompt-tools.css`、`model-management.css`、`plugins.css`）从 `web/src/styles/domains.css` 移出，在对应 `React.lazy` 入口组件顶部 `import`；
     - 拆出的 CSS 文件**显式声明所属 `@layer` 块**（如 `@layer domains { ... }`），确保动态插入 `<link>` 时仍遵守统一层叠优先级，不依赖插入顺序；同步更新相关 CSS 守卫单测允许指定懒域样式文件。
  2. **服务端快启与插件并发激活**：
     - 在 `server/plugins.ts` 中对 `alwaysOn` 插件按 `requires` 拓扑分层（DAG 每一层内部用 `Promise.allSettled` 并发激活），并为每个插件的 `activate()` 强制包 `withTimeout(15_000)`，超时记 `error` 状态并继续其余插件；
     - `server/index.ts` 将非首屏必需的重型后台预热（如远端更新检测、非核心插件预热、后台清理）移至 `server.listen()` 回调后异步启动，缩短冷启动至可访问首屏的时间。
- **验收**：跑 `npm run test:browser` 与全部主题/对比度单测确保零样式回归；首屏 CSS 体积下降 ≥ 35%；人工注入慢插件验证不会阻塞服务端口监听。

---

### 专题 B：长对话流式渲染隔离与大状态树降载

#### 1. `OPT-B1`：流式热路径孤岛化 + `memo` 修复 + `O(1)` delta 处理

- **实测现状**：
  - `web/src/components/MessageList.tsx:174-180` 顶层直接订阅 `useLiveStreamingMessage` / `useLiveOutputs` / `useToolStatuses`，导致每次 `message_delta` / `tool_delta` 重跑 1,375 行函数体（重建 `messages`、`lastId`、`clusteredItems`、安静模式 `foldQuietItems`、`turnDiffAfterItemIndex`、`clusteredItems.map` 全部 200+ 条消息）。
  - `web/src/hooks/useMessageCardRenderers.tsx:145,160` 将 `quietStreamingId`、`lastId` 放入 `renderStaticMessageCard` 依赖数组，流式启停/定稿时击穿全部历史 `TurnWorkCluster` memo。
  - `web/src/messages-store.ts:102` 每次 `message_delta` 线性扫描 `snapshot.messages.some((m) => m.id === msg.messageId)`；`web/src/message-delta.ts:48-92` 每片 delta 浅拷贝 `content` 并做字符串拼接。
- **具体改造设计**：
  1. **流式尾部孤岛组件 `StreamingMessageIsland`**：
     - 将 `useLiveStreamingMessage`、`useLiveOutputs`、`useToolStatuses` 的订阅从 `MessageList` 顶层移出，下沉到列表最底部的独立组件 `<StreamingMessageIsland />`；
     - `MessageList` 主体仅订阅已落盘的 `committedMessages`（仅在轮次结束/翻页/切换会话时变化）；
     - 安静模式（`quietActive`）下，历史轮次的 `foldQuietItems` 仅依赖 `committedMessages`，当前正在生成的轮次由尾部孤岛自行决定是否折叠展示。
  2. **修复 `renderStaticMessageCard` memo 击穿**：
     - 将 `isLast` / `isQuietStreaming` 从闭包依赖改为由外部静态数据或单条卡片 props 判定（历史已落盘卡片 `isLast` 恒为 `false`，只在尾部最后一条或孤岛内消费流式状态），使 `renderStaticMessageCard` 在流式启停/定稿期间保持引用稳定。
  3. **热路径 `O(1)` 判重 + RAF 帧合并**：
     - `web/src/messages-store.ts` 维护与 `snapshot.messages` 同步的 `committedIdSet: Set<string>`，将 `pushMessageDelta` 的迟到判重从 O(N) 降为 O(1)；
     - 在 `messages-store.ts` 内部对同一 `messageId` + 同块索引的高频 `text_delta` / `thinking_delta` 增加 `requestAnimationFrame`（约 16ms）帧内缓冲合并再触发一次 `emit()`，避免 100+ token/s 下高频重复拷贝与 React 调度（`message_end` / `snapshot` 到达时立即 flush 缓冲区，保证零延迟定稿）。
- **风险与验收**：
  - 严格遵守 `docs/streaming-stability.md`：流式消息定稿切换时保持稳定 render key（`syncStreamRenderKeys` 逻辑迁移至稳定 key 映射），不得引起卡片卸载重挂载或滚动跳动。
  - 新增 React Profiler / 渲染计数单测：构造 200 条历史消息，推送 50 次 `message_delta`，断言历史消息组件渲染次数为 **0**，仅 `StreamingMessageIsland` 更新。

#### 2. `OPT-B2`：长历史视口降载、热路径 CSS 瘦身与后端多 viewer 快照共享

- **实测现状**：
  - `web/src/components/MessageList.tsx:362-363` `const visibleMessages = messages;` 全量挂 DOM，页内搜索（`requestServerPage({ all: true })`）或上翻多页后 DOM 节点轻松破万。
  - `web/dist/assets/index-*.css` 含 118 个 `:has()`、88 个 `transition: all`。
  - `server/agent-service.ts:7470` `emitSnapshotNow` 遍历 `conversationViewers` 为每个 viewer 重复重建完整快照（`:5280,5347`）。
- **具体改造设计**：
  1. **无抖动历史视口降载**（不引入破坏滚动锚点的重型虚拟列表）：
     - 为历史已定稿消息外层容器（非当前正在流式/非刚展开动画的静态卡片）增加 CSS `content-visibility: auto` + 实测高度回填的 `contain-intrinsic-size: auto <measuredHeight>px`（利用 `ResizeObserver` 或首次离屏前记录真实高度，防止滚动条跳动）；
     - 页内搜索加载 `all: true` 时，默认仅把匹配命中项所在窗口与末尾窗口完整渲染，远离视口的超大历史块采用按段（每 50 条一页）按需展开占位。
  2. **清退热路径高开销 CSS**：
     - 排查并替换消息列表热路径（`.msg-*`、`.tool-*`、`.turn-work-*`）上的 `:has()` 为显式状态 class（由 JSX 计算输出），将 `transition: all` 精确收窄为 `transition: opacity, transform, background-color, border-color`。
  3. **多 viewer 快照共享序列化**：
     - 在 `server/agent-service.ts` 的 `emitSnapshotNow` 中，先按 `conversationId` 构造一次与 viewer 无关的共享基础快照 `basePayload`（含 `messages`、`streamingMessage`、`stats`），再针对每个 viewer 仅浅覆盖其个性化字段（`readOnly`、`viewSeq`、`origin`）后发送，消除 N 倍重复深构建。
- **验收**：在 `test:browser` 中测 500 条消息滚动与 `content-visibility` 高度稳定性（滚动锚点误差 ≤ 2px）；单测验证 3 个 viewer 订阅同一活跃会话时 `buildConversationSnapshot` 仅调用 1 次。

#### 3. `OPT-B3`：`useChat` 拆域外部 store + 统一滚动控制器

- **实测现状**：`web/src/use-chat.ts`（947 行）以单一 `useReducer` 聚合聊天、文件树、终端、插件、设备中心等全域状态，`App.tsx` 向子树传递大量内联箭头回调击穿 `memo`；滚动锚点补偿分散在 4 个文件。
- **具体改造设计**：
  1. 按「高频变动 vs 低频变动」将 `useChat` 拆分为 4 个独立外部 store（复用 `useSyncExternalStore` + selector 模式）：`chatSessionStore`（当前会话/运行态）、`workspaceStore`（cwd/文件树/SCM/终端）、`overlayStore`（弹窗/侧栏/抽屉开关）、`systemStore`（模型/引擎/插件/设备中心）。
  2. `App.tsx` 仅订阅布局壳所需字段，彻底消除向 `MessageList` / `ChatInput` 传递的内联回调；
  3. 将 `use-chat-scroll.ts`、`scroll-viewport-controller.ts`、`usePrependAnchor`、`useFreeScrollAnchor` 统一收口为单一 `ScrollViewportController` 状态机（明确 `pinned-bottom` / `free-scroll` / `prepend-anchoring` 三态互斥）。
- **验收**：切换文件树/开关右侧栏/收到终端输出时，聊天消息区与输入框 0 重渲染。

---

### 专题 C：后端多引擎队列解堵、同步 FS 异步化与缓存收敛

#### 1. `OPT-C1`：`MultiEngineBroker` 队列精准收窄 + `MessageWindowTap` 缓存收敛

- **实测现状**：
  - `server/multi-engine.ts:781-805` 仅 `list_sessions`、`search_sessions` 并发，其余 200+ 条命令（含 `abort`、`abort_bash`、`terminal_input`、`terminal_resize`、`list_files`、`get_state`、`draft_update`）全走单条 `routeTail`，被跨引擎切换或 `list_projects` 阻塞；握手后前端 7 连发初始化命令也全撞单队列。
  - `server/message-window.ts:11,141-199` 中每条 WS 连接的 `MessageWindowTap` 最多缓存 `MAX_CACHED_CONVERSATIONS = 64` 个会话的全量 `UiMessage[]` 强引用，远超 `AgentService` 的 `MAX_OPEN_CONVERSATIONS = 12`。
- **具体改造设计**：
  1. **队列从「默认串行、极少白名单」改为「默认按命令语义分级」**：
     - **A 类（必须进 `routeTail` 串行）**：改变 `activeEngine` 绑定或跨引擎切会话的控制命令（`switch_engine`、`switch_session`、`new_chat`、`set_cwd`、`open_bot_chat`、`attach_conversation` 等）。
     - **B 类（立即并发、永不排队）**：紧急中断（`abort`、`abort_bash`、`tool_approval_response`、`question_answer`）、终端实时 I/O（`terminal_input`、`terminal_resize`、`terminal_attach`）、纯只读查询（`list_files`、`list_models`、`list_commands`、`get_commands`、`check_update`、`check_updates_all`、`list_sessions`、`search_sessions`、`get_state`）、输入草稿（`draft_update`）。
     - 已有工作区级串行需求由 `server/workspace-queue.ts` 精确承接，不与跨引擎 `routeTail` 叠床架屋。
  2. **收敛 `MessageWindowTap` 强引用上限**：
     - 将 `MAX_CACHED_CONVERSATIONS` 从 `64` 下调至 `8`（或与当前连接最近访问的会话匹配），并在收到会话关闭/删除/淘汰事件时主动 `delete` 对应 key；同时在 `multi-engine.ts:473,503,513` 改用轻量版本计数器/增量哈希替代全量 `JSON.stringify` 计算 digest。
- **验收**：新增并发单测——模拟 `switch_session` 挂起 500ms 期间发送 `abort` 和 `terminal_input`，断言两者在 < 20ms 内被分发执行；单测验证连接缓存超过 8 个会话后旧会话 `UiMessage[]` 引用被释放。

#### 2. `OPT-C2`：Universal 引擎与热路径同步 FS 全面异步化

- **实测现状**：全 `server/` 仍有 1,355 处同步 FS；核心热路径集中在：
  - `server/universal/session-store.ts:482-500,594,668,734-747,884-925,1198-1202`（列表摘要、加载完整会话、目录枚举、迁移全部同步 `readdirSync`/`statSync`/`readFileSync`/`JSON.parse`）；
  - `server/dsh/dsh-agent-service.ts:2676,3000-3007,3077,3354`；
  - `server/session-open.ts:9,48-60`（`openSync + readSync`）；
  - `server/canvas/canvas-store.ts:210,238,267,372,387` 与 `server/agent-service.ts:15097`（固化大临时/子代理会话时同步 `writeFileSync` 整文件）。
- **具体改造设计**：
  1. **改造 `server/universal/session-store.ts`**：
     - 列表扫描与摘要加载全面迁至 `fs.promises.readdir` / `stat` / `readFile`（带并发度上限如 `pLimit(8)` 防文件句柄风暴）；
     - 复用 pi 引擎的磁盘摘要索引思路（缓存 `{ path, mtimeMs, size, summary }` 索引文件），列表加载时命中 `mtimeMs + size` 未变直接免读 JSONL/JSON 正文。
  2. **清理其余热路径同步 FS**：将 `session-open.ts`、`dsh-agent-service.ts`、`canvas-store.ts`、`agent-service.ts:15097` 改为异步 `fs/promises` + 原子写（tmp + rename）。
  3. **新增棘轮守卫 `tests/unit/sync-fs-hotpath-guard.test.ts`**：对热路径目录（`server/universal/`、`server/routes/`、`server/canvas/`、`server/session-open.ts`、`server/agent-service.ts`）锁定同步 FS 调用基线只降不升，新增代码禁止出现 `*Sync(`。
- **验收**：造 500 个 Universal 会话文件测试列表加载，事件循环最大延迟（`monitorEventLoopDelay`）< 20ms，且无回归。

---

### 专题 D：设备中心持久化去深拷贝与内存止血

#### 1. `OPT-D1`：消除 `store.ts` 冗余 `structuredClone` + 补齐 `conversationMessages` 上限

- **实测现状**：
  - `server/device-center/store.ts:284-306`：`messages` 与 `tasks` 配了 `HUB_LOG_RETENTION = 500`，但 `conversationMessages` **没有任何 `retention` 上限**，全量驻留内存并参与每次克隆与 diff。
  - `server/device-center/store.ts:656-754`：每次 `transact()` 发生 **3~4 次全量 `structuredClone`**（`:684` `draft`、`:696` `detachedResult`、`:719` `persist()` 再次 clone 刚构造的 `state`、`:720` 再 clone `diff`），并对 3 个大集合做全量 `computeCollectionDiff`。
- **具体改造设计**：
  1. **给 `conversationMessages` 补齐有界 retention 与冷归档查询**：
     - 在 `createHubLogs()` 为 `conversationMessages` 增加 `retention: HUB_LOG_RETENTION`（按 `conversationId` 分区保留最近 500 条在热内存，历史仍保存在分区 append log，按需分页倒读）。
  2. **消除冗余深拷贝（从 4 次全库深拷贝降至 0~1 次局部拷贝）**：
     - `transact()` 内部改为**按顶层集合写时浅拷贝（Structural Sharing）**或引入轻量的 `dirtyCollections` 代理：未触碰的集合直接沿用原引用（例如修改 device 心跳或单个 task 时，完全不拷贝 `messages` 与 `conversationMessages`）；
     - 删除 `persist()` 入口 `:719-720` 对刚由 `transact()` 独占拥有的 `draft` 与 `diff` 的重复 `structuredClone`（仅对外部直接调用 `persist()` 的测试路径保留浅防御）；
     - `computeCollectionDiff` 仅对本次事务被标记为 dirty 的集合执行，未修改集合直接返回空 diff；
     - `snapshot()` 对只读查询方提供 `readView()`（返回 `Readonly<HubState>` 冻结视图），仅需可变副本的极少数调用方保留 `snapshot()`。
- **验收**：压测 1,000 次连续 `transact()`（含 500 条 `conversationMessages` + 500 条 `messages` + 500 条 `tasks`），对比改造前后单事务 P95 耗时与堆内存峰值（预期耗时降 ≥ 70%）；全量通过现有 `device-center` 事务回滚、WAL 恢复与直聊不变量单测。

#### 2. `OPT-D2`：弱网恢复加速与在途任务快照隔离

- **实测现状**：Hub/Relay 断线恢复最坏链路长达 `45s pong + 30s 退避 + 60s 宽限 + 10s 扫掠`；无 lease 任务断线直接标记 `interrupted`；`hub-task-lifecycle.ts:101-108` 因 Bot revision 变更直接拒绝在途任务；`hub.ts` 反向依赖 `relay.ts:60` 常量。
- **具体改造设计**：
  1. 抽取 `server/device-center/protocol-constants.ts` 作为 Hub/Relay 共享单源，消除反向依赖；
  2. 在途任务派发时捕获不可变 `botConfigSnapshot`，后续编辑 Bot 配置仅影响新派发任务，不再误杀在途任务；
  3. 优化心跳与重连探测（如 15s ping / 10s pong 超时 + 带抖动指数退避 1s→2s→4s→max 15s，且支持网络 `online` 事件触发立即重连）。

---

### 专题 E：多引擎能力单源注册与消除静默降级

#### 1. `OPT-E1`：声明式 Capability Registry + 结构化 `unsupported` 回执

- **实测现状**：
  - `server/engine-service.ts` + `server/contracts/session-slices.ts` 共 248 个方法中有 **125 个可选**；
  - `server/engine-capabilities.ts` 4 张静态表与 `mapDriverCapabilitiesToEngine`（仅动态映射 5/19 个字段）易与真实实现漂移；
  - `server/routes/dispatch/dispatch-interactive.ts:84` 等处用 `?.()` 静默吞掉 DSH/Universal 未实现的调用（如审批回执、目标向导），用户表现为「按钮点了没反应」；
  - 新增引擎需改 `engine-catalog.ts`、`engine-runtime.ts`（12 路重复 `if`）、`engine-facade.ts`（硬编码 `engineId === "pi"`）、`ws-engine-routes.ts`（重复显示名）。
- **具体改造设计**：
  1. **引擎注册单源 `EngineDefinition`**：
     - 在 `server/engine-catalog.ts` 升级为单一注册表：每个引擎声明 `id`、`displayName`、`factory`、`capabilities` 及显式支持的 slice 清单；
     - `server/engine-runtime.ts`、`server/engine-facade.ts`、`server/routes/ws-engine-routes.ts` 全部查注册表驱动，删除 12 路重复 `if/switch` 与双源显示名。
  2. **消灭静默 `?.()` 吞调用**：
     - 封装统一助手 `invokeSessionCapability(cs, send, capabilityKey, methodName, invokeFn)`：当目标会话未实现该方法时，统一向前端下发结构化 `notice` / `command_unsupported` 错误回执（含双语文案与原因），严禁静默吞掉用户交互；
     - DSH/Universal 中所有空壳 `resolve()` 方法统一替换为显式返回不支持状态或删除由统一分发层拦截。
  3. **编译期 + 单测一致性守卫**：
     - 新增 `tests/unit/engine-capability-truth.test.ts`：遍历所有已注册引擎，建立 `capabilityBit ↔ DispatchSession 方法列表` 映射表，断言：凡能力位为 `true` 的，对应会话实例必须存在非空实现；凡前端 UI 暴露的受控能力按钮，必须读取 `capabilities.<flag>` 决定显隐或禁用态。
  4. **扩大驱动池覆盖**：在 `server/universal/driver-pool.ts` 中将池化范围从固定 3 个 ACP 驱动扩展为可配置的 LRU 驱动池（按引擎 id 缓存近期热切换驱动），减少切引擎冷启动延迟。

---

### 专题 F：跨端共享契约收口、协议校验与移动端无感续期

#### 1. `OPT-F1`：建立真正的 `shared/` 契约层 + 协议/IPC 强类型 + 移动端免 reload 续期

- **实测现状**：
  - `web/src/` 有 **35+ 处**直接运行时 `import` `server/` 内部文件（如 `server/tool-manager.js`、`server/prompt-composer.js`、`server/engine-catalog`、`server/text-quote.js`、`server/builtin-modules`、`server/device-center/desktop-*.ts` 等），既破坏分层又导致服务端大文件意外打入前端包。
  - `web/src/chat/ws-dispatch.ts:12` `WS_HANDLERS: Record<string, WsMessageHandler>` 无编译期穷尽校验；`server/boot/ws-connection.ts` 不校验 `hello.protocolVersion` 与关键写操作 payload。
  - 桌面端 36 个 IPC 通道在 `desktop/main.ts`、`desktop/preload.cts`、`web/src/desktop.ts` 三处手工镜像；`RUNTIME_SELF_UPDATE_ENABLED` 停用分支残留。
  - `mobile/src/main.tsx:491-495` Hub 凭证满 7.5h 后直接 `window.location.reload()` 丢失当前输入与浏览现场。
- **具体改造设计**：
  1. **充实 `shared/` 并加前后端边界守卫**：
     - 将上述 35+ 处被前端消费的纯常量、纯工具函数（`tool-names`、`engine-catalog` 元数据、`text-quote`、`builtin-modules`、`queue-utils`、`approval-default-rules`、`prompt-token-estimate`、`desktop-*-protocol` 等）迁入 `shared/` 对应子模块，`server/` 与 `web/src/` 共同从 `shared/` 导入；
     - 新增 `tests/unit/web-server-boundary.test.ts`：**严禁 `web/src/` 存在任何指向 `server/` 的非 `import type` 运行时导入**（`import type` 仅允许指向 `server/protocol.ts` 或后续迁入的 `shared/protocol.ts`）。
  2. **WS 协议穷尽分发与轻量写校验**：
     - 将 `web/src/chat/ws-dispatch.ts` 改为 `const WS_HANDLERS: { [K in ServerMessage["type"]]: (msg: Extract<ServerMessage, { type: K }>, ctx: WsDispatchContext) => void }`（允许显式声明 `IGNORED_SERVER_MESSAGES` 列表），编译期杜绝漏接服务端新帧；
     - 在 `server/boot/ws-connection.ts` 增加握手 `protocolVersion` 范围校验（不兼容时发明确版本不匹配错误而非静默失效），并为高频破坏性写消息（`set_cwd`、`delete_session`、`save_settings`、`tool_approval_response`）补充轻量必填字段校验器。
  3. **桌面 IPC 单源 `DesktopIpcMap`**：
     - 新建 `shared/desktop-ipc.ts` 声明 `interface DesktopIpcMap { [channel]: { req: ...; res: ... } }`，`desktop/main.ts`、`desktop/preload.cts`、`web/src/desktop.ts` 全部基于此接口推导类型，消除 `updater?: unknown` 等弱类型与三处手工漂移；清理确认不再启用的 `runtime-updater` 死 IPC/UI 分支。
  4. **移动端 Hub 凭证无感续期**：
     - 改造 `mobile/src/main.tsx:491-495`：在满 7h 时调用后台静默刷新接口换取新 capability token，平滑更新 WS/API 凭证并通知重连，仅在刷新失败（登录态真正失效）时才提示重新登录，彻底取消 7.5h 强制 `window.location.reload()`。

---

### 专题 G：插件与重型子系统运行态护栏

#### 1. `OPT-G1`：插件超时隔离 + 全局资源配额 + 画布事件化 + 去 SSH 单例

- **实测现状**：
  - `server/plugins.ts` 插件无激活超时，热重载用 `?e=<epoch>` 导致旧 ESM 模块永驻堆内存；
  - 终端 16 上限仅限单 Manager 且 `agentBash` 豁免，无全局 PTY/MCP 子进程配额；MCP stdio 透传完整 `process.env`（`server/mcp-bridge.ts:216-219`）；
  - 画布 `server/canvas/canvas-orchestrator.ts:1480-1535` 用 `sleep(1200)` 轮询引擎完成且全局共用容量 1 的 `sharedWorkspaceQueue(1)`；
  - `server/remote-ssh-service.ts` 为全局可变单例被 25+ 处直取并暴露给插件。
- **具体改造设计**：
  1. **插件运行态护栏**：所有服务端插件 `activate()` / `deactivate()` 统一加超时上限（15s / 5s）与错误隔离；热重载前强制调用 `deactivate()` 释放定时器/监听器/句柄并记录重载次数告警。
  2. **全局资源配额与最小化 `env`**：
     - 为 `TerminalManager` 与 `McpBridge` 增加进程级全局配额（如全局 PTY 上限 64、单会话 `agentBash` 上限 8、全局 MCP 子进程上限 32），超限时优先回收空闲句柄或返回结构化限流提示；
     - `server/mcp-bridge.ts` 默认使用受控环境变量白名单（`PATH`/`HOME`/`USER`/`LANG`/`NODE_ENV` 等基础键 + 该 MCP 显式声明的 `env`），不再默认把宿主机全部敏感 `process.env` 透传给第三方 MCP 子进程。
  3. **画布事件化与按工作区隔离锁**：
     - 在引擎侧暴露轻量会话回合完成事件订阅，替代 `canvas-orchestrator.ts` 的 `sleep(1200)` 轮询；
     - 将全局 `sharedWorkspaceQueue(1)` 改为 `Map<workspaceKey, Queue>`，不同项目的画布可以真正并发运行。
  4. **SSH 服务收口为注入式 `SshRegistry`**：取消模块级可变单例与 `agent-service.ts:4240` 的懒覆盖逻辑，由 `server/index.ts` 装配注入，对插件仅暴露按权限裁剪的受限 proxy。

#### 2. `OPT-G2`（长期演进）：第三方/社区插件可选 `worker_threads` / 子进程沙箱

- **策略**：内置受信任核心插件保留主进程低延迟直调；第三方/社区市场安装的插件，引入基于 `worker_threads`（或独立 Node 子进程）的 `PluginWorkerRuntime`：
  - 通过结构化消息通道转发 `PluginHost` 能力调用，在宿主机侧真正执行 `manifest.permissions` 鉴权（插件进程不再直接拿到宿主机对象引用）；
  - 支持真正意义上的 `worker.terminate()` 强制止损（防死循环）与完整 V8 堆回收（彻底解决热重载 ESM 内存泄漏）。

---

### 专题 H：核心巨石渐进拆解与防膨胀棘轮

#### 1. `OPT-H1`：棘轮 0 增量锁死 + 沿 8 切片绞杀 `agent-service.ts`

- **实测现状**：
  - `server/agent-service.ts` 17,486 行、202 import、531 方法，混杂多处 `static` 类级可变状态（`static mcpProjects`、文件 mtime 缓存等）；三引擎平行实现近 3 万行，`server/domains/session-core/` 目前仅下沉了 2 个 host；
  - `tests/unit/arch-boundaries.test.ts` 仍允许存量超标文件有 `+5% / 50 行` 与 `+30 行` 缓冲；
  - `server/index.ts:775-785,886,899` 存在 4 份重复全局广播循环；存在 11+3 处 type-only 循环依赖。
- **具体改造设计**：
  1. **立刻锁死防膨胀棘轮**：将 `tests/unit/arch-boundaries.test.ts` 的允许增长缓冲从 `+5% / 50 行` 改为 **`0 行`（严格只降不升）**，防止万行级热点文件继续变大。
  2. **按 `server/engine-service.ts` 8 个能力切片分批绞杀 `ClientSession`**（每次只拆一个独立域，配齐单测再合入）：
     - 第 1 批（最独立且含 `static` 状态）：剥离 `McpProjectHost`（去 `static mcpProjects`）、`FileMtimeCacheHost`、`PeriodicHousekeeper`（心跳/清理定时器）；
     - 第 2 批（跨引擎高复用收益）：剥离 `SnapshotBroadcastHost`（结合 `OPT-B2` 多 viewer 共享快照）、`TerminalHost`、`FileWorkspaceHost`、`TurnDiffHost`；
     - 第 3 批（核心执行解耦）：剥离 `SubagentLedgerHost`、`GoalPlanHost`、`ToolApprovalHost`，让 `pi` / `dsh` / `universal` 统一组合同一套宿主服务，引擎只保留「对话执行器」薄层。
  3. **零风险杂项清理**：合并 `server/index.ts` 的 4 处重复广播循环为单一 `broadcastToAllClients()` 助手；将引发 type-only 环的共享类型统一迁入 `server/contracts/` 或 `shared/`。

---

## 四、分阶段执行路线与验收门禁

### 阶段 1：体验速赢与内存止血（建议 1~2 周，低风险可并行）

- **包含项**：`OPT-A1`、`OPT-A2`、`OPT-A3`、`OPT-C1`、`OPT-D1`、`OPT-H1`（仅锁死棘轮 0 增量 + 合并广播循环）。
- **可并行泳道**：
  - 泳道 1（前端首屏）：`OPT-A1`（切 4 条泄漏链）+ `OPT-A2`（i18n 按需）+ `OPT-A3`（去 `pluginScope` 锁与 400ms 阻塞）；
  - 泳道 2（后端传输与并发）：`OPT-A1`（`compression()` 前移 + `/themes/:id.css` 缓存）+ `OPT-C1`（`routeTail` 分级 + `MessageWindowTap` 上限收敛）；
  - 泳道 3（设备中心）：`OPT-D1`（`store.ts` 去冗余深拷贝 + `conversationMessages` retention）。
- **阶段验收量化目标**：
  - 首屏 `web/dist/index.html` 直接引用资产 raw 体积较 3,184.6 KiB 下降 **≥ 25%**（仅 JS + i18n）；
  - `/api/*`、`/themes/:id.css` 全部开启 gzip，`themes` 命中 304；
  - 慢切会话期间 `abort` / `terminal_input` 响应 < 20ms；
  - 设备中心单事务 P95 耗时下降 ≥ 70%，`conversationMessages` 内存有界。

### 阶段 2：流式流畅度攻坚与跨引擎/跨端契约收口（建议 3~4 周，中风险）

- **包含项**：`OPT-B1`、`OPT-B2`、`OPT-A4`、`OPT-C2`、`OPT-E1`、`OPT-F1`。
- **关键依赖顺序**：
  - 先完成 `OPT-F1` 的 `shared/` 抽离，可顺带彻底消除前端直引 `server/` 的残留边；
  - `OPT-B1`（流式孤岛）先于 `OPT-B2`（视口降载）与 `OPT-B3`（拆 `useChat`）落地，避免并发改动 `MessageList.tsx` 冲突。
- **阶段验收量化目标**：
  - 首屏总 raw 体积（叠加 `OPT-A4` 懒域 CSS 拆包）压降至 **≤ 1,800 KiB raw / ≤ 420 KiB br**；
  - 200+ 消息流式输出期间历史卡片 0 次重渲染，Chrome DevTools / `test:browser` 帧率稳定无长任务；
  - 500 个 Universal 会话扫描期间主线程最大事件循环阻塞 < 20ms；
  - 所有引擎能力位与方法实现 100% 匹配，0 静默吞交互调用；`web/src` 运行时导入 `server/` 归零。

### 阶段 3：运行态健壮性与长期架构演进（按迭代节奏持续推进）

- **包含项**：`OPT-B3`、`OPT-D2`、`OPT-G1`、`OPT-H1`（`agent-service.ts` 按 8 切片分批抽离）、`OPT-G2`（第三方插件 Worker 隔离）。

### 每批提交统一硬门禁

1. `npx prettier --write <改动文件>`
2. `npm run typecheck`（6 个 tsconfig 零错误）
3. `npm run check:protocol`（动协议时）+ `npm run i18n:check`（动词条时）
4. 相关单测 + 新增架构守卫单测全绿；动 UI/样式/渲染路径必跑 `npm run test:browser`

---

## 五、明确暂不改造清单（防过度工程）

以下方向在常规架构评审中容易被提及，但结合 LenDeck「单机/个人长驻多引擎工作台」定位与 ROI 判断，**当前阶段明确不做**：

| 序号  | 事项                                                                 | 暂不改造原因                                                                                                                                                                                                                                                                |
| ----- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1** | 用 `react-window` / `react-virtualized` 硬套聊天消息流               | 流式 Markdown、代码块、折叠工具组与 Diff 卡片高度剧烈动态变化，硬接第三方虚拟列表极易破坏 `docs/streaming-stability.md` 的「阅读锚点零跳动」铁律。采用 `OPT-B1`（尾部流式孤岛）+ `OPT-B2`（历史 `content-visibility: auto` + 实测高度占位）即可拿到绝大多数收益且风险极低。 |
| **2** | 阶段 1 直接把 `device-center/store.ts` 推倒迁移到 SQLite             | `OPT-D1` 仅需小改动（补 `retention` + 消除 3~4 次冗余 `structuredClone`）即可消掉主要 CPU 与内存瓶颈；待后续单机设备/群消息规模真正突破数万级写入瓶颈时，再以独立专题引入 `node:sqlite`。                                                                                   |
| **3** | 将全部内置受信任插件一刀切迁入子进程沙箱                             | 内置核心插件与宿主高频协同，强行全量跨进程 RPC 会增加延迟与维护复杂度；合理边界是先做全量超时/错误隔离（`OPT-G1`），仅对第三方/社区插件引入可选 Worker 隔离（`OPT-G2`）。                                                                                                   |
| **4** | 一次性推倒重写 `server/agent-service.ts` 或全量重构 `server/` 根目录 | 17,486 行承载大量已由单测锁死的运行态边界（过户、压缩门控、退役 fail-closed），大爆炸式重写回归风险极高；必须通过 `OPT-H1` 锁死棘轮 + 按切片渐进绞杀。                                                                                                                      |
| **5** | 手工魔改 Vite 插件去删 `index.html` 的 38 条 `modulepreload`         | `modulepreload` 是静态依赖图的果而非因；通过 `OPT-A1/A2/A4` 切断泄漏链并拆分 i18n/CSS 后，Vite 生成的预加载列表会自然收缩，无需手工黑名单。                                                                                                                                 |
