# LenDeck 架构优化 `df` 分批改造执行手册（V2 复核修订版，2026-12-31）

> **关联方案**：[`len-architecture-optimization-plan-2026-12-30.md`](len-architecture-optimization-plan-2026-12-30.md)（全量 16 个 `OPT-*` 项）  
> **修订依据**：经 `pi-delegate`（`-t max` 只读深审）与主 Agent 源码/测试交叉实证复核后修订（2026-12-31），已剔除过期假设与高危错误设计。  
> **流程依据**：`dev-flow` 八步研发流程 + `pi-delegate` 派单规范 + `len-deck-sync.md` 发布与重启门禁  
> **核对基线**：`/projects/len-deck-dev` @ `7f3792993`（`dev` 与 `main` 同步），宿主机 `oracle-arm`（实测 `nproc` = **2 核** / 11 GiB，可用约 4.9 GiB）  
> **核心原则**：按风险等级与文件耦合度拆为 **18 个编号阶段（含 `DF-00` 文档/基线前置、`DF-04a/b/c/d`、`DF-13.0`～`DF-13.8` 拆层专项，共计 25 次独立流程；`DF-00` 不改业务代码）**，**每次独立走完步骤 1～8、独立验证、合入 `main` 并推送**后再开下一批。

---

## 一、全局前置条件与通用红线（所有批次共用）

### 1.1 启动前阻塞检查（步骤 1 必查）

- 在 `/projects/len-deck-dev` 执行 `git status --short`，**工作区不干净立即阻塞**（禁止擅自丢弃或覆盖）。
  - _当前快照（2026-12-31）_：此前 4 个无关业务代码改动已不在工作区；当前仅剩本次方案文档未提交，启动 `DF-01` 前需先确认 `git status --short` 干净。
- 确认就绪后记录 `BASE_SHA=$(git rev-parse HEAD)` 到 `/tmp/dev-flow-<runId>.json`，并挂载 8 步 `update_steps` 进度清单。

### 1.2 低核宿主机与验证硬约束（`oracle-arm` 2 核）

- **子代理并发上限**：`pi-delegate` worktree 并发写建议 **≤ 2 路**；超 2 路子任务分波次派发。
- **重型命令串行降权**：`typecheck`、`vitest`、`build` 禁止并发执行；`package.json` 已通过 `scripts/with-heavy-lock.mjs` 串行化 `build` / `test` / `test:browser`。子代理 prompt 须显式要求：Linux 下加 `nice -n 10 ionice -c 3` 且 `vitest` 加 `--maxWorkers=1`。
- **精确构建命令**：前端批次用 `npm run build:web`，后端批次用 `npm run build:server`，前后端均改才用 `npm run build`（它串行包含 `build:dsh-runtime`/`build:mermaid-vendor`/`build:runtrace-vendor`，耗时重）；动桌面 IPC 必跑 `npm run build:desktop`。

### 1.3 `df` 步骤 4～8 通用收口规范

- **步骤 4（逐路 Review 与独立提交）**：按依赖顺序逐路精读完整 `git diff`，重点核查新增 `as any` / `as unknown as` / `@ts-ignore` / 空 `catch`、旧逻辑等价覆盖、失败/回退路径与新增单测有效性；每路验收通过单独打一笔本地 `git commit`（暂不推送）。
- **步骤 5（独立只读终审）**：核验 `git rev-parse <首笔提交>^ == BASE_SHA`，将 `git diff BASE_SHA..HEAD` 导出到 `/tmp/pi-audit-<id>.diff`，用 `pi-run.mjs -D -T read,grep,find,ls -t max` 深度审查；超过 ~20 文件或 diff > 3,000 行时按模块分片并发审再汇总去重。
- **步骤 6～7（甄别修复与最终再审）**：小修主做、大修先趁干净工作区派 worktree 子修；步骤 6 修复默认留在工作区，经步骤 7 主 Agent 逐行深审后统一打一笔收口提交。
- **步骤 8（上线交付）**：干净工作区补齐未跑验收项 → 回 `/projects/len-deck` 执行 `git merge --ff-only dev` → `git push origin main`（自动双推 `local` 与 GitHub）；**重启边界**：含后端改动时**禁止主动重启本机 `len-deck.service`**，交付时提示用户手动重启；仅前端改动提示刷新页面；最后清理临时 worktree、临时分支及 `/tmp/dev-flow-*`、`/tmp/pi-audit-*`。

### 1.4 经 `pi max` + 实测交叉复核后的关键事实校正表

启动各批次前，一律以本表实测事实为准：

| 涉及批次        | 原 2026-12-30 / 初版表述                                                                                    | 2026-12-31 源码与测试实测真相                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DF-01`         | `web/dist/index.html` 40 资产 / 3,184.6 KiB raw                                                             | 总 `href`/`src` **47 条**（去重 46 个本地文件），**3,372.6 KiB raw / 866.8 KiB br**（含 `icons/icon-512.png` 149.1 KiB；纯 JS/CSS：`index.js` 1,048.9 / 242.1 KiB、`i18n.js` 639.8 / 161.4 KiB、`index.css` 750.6 / 86.1 KiB、`markdown.js` 322.1 / 79.7 KiB、`react.js` 213.7 / 56.7 KiB）                                                                                                                         |
| `DF-01`         | `SCMPanel` 静态泄漏                                                                                         | `web/src/hooks/useAppScmTab.tsx:3-5` **已 `lazy()` 加载**，非静态泄漏；真正残余：`ProjectPicker` 静态 re-export `DirectoryBrowser`、`server/tool-manager` **6 处**（`BarItem`/`SettingsModal`/`TopBar`/`SkillsPanel`/`ToolCallCapsule`/`ToolCallCard`）、`server/text-quote` **8 处**、`server/engine-catalog` **5 处**、`RemoteAccessPopover`                                                                      |
| `DF-01`         | `compression()` 前移会自动跳过 SSE                                                                          | **`compressible("text/event-stream") === true`！** 默认无 filter 前移会压坏 `local.ts:613`、`group-events.ts:46`、`shared-rooms.ts:253`、`path-portal.ts:320`、`quick-ask.ts:290` 全部 SSE 流（只 `flushHeaders()` 不 `flush()`）                                                                                                                                                                                   |
| `DF-01`         | `/themes/:id.css` 无 ETag、`index.ts:686` 挂载压缩                                                          | Express `res.send(string)` **已有弱 ETag**；真正问题是同步递归展开 `@import` 且 `mtimeKey` 需覆盖被 import 的 base 文件；`registerWebDistRoutes` 调用在 `server/index.ts:692`（`compression()` 在 `assets-plugins-routes.ts:289`）；`/themes/bases/:name.css`（`:151-164`）也需一并统一缓存策略                                                                                                                     |
| `DF-01`         | `OPT-A3` 去全局 `pluginScope` + 新增主题内联脚本                                                            | `plugin-sdk/client.mjs` 无 `host` 参数且 `onUiAction` 直读 `window.__piWebUiHost`，`plugin-loader-scope.test.ts` 与 `wave1-plugin-scope.test.ts` 锁定现行串行作用域；`web/index.html:48-109` **已有** `pi-web-ui:theme-vars` 内联脚本与 preload，只需移除 `main.tsx:121` 的 `await applyThemeAndWait`                                                                                                               |
| `DF-02`         | `OPT-C1` 放行 `abort`/`terminal_input`/`get_state` 进并发白名单                                             | `server/boot/ws-hello-dispatch.ts:73-77` `BROKER_ROUTED_MSG_TYPES` 仅含 **19 类命令**，`abort`/`terminal_input`/`list_files`/`get_state` 及握手 7 条初始化命令**从未经过 `routeTail`**；`switch_engine`（`:173`）反而绕过 `routeTail` 直接改 `activeEngine`；原验收测试会**假阳性通过**                                                                                                                             |
| `DF-02`         | `server/index.ts` 4 处广播、`module-cycles` 清 type-only 环                                                 | `server/index.ts` 实有 **5 处**（`:349, :784, :795, :896, :908`，另 `:1198` 关闭遍历）；`tests/unit/module-cycles.test.ts` 只检查运行时环，不检查 type-only 环                                                                                                                                                                                                                                                      |
| `DF-02`         | `arch-boundaries.test.ts` 直接设 0 缓冲                                                                     | **当前已存在 5 项失败 / 24 通过**（`room-hub-core.ts` 632>600、`ChatInput`/`SCMPanel`/`TopBar`/`use-chat`、`agent-service.ts` 16,225>16,148 / `universal-session.ts` 4,257>4,222、AGY 依赖回涨、`agy-transcript-metrics.ts` 602>600），须先决定 rebaseline 还是清理后再锁 0                                                                                                                                         |
| `DF-03`         | `store.ts` 浅拷贝 + `PartitionedAppendLog.retention` 留冷归档                                               | 事务回调原地修改对象元素，顶层浅拷贝会**破坏事务回滚**；`partition-log.ts:93-95,229-233` 的 `retention` 会触发 `rewrite()` **物理删除磁盘旧记录**而非冷归档；`task-state.ts:300,302` 也有按会话 `structuredClone`                                                                                                                                                                                                   |
| `DF-04a/b/c/d`  | 全量禁 `web/src → server/`、`ws-connection.ts` 校握手、`save_settings`、`gen-desktop-protocol.mjs` 生成 IPC | `web/src/protocol-version.ts` 是运行时 re-export，被 `scripts/check-protocol-sync.mjs:52-63` 强制校验；握手 `hello` 在 `server/boot/ws-hello-dispatch.ts:410+`；协议消息名是 **`set_settings`**（无 `save_settings`）；`gen-desktop-protocol.mjs` 只生成协议版本常量；`desktop/browser-host.ts` 另有 **18 个** `ipcMain.handle`（与 `main.ts` 18 个共 36 个）；`server/device-center` 无现成 UI capability 刷新接口 |
| `DF-06`         | `agent-service.ts:5347` 快照构造 / `buildConversationSnapshot`                                              | `emitSnapshotNow` 在 `:7470`；实际构造在 `subscribeConversation` `pushNow`（`:5279`）→ `snapshotForConversation`（`:5326`）；个性化字段（`readOnly`/`viewSeq`/`origin`）在 `ws-connection.ts` `decorateRoomFrame` 发送时注入                                                                                                                                                                                        |
| `DF-07`         | 拆 `domains.css` 748 KiB 并写 `@layer domains`                                                              | `web/src/styles.css:1` 层序为 `guard, base, theme, drawer, shell`（**无 `domains` 层**！）；`domains.css` 仅 40 行；`canvas.css`/`group.css` 已懒加载、`model-management.css` 在 `styles.css:6`；`settings-prompt-tools.css` 无内部 `@layer`，拆出失包装会压过全部层；`backgroundExecutors` 已有 `startTimeoutMs`                                                                                                   |
| `DF-08`         | 新建 `universal/session-store.ts` 摘要索引与异步 API、`agent-service.ts:15097`                              | `session-store.ts` **已实现** `.summary-index.json` 与 `*Async` 方法，`session-open.ts:144` 已有 `openSessionManagerAsync`；只剩残余同步点（`importLegacy`、`getGlobalDriverSessionIds`、`persistSnapshot statSync`、`openSessionManagerAsync:146` 调同步首行、`dsh-agent-service.ts` 含 `zstdCompressSync`、`agent-service.ts:15164`）                                                                             |
| `DF-09`         | 升级 `server/engine-catalog.ts` 为 `EngineDefinition`                                                       | 前端 5 处直引 `engine-catalog`，必须拆出 `shared/engine-catalog-meta.ts`（纯元数据）与 `server/engine-definition.ts`（factory/capabilities）；`PROTOCOL_VERSION = 65`                                                                                                                                                                                                                                               |
| `DF-10`         | `web/src/use-chat-scroll.ts` / `scroll-viewport-controller.ts`                                              | 实际路径在 `web/src/components/use-chat-scroll.ts` 与 `web/src/components/scroll-viewport-controller.ts`                                                                                                                                                                                                                                                                                                            |
| `DF-12`         | `server/plugins.ts:1667` / `:3945`、`mcp-bridge.ts:216` 白名单                                              | `await this.activate` 在 `:1673`、动态 `import()` 在 `:3932`；`mcp-bridge.ts:49-50` `expandEnvVars` 仍直读 `process.env`，极简白名单会误伤 Windows/代理/API Key；`ssh` 调用点达 30+ 处                                                                                                                                                                                                                              |
| `DF-13.0～13.8` | `agent-service.ts` 17,486 行、`session-core/` 2 个 host                                                     | `server/agent-service.ts` 当前 **17,509 行**（600 成员）；`server/domains/session-core/` 已有 **6 个文件**；已升级为 `server/pi/*` 单向分层专项，见 [`pi-session-decomp-plan-2026-12-31.md`](pi-session-decomp-plan-2026-12-31.md)                                                                                                                                                                                  |

---

## 二、全量 `df` 批次总览与依赖图

| 批次              | 覆盖 `OPT-*`                           | 主题                                                                                               | 风险 / 步骤 2 门禁                       | 前置依赖              | 构建命令                      | 建议重启 |
| ----------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------- | --------------------- | ----------------------------- | -------- |
| **DF-00**         | —                                      | 只读基线核查与 `arch-boundaries` 存量 5 项失败处置拍板（不改业务代码）                             | 🟢 低 / **拍板基线口径**                 | 无                    | 无                            | 否       |
| **DF-01**         | `OPT-A1` + `OPT-A2` + `OPT-A3`（精简） | 首屏止漏（修正清单）、i18n 分层按需、`compression` 安全前移+主题缓存、非阻塞主题                   | 🟢 低 / 默认直通                         | DF-00 + 清理 4 脏文件 | `build`                       | 是       |
| **DF-02**         | `OPT-C1`（重写）+ `OPT-H1a`            | `switch_engine` 入串行通道与 19 类 broker 分级、WS 缓存收敛、5 处广播合并与棘轮归零                | 🟡 中 / **暂停拍板路由与基线**           | DF-00                 | `build:server`                | 是       |
| **DF-03**         | `OPT-D1`（重写）                       | 设备中心 `store.ts` 按触碰集合克隆、冷归档保留方案与局部 `reconcile`                               | 🟡 中 / **暂停拍板冷归档方案**           | DF-00                 | `build:server`                | 是       |
| **DF-04a**        | `OPT-F1`（1/4）                        | `shared/` 契约下沉 + `protocol-version` 单源协调 + `web-server-boundary` 守卫                      | 🟡 中 / 默认直通                         | DF-01（`tool-names`） | `build`                       | 是       |
| **DF-04b**        | `OPT-F1`（2/4）                        | `ws-dispatch` 穷尽映射 + `ws-hello-dispatch.ts` 兼容握手与 `set_settings` 校验                     | 🟡 中 / 默认直通                         | DF-04a                | `build`                       | 是       |
| **DF-04c**        | `OPT-F1`（3/4）                        | `shared/desktop-ipc.ts` 覆盖 `main.ts` + `browser-host.ts`（36 通道）+ updater 拍板                | 🟡 中 / **暂停拍板 `bundled-runtime`**   | DF-04a                | `build:web` + `build:desktop` | 否       |
| **DF-04d**        | `OPT-F1`（4/4）                        | 移动端 Hub capability 静默续期（先补服务端续期接口，取消 7.5h 硬 reload）                          | 🟡 中 / **暂停拍板续期鉴权**             | DF-03 建议后          | `build`（含 mobile）          | 是       |
| **DF-05**         | `OPT-B1`                               | 流式未定稿轮次簇孤岛、`memo` 修复与 `O(1)` delta + 后台 tab 安全 RAF                               | 🟡 中 / 先补回归测试                     | 建议 DF-02 后         | `build:web`                   | 否       |
| **DF-06**         | `OPT-B2`                               | 历史 `content-visibility` 慎用降载、CSS 瘦身与 `subscribeConversation` 快照共享                    | 🟡 中 / 默认直通                         | **DF-05 必须先合入**  | `build`                       | 是       |
| **DF-07**         | `OPT-A4`（重写）                       | 单入口 CSS 既有层拆包 + `plugins.ts:1673` 每插件激活超时（收口于此，DF-12 不重复）                 | 🟡 中 / 默认直通                         | DF-04a 后             | `build`                       | 是       |
| **DF-08**         | `OPT-C2`（精简）                       | 残余同步 FS 清理（`importLegacy`/`session-open`/DSH `zstdCompressSync`/`:15164`）+ 棘轮            | 🟡 中 / 默认直通                         | DF-02 棘轮后          | `build:server`                | 是       |
| **DF-09**         | `OPT-E1`                               | `shared/engine-catalog-meta.ts` + `server/engine-definition.ts` + 消除静默 `?.()`                  | 🟡 中 / **暂停拍板不支持回执**           | **DF-04a 必须先合入** | `build`                       | 是       |
| **DF-10**         | `OPT-B3`                               | `useChat` 拆域外部 store + 统一 `ScrollViewportController` 三态互斥状态机                          | 🟡 中大 / **暂停拍板 store 边界**        | **DF-05 + DF-06 后**  | `build:web`                   | 否       |
| **DF-11**         | `OPT-D2`                               | `protocol-constants.ts` 去环、在途 `botConfigSnapshot` 与可配置弱网重连                            | 🟡 中 / **暂停拍板阈值与实时禁用**       | **DF-03 必须先合入**  | `build:server`                | 是       |
| **DF-12**         | `OPT-G1`（瘦身）                       | MCP 敏感键剔除+`expandEnvVars` 收口、PTY/MCP 可配置配额、画布事件化、SSH 插件 proxy                | 🟡 中大 / **暂停拍板 env/配额/SSH 范围** | DF-02、DF-07、DF-09   | `build:server`                | 是       |
| **DF-13.0～13.8** | `OPT-H1b`                              | `agent-service.ts` 彻底拆层专项（`server/pi/*` 4 层单向拆分，17,509L → ~1,800～2,800L，9 次 `df`） | 🔴 高 / **Phase 2～4 每批暂停拍板**      | DF-02 + DF-06 + DF-08 | `build:server`                | 是       |
| **DF-14**         | `OPT-G2`                               | 第三方纯 JS 插件最小能力子集 Worker 沙箱 spike / 原型                                              | 🔴 高 / **必停拍板架构方案**             | DF-12 后              | `build`                       | 是       |

```text
DF-00（只读基线拍板）
  ├──► DF-01 ──► DF-04a ──┬──► DF-04b
  │                       ├──► DF-04c
  │                       ├──► DF-07（含 plugins.ts 超时）
  │                       └──► DF-09
  ├──► DF-02 ──┬──► DF-08
  │            └──► DF-05 ──► DF-06 ──► DF-10
  └──► DF-03 ──┬──► DF-11
               └──► DF-04d（移动端续期）
  (DF-02 + DF-07 + DF-09) ──► DF-12 ──► DF-14（先 spike）
  (DF-02 + DF-06 + DF-08) ──► DF-13.0 ──► DF-13.1～13.2 ──► DF-13.3～13.5 ──► DF-13.6～13.7 ──► DF-13.8
```

---

## 三、各批次 `df` 执行卡

### DF-00：前置基线核查与门禁口径拍板（只读，不改业务代码）

- **必做清单**：
  1. 确认并处理当前 4 个无关未提交改动（`LocaleModal.tsx`、`TopBar.tsx`、`topbar-model.css`、`topbar-panel-toggle.test.ts`）。
  2. 记录 `tests/unit/arch-boundaries.test.ts` 存量 5 项失败处置方案（单独先清 debt，或在 `DF-02` 冻结当前有效行数为基线并设 0 缓冲）。
  3. 固化首屏资产测量脚本（统一统计 `web/dist/index.html` 本地引用 raw 与 br 字节数，明确是否计入 `icons/icon-512.png` 149.1 KiB 与 CSS/JS 分项）。
  4. 拍板 `bundled-runtime` 离线回退是否永久废弃（决定 `DF-04c` 是否删死分支）。

---

### DF-01：首屏止漏、i18n 分层按需与安全压缩/主题缓存（`OPT-A1` + `OPT-A2` + `OPT-A3` 精简）

- **启动口令**：`df 执行 DF-01，参照 docs/len/len-architecture-df-batches-2026-12-31.md`
- **目标 / 非目标**：
  - 做：切断实存静态泄漏链——`ProjectPicker.tsx` 改懒加载 `DirectoryBrowser`、下沉 `shared/tool-names.ts`（同步改全 **6 处**消费者：`BarItem`/`SettingsModal`/`TopBar`/`SkillsPanel`/`ToolCallCapsule`/`ToolCallCard`）、`RemoteAccessPopover` 改 `lazy`（**不再改已懒加载的 `SCMPanel`**）；下沉 `shared/text-quote.ts`（视复杂度也可留至 `DF-04a`，若本批不做需在守卫白名单注明）；`compression()` 前移至所有路由前并**显式跳过 `text/event-stream` 与 `no-transform`**（同时设定合理 `threshold` 如 `256` 避免误判）；`server/themes.ts` 异步缓存且 **`mtimeKey` 覆盖递归 `@import` 所有文件**（同步统一 `/themes/bases/:name.css` 缓存策略）；`i18n` 保留**同步最小 `core` 词典 + 全量 type-only `MessageKey` + `createCatalog` 测试导出**，非核心域词典按需加载并移除浏览器运行期 `matchAll`；`plugin-loader.ts` **首屏仅加载 `preload` 插件**；`web/src/main.tsx:121` 移除 `await applyThemeAndWait(loadTheme(), 400)`（**复用 `web/index.html:48-109` 既有 14 token 内联脚本，不重写**）。
  - 不做：**不删除 `plugin-host.ts` 全局 `pluginScope` 锁**（受 `plugin-sdk/client.mjs` 无 `host` 参数及 `plugin-loader-scope.test.ts` / `wave1-plugin-scope.test.ts` 锁定，留待未来 SDK v2）。
- **步骤 3 执行分工**（严格防文件冲突，每波 ≤ 2 路）：
  - **主 Agent 亲自实施**：`OPT-A1` 后端（`server/index.ts` `compression()` 前移 + SSE filter、`assets-plugins-routes.ts:151-176`、`server/themes.ts`）+ 统一收口 `web/src/App.tsx` 与懒入口包装（防止路 A 与路 B 同改 `App.tsx` 冲突！）。
  - **波次 1 子代理 worktree**：路 A（`ProjectPicker.tsx`、`shared/tool-names.ts` + 6 处消费方、新建 `tests/unit/entry-bundle-leaks.test.ts` 扫描需覆盖多行 import/`export from`/`lazy`/擦除 `import type`）；路 B（`OPT-A2`：`web/src/i18n/catalog.ts`、`web/src/i18n.tsx` 同步 `core` + `loadI18nDomain`）。
  - **波次 2 子代理 worktree**：路 C（`web/src/plugin-loader.ts` 仅首屏 `preload` + `web/src/main.tsx:121` 非阻塞主题）。
- **验收与量化门槛**：
  - 串行跑：`npm run typecheck` + `npm run i18n:check` + `npx vitest run --maxWorkers=1 tests/unit/entry-bundle-leaks.test.ts tests/unit/i18n-catalog.test.ts tests/unit/i18n-runtime.test.ts tests/unit/plugin-loader-scope.test.ts tests/unit/wave1-plugin-scope.test.ts tests/unit/theme-base-import.test.ts tests/unit/theme-readiness-retry.test.ts tests/unit/tool-manager.test.ts` + `npm run test:browser`。
  - 隔离端口 HTTP 集成验证：SSE 端点（如 `/api/device-center/rooms/:id/events` 或最小 SSE）开启压缩后首条事件即时到达（未被 gzip 缓冲）；`>1KB` 的 `/api/*` 与 `/themes/default.css` 返回 `Content-Encoding: gzip` 且 `If-None-Match` 返回 `304`。
  - 用 `DF-00` 固化脚本复测：JS+i18n 首屏 raw 较 3,223.5 KiB（不含图标）下降 **≥ 25%**。
  - 构建：`npm run build`，提示用户手动重启 `len-deck.service`。

---

### DF-02：后端真队列收口、WS 缓存收敛、广播合并与棘轮归零（`OPT-C1` 重写 + `OPT-H1a`）

- **启动口令**：`df 执行 DF-02，参照 docs/len/len-architecture-df-batches-2026-12-31.md`
- **步骤 2 门禁**：**暂停确认** ① `switch_engine` 纳入 `routeTail` 串行通道对交互延迟的影响；② `arch-boundaries` 存量 5 项失败先修还是先 rebaseline 再锁 0。
- **目标 / 非目标**：
  - 做：聚焦**真正走 `BROKER_ROUTED_MSG_TYPES` 的 19 类命令**（`ws-hello-dispatch.ts:73-77`）做语义分级；将 `switch_engine`（`:173`）纳入与 `broker.routeMessage` 相同的串行协调通道（消除 `switchActiveEngine` 与 `switch_session`/`prompt` 并发改 `activeEngine` 的真实竞态）；核查 `multi-engine.ts:1114` 的 `list_projects` 死分支；`server/message-window.ts:11` `MAX_CACHED_CONVERSATIONS` 64 → 8 并补“淘汰后 rehydrate/`loadEarlier`”测试；`multi-engine.ts:496-513` digest 去全量 `JSON.stringify`；合并 `server/index.ts` **全部 5 处**广播循环（`:349, :784, :795, :896, :908`，保留 `bufferedAmount` 背压与 `try/catch`）；`tests/unit/arch-boundaries.test.ts:22-30` 按 `DF-00` 口径冻结基线并设 `0` 缓冲（**删除涉及 `module-cycles.test.ts` type-only 环的误述**）。
  - 不做：不在 `isConcurrentHostCommand` 塞入根本不经 broker 的 `abort`/`terminal_input`/`get_state`（改为补并发直通回归单测）。
- **步骤 3 分工**：
  - **主 Agent 亲自实施**：`OPT-C1` 全部队列与 `switch_engine` 串行竞态修复、`message-window.ts` 上限收敛。
  - **子代理 worktree**：`OPT-H1a`（`server/index.ts` 5 处广播合并 + `arch-boundaries.test.ts` 基线冻结归零）。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/command-routing-and-state-ownership.test.ts tests/unit/cross-engine-queue.test.ts tests/unit/multi-engine-switch-session.test.ts tests/unit/multi-engine-runtime-isolation.test.ts tests/unit/message-window.test.ts tests/unit/workspace-queue.test.ts tests/unit/arch-boundaries.test.ts tests/unit/module-cycles.test.ts` + 新增真实竞态单测（`switch_engine` 挂起期间发 `switch_session`/`prompt`、跨引擎切换期间发 `prompt`）。
- **构建**：`npm run build:server`，提示手动重启 `len-deck.service`。

---

### DF-03：设备中心持久化深拷贝降载与冷归档方案（`OPT-D1` 重写）

- **启动口令**：`df 执行 DF-03，参照 docs/len/len-architecture-df-batches-2026-12-31.md`
- **步骤 2 门禁**：**暂停拍板** `conversationMessages` 冷归档方案（因现有 `PartitionedAppendLog.retention` 在 `rewrite()` 时会**物理删除磁盘旧记录**，必须二选一：① 仅裁剪内存保留视图 + append log 不 rewrite + `conversationPage` 回退读日志；② 新增独立冷归档文件与分页倒读 API）。
- **目标 / 非目标**：
  - 做：`store.ts` `transact()` 仅对**未触碰的顶层集合**复用引用，**被触碰集合必须深克隆集合及元素**（严禁顶层浅拷贝导致原地修改污染 `this.state` 回滚！）；保留 `structuredClone(result)` 直到逐一审计回调返回引用；优化 `task-state.ts:300,302` 的 `reconcileConversationState` 为仅克隆变化会话；`persist()` 仅对 `transact()` 独占产出的 `draft/diff` 省去二次 clone；`computeCollectionDiff` 跳过未修改集合；`readView()` 仅迁移已审计确认只读且不修改返回对象的调用点（禁止返回活可变引用）。
  - 不做：不迁 SQLite；不直接往现有 `PartitionedAppendLog` 填 `retention` 了事。
- **步骤 3 分工**：**主 Agent 亲自实施** `store.ts` / `partition-log.ts` / `task-state.ts` 核心；子代理 worktree 负责审计并迁首批只读 `readView()` 调用点与固定数据集（warmup + 多轮中位数）压测单测。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/device-hub-store-transaction.test.ts tests/unit/device-hub-storage.test.ts tests/unit/device-hub-conversations.test.ts tests/unit/device-center-storage-integrity.test.ts tests/unit/device-center-hub.test.ts tests/unit/device-hub-split-guard.test.ts`；事务抛错零脏写回滚；压测 1,000 次 `transact()`（固定夹具多轮中位数）对比降幅。
- **构建**：`npm run build:server`，提示手动重启 `len-deck.service`。

---

### DF-04a：`shared/` 契约下沉 + 协议版本单源协调 + 边界守卫（`OPT-F1` 1/4）

- **目标**：迁移 `web/src/` 直引 `server/` 的纯常量/工具函数（`text-quote`、`builtin-modules`、`queue-utils`、`approval-default-rules`、`prompt-token-estimate` 等）到 `shared/`；**同步处理 `protocol-version` 单源冲突**：将 `server/protocol-version.ts` 迁入 `shared/protocol-version.ts`（同步更新 `scripts/check-protocol-sync.mjs`、`web/src/protocol-version.ts`、`scripts/gen-desktop-protocol.mjs` 与相关测试）或显式白名单该单源 re-export；新增 `tests/unit/web-server-boundary.test.ts`。
- **分工**：主 Agent 定 `protocol-version` 归属与 `check-protocol-sync.mjs` 改动；子代理 worktree 分批迁纯模块与补边界守卫。
- **验收**：`npm run typecheck` + `npm run check:protocol` + `npx vitest run --maxWorkers=1 tests/unit/web-server-boundary.test.ts tests/unit/protocol-version-single-source.test.ts tests/unit/desktop-kernel-compat.test.ts tests/unit/plugin-sdk-browser-safe.test.ts`；构建：`npm run build`，提示重启。

### DF-04b：`ws-dispatch` 穷尽映射 + 握手版本与 `set_settings` 校验（`OPT-F1` 2/4）

- **目标**：`web/src/chat/ws-dispatch.ts` 改 `ServerMessage["type"]` 编译期穷尽映射（带显式 `IGNORED_SERVER_MESSAGES`）；在 **`server/boot/ws-hello-dispatch.ts`**（而非 `ws-connection.ts`）加 `hello.protocolVersion` 范围校验（**兼容缺省版本旧客户端**，仅拒绝显式不兼容版本）；为 `set_cwd`、`delete_session`、**`set_settings`**（非 `save_settings`）、`tool_approval_response` 补必填校验。
- **分工**：主 Agent 实施 `ws-hello-dispatch.ts` 校验；子代理 worktree 改 `ws-dispatch.ts` 穷尽映射。
- **验收**：`npm run typecheck` + `npm run check:protocol` + `npx vitest run --maxWorkers=1 tests/unit/ws-dispatch-routes.test.ts tests/unit/ws-unknown-types.test.ts tests/unit/ws-origin-guard.test.ts tests/unit/ws-refusal-coverage.test.ts`；构建：`npm run build`，提示重启。

### DF-04c：桌面 IPC 单源 `DesktopIpcMap`（`OPT-F1` 3/4）

- **步骤 2 门禁**：依据 `DF-00` 结论拍板 `bundled-runtime` 回退开关是否保留（**未废弃前禁删 `runtime-updater` 分支**）。
- **目标**：新建 `shared/desktop-ipc.ts` 覆盖 **`desktop/main.ts`（18 通道）+ `desktop/browser-host.ts`（18 通道）+ `desktop/preload.cts` + `web/src/desktop.ts`** 共 36 个通道（`scripts/gen-desktop-protocol.mjs` 只管协议版本，不碰 IPC 生成）。
- **验收**：`npm run typecheck` + `npm run build:web` + **`npm run build:desktop`** + `npx vitest run --maxWorkers=1 tests/unit/desktop-hub-browser.test.ts tests/unit/desktop-kernel-compat.test.ts`；仅桌面/前端变化，无需重启后端服务。

### DF-04d：移动端 Hub capability 静默续期（`OPT-F1` 4/4）

- **步骤 2 门禁**：**暂停拍板** Hub 端 capability 续期/重发鉴权协议与失效兜底。
- **目标**：先在 `server/device-center/` 新增 UI capability 静默续期接口与测试（当前不存在），再改 `mobile/src/main.tsx:491-495` 与 `configureMobileRuntime` 支持动态替换 base URL/token 并平滑重连，取消 7.5h 硬 `window.location.reload()`。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/hub-mobile.test.ts tests/unit/device-center-hub.test.ts` + 移动端续期/失效回退单测；构建：`npm run build`，提示重启。

---

### DF-05：流式未定稿轮次簇孤岛、`memo` 修复与安全 RAF 合并（`OPT-B1`）

- **前置依赖**：建议 `DF-02` 后；**必须先于 `DF-06` 和 `DF-10`**。
- **关键修正**：
  - 孤岛粒度定为「**当前未定稿轮次簇**」（保持同一 `TurnWorkCluster` 内流式消息与工具调用同组、安静模式折叠、`turnDiffAfterItemIndex`、搜索/跳转与 `syncStreamRenderKeys` 语义完整，严守 `docs/streaming-stability.md`）。
  - **空闲态最后一条已落盘消息的 `isLast` 仍需为 `true`**（承接 `onRetry`/`turnFinishedAt`）。
  - `messages-store.ts` 的 `committedIdSet` + RAF 合并须**先合并 chunk 再 `applyMessageDelta`**，并加 **`setTimeout` 后台标签页兜底 + `visibilitychange` flush**（防后台 tab RAF 暂停导致 token 不刷新），在 `message_end`/`snapshot`/`snapshot_delta`/切会话时立即 flush 或 cancel。
- **分工**：主 Agent 实施孤岛簇、稳定 render key 与 RAF/flush 状态机；子代理 worktree 解耦 `useMessageCardRenderers.tsx` 并写 **React Profiler / 组件实际 render 计数单测**（200 条历史 + 50 次 `message_delta` 历史卡片 0 重渲染）。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/messages-store.test.ts tests/unit/message-list-identity.test.ts tests/unit/message-list-preview-handoff.test.ts tests/unit/stream-segment-identity.test.ts tests/unit/stream-markdown-fold.test.ts tests/unit/turn-tools-clustering.test.ts tests/unit/thinking-stream-finalization.test.ts` + `npm run test:browser`；构建：`npm run build:web`。

---

### DF-06：长历史视口降载、热路径 CSS 瘦身与多 viewer 快照共享（`OPT-B2`）

- **前置依赖**：**`DF-05` 必须已合入 `main`**。
- **关键修正**：
  - `content-visibility: auto` 仅用于静态已定稿、非展开动画、非流式轮次卡片；用 `contentvisibilityautostatechange` 或实测高度回填（注意 `ResizeObserver` 对跳过渲染元素的限制），在 `test:browser` 中实测 500/1000 条滚动锚点与 `Ctrl+F` 页面查找行为（锚点误差 ≤ 2px）。
  - 多 viewer 快照共享定位改为 **`server/agent-service.ts:5279` `subscribeConversation` / `pushNow` 与 `:5326` `snapshotForConversation`**（按 `conv + rev` 缓存基础快照，保留每 viewer 独立 `SnapshotEmitter`/防抖/forceFull），并明确 `readOnly`/`viewSeq`/`origin` 实际在 **`ws-connection.ts:135-140` `decorateRoomFrame`** 发送时注入；验收改为统计 `snapshotForConversation` 调用次数（3 viewer = 1 次）。
- **分工**：主 Agent 实施 `subscribeConversation`/`snapshotForConversation` 共享；子代理 worktree 实施 `content-visibility`（含实测浏览器用例）与热路径 `:has()`（118 处排查）/`transition: all`（88 处收窄）。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/serialize-streaming-performance.test.ts tests/unit/message-list-jump-history.test.ts tests/unit/arch-boundaries.test.ts` + 全部 CSS 对比度守卫 + `npm run test:browser`；构建：`npm run build`，提示重启并刷新页面。

---

### DF-07：单入口 CSS 既有层拆包与 `plugins.ts` 激活超时（`OPT-A4` 重写）

- **前置依赖**：`DF-04a` 后执行。
- **关键修正**：
  - **严禁使用 `@layer domains`**（`web/src/styles.css:1` 只有 `guard, base, theme, drawer, shell`）；
  - 剔除已懒加载的 `canvas.css`（`CanvasStudio.tsx:1`）、`group.css`（`GroupConversation.tsx:1`）及已在 `styles.css:6` 的 `model-management.css`；`device-center.css`/`settings.css`/`plugins.css` 明确为多入口共用，默认保留或全入口补齐后才移出；`settings-prompt-tools.css` **无内部 `@layer`**，懒加载必须包 `@layer base`；
  - 服务端：`backgroundExecutors` 已有 `startTimeoutMs`，本批**唯一收口 `server/plugins.ts:1673` `loadGeneration` 单插件激活超时 + 拓扑顺序**（`DF-12` 不重复改此处）；`server/index.ts` 启动预热仅在梳理清 `acquireStartupLock`/路由/依赖后按需后移。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/plugin-requires.test.ts tests/unit/plugin-preload-dispose.test.ts tests/unit/plugin-phase.test.ts tests/unit/theme-text-contrast.test.ts tests/unit/accent-contrast.test.ts tests/unit/semantic-contrast.test.ts` + `npm run test:browser`；构建：`npm run build`，提示重启。

---

### DF-08：残余热路径同步 FS 清理与棘轮守卫（`OPT-C2` 精简）

- **前置依赖**：`DF-02`（棘轮归零）后执行。
- **关键修正**：`universal/session-store.ts` **已有** `.summary-index.json` 与 `*Async` API，`session-open.ts:144` **已有** `openSessionManagerAsync`；本批**只清理残余同步点**：
  - `session-store.ts`：`importLegacy`（`:1240-1310` 同步 `readdirSync/readFileSync/unlinkSync`）、`getGlobalDriverSessionIds` 同步调用方、`persistSnapshot`（`:1145`）`statSync`；
  - `session-open.ts:146`：`openSessionManagerAsync` 复用已异步读取的首行，不再先调同步 `assertSupportedTranscriptVersion`；
  - `server/dsh/dsh-agent-service.ts`：完整清单（`:2676, :2814, :3001, :3007, :3067, :3078, :3080, :3117, :3119, :3153, :3354, :4348 zstdCompressSync, :4475, :4694, :5102`）；
  - `server/agent-service.ts:15164`（非 `:15097`）`writeFileSync(sessionFile, ...)` 改异步原子写；
  - 新增 `tests/unit/sync-fs-hotpath-guard.test.ts` 与既有 `sync-atomic-write-ratchet.test.ts` 互补去重。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/universal-session-store-async.test.ts tests/unit/universal-session-store-isolation.test.ts tests/unit/session-open-async.test.ts tests/unit/canvas-persistence.test.ts tests/unit/sync-atomic-write-ratchet.test.ts tests/unit/sync-fs-hotpath-guard.test.ts tests/unit/arch-boundaries.test.ts`；构建：`npm run build:server`，提示重启。

---

### DF-09：多引擎能力单源注册表与消除静默降级（`OPT-E1`）

- **前置依赖**：**`DF-04a` 必须先合入 `main`**。
- **关键修正**：拆为 `shared/engine-catalog-meta.ts`（纯元数据，供前端 5 处消费，不触发 `web-server-boundary`）+ `server/engine-definition.ts`（`factory`/`capabilities` 装配）；`invokeSessionCapability` **优先复用既有 `notice` + 结构化 error code**（避免新增 `ServerMessage` 类型引发 `PROTOCOL_VERSION = 65` 全端 bump）；`engine-capability-truth.test.ts` 改为「能力位 ↔ 服务/会话方法映射表 + UI 读取能力位静态扫描」。
- **步骤 2 门禁**：暂停确认 `unsupported` 回执双语文案与 UI 提示口径。
- **验收**：`npm run typecheck` + `npm run check:protocol` + `npm run i18n:check` + `npx vitest run --maxWorkers=1 tests/unit/engine-capabilities.test.ts tests/unit/engine-interface-conformance.test.ts tests/unit/engine-routing-table.test.ts tests/unit/engine-service-single-source.test.ts tests/unit/engine-capability-truth.test.ts tests/unit/ws-engine-routes.test.ts tests/unit/codex-engine-wiring.test.ts`；构建：`npm run build`，提示重启。

---

### DF-10：`useChat` 拆域外部 store 与统一滚动控制器（`OPT-B3`）

- **前置依赖**：**`DF-05` + `DF-06` 必须先合入 `main`**。
- **路径校正**：统一 **`web/src/components/use-chat-scroll.ts`**、**`web/src/components/scroll-viewport-controller.ts`**、`web/src/hooks/usePrependAnchor.ts`、`web/src/hooks/useFreeScrollAnchor.ts`（复用既有 `chat-scroll-fsm.ts`）为 `pinned-bottom` / `free-scroll` / `prepend-anchoring` 三态互斥状态机；`web/src/use-chat.ts`（951 行）拆为 4 个 `useSyncExternalStore` 外部 store。
- **步骤 2 门禁**：暂停确认 4 个 store 状态归属与跨 store 副作用策略。
- **验收**：`npm run typecheck` + `npm run test:browser`（重点 `chat-scroll.browser.test.tsx`、`mobile-layout-regression.browser.test.tsx`）+ 关联单测；构建：`npm run build:web`。

---

### DF-11：设备中心弱网容错与在途任务版本快照（`OPT-D2`）

- **前置依赖**：**`DF-03` 必须先合入 `main`**。
- **关键修正**：抽取 `server/device-center/protocol-constants.ts`（收口 `hub.ts:116` 引 `relay.ts:59-70` `RELAY_LIMITS` 的反向依赖）；`botConfigSnapshot` 需定义任务记录持久化/claim/renew/accept/task-state/执行侧统一契约及老任务回退兼容，并**明确安全例外：Bot 被禁用或撤销仍须实时拦截新 claim 或中止**；弱网心跳/超时阈值用环境变量灰度并保留旧默认兼容老节点。
- **步骤 2 门禁**：暂停确认阈值默认值与安全实时禁用边界。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/device-center-hub.test.ts tests/unit/device-center-relay.test.ts tests/unit/device-task-recovery.test.ts tests/unit/device-task-recovery-atomic.test.ts tests/unit/device-center-bot-collab.test.ts tests/unit/device-center-hub-contract.test.ts tests/unit/module-cycles.test.ts`；构建：`npm run build:server`，提示重启。

---

### DF-12：MCP `env` 敏感剔除、配额、画布事件化与插件侧 SSH proxy（`OPT-G1` 瘦身）

- **前置依赖**：`DF-02`、`DF-07`、`DF-09` 后执行（**`plugins.ts` 激活超时已在 `DF-07` 完成，本批不重复**，仅补热重载清理告警）。
- **关键修正**：
  - `server/mcp-bridge.ts:213-217` 改为「保留必要系统/代理/Windows 环境变量 + 默认剔除敏感键（`*_KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL`）或 opt-in 白名单」，且 **`:49-50` `expandEnvVars` 同步只从允许集合展开**；
  - PTY/MCP 全局配额做成可配置环境变量 + 软限制/回收空闲句柄；
  - 画布事件化先定义轻量跨引擎 `onTurnComplete` 接口替代 `canvas-orchestrator.ts:1527` `sleep(1200)`，按 `workspaceKey` 分池并发的同时叠加**全局并发上限**（适配 2 核机器）；
  - SSH 单例涉及 30+ 处调用点，本批**先只对插件暴露权限裁剪 proxy + 保留全局只读兼容层**，全仓注入化按需另开独立批次。
- **步骤 2 门禁**：暂停确认 `env` 排除规则、配额默认值与 SSH 范围。
- **验收**：`npm run typecheck` + `npx vitest run --maxWorkers=1 tests/unit/plugin-unload-residue.test.ts tests/unit/plugin-permissions.test.ts tests/unit/terminal-lifecycle.test.ts tests/unit/canvas-orchestrator.test.ts tests/unit/remote-ssh-service.test.ts tests/unit/remote-ssh-integration.test.ts tests/unit/bot-mcp-execution.test.ts`；构建：`npm run build:server`，提示重启。

---

### DF-13.0～DF-13.8：`agent-service.ts` 彻底拆层专项（`OPT-H1b` 治本版）

- **专项计划书**：完整分层架构、可维护/可扩展/性能硬约束与 9 批次明细见 [`pi-session-decomp-plan-2026-12-31.md`](pi-session-decomp-plan-2026-12-31.md)。
- **启动口令**：`df 执行 DF-13.<N>，参照 docs/len/pi-session-decomp-plan-2026-12-31.md`
- **前置依赖**：`DF-02`（棘轮归零）+ `DF-06`（快照共享）+ `DF-08`（残余同步 FS 清理）；建议高 ROI 性能包落地后再启动本专项。
- **核心目标与硬约束**：
  - 将 `server/agent-service.ts`（17,509 物理行 / 16,225 有效行）压缩为 **~1,800～2,800 物理行**的 `ClientSession` 薄门面，拆出 **18～25 个 200～550 行**的 `server/pi/*` 单向无环协作者（单文件 ≤ 600 有效行，严禁反向 import `agent-service.ts`）；
  - 禁止 50 字段 God Context 假拆：用 `PiClientState` + ≤ 8 种低频生命周期事件的 `PiClientEvents` 切清所有权，**流式 delta 热路径直连窄回调不走事件总线**，零额外深拷贝；
  - 9 批节奏：`DF-13.0`（守卫+黑盒回归网）→ `DF-13.1～13.2`（Layer 1 状态/事件/MCP/清理器/模型设置，去 `static` 全局单例）→ `DF-13.3～13.5`（Layer 3 交互/GoalPlan/NativeCli/子代理）→ `DF-13.6～13.7`（Layer 2 工厂声明式化/事件流/喂轮）→ `DF-13.8`（会话生命周期/历史编排与门面收口）。
- **验收**：每批独立走完步骤 1～8 并同步下调 `arch-boundaries.test.ts` 行数基线；Phase 3/4 必跑 `serialize-streaming-performance.test.ts`、`npm test`、`npm run test:smoke:core`；构建：`npm run build:server`，提示重启。

---

### DF-14：第三方纯 JS 插件最小能力子集 Worker 沙箱 Spike（`OPT-G2`）

- **前置依赖**：`DF-12` 后执行。
- **定位修正**：鉴于现有 `PluginHost` 同步/异步混用且大量回调/对象句柄跨进程不可直接序列化，**降级为架构 spike / 原型 + 新 SDK v2 最小纯 JS 插件能力子集**，不承诺一次性覆盖存量全量插件或原生模块（node-pty/ssh2）。
- **步骤 2 门禁**：必停拍板 `worker_threads` vs 独立 Node 子进程、异步化 RPC 协议、最小权限集合与开关策略。
- **验收**：原型单测验证死循环 `worker.terminate()` 强制止损、越权拒接、多次热重载堆回收与不影响主进程存量插件；构建：`npm run build`，提示重启。
