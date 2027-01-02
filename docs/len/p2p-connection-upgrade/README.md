# LenDeck 浏览器 P2P 连接优化规划

> 目标：在不推倒现网 WebRTC DataChannel + Go/Pion 助手 + Hub 秒开兜底底座的前提下，聚焦解决 **长会话 30 分钟强断/切网永不重连**、**浏览器侧 TURN/STUN 穿透补齐** 与 **高刷桌面收发热路径性能** 三类实测短板，使 P2P 直连在跨网办公、手机切换网络与 2K/4K 高刷远程桌面场景下更稳、更省 CPU。

---

## 1. 现状诊断（基于现网源码实证）

### 现网已具备的扎实基础（保持不动）

- **首屏不等协商**：包装页先加载 Hub 中转（~2 秒出画面），后台静默协商 P2P，经业务 `api/health` 实测通过后才热切直连（`server/device-center/browser-peer-client.ts:867-930`）。
- **两阶段 ICE 早停 + mDNS 解析**：浏览器端收到首个 `srflx` 后仅宽限 400 ms 即发出 Offer（`browser-peer-client.ts:202-261`），Go 助手开启 `MulticastDNSModeQueryOnly` 解析 `.local` 候选（`native/device-p2p/main.go:244`）。
- **安全与资源边界**：DTLS + 64 位随机短期网关密钥、路径/只读白名单、32 并发流上限、30 秒发送进度看门狗、断开/撤销按 `tunnelLinkId` 或会话秒清理（`device-p2p.ts:161-300`）。

### 实测确认的 4 项短板

| 级别   | 短板                                                            | 现网源码位置                                                                                                                 | 实际影响                                                                                                                                                                           |
| ------ | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1** | **30 分钟硬断且全生命周期只协商一次，永不自动重连 P2P**         | `device-p2p.ts:114,257-262`、`native/device-p2p/main.go:410`、`browser-peer-client.ts:391-410,931-939`、`relay.ts:1482-1486` | 远程桌面/长对话每 30 分钟必硬断回退 Hub；手机 Wi-Fi/5G 抖断一次后整晚永久走服务器中转，只能手动刷新页面                                                                            |
| **P1** | **浏览器侧写死 3 个公共 STUN，未接入自建 TURN 与动态 ICE 下发** | `browser-peer-client.ts:872-876`、`device-p2p.ts:465-505`                                                                    | 即使服务端配了 `PI_DEVICE_TURN`，浏览器若位于禁 UDP 的公司内网/对称防火墙，因无浏览器侧 `turn:...transport=tcp` 无法连出；国内环境默认首位 Google STUN 必超时，仅小米 1 个国内备用 |
| **P2** | **包装页收包多轮 `Uint8Array` 拷贝 + 逐块分配**                 | `browser-peer-client.ts:508-521,709-716`、`browser-peer-gateway.ts:214-238`                                                  | Go 端 16 KiB 分块发送，Node 端 32 KiB 封帧；包装页每个半包都重分配拼接，100 KB H.264 关键帧在主线程多拷贝 3–4 次，4K 120fps 或低配手机增加 GC 抖动                                 |
| **P2** | **浏览器发送背压与握手等待采用定时轮询**                        | `browser-peer-client.ts:475-478,854-865`                                                                                     | 浏览器发送超过 256 KiB 时用 `setTimeout(r, 10)` 轮询而非 `bufferedamountlow` 事件（Go 端 `main.go:145-151` 已用事件驱动），大文件上传吞吐锯齿明显                                  |

---

## 2. 分阶段优化方案

### 阶段 A（P1 · 最高收益）：平滑续期（Make-before-Break）+ 断线/切网自动重协商

#### A.1 解决 `relay.ts` 抢杀旧会话的硬阻塞（关键源码坑点）

- **现网问题**：`server/device-center/relay.ts:1482-1486` 收到新 Offer 时，会**立即先关闭现有 `grant.browserSession`** 再发起新 `device_browser_p2p` RPC。若浏览器在 25 分钟尝试无感续期，新连接还没打通就会先把正在跑的旧连接掐断。
- **改造设计**：
  1. `relay.ts` 的 capability grant 增加有界双槽：`browserSession`（主会话）+ `retiringBrowserSession`（最多 1 个待退役旧会话，附 25 秒硬超时自动关闭定时器 `retiringTimer`）。
  2. 浏览器续期请求沿用既有 `/__browser_p2p`（信令仍严格校验 `validDeviceP2PSignal`，允许可选布尔字段 `keepPrevious?: true` 或仅在 `grant.browserSession` 存在时自动迁入退役槽）：
     - 若已有 `retiringBrowserSession`，先立即关闭更老的退役会话，确保每个 capability 任何时刻最多 2 个并发 P2P 槽（不突破设备端 `sessions.size + pending >= 8` 限流）；
     - 将原 `browserSession` 移入 `retiringBrowserSession` 并挂 25 秒自动回收定时器；
     - 新会话 `answer` 成功后写入 `grant.browserSession` 返回 `{ version: 1, signal, key, expiresAt }`；
     - `value.close === true` 同时允许按 `value.session` 精准关闭 `browserSession` 或 `retiringBrowserSession`。
  3. 安全边界不变：隧道链接到期（`maxP2PLifetimeMs`）或账号撤销时，`revokeTunnelLink` / `revokeAll` 仍立即秒杀所有槽位。

#### A.2 浏览器端无感续期 + 断线重协商状态机（`browser-peer-client.ts`）

- **无感续期（Make-before-Break）**：
  - `relay.ts:1531` 已向浏览器返回 `answer.expiresAt`；浏览器按 `renewDelay = Math.max(60_000, (expiresAt - Date.now()) - 5 * 60_000)` 预约续期定时器（30 分钟会话在第 25 分钟自动触发，短于 6 分钟的受限隧道会话按剩余 80% 触发）。
  - 续期时在后台创建新的 `nextPc` / `nextBootstrap` 并完成 `api/health` 实测：
    - **成功**：原子切换 `activePc = nextPc`、`key = nextKey`，发送 `device-p2p-upgraded` 通知长连接优雅重连至新通道，延迟 3 秒后关闭旧 `oldPc` 并 POST `{ close: true, session: oldKey }` 释放旧助手；
    - **失败**：静默销毁 `nextPc`，保留当前仍在工作的 `oldPc` 直到自然到期再回退 Hub。
- **断线 / 切网可控重协商（替代“永久 `failed = true`”）**：
  - 将原先单次 `fallback()` 拆分为 `enterHubFallback(reason)`，切回 Hub 后**不再永久锁死禁止再协商**；
  - 触发重协商的条件（全带指数退避 `15s → 30s → 60s → 120s`，上限 4 次，用户主动手动点击重连重置计数）：
    1. 浏览器触发 `window.addEventListener("online", ...)`；
    2. 页面从后台切回前台（`visibilitychange` 且距上次失败 ≥ 15s）；
    3. 顶部 `#browser-route` 状态条在 `hub` 态提供轻量的「重试直连 / Retry direct」按钮（不撑高远程桌面布局）。
  - 切网抖动宽限：`pc.connectionState === "disconnected"` 维持现有 3 秒 `checkPeer()`，确认不可用再回退 Hub 并排队重协商。

---

### 阶段 B（P1 · 复杂网络穿透）：动态下发浏览器端 ICE 配置（自建 TURN + 国内 STUN）

- **配置与凭据安全红线**：
  - **严禁把静态长期 `PI_DEVICE_TURN_CREDENTIAL` 明文写进包装页 HTML**；
  - 支持 **coturn REST 临时凭据**（RFC / `use-auth-secret`：`username = "<expiryUnix>:<scope>"`、`credential = HMAC-SHA1(secret, username)`，TTL 严格对齐会话有效期 ≤ 30 分钟，环境变量 `PI_DEVICE_TURN_SECRET`）；若仅配置了传统静态凭据，默认仅限受控开启（如 `PI_DEVICE_TURN_EXPOSE_BROWSER=1`）或仅用于设备间原生 P2P。
- **国内 STUN 优化**：
  - 支持 Hub 通过环境变量 `PI_BROWSER_P2P_STUN` 覆盖浏览器默认 STUN 列表（最多 4 个，经 `validIceServerUrl(..., "stun")` 校验）；
  - 默认列表调整顺序，优先探测低延迟节点并补入国内可用备用节点（如小米 + 腾讯/自建 STUN + Cloudflare/Google 兜底），配合现有 400 ms `srflx` 早停机制显著缩短国内网络收集时间。
- **下发路径**：
  - 通过 `/__browser_p2p` 协商前或 `browserPeerParentScript` 的 `config.iceServers`（经 `path-portal.ts` 注入）传入 `peerParent`；包装页仍遵守 `default-src 'none'` 与既有 CSP，不引入外部脚本。

---

### 阶段 C（P2 · 高刷桌面与大文件传输性能优化）

1. **包装页零前缀重拷贝收包缓冲（`browser-peer-client.ts:506-527`）**
   - 用分片队列 `pendingChunks: Uint8Array[]` + `pendingBytes` + 读偏移 `headOffset` 替代每次半包触发的 `new Uint8Array(buffer.length + data.length)` 整块重分配；
   - 仅当凑齐完整 5 字节帧头与整条 `length` 载荷时，才一次性拷出 `payload`（单块命中时直接 `subarray` 零拷贝），并在 `type === 4` 整帧提交后通过 `Transferable` 零拷贝转移给子 iframe（`browser-peer-client.ts:791` 已用 `[e.data]`）。
2. **浏览器侧事件驱动发送背压（`browser-peer-client.ts:474-481,847-866`）**
   - 为 DataChannel 设置 `dc.bufferedAmountLowThreshold = 128 * 1024`，发送超过 `256 * 1024` 时监听 `bufferedamountlow` 事件（保留 100 ms 兜底定时器与 30 s 停滞超时，对齐 Go 端 `main.go:31-75`），消除 10 ms 忙轮询与上传锯齿；
   - `waitState` 改为直接监听 `bootstrap.addEventListener("open", ...)` + `close` + `timeout`，去掉 25 ms 定时轮询。
3. **被控端 `browser-peer-gateway.ts` 批量写与拷贝瘦身（按需评估）**
   - `browser-peer-gateway.ts:231-233` 每次 32 KiB 循环构造 `Buffer.concat([header, data])`；可改为先写 5 字节头 + `socket.cork()/uncork()` 减少系统调用与堆分配；
   - **安全边界保留**：本机 `browser-peer-gateway.ts:200` 连接本机 `device-lan` 仍保留既有 TLS-PSK 鉴权与 `safePath` / `accessMode === "readonly"` 隔离，不为了微弱 CPU 收益破坏内部鉴权边界。

---

## 3. 明确不纳入本规划的项（避免过度设计）

- **Trickle ICE**：因已具备「首屏走 Hub 秒开 + 后台异步升级直连」，全量 SDP 配合 400 ms `srflx` 早停的体感损失极小，改 Trickle ICE 会显著放大 Hub 信令状态复杂度与并发竞态，投入产出比低。
- **WebRTC MediaTrack / 无序不可靠 UDP 视频通道**：已独立归档至 [`../remote-desktop-control-upgrade/04-weak-network-udp-video.md`](../remote-desktop-control-upgrade/04-weak-network-udp-video.md) 作为远期弱网专项，不与本通用 P2P 通道优化耦合。
- **放宽 30 分钟会话硬上限为无限期**：30 分钟硬回收是防止僵尸 Pion 助手与长期凭据滞留的安全护栏，必须保留；长会话连续性应由阶段 A 的「到期前无感续期」解决，而非拉长单次会话生命周期。

---

## 4. 实施批次与验证清单

### 批次 P2P-1（阶段 A：平滑续期 + 断线重协商）

- **涉及文件**：`server/device-center/relay.ts`、`server/device-center/browser-peer-client.ts`、`server/device-center/path-portal.ts`、`docs/device-center.md`。
- **验证**：
  - 单测：覆盖 `relay.ts` 双槽退役（新 Offer 不抢杀旧会话、25s 自动回收退役槽、隧道撤销秒杀双槽、`close` 精准按 `session` 关闭）；覆盖 `browser-peer-client.ts` 续期成功切换、续期失败保留旧通道、切网/回前台退避重协商与上限收敛；
  - 集成：复跑 `tests/unit/device-center-path-portal.test.ts`、`tests/unit/device-lan-access.test.ts` 与 `node --import tsx tests/device-browser-p2p-test.mjs`（注入缩短的 `expiresAt` 验证端到端无感续期不断流）。

### 批次 P2P-2（阶段 B + 阶段 C：动态 ICE/TURN + 收发热路径优化）

- **涉及文件**：`server/device-center/device-p2p.ts`、`server/device-center/relay.ts`、`server/device-center/path-portal.ts`、`server/device-center/browser-peer-client.ts`、`server/device-center/browser-peer-gateway.ts`、`docs/device-center.md`、`docs/env-vars.md`。
- **验证**：
  - 单测：coturn REST 临时凭据 HMAC-SHA1 生成与 TTL 夹紧校验、`PI_BROWSER_P2P_STUN` 白名单校验、包装页分片队列在跨块边界（1B / 4B / 16 KiB / 64 KiB）下的零损坏解帧、`bufferedamountlow` 背压与超时；
  - 实测：`npm run typecheck` + 复跑 `tests/device-browser-p2p-test.mjs` 与大文件上传/高帧率桌面压测对比主线程内存分配与吞吐稳定性。
