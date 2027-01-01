# LenDeck 全仓高收益架构优化方案（DF-16 ～ DF-20）

> **编制日期**：2027-01-01  
> **基线版本**：`main @ 31a20ea23`（已完成 `DF-00`～`DF-15.3` 及 `DF-12`/`DF-14` 安全补审加固）  
> **编制方法**：`pi -t max` 双路全仓只读深扫（后端内核 + 前端/桌面/移动/浏览器/构建）→ 主 Agent 逐项源码实证 Review 甄别 → 严格按 **ROI（收益-风险比）** 筛除低收益/为改而改项。  
> **范围说明**：`server/agent-service.ts` 深度拆解已独立成文，见 `docs/len/agent-service-deep-decomp-plan-2027-01-01.md`。

---

## 0. 甄别摘要：为什么只选这 12 项（以及刻意不做的项）

本方案只收录**源码实证存在、改动后在性能/稳定性/正确性上有显著可度量收益、且可低风险渐进落地**的 12 项改造，聚合为 5 个独立 `df` 批次（`DF-16` ～ `DF-20`）。

| 批次 | 主题 | 核心维度 | 收益 | 风险 |
| --- | --- | --- | :---: | :---: |
| **DF-16** | 设备中心存储去写放大 + Hub 读路径零拷贝 | 性能 / 稳定性 | **S** | 低-中 |
| **DF-17** | 桌面内置浏览器去高频广播/布局风暴 + TOTP 零解密缓存 | 性能 / 正确性 | **S** | 低 |
| **DF-18** | 移动端前台长驻自动续期 + 切设备去重复 `/access` 与热切换 | 正确性 / 体验 | **A** | 中 |
| **DF-19** | 服务端热路径去同步 I/O（插件 hello / DSH / Universal / 画布） | 性能 / 响应性 | **A** | 低-中 |
| **DF-20** | 前端/构建低风险快赢（i18n 按需语言包 / 草稿防抖 / brotli 增量） | 性能 / 工程效率 | **A** | 极低 |

**明确排除的低收益项（不做，避免为优化而优化）**：
- `browser/renderer/translate.js` 常驻 `MutationObserver`（实测开销微弱，优先级低）；
- `writeCachedSessions`（仅在 WS `sessions` 消息到达时触发，非热路径）；
- `shared/desktop-ipc.ts` 36 通道一次性重构（当前无高频 bug，跨 preload/main/web 改动面大，收益偏低）。

---

## 1. DF-16：设备中心存储引擎去写放大 + Hub 读路径零拷贝（收益 S）

### 1.1 Store 每事务全量写放大
- **实证依据**：
  - `server/device-center/store.ts:872-882`：每次 `persist()` 执行 `wal.append(checkpointSeq, extractIndexState(state), diff)` → `commitLogs(state)` → `persistIndex(state)` → `wal.checkpoint(checkpointSeq)`（立即 `truncate(0)`）。
  - `server/device-center/hub-transaction-log.ts:223-273`：每事务把整份 index `JSON.stringify` + `sha256` + `fsync`，随后立刻清空 WAL。
  - `server/device-center/store.ts:941-946` & `partition-log.ts:206-270`：`commitLogs` 无条件全量扫描 `messages` / `tasks` / `conversationMessages` 三张表计算 sha1 digest 并 `readdir` 3 个目录，即使本事务只改了备注或心跳。
- **渐进方案**：
  1. **按 `touchedKeys` 精准 commitLogs**：`transact` 将 `touchedKeys` 透传给 `commitLogs`，未触碰的日志集合直接跳过（零语义变更，立即砍掉 O(N) 全表 digest）；
  2. **WAL 阈值 checkpoint**：改为达到 `seq` 间隔（如 ≥ 50）或文件体积阈值时才执行 `persistIndex + wal.checkpoint`，崩溃恢复已原生支持按 `checkpointSeq` 回放多条 WAL 记录（`store.ts:632-650`）；
  3. **WAL 仅写 diff + 轻量元信息**：停止每事务向 WAL 重复写入整份 index。
- **收益实证门禁**：构造 1,000 消息 + 50 任务的微基准，验证非消息类小事务的每事务写字节数、fsync 次数与 P95 延迟显著下降；全量通过 WAL 崩溃恢复/半行修复/冷归档单测。

### 1.2 Hub 只读路由与鉴权中间件全库 `structuredClone`
- **实证依据**：
  - `server/device-center/store.ts:744-752` 已提供零拷贝 `readView()`，但 `server/device-center/hub.ts`（45 处，含 `:293` `authenticateAgent`、`:326-327` `/api/device-user/` 中间件一次请求克隆两次及各读路由）、`group-events.ts`（5 处）、`transfers.ts`（4 处）、`hub-integration.ts`（3 处）、`hub-mobile.ts` / `hub-room-message-route.ts` / `hub-task-lifecycle.ts` / `hub-task-queue.ts`（各 1 处），共 **61 处**仍在调用全库 `structuredClone` 的 `store.snapshot()`。
- **渐进方案**：
  - 将只读鉴权、列表查询、详情查询逐批迁移为 `store.readView()`（严格只读不逃逸修改；确需变异的场景仅克隆目标单条/单个子集合）。
- **收益实证门禁**：1,000 消息状态下压测鉴权 + 列表读接口，验证单请求内存分配与延迟大幅下降；现有 Hub 路由单测全绿。

---

## 2. DF-17：桌面内置浏览器去高频广播/布局风暴 + TOTP 零解密缓存（收益 S）

### 2.1 高频全量广播、无效 `layout()` 与标签 DOM 全量重建
- **实证依据**：
  - `browser/runtime/manager.ts:1270-1277`：下载 `updated` 每个进度事件都调用 `this.changed()`，但 `browser/contracts.ts:29-40` 的 `BrowserState` 根本不含 downloads 字段；
  - `desktop/browser-host.ts:338,1095-1134`：每次 `changed()` 触发 `publish()` → 向 shell、全部内部标签页和 `agent.webContents` 广播 → 无条件调用 `layout()`（一连串 Electron 原生 `getContentBounds`/`setBounds`/`setVisible`/`raisePanelLayer`）；
  - `browser/renderer/shell.ts:569-648`：每次 `render()` 都 `tabs.replaceChildren()` 全量销毁重建所有标签 DOM 与事件监听。
- **渐进方案**：
  1. 下载 `updated` 从 `changed()` 剥离，改为独立节流事件（150ms）；
  2. `publish()` 增加轻量快照去重；`layout()` 缓存键包含窗口尺寸（`width×height`）与布局字段（`mode`、`splitRatio`、`overlay`、`agentReady`、`agentError`），仅布局键变化时才调用原生 `layout()`（确保窗口 resize 绝不漏布），并把 `attachShortcuts` 从每次 `publish()` 全标签遍历收口到标签创建/集合变化时；
  3. `shell.ts` 标签栏改为按 `tab.id` 复用 DOM 节点，仅原地更新标题/favicon/loading/active 属性。

### 2.2 TOTP 指示点每次 `render()` 解密全库 + 乱序覆盖 Bug
- **实证依据**：
  - `browser/renderer/shell.ts:177-198,572`：每次 `render()` 无条件调用 `call("totp.list")`，无节流、无请求序号防乱序；
  - `desktop/browser-host.ts:1619-1620,2245-2246` → `browser/storage/index.ts:409-435`：`listTotp()` 每次对全库每条 `enc:` secret 执行 `encryption.decryptString`！
- **渐进方案**：
  1. 主进程新增零解密 `totp.origins`（维护内存 origin Set，在 TOTP 增删改/导入/锁库时失效）；
  2. `shell.ts` 仅在 active tab 的 `origin` 变化或保险库变更事件时刷新，并引入递增请求序号丢弃乱序旧响应。
- **收益实证门禁**：单测断言下载进度零次触发 `publish`/`layout`、`totp.origins` 零次调用 `decryptString`、乱序响应不覆盖当前标签圆点、标签 DOM 节点复用率 100%。

---

## 3. DF-18：移动端前台长驻自动续期 + 切设备去重复 `/access` 与热切换（收益 A）

### 3.1 前台长时运行 capability 到期无自动续期/无 401/403 恢复
- **实证依据**：
  - `mobile/src/main.tsx:525-551`：`resume()` 仅挂在 `appStateChange` 与 `networkStatusChange`；无前台定时器，也无 HTTP 401/403 或 WS 鉴权断开触发点；
  - `server/device-center/relay.ts:711-734,982,1700-1702,1887-1905`：8 小时 TTL 到期后 HTTP 返回 403、WS upgrade 直接销毁连接，导致平板/常亮前台运行超过 8 小时后静默失联。
- **渐进方案**：
  1. 在 `record()` / `maybeRenew()` 成功后按 `max(0, expiresAt - now - 30min)`（缺省 7.5h）挂可取消前台定时器；切后台清除、回前台按 `isDue()` 重排；
  2. 移动端运行时层识别 401/403 与 WS 鉴权失败后直接复用 `capabilityRenewer.maybeRenew(true)`（已具备单飞与代际防竞态）。

### 3.2 切设备重复调 `POST /access` 与整页 reload
- **实证依据**：
  - `mobile/src/main.tsx:325-339`：切设备先 `await accessHubDevice`（丢弃结果）→ `window.location.reload()` → 启动后再调一次 `accessHubDevice`。
- **渐进方案**：
  - **Phase 1（极低风险）**：删掉 reload 前无用的 `accessHubDevice`，立刻砍半 `/access` 请求；
  - **Phase 2（热切换）**：复用 `updateMobileRuntimeEndpoint`，同步更新 `activeDevice`/`capabilityRenewer`，并为 `web/src/chat/chat-storage.ts:306-312` 的会话缓存键补设备维度隔离（失败时安全回退 reload）。
- **收益实证门禁**：fake timers 覆盖 7.5h/401/404 续期闭环；切设备 `/access` 次数 `2 → 1` 且无跨设备缓存串味。

---

## 4. DF-19：服务端热路径去同步 I/O（收益 A）

1. **插件 `ensureLoaded` 并行 stat + 短 TTL 缓存**（`server/plugins.ts:1441-1535`）：
   - 现状：每次 WS hello 串行 `await statToken` 7×N 个文件；
   - 方案：`computePluginsDirSignature` 改 `Promise.all` 并行 stat + 短 TTL（1～2s，安装/卸载/重载显式失效），`hydrateCachedPlugins` 改浅拷贝必要字段。
2. **DSH 会话列表/搜索异步化 + 摘要缓存**（`server/dsh/dsh-sessions.ts:152-213`、`dsh-agent-service.ts:2643-2661,3288-3299`）：
   - 现状：每次列表刷新/搜索/切目录在主线程同步 `readFileSync` + 同步 `zstdDecompressAll` 全量解析所有历史日志；
   - 方案：新增按 `(mtimeMs, size, ino)` 键控的摘要缓存 + `fs/promises` 有界并发（4）异步扫描，保留同步 API 兼容测试。
3. **UniversalSession 构造器按需懒加载消息**（`server/universal/universal-session.ts:1096`、`session-store.ts:606-708`）：
   - 现状：attach 时同步解析当前 cwd 下**全部会话的完整 messages** 塞进内存；
   - 方案：attach 仅异步加载摘要（`listConversationSummariesAsync`），仅对当前激活会话加载完整 messages，其余会话切换时按需加载。
4. **画布运行态广播与日志去同步 I/O（主 Agent 实证修正方案）**（`server/canvas/canvas-orchestrator.ts:118-134,146-206`、`canvas-store.ts:182-238`）：
   - **关键正确性约束（实读 `:118-124` 确认）**：`broadcastCanvasRuntime` 读盘是为了合并“执行期间用户编辑的盘上拓扑 + 内存运行态”，**绝不能简单删除拓扑合并**；
   - **正确方案**：在 `canvas-store` / `orchestrator` 维护按 `graphId` 的内存拓扑缓存（画布保存/编辑路径写入时同步更新缓存或按异步 `stat` mtime 刷新），让 `broadcastCanvasRuntime` 零同步读盘且 100% 保留并发编辑拓扑；节点日志改复用串行异步落盘队列，`canvas-dispatch` 改 `await` 异步读写。

---

## 5. DF-20：前端与构建低风险快赢（收益 A / 极低风险）

1. **i18n 按需下载外部语言包**（`web/src/i18n.tsx:171-205`、`LocaleModal.tsx:43,60`）：
   - 拆出 `reloadPackList()`（仅拉 `/api/locales` 元数据）与 `loadLocalePack(code)`；启动时仅当前 locale 非内置才下载对应 1 份语言包，冷启动请求从 `1 + N` 降至 `1`。
2. **ChatInput 大草稿防抖落盘**（`web/src/components/ChatInput.tsx:289-303,366`）：
   - 消除每按键一次 `localStorage.setItem`（最高 20KB 同步写，Android WebView 卡顿元凶），与现有服务端草稿共用 250ms 防抖，在 `blur` / `visibilitychange` / `pagehide` / unmount / 切会话时强制 `flushComposerDraft()`。
3. **构建后 brotli 增量异步预压**（`scripts/precompress-assets.mjs`）：
   - 仅压缩 `.build-assets.json` 当期资产（跳过保留的旧哈希重复 chunk），对已存在且 `mtime >= src` 的 `.br` 直接跳过（提供 `--force`），改为异步限并发压缩，显著缩短低核宿主机 `build:web` 耗时。

---

## 6. 执行纪律（遵循更新后的 `dev-flow` ROI 规则）
- 每批独立走 `dev-flow` 步骤 1～8，禁止跨批合并；
- **收益实证门禁**：每批合入前必须实测对照前后指标（写放大字节数/fsync 次数、广播/`layout`/解密次数、冷启动请求数、事件循环阻塞耗时、`build:web` 耗时），若实测无正向收益或引入不可控回归，立即按反沉没成本红线止损回退。
