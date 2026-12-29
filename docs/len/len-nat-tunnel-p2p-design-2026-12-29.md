# LenDeck 一键内网穿透与自动 P2P 直连完整设计方案（含激活码商业化扩展预留）

- **日期**：2026-12-29
- **适用仓库**：`/projects/len-deck-dev`（开发 worktree） / `/projects/len-deck`（线上 `main`）
- **状态**：架构设计稿（v3，已统一为单一托管中继架构）
- **核心目标**：用户在 LenDeck 页面点击一次即可生成一个公网可访问链接，任何设备的浏览器打开即可直接访问本机 LenDeck；传输层**首屏走公网中转秒开，后台自动 WebRTC 打洞升级为局域网直连或公网 P2P 直连**；同时在架构与协议层为未来售卖**按月激活码（如 9 元/月）**预留零重构扩展点。

---

## 目录

- [1. 背景、目标与范围边界](#1-背景目标与范围边界)
- [2. 仓库现状盘点与复用地基](#2-仓库现状盘点与复用地基)
- [3. 总体架构与端到端时序](#3-总体架构与端到端时序)
- [4. 核心模块详细设计](#4-核心模块详细设计)
- [5. 安全模型、工程规范与仓库红线对齐](#5-安全模型工程规范与仓库红线对齐)
- [6. 未来商业化激活码扩展架构（本期仅预留）](#6-未来商业化激活码扩展架构本期仅预留)
- [7. 分阶段实施路线与改动清单](#7-分阶段实施路线与改动清单)
- [8. 验证矩阵与已知风险](#8-验证矩阵与已知风险)

---

## 1. 背景、目标与范围边界

### 1.1 用户诉求

1. **一键出链**：用户在 LenDeck Web/桌面页面点击按钮，直接生成一个可访问 URL（附带二维码），发送给手机或另一台电脑即可打开访问本机 LenDeck。
2. **访客零安装**：访问端仅需普通浏览器，无需安装 VPN、Tailscale、桌面客户端或浏览器扩展。
3. **先公网、再自动打洞切内网/P2P**：
   - 首屏立即通过公网中转加载，不等打洞结果，保证秒开可用；
   - 后台自动发起打洞协商：同局域网优先切**局域网直连**，跨网优先切**公网 P2P 直连**；
   - 遇到对称 NAT / UDP 受限网络时平滑保持公网中转，P2P 断开时自动回退公网中转，不中断对话。
4. **商业化可扩展（远期）**：未来支持售卖按月激活码（例如 9 元/月），用户输入激活码启用托管穿透服务，到期后自动失效并断开连接；且需支持**链接过期冻结 → 购买新激活码后原链接自动复活继续使用**、**用户随时重新生成链接（旧链接永久作废）**，以及**一码暂绑 1 台机器、未来通过配置无痛扩展为多台机器**。**本期不实现发码/支付/兑换功能，但必须在接口、协议与数据模型上预留完整插槽，保证未来零重构接入**。

### 1.2 本期与远期边界

| 能力项                                          | 本期（Phase 1）        | 后续（Phase 2–3）                    |
| ----------------------------------------------- | ---------------------- | ------------------------------------ |
| 一键生成 / 复制 / 二维码 / 重新生成 / 停用链接  | **实现**               | 持续优化                             |
| 固定专属链接（持久化）与临时短时链接双模式      | **实现**               | 接入到期冻结 / 续费复活              |
| 公网首屏中转 + 后台 WebRTC 自动打洞切内网/P2P   | **实现（复用现有栈）** | 优化切流静默感与同网 mDNS            |
| 统一托管中继（免注册零配置一键出链 + 可改 URL） | **实现（部署于本机）** | 接激活码门禁、白名单与流量限速       |
| 链接 TTL、可选访问口令、失败限速、一键秒踢      | **实现**               | 增补“本机弹窗审批”“只读旁观档”       |
| 权益门禁接口 `TunnelEntitlementGate` 与预留字段 | **实现（空实现放行）** | —                                    |
| 激活码生成、兑换、1 对 N 设备绑定、到期冻结复活 | **不实现**             | **Phase 3 直接插拔落地（默认单机）** |

---

## 2. 仓库现状盘点与复用地基

经过对仓库代码实测核查，LenDeck 底层**已经具备 80% 以上的核心传输与安全基础设施**，无需另起炉灶引入 frp / cloudflared 或重写 WebRTC 栈：

| 现有模块             | 事实源文件                                                                                | 已实现能力                                                                                                                                                            | 与本需求的缺口                                                                                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 反向隧道连接器       | `server/device-center/connector.ts`                                                       | 本机主动出站 WS 长连公网 Hub，转发 HTTP/WS 到本机回环；强制 `deviceId` 匹配 `/^[a-z0-9][a-z0-9-]{0,62}$/`（`:67`）                                                    | 仅支持已配对账号设备；缺少“链接创建/轮换/撤销/状态”控制 RPC 及匿名托管连接模式                                                                                                 |
| 单端口路径中继       | `server/device-center/relay.ts`                                                           | `/device/<id>/__relay/<cap>/` 能力路径代理、WS 复用、`sendWrapper()`（`:876-911`）、`/__browser_p2p` 信令转发（`:1009-1029`）                                         | 入口依赖账号登录或 30s `ticket`；`pathAuthorized` 非 `nativeOrigin` 路径未验授权（`:676`）；无按 `capability` 追踪强断活跃流；`/__desktop_*`（`:1128-1227`）未做隧道作用域隔离 |
| 隔离包装页           | `server/device-center/path-portal.ts`                                                     | `wrapperHtml()`（`:54-95`）首屏挂中转 iframe + `browserPeerParentScript` 后台打洞；无 `allow-same-origin` 沙箱 CSP；`parseDevicePath()`（`:15`）校验 `deviceId`       | 默认返回按钮指向 Hub 首页 `/` 且注入 `desktopOpenPath`；缺少独立“隧道链接到期冻结/失效”提示页                                                                                  |
| 纯浏览器 WebRTC 代理 | `server/device-center/browser-peer-client.ts`                                             | 包装页 `RTCPeerConnection` + 有序可靠 DataChannel；iframe 内拦截 `fetch` 与 `WebSocket` 切到 DataChannel；`watchBrowserPeerRoute()`（`:92`）识别 `lan`/`p2p`/`turn`   | WS 切流重连时未抑制前端断线告警提示；切换体验可进一步平滑                                                                                                                      |
| 本机回环网关与 P2P   | `server/device-center/device-p2p.ts`、`browser-peer-gateway.ts`、`device-p2p-protocol.ts` | `createDeviceBrowserP2PTarget`（`device-p2p.ts:110-188`）管理会话与 30 分钟超时；`validDeviceP2PSignal`（`:24-29`）严格限 2 键；网关复用 `safePath` 与 `cleanHeaders` | `device_browser_p2p` 扩展字段需兼容 2 键信令校验；`device-p2p.ts` 缺少按 `tunnelLinkId` 索引即时销毁与相对时长上限封顶                                                         |
| 原生 P2P 助手        | `native/device-p2p/main.go`、`server/device-center/device-p2p.ts`                         | Go/Pion v4 UDP4/UDP6 ICE + STUN（默认 Google/小米/Cloudflare 多节点）+ 可选 TURN + DataChannel 分块与背压流控                                                         | `SettingEngine`（`main.go:229-238`）未显式配置 mDNS 策略，同局域网对浏览器 `*.local` 候选兼容性需实机核验                                                                      |
| Hub 密码与限速原语   | `server/device-center/hub-auth.ts`                                                        | 已有异步 `hashPassword`/`verifyPassword`（scrypt + `timingSafeEqual`，`:37-47`）及可实例化 `HubRateLimiter`（`:73-90`）                                               | `HubRateLimiter` 目前不区分成功清零；需扩展带“仅记失败 + 成功清零 + 有界桶”的限速器供口令/未来激活码使用，不跨边界改本机 `auth-throttle.ts`                                    |
| 版本化存储与远期定时 | `server/versioned-doc.ts`、`server/plugin-schedule.ts`                                    | `openVersionedDoc()` 原生支持异步 `write()`、`mode: 0o600`（`:315-324`）与四态防护；`armDelay()`（`plugin-schedule.ts:144`）防 >24.8d `setTimeout` 溢出               | 本机配置直接用 `versioned-doc.ts`；托管中继多客户端持久化需独立 SQLite（WAL）                                                                                                  |
| 前端顶栏与浮层体系   | `web/src/components/TopBar.tsx`、`SideDock`、`host-icon.tsx`                              | 顶栏/侧栏统一 `BarHostProps`、`useFloatingPanel`、`useOverlayZIndex()` 与 `UiSlotEntry.labelExplicit` 布局体系                                                        | 缺少一键「远程访问 / 生成链接」入口、图标登记与状态浮层                                                                                                                        |

---

## 3. 总体架构与端到端时序

### 3.1 分层架构图

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│                                 访客浏览器                                    │
│  1. GET /t/<linkToken>  ──▶ 极简落地页（防爬虫 + 可选口令原生 POST 表单）     │
│  2. POST /t/<linkToken> ──▶ 兑换返回 wrapperHtml（隔离 iframe + P2P 后台脚本） │
│  3. iframe 立即经 Hub 公网中转加载首屏（~1-2s 可用）                          │
│  4. 后台 RTCPeerConnection 协商，成功后 fetch/WS 自动切 DataChannel 直连      │
└──────────────────┬───────────────────────────────────────┬───────────────────┘
                   │ (A) 首屏公网中转 + SDP 信令           │ (B) 自动升级后：
                   │     HTTPS / WSS                       │     UDP ICE (LAN host / STUN P2P)
                   ▼                                       │     WebRTC DataChannel
┌─────────────────────────────────────────┐                │
│         公网中继节点（Len Hub）          │                │
│  ┌───────────────────────────────────┐  │                │
│  │ TunnelEntitlementGate（权益门禁）  │  │                │
│  │  本期: AllowAllEntitlementGate     │  │                │
│  │  未来: LicenseEntitlementGate      │  │                │
│  └─────────────────┬─────────────────┘  │                │
│  ┌─────────────────▼─────────────────┐  │                │
│  │ TunnelLinkManager                 │  │                │
│  │  - 签发/存储 linkTokenHash        │  │                │
│  │  - 口令核验 + 失败限速             │  │                │
│  │  - linkId ──▶ Set<capability>     │  │                │
│  │  - 到期/撤销级联清场               │  │                │
│  └─────────────────┬─────────────────┘  │                │
│  ┌─────────────────▼─────────────────┐  │                │
│  │ 复用 relay.ts（中转 + __browser_p2p）│ │                │
│  └─────────────────┬─────────────────┘  │                │
└────────────────────┼────────────────────┘                │
                     │ 出站加密 WS 反向隧道                 │
                     ▼                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                              用户内网 LenDeck                                 │
│  - RemoteTunnelService（统一托管中继客户端：默认连官方托管中继，可改 URL）    │
│  - /api/remote-access/*（本机受限 API：创建/查询/刷新/撤销链接）               │
│  - device-p2p.ts（按 linkId 与单调剩余时长 <=30m 硬控的 P2P 生命周期管理）   │
│  - browser-peer-gateway.ts（单条 DataChannel 回环代理网关）                   │
│  - Go/Pion 原生助手（native/device-p2p：STUN/host 候选收集与 DataChannel 桥） │
│  - 本机 LenDeck HTTP/WS 核心服务（127.0.0.1:<port>）                          │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 完整交互时序

1. **开启穿透与生成链接**
   - 用户在 LenDeck 页面点击「远程访问 → 开启并生成链接」。
   - 前端调用本机 `POST /api/remote-access/link`（带 `ttlMs`、`passcodeMode: "random" | "custom" | "none"`、`maxSessions`）。
   - 本机 `RemoteTunnelService` 确保已通过 `/tunnel-connect` 连上托管中继（默认指向内置托管中继地址，或用户在环境变量/配置中覆盖的自定义中继 URL）。
   - 本机通过反向隧道发送 `tunnel_link_create` 请求 → 中继调用 `entitlementGate.checkCreateLink()` → 校验通过后生成 256-bit `linkToken`，仅保存 `SHA-256(linkToken)`，返回 `{ linkId, url, expiresAt, limits }`。
   - 本机前端展示可复制链接、二维码、访问码（如有）和有效期倒计时。

2. **访客打开链接（两段式兑换，防爬虫误耗）**
   - 访客在手机/外部电脑浏览器访问 `https://<relay>/t/<linkToken>`。
   - `GET /t/<linkToken>` **绝不直接建立设备会话或暴露页面**，而是返回轻量无状态 HTML 落地页：
     - 链接处于到期冻结态（`paused_expired`）→ 显示「远程访问权益已到期，续费激活后本链接将自动恢复」提示页（不泄露设备信息）；
     - 链接被用户主动重置/撤销（`revoked`）或定时过期 → 显示「链接已失效，请向设备端获取新链接」；
     - 链接需口令 → 显示原生 `<form method="POST" action="/t/<linkToken>">` 口令输入框（服务端按来源 IP 做失败限速）；
     - 链接免口令 → 显示「进入设备」确认页（或自动防爬虫短 JS/按钮提交 `POST`，阻止微信/Telegram/Slack 预览爬虫误触发）。
   - `POST /t/<linkToken>` 校验通过后，再次检查 `entitlementGate.checkRuntime()`、并发上限与设备在线态，生成绑定该 `linkId` 的随机 `capability`（有效期 `min(8h, link.expiresAt, entitlement.expiresAt)`），直接复用 `sendWrapper()` 返回沙箱包装页。

3. **先公网秒开 → 后台自动打洞切内网/P2P**
   - 包装页立刻加载 `/device/<id>/__relay/<capability>/` 到沙箱 iframe，**1~2 秒内通过公网中转出首屏**，顶部状态胶囊显示 `公网中转（正在尝试直连…）`。
   - 同时包装页后台创建 `RTCPeerConnection`，向 `/device/<id>/__relay/<capability>/__browser_p2p` 提交 SDP Offer。
   - 中继校验 `capability` 仍存活且权益有效，将 Offer 转发给内网本机；本机 `browserP2P` 启动 Go/Pion 助手并创建绑定该 `linkId` 与**相对剩余有效期 `remainingMs`**的 `browser-peer-gateway`，返回 SDP Answer + 短期网关密钥。
   - ICE 探测自动选路：
     - 同局域网命中 `host` 候选 → **局域网直连**；
     - 跨公网命中 `srflx`/`prflx` 候选 → **P2P 直连**；
     - 对称 NAT/防火墙阻断 → 若配置 TURN 则走 TURN，否则**静默保持公网中转**。
   - 浏览器通过 DataChannel 完成网关密钥认证与 `/api/health` 业务探测后，子 iframe 内的 `fetch` 与重连后的 `WebSocket` 自动切至 DataChannel，状态胶囊更新为 `局域网直连` / `P2P 直连`，并向中继与本机上报线路变更。

4. **断线回退、停止共享、到期冻结与一键轮换秒踢**
   - 若 P2P 通道因网络切换（如手机从 Wi-Fi 切 5G）中断，DataChannel 关闭并自动回退到当前 `capability` 的公网 Hub 中转，用户不丢会话。
   - **停止共享**：本机发送停止请求后，中继精确关闭该链接名下全部活跃中转 HTTP 流与浏览器 WS、清空 `activeCapabilities`，本机销毁对应 `device-p2p` 会话与 Pion 助手；固定专属链接记录本身保留（不永久作废），下次开启可直接恢复。
   - **权益到期（未来商业化）**：中继实时将固定专属链接判定为冻结态（`paused_expired`，不删除记录），断开活跃中转流/WS 并下发 `tunnel_entitlement_changed(status="expired")` 触发本机秒杀 P2P 会话；续费后原链接自动恢复 `active`。
   - **重新生成链接 / 删除链接**：中继在同一事务内将旧链接标为永久 `revoked`（绝不可再复活）、清空其全部 `activeCapabilities` 并关闭已建中转流/WS、下发 `tunnel_link_revoked` 通知本机秒杀对应 P2P 会话；轮换同时签发新链接并继承当前权益。

---

## 4. 核心模块详细设计

### 4.1 统一托管中继架构与托管节点部署规划

为消除双模式分叉、实现“装完 LenDeck 零注册零配置、一键出公网链接”，本方案**统一采用单一托管中继协议**，不再耦合「设备中心账号登录/设备配对」：

1. **统一客户端行为（零配置默认 + 单项 URL 覆盖）**
   - 客户端内置默认托管中继地址（`https://link.lence.top`）；
   - 如需切换自建私有中继实例，仅需覆盖环境变量 `PI_WEB_TUNNEL_RELAY_URL` 或本机配置项 `relayUrl`（同一套中继程序与协议，零代码分叉）；
   - 用户无需注册账号、无需提前配对设备中心，点击「远程访问 → 生成链接」即按需连接 `/tunnel-connect` 出链。

2. **托管中继服务端运行形态（复用 `server/device-center/hub.ts`）**
   - 通过显式环境变量开关 `PI_DEVICE_HUB_MANAGED_TUNNEL=1` 启动独立轻量托管中继模式（不开启账号/群组/Bot 体系，仅提供 `/tunnel-connect`、`/t/<token>`、单端口中转与 `/__browser_p2p` 信令）：
     - 握手校验稳定 `clientKeyId` + 可选 `entitlementToken`（交由 `TunnelEntitlementGate.checkConnect()` 裁决；默认 `AllowAllEntitlementGate` 放行，支持基础 IP/单隧道并发与速率限流防刷）；
     - **路由 ID 与内部归属严格分离**：内部归属 `ownerScope = "managed:" + clientKeyId`；而进入 `/device/<id>/__relay/<cap>/` 的路由 `deviceId` 由 `clientKeyId` 确定性派生合法 slug——`t-${sha256(clientKeyId).slice(0, 24)}`（全小写十六进制，长度 26，严格满足 `path-portal.ts:15`、`connector.ts:67`、`relay.ts:705` 的 `/^[a-z0-9][a-z0-9-]{0,62}$/` 校验）；
     - **持久化选型定型**：活跃 WS 映射、速率桶与 `activeCapabilities` 放内存；固定专属链接元数据（`TunnelLinkRecord`）统一落盘到**中继侧 SQLite（WAL 模式）**（与未来 Phase 3 的激活码表共用同一库，避免二次迁移），确保中继重启、本机离线或激活码过期后原链接不丢失，续费自动复活（过期后保留 90~180 天有界清理期）。

3. **托管中继节点生产隔离部署规范**
   - 采用独立域名与独立进程部署，与宿主机其他业务服务严格隔离：
     - **独立子域名与 HTTPS 反代**：`https://link.lence.top`（自动 TLS 证书续期 + 反向代理开启 WebSocket Upgrade、关闭代理缓冲 `proxy_buffering off`、配置长连超时与请求限速）；
     - **独立 systemd 服务**：`len-tunnel-relay.service`，仅监听本机回环独立端口（`127.0.0.1:<独立端口>`），与 LenDeck 主服务及其他业务完全隔离；
     - **独立数据目录**：如 `/var/lib/len-tunnel`（存放 `tunnel.db` SQLite WAL 文件），不与主服务数据目录混放。

### 4.2 `TunnelLink` 数据结构、冻结复活与一键轮换（Hub 侧单源）

新增独立模块 `server/device-center/tunnel-links.ts`（作为唯一事实源），核心将 **「链接身份（Link Identity）」与「权益有效期（Entitlement）」彻底解耦**：

```ts
export type TunnelLinkTtlMode =
	/** 固定专属链接：生命周期跟随机器权益（到期冻结，续费自动复活；仅主动重新生成/删除才永久作废） */
	| "follow_entitlement"
	/** 临时分享链接：达到 fixedExpiresAt 后永久失效，不随续费复活 */
	| "fixed_duration";

export type TunnelLinkStatus = "active" | "paused_expired" | "revoked";

export interface TunnelLinkRecord {
	/** 稳定内部 ID（用于日志、本机状态关联、级联吊销，绝不等于访问 token） */
	id: string;
	/** SHA-256(linkToken) 的 hex；Hub 永不保存明文 linkToken */
	tokenHash: string;
	/** 归属路由设备 ID：确定性派生 t-<sha256(clientKeyId).slice(0,24)>，严格满足 /^[a-z0-9][a-z0-9-]{0,62}$/ */
	deviceId: string;
	/** 内部归属主体："managed:<clientKeyId>"（绝不拼入 URL 路径） */
	ownerScope: string;
	/** 生命周期模式：默认 "follow_entitlement" 支持过期续费复活，也支持 "fixed_duration" 临时短链 */
	ttlMode: TunnelLinkTtlMode;
	/** 仅 ttlMode === "fixed_duration" 时生效的固定截止时间（ms） */
	fixedExpiresAt?: number;
	/** 口令加盐哈希（复用 hub-auth.ts 的 hashPassword/verifyPassword），未设置口令时为 undefined */
	passcodeHash?: string;
	/** 允许同时活跃的访客 capability 上限（默认 4，最大 16） */
	maxSessions: number;
	/** 持久化基础状态：active（启用中）/ paused_expired（冻结/停用）/ revoked（永久作废）；到期冻结由读取时结合 entitlement.expiresAt 实时派生 */
	status: TunnelLinkStatus;
	createdAt: number;
	/** 过期冻结或停用记录时间戳（用于计算 90~180 天归档清理期） */
	pausedAt?: number;
	/** 主动撤销/轮换时间戳 */
	revokedAt?: number;
	/** 名下当前活跃的 capability token 集合（仅运行态内存），便于 O(k) 级联吊销 */
	activeCapabilities: Set<string>;
}
```

**两种核心操作语义**：

1. **到期冻结 → 续费自动复活（仅 `follow_entitlement` 链接，实时派生不依赖轮询）**：
   - 冻结态判定**以实时计算为准**：任何 `GET /t/<token>`、`POST /t/<token>` 或运行态校验只要发现 `entitlement.expiresAt !== undefined && now >= entitlement.expiresAt`，即便机器当时离线未触发巡检，也立即按 `paused_expired` 拦截；
   - 巡检任务仅负责踢出仍在线的中转连接与推送 `tunnel_entitlement_changed(status="expired")` 杀掉已建 P2P 会话，**不删除**未撤销的 `follow_entitlement` 链接；
   - 当同一机器（相同 `clientKeyId`）兑换新激活码续费后，其权益恢复有效，原 URL 立即恢复可用（手机书签/收藏无需重新分享）。
2. **一键重新生成链接（`tunnel_link_rotate`）**：
   - 用户随时可点击「重新生成链接」：中继在同一事务内将旧记录标记为永久 `revoked`（绝不可再复活）、级联清空旧链接全部公网 `capability`、强断其名下所有已连中转流/WS，并下发 `tunnel_link_revoked` 杀掉本机 P2P 会话；同时为同一 `clientKeyId` 签发全新 256-bit `linkToken` 并**无损继承当前剩余权益**。

**对现有 `server/device-center/relay.ts` 与 `device-p2p.ts` 的精准改造（已逐行核对源码约束）**：

1. **隧道作用域隔离（防横向越权）**：
   - 在 `capabilities`（`relay.ts:644-655`）条目中增加：
     ```ts
     /** 作用域隔离：tunnel 仅能访问绑定的单台 deviceId，严禁横向切设备 */
     scope?: "account" | "tunnel";
     tunnelLinkId?: string;
     /** 同步内存态 O(1) 授权断言，避免在每条静态资源请求上 await 查库 */
     isGrantActive?: () => boolean;
     ```
   - `relay.ts:1128-1227` 的 `/__desktop_devices`、`/__desktop_target`、`/__desktop_open` 对 `grant.scope === "tunnel"` **一律 403 硬拒绝**；
   - `sendWrapper()`（`relay.ts:876-911`）支持隧道访客模式：不写入真实 `accountId`、不注入 `desktopOpenPath`、包装页不提供返回 Hub 首页 `/` 链接；
   - `safePath()`（`relay.ts:135-165`）新增可选参数 `scope: "account" | "tunnel"`：两条作用域均屏蔽 `/api/remote-access/*`，且 `scope === "tunnel"` 额外屏蔽 `/api/device-center/*`（防访客枚举机主账号下其他设备、群组与 Bot）。
2. **热路径同步鉴权 + 按 `capability` 精准秒踢 WS/HTTP 流**：
   - `pathAuthorized()`（`relay.ts:665-683`）在 `!grant.nativeOrigin`（普通浏览器沙箱 iframe）分支同样检查 `grant.isGrantActive?.() !== false`，`/__browser_p2p`（`relay.ts:1009-1029`）亦按 `scope === "tunnel"` 走 `isGrantActive()` 与权益复核（不再误调 `options.ownsDevice`）；
   - `relay.ts` 为每条由 capability 建立的活跃 HTTP stream（`:1265`）与浏览器 WS（`upgrade`）维护 `capabilityStreams: Map<capabilityToken, Set<{ close(): void }>>` 反向索引；撤销/冻结单个 `TunnelLink` 时精确关闭其名下全部活跃流与 WS，不误伤同一设备其他有效链接。
3. **兼容 `validDeviceP2PSignal` 2 键硬校验与 `armDelay` 定时器红线**：
   - `device_browser_p2p` RPC payload 扩展为嵌套信封 `{ op: "open", signal: { version: 1, sdp }, tunnelLinkId?: string, maxLifetimeMs?: number }`（同时向下兼容老协议裸 `{ version: 1, sdp }`）；`server/device-center/device-p2p.ts:115-121` 先解包出 `signal` 再喂给 `validDeviceP2PSignal()`（满足 `device-p2p-protocol.ts:28` 的 `Object.keys(data).length === 2` 硬约束）；
   - 按 `tunnelLinkId` 索引的会话表与单调时钟超时封顶统一落在 `server/device-center/device-p2p.ts:110-188`（当前真实持有 `sessions` 与 `timer` 的位置，而非 `browser-peer-gateway.ts`）；
   - 单次 P2P 会话硬超时夹紧为 `Math.min(BROWSER_SESSION_MAX /* 30m */, remainingMs)`，天然小于 6 小时绝不触发 Node.js 24.8 天 `setTimeout` 溢出（到期后浏览器自动重连中继并接受最新权益复核）；中继侧任何超过 6 小时的归档/到期定时器必须通过 `armDelay`（`server/plugin-schedule.ts:144`）分片或短周期巡检驱动。

### 4.3 「先公网 → 自动打洞切内网/P2P」关键体验与细节

1. **同局域网直连优先（mDNS 与 NAT 回环核验）**
   - 当手机与电脑处于同一局域网打开公网链接时，现代浏览器常隐藏本机私网 IP 并下发 `*.local` mDNS 候选，而多数家用路由器不支持 NAT Hairpinning（公网 IP 回环）。
   - **实施要求**：
     - 核查 `native/device-p2p/main.go:229-238` 的 Pion `SettingEngine`，确认其能正常解析浏览器发来的 `.local` mDNS 候选并下发本机真实 RFC1918 私网 `host` 候选给浏览器反向探测；
     - 在真机（同 Wi-Fi 的 iOS Safari / Android Chrome + Windows/macOS/Linux 本机）实测验证 `watchBrowserPeerRoute` 能稳定命中 `lan` 路线。

2. **中转切 P2P 无感过渡**
   - 现状：`browser-peer-client.ts` 在 DataChannel 连通并健康检查通过后，通过重连将页面 WebSocket 切过去。
   - 优化：
     - 包装页与子 iframe 约定 `browser-peer-upgrading` 事件，切流窗口（最多 3 秒）内前端主界面抑制顶部红色“连接已断开”闪烁告警，仅更新轻量线路胶囊；
     - 借助 LenDeck 固有的「服务端快照驱动」架构，WS 重连到 DataChannel 后自动无缝续接当前流式对话。

3. **多 STUN 并行 + 优雅降级**
   - 延续现有 `PI_DEVICE_P2P_STUN` 默认多节点并行策略（`stun.l.google.com:19302`、`stun.miwifi.com:3478`、`stun.cloudflare.com:3478`），确保国内网络不因单节点不可达而打洞失败。
   - 遇到对称 NAT / 严格企业防火墙：不强依赖 TURN，静默保持公网中转（状态显示 `公网中转`）；高带宽需求时运维侧可按需通过 `PI_DEVICE_TURN` 接入自建 coturn。
   - 若本机运行于未编译 P2P 助手的源码环境：接口显式返回 `p2pCapable: false`（`reason: "helper-missing"`），本机 UI 明确提示当前仅支持公网中转，避免误报故障。

4. **活跃连接线路回传**
   - 包装页每当 `watchBrowserPeerRoute` 检测到线路变化（`hub` / `lan` / `p2p` / `turn`）时，通过既有 capability 通道上报轻量心跳 `POST /device/<id>/__relay/<cap>/__tunnel_route`（服务端严格校验仅接受枚举值 `hub | lan | p2p | turn`，并按每 `capability` 5 秒最多 1 次限频，超频返回 429），Hub 汇总后推送给本机，使本机面板能实时展示每个访客当前处于「公网中转」还是「局域网/P2P 直连」。

### 4.4 本机服务端 API 与持久化配置

#### 1) 配置文件：`<dataDir>/remote-tunnel.json`（强制走 `server/versioned-doc.ts`）

```ts
export interface RemoteTunnelConfigDoc {
	version: 1;
	/** 可选自定义托管中继地址覆盖；未填则优先读取环境变量 PI_WEB_TUNNEL_RELAY_URL，最终回退内置默认托管中继（如 https://link.lence.top） */
	relayUrl?: string;
	/** 首次生成、持久保存的本机隧道身份 ID（高熵随机，用于托管连接及未来激活码设备绑定） */
	clientKeyId: string;
	/** 当前固定专属链接的本机凭据缓存（Hub 仅存哈希，本机保存在 0600 文件中确保重启/续费复活后仍可展示与复制；轮换时原子覆盖） */
	fixedLink?: {
		linkId: string;
		url: string;
		token: string;
		updatedAt: number;
	};
	/** 默认新建链接偏好 */
	defaults: {
		ttlMode: "follow_entitlement" | "fixed_duration"; // 默认 "follow_entitlement"（固定专属链接）
		fixedTtlMs: number; // 选择临时链接时的默认时长：2 * 60 * 60_000 (2h)
		requirePasscode: boolean; // 默认 true（6 位随机访问码）
		maxSessions: number; // 默认 4
	};
	/** 商业化预留字段（本期始终省略或 undefined，见 §6.3） */
	entitlement?: {
		maskedCode?: string;
		licenseToken?: string;
		expiresAt?: number;
	};
}
```

- 读写强制经 `openVersionedDoc(..., { mode: 0o600 })`（`server/versioned-doc.ts:315-324` 原生支持 `mode` 透传给 `writeJsonAtomic`，并在异步 `await write()` 落盘后确认权限为 `0600`）；
- 若文件出现 `foreign` / `damaged` 导致 `StorageBlockedError`，`/api/remote-access/*` 必须显式返回 HTTP `503` 与可读原因，绝不吞错或覆盖用户原文件；
- `entitlement.licenseToken` 永不返回给浏览器；`fixedLink.url` 仅对本机已鉴权 `/api/remote-access/*` 暴露，绝不暴露给未鉴权或远端代理请求。

#### 2) 本机受限 HTTP API（全部要求本机同源/已鉴权，**严禁**被 `relay.ts` / `browser-peer-gateway.ts` 远端转发）

| 端点                                 | 方法     | 用途                                                                                                                                                               |
| ------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/api/remote-access/status`          | `GET`    | 返回当前隧道连接态、固定/临时链接状态（含 `active` / `paused_expired`）、本机缓存的固定链接 URL 摘要、各链接活跃访客数与线路分布、`p2pCapable`、`entitlement` 视图 |
| `/api/remote-access/link`            | `POST`   | 开启隧道并生成（或恢复）访问链接（支持 `ttlMode: "follow_entitlement" \| "fixed_duration"`、`ttlMs`、`passcodeMode`、`customPasscode`、`maxSessions`）             |
| `/api/remote-access/link/:id/rotate` | `POST`   | **重新生成链接**：永久作废旧链接并踢出其名下全部公网与 P2P 会话，原样继承当前权益签发新链接（同时原子覆盖本机 `fixedLink` 并可顺带轮换口令）                       |
| `/api/remote-access/link/:id`        | `DELETE` | 撤销指定链接并立即踢出名下所有公网与 P2P 会话                                                                                                                      |
| `/api/remote-access/stop`            | `POST`   | 停止远程访问：踢出所有活跃会话、暂停链接并断开托管隧道连接（不删除已绑定的固定链接身份与 `fixedLink`，也不影响独立的设备中心配置）                                 |

> **红线检查**：`/api/remote-access/*` 必须加入 `server/device-center/relay.ts` 的 `safePath()` 禁止列表；隧道访客作用域下同时屏蔽 `/api/device-center/*`，确保访客无法反控隧道配置或枚举机主账号下其他设备。

### 4.5 前端交互与 UI 设计

严格遵循仓库 UI 与组件守卫规范（`web/src/styles.css` 单文件样式、所有接口走 `web/src/api-client.ts` + `appUrl()`、主题语义色对比度达标）：

1. **顶栏与侧栏统一接入（守卫合规）**：
   - 在 `web/src/components/host-icon.tsx` 登记内置「远程访问」图标，接入顶栏工具组并遵守 `BarHostProps` → `barProps` → `BarItem` 整份透传（确保挪入 `SideDock` 后点击回调不失效，满足 `side-dock-host-callbacks.test.ts` 与 `host-icon.test.ts`）；
   - 文案尊重 `UiSlotEntry.labelExplicit` 布局改名覆盖（满足 `bar-item-unified.test.ts`）；
   - 未开启灰色线框；开启中带语义绿点 + 当前在线人数角标（强调色/语义色实底文字严格走 `--accent-contrast` / `--on-*`）。
2. **紧凑浮层（桌面） / 底部抽屉（手机窄屏）**：
   - 浮层必须 Portal 到 `body` + `fixed` 布局，使用 `useFloatingPanel({ fitSide: true })` 动态计算高度上限（禁写死 `vh`，flex 列子项 `flex: 0 0 auto`，禁在 `scroll` 事件中强制关闭），叠栈层级走 `useOverlayZIndex()`（禁写死 `z-index`）；窄屏贴顶抽屉预留 `var(--desktop-titlebar-h, 0px)` 避让 macOS 红黄绿灯；
   - **未开启态**：
     - 一键主按钮：「生成访问链接」（默认创建固定专属链接 `follow_entitlement` + 6 位随机访问码，1 次点击即出链）；
     - 折叠的高级选项：链接类型（固定专属链接 / 临时链接 30 分钟·2 小时·24 小时）、口令模式（随机 6 位码 / 自定义 / 免口令）、最大同时访问人数、自定义中继服务器地址（选填，留空使用默认托管中继）。
   - **已开启态**：
     - 链接展示条 + 「复制链接」/「复制链接与访问码」按钮；
     - 内置轻量前端 SVG 二维码（手机直接扫码打开，零第三方外链请求，保护链接不泄露给外部二维码 API）；
     - 剩余有效期/状态展示 + 活跃访客列表（显示 `局域网直连` / `P2P 直连` / `公网中转` 状态胶囊）；
     - 操作按钮：**「重新生成链接」**（旧链永久作废，继承当前有效期）、**「停止共享」**（立刻踢出全部连接，不销毁固定链身份）。
   - **到期冻结与商业化状态预留位**：
     - 浮层底部预留紧凑的 `entitlement` 状态条渲染位：本期 `free` 模式不显示收费干扰；未来 `licensed` 模式到期冻结时明确提示「原专属链接已保留，续费输入激活码后可立即恢复使用（也可随时重新生成）」。

---

## 5. 安全模型、工程规范与仓库红线对齐

### 5.1 安全纵深防御与仓库红线

LenDeck 具备执行本机命令、读写工作区文件和访问终端的高危能力，远程穿透必须以「**纵深防御、默认安全、可瞬间熔断**」为底线：

| 风险面                              | 防护设计                                                                                                                                                                                                  | 对应仓库红线/守卫                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 链接泄露到聊天记录/代理日志         | 链接使用 256-bit 随机熵 + 默认开启 6 位随机访问码（临时模式可选 30m/2h/24h）；Hub 仅存 `SHA-256(tokenHash)`；支持一键轮换永久作废旧链；不把 `capability` 直接当分享链接                                   | `auth-login`                                       |
| 聊天软件预览爬虫误消费/触发连接     | `GET /t/<token>` 只下发极简确认/口令页，必须经浏览器 `POST /t/<token>` 才兑换 `capability`                                                                                                                | `auth-login`（原生 `POST`，禁 JS 拼 `?token=`）    |
| 暴力破解访问口令 / 未来暴力猜激活码 | 在 Hub 侧复用/扩展 `hub-auth.ts` 密码与限速原语（`hashPassword`/`verifyPassword` + 仅记失败/成功清零/有界 2048 桶），按来源 IP + linkId 限速（默认 8 次/分钟），不耦合本机登录单源 `auth-throttle.ts`     | `hub-auth` 复用 · `auth-throttle` 单源边界         |
| 穿透访客横向越权访问机主其他设备    | `capabilities` 显式区分 `scope: "account" \| "tunnel"`；隧道作用域硬拒 `/__desktop_devices` / `/__desktop_target` / `/__desktop_open`，`safePath()` 屏蔽 `/api/device-center/*` 与 `/api/remote-access/*` | `safePath` 单源判定 · 最小权限隔离                 |
| 远端页面越权操作 Hub 或读取本机凭据 | 复用 `path-portal.ts` 无 `allow-same-origin` 沙箱 CSP；`Referrer-Policy: no-referrer`；`Cache-Control: no-store`；本机 `PI_WEB_TOKEN` 与 TLS-PSK 永不下发浏览器                                           | `docs/agent-rules.md` §一                          |
| 撤销链接或激活码到期后连接仍残留    | `relay.ts` 维护 `capabilityStreams` 反向索引，精确关闭活跃中转流与浏览器 WS；同时发 `tunnel_link_revoked`/`tunnel_entitlement_changed` 杀掉本机 `device-p2p.ts` 会话；单次 P2P 夹紧 ≤30m 单调超时兜底     | fail-closed · `plugin-cron-overflow-test`          |
| 远期定时器溢出（>24.8 天）          | 任何 >6h 调度与归档清理一律走 `armDelay()`（`server/plugin-schedule.ts:144`）或短周期巡检，单次 P2P 网关限时 `min(30m, remainingMs)`                                                                      | `docs/agent-rules.md` §一（`armDelay`）            |
| 环境变量漂移与未登记                | 新增 `PI_WEB_TUNNEL_RELAY_URL`、`PI_DEVICE_HUB_MANAGED_TUNNEL` 必须同步登记 `server/env-registry.ts` 及 `docs/env-vars.md` / `docs/device-center.md`                                                      | `env-registry.test.ts`                             |
| 存储损坏静默覆盖                    | 本机 `<dataDir>/remote-tunnel.json` 严格经 `server/versioned-doc.ts`（`mode: 0o600` + `await write()`）读写，遇 `StorageBlockedError` 显式报错 503                                                        | `versioned-doc-single-source`                      |
| 服务端阻塞主事件循环                | 所有加密哈希（`hub-auth.ts` 异步 `scrypt`）、SQLite 事务与子进程管理（仅走 `spawnChild`）严禁同步子进程 `spawnSync`/`execSync`                                                                            | `sync-child-process-guard` · `spawn-single-source` |

### 5.2 性能、错误处理与统一日志规范

1. **热路径性能约束（防 N+1 I/O）**：
   - `pathAuthorized()` 对每次静态资源与 API 转发仅执行**同步内存 O(1)** 校验（`grant.isGrantActive()`），绝不在每次请求中 `await` 查询 SQLite/数据库；
   - 到期、撤销与轮换通过内存态立即更新 + 事件通知驱动；`/__tunnel_route` 限频为每 `capability` 5 秒最多 1 次。
2. **错误处理与断线退避**：
   - 托管模式断线重连采用**指数退避 + 随机抖动**（1s → 2s → 4s → … → 30s 上限，±25% jitter），防止中继重启瞬间引发大量客户端同步重连风暴；
   - 禁止空 `catch` 吞错：中继握手失败、权益拒绝、`StorageBlockedError`、P2P 助手不可用（`helper-missing`）均映射为结构化错误码与用户可读文案返回给前端。
3. **统一日志与严格脱敏**：
   - 复用项目统一 logger：`createLogger("remote-tunnel")`、`relayLog`（`device-relay`）、`hubLog`（`device-hub`）；
   - 分级口径：`info` 记录生命周期跃迁（隧道启停、链接创建/轮换/撤销、访客兑换成功、P2P 升级/回退，附 `linkId` 与脱敏 `clientKeyId` 前 8 位及耗时）；`warn` 记录可恢复异常（口令限速拦截、P2P 打洞超时降级、重连退避）；`error` 记录失败（存储阻塞、中继不可达）；高频帧/字节转发热路径**禁止**打 `info` 日志；
   - **安全脱敏红线**：日志与错误响应中严禁出现明文 `linkToken`、`passcode`、`capability`、`licenseCode`、`licenseToken` 或 `PI_WEB_TOKEN`。

---

## 6. 未来商业化激活码扩展架构（本期仅预留）

用户明确要求：**本期不实现激活码售卖/兑换，但未来要能无缝支持“9 元/月激活码，使用激活码解锁功能，到期后立即不能再用”**。

### 6.1 核心防绕过原则

1. **权威裁决只能在公网中继端完成**：任何纯客户端本地激活校验都可被改系统时间、改源码或内存补丁绕过。因为「公网首屏中转 + WebRTC SDP 信令」**必然经过你的托管公网中继**，在中继侧拦截即可做到 100% 不可绕过。
2. **已建 P2P 通道的到期硬熔断**：P2P 建连后流量不再经过公网中继，若不做处理，访客可在激活码到期前 1 分钟连上并白嫖到 30 分钟自然超时。解法是**双保险**：
   - **主动推送**：中继到期定时扫描立即下发 `tunnel_entitlement_changed(status="expired")` 帧，本机秒杀该设备全部 `device-p2p` 会话与 Pion 进程；
   - **离线硬顶**：本机在 `server/device-center/device-p2p.ts` 建立 P2P 会话时，用中继下发的相对时间夹紧为 `Math.min(BROWSER_SESSION_MAX /* 30m */, maxLifetimeMs)`（走单调相对时长，不依赖本机系统墙钟且避免 24.8 天定时器溢出）作为硬定时上限，到期必断。
3. **运营与自用边界清晰**：托管中继程序默认加载 `AllowAllEntitlementGate`（未开启收费前或他人私有部署均免费放行）；开启收费后启用 `LicenseEntitlementGate`，同时支持**服务端 `clientKeyId` 免费白名单**与**内部永久码**（`duration_days = null`），机主自用设备直接免付费永久生效。

### 6.2 权益门禁接口（本期落地接口 + 空实现）

新增 `server/device-center/tunnel-entitlement.ts`（本期约 50 行，零外部依赖）：

```ts
export type TunnelEntitlementReason =
	"ok" | "activation_required" | "license_expired" | "license_revoked" | "device_limit_exceeded" | "quota_exceeded";

export interface TunnelEntitlementLimits {
	/** 允许创建的单条链接最大有效期（ms） */
	maxLinkTtlMs: number;
	/** 单条链接允许的最大并发访客数 */
	maxSessionsPerLink: number;
	/** 单设备允许同时存活的链接数 */
	maxActiveLinks: number;
	/** 公网中继单隧道带宽上限（bytes/sec，undefined 表示不限） */
	relayRateBytesPerSec?: number;
	/** 是否允许下发自建 TURN 中继凭据（如未来可做高阶套餐差异化） */
	allowTurn: boolean;
}

export interface TunnelEntitlementDecision {
	allowed: boolean;
	reason: TunnelEntitlementReason;
	/** 权益权威到期时间戳（ms）；免费/白名单/内部永久码为 undefined */
	expiresAt?: number;
	/** 面向本机 UI 展示的权益摘要 */
	plan?: "free" | "whitelist" | "monthly" | "custom";
	limits: TunnelEntitlementLimits;
}

/**
 * 隧道权益门禁单源接口。
 * 本期默认注入 AllowAllEntitlementGate；
 * 未来商业化时替换为 LicenseEntitlementGate，传输层与 UI 协议零重构。
 */
export interface TunnelEntitlementGate {
	/** 1. 本机连接托管中继握手时校验 */
	checkConnect(input: {
		clientKeyId: string;
		licenseToken?: string;
		remoteAddress?: string;
	}): Promise<TunnelEntitlementDecision>;

	/** 2. 本机申请生成新链接时校验（决定是否放行及封顶 TTL） */
	checkCreateLink(input: {
		ownerScope: string;
		deviceId: string;
		requestedTtlMs: number;
	}): Promise<TunnelEntitlementDecision>;

	/** 3. 访客兑换链接、发起 P2P 信令、运行期周期巡检时实时复核 */
	checkRuntime(input: {
		ownerScope: string;
		deviceId: string;
		tunnelLinkId: string;
	}): Promise<TunnelEntitlementDecision>;
}
```

### 6.3 本期必须在协议与状态中预留的 4 个字段

为防止未来上线激活码时不得不破坏性修改协议或强制全量升级老客户端，本期直接预留以下结构：

1. **握手帧预留**：`/tunnel-connect` 握手请求头/首帧支持可选 `x-len-client-key`（即 `clientKeyId`）与 `x-len-entitlement-token`（未来携带兑换后的 `licenseToken`，本期留空）。
2. **标准错误码预留**：中继拒绝建连或建链时，统一返回结构化 JSON `{ error: TunnelEntitlementReason, message: string, expiresAt?: number }`，本机透传给前端。
3. **本机状态响应预留**：`GET /api/remote-access/status` 固定包含 `entitlement` 字段：
   ```ts
   entitlement: {
     mode: "free" | "licensed";
     status: "active" | "unactivated" | "expired" | "revoked";
     expiresAt?: number;
     maskedCode?: string;
     limits?: TunnelEntitlementLimits;
   }
   ```
   本期固定返回 `{ mode: "free", status: "active", limits }`。
4. **到期通知控制帧预留**：本机连接器提前监听中继下发的 `tunnel_entitlement_changed` / `tunnel_link_revoked` 帧；收到失效帧立即清理本地状态与全部 P2P 网关，并在前端弹出清晰提示。

### 6.4 未来 Phase 3 激活码闭环蓝图（设计定型，本期不编码）

未来需要开启「9 元/月激活码」商业化时，仅需独立实现发码/核销服务与 `LicenseEntitlementGate`，按 **「激活码（License）1 : N 绑定设备（LicenseBinding）」** 建模，即可无缝满足“当前一码一机、未来支持一码多机、到期冻结、续费原链接自动复活”：

1. **核心数据表（SQLite / PostgreSQL，1 对 N 天然支持单机→多机扩展）**：

   ```text
   licenses（激活码主表）
   ├── license_id          -- 主键
   ├── code_hash           -- HMAC-SHA256(serverPepper, 归一化激活码)，严禁存明文
   ├── duration_days       -- 有效天数（如月卡 30）
   ├── max_devices         -- 允许绑定的最大机器数：9 元月卡固定为 1；未来多机套餐直接填 3/5，无需改表结构
   ├── status              -- unused | active | revoked
   ├── activated_at        -- 首次激活时间戳
   ├── expires_at          -- 到期时间戳（首次激活设为 now + duration_days）
   └── rebind_count        -- 本码累计换绑次数（防黄牛一码百用）

   license_bindings（设备绑定表，1 对 N）
   ├── license_id          -- 关联 licenses
   ├── client_key_id       -- 机器持久身份 ID（与 license_id 联合唯一）
   ├── license_token_hash  -- 下发给该机器的长期建连凭据哈希
   ├── device_name         -- 展示用设备名
   ├── bound_at            -- 绑定时间
   └── unbound_at          -- 解绑时间（NULL 表示当前占用 1 个名额）

   device_entitlements（机器汇总权益表，支持多张月卡叠加续费）
   ├── client_key_id       -- 主键（与持久固定链接一一关联）
   ├── expires_at          -- 该机器当前权威到期时间（续费时 max(now, expires_at) + duration_days）
   ├── active_license_id   -- 当前生效或最近续费的激活码 ID
   └── updated_at
   ```

2. **卡密规范**：
   - 格式：`LEN-XXXX-XXXX-XXXX`（Crockford Base32 去除 `0/O/1/I/L`，末尾含 2 位校验字符，防手输低级错误）。
   - 兑换接口挂载独立失败限速（复用 `hub-auth.ts` 扩展的失败限速器），防暴力猜码。

3. **兑换、单机/多机绑定与原链接复活规则**：
   - 用户在 LenDeck「远程访问」弹窗输入激活码 → 本机提交 `POST <relay>/api/tunnel-license/redeem`（携带 `code` + 持久 `clientKeyId` + 设备名）。
   - **单机约束与未来多机扩展（区分首次绑定与新码续费）**：
     - 校验 `COUNT(unbound_at IS NULL WHERE license_id = ?) < license.max_devices`；
     - 当前 9 元月卡 `max_devices = 1`，若已被其他机器绑定则拒绝并返回 `device_limit_exceeded`（支持解绑旧机换绑，并加温和风控如每张月卡限换绑 2 次 / 冷却 24 小时）；
     - 未来推出多端套餐（`max_devices = 3/5`）时，不同机器按两种场景精确计算 `device_entitlements.expires_at`：
       - **绑定已激活卡密**（该卡密已有 `licenses.expires_at`）：目标机器有效截止时间取 `max(currentExpiresAt, license.expires_at)`，**绝不额外赠送 `duration_days`**；
       - **兑换未使用的新卡密**（首次激活或同机续费叠加）：先将 `license.expires_at = now + duration_days`，再将目标机器有效截止时间叠加为 `max(now, currentExpiresAt) + duration_days`。
   - **同机续费与原链接自动复活**：
     - 同一台机器（相同 `clientKeyId`）输入一张新激活码续费后，`device_entitlements.expires_at` 顺延，该机器下未主动 `revoked` 的固定专属链接因实时派生条件 `now < expires_at` 立即自动恢复可用（即便此前机器处于离线状态）；
     - 访客直接刷新原先收藏的 URL 即可恢复访问，本机亦可通过本地 `remote-tunnel.json` 中的 `fixedLink` 继续展示/复制原链接（若用户希望换新 URL，仍可随时点击「重新生成链接」让旧链永久作废）。
   - 服务端签发与 `(licenseId, clientKeyId)` 强绑定的 `licenseToken`，本机以 `0600` 权限写入 `remote-tunnel.json`。

4. **到期冻结与强制熔断**：
   - 冻结态以实时派生判定为准（`now >= device_entitlements.expires_at` 即拦截新建链与 `/t/<token>` 兑换，返回 `paused_expired` / `license_expired`）；
   - 中继每 60 秒巡检在线托管连接与活跃 `TunnelLink`，发现 `now >= expiresAt` 立即：
     1. 记录 `pausedAt`（**保留未撤销的固定链接记录不删除**，保留期 90~180 天等待续费复活，到期清理任务走 `armDelay` 分片）；
     2. 精确关闭名下活跃中转流与浏览器 WS、清空 `activeCapabilities`、断开托管中继连接，并下发 `tunnel_entitlement_changed(status="expired")` 触发本机杀掉已建立的 P2P 会话；
   - 本机 `device-p2p.ts` 单次会话 `min(30m, maxLifetimeMs)` 单调硬顶同步兜底，确保到期后**公网中转与内网/P2P 均不可继续使用**。

5. **售卖渠道解耦**：
   - 发码完全独立于支付渠道：既可以先批量生成卡密挂在发卡网 / 爱发电 / 淘宝 / 闲鱼售卖，后续也能无缝接入微信/支付宝/Stripe 回调自动发码。

---

## 7. 分阶段实施路线与改动清单

### Phase 1：统一托管中继 + 一键出链 + 自动 P2P 核心闭环（一步到位可用）

- **新增文件**：
  - `server/device-center/tunnel-entitlement.ts`（`TunnelEntitlementGate` 接口 + `AllowAllEntitlementGate` 默认实现，预留白名单与收费门禁扩展点）
  - `server/device-center/tunnel-links.ts`（`TunnelLinkManager`：SQLite WAL 持久化、签发、哈希存储、两段式落地页/POST 兑换、口令校验、级联吊销、>6h 清理走 `armDelay`）
  - `server/remote-tunnel.ts`（本机 `RemoteTunnelService`：统一托管中继连接器、指数退避+抖动重连、`remote-tunnel.json` 版本化 `0600` 配置与 `fixedLink` 缓存）
  - `web/src/components/RemoteAccessPopover.tsx`（顶栏/侧栏一键生成链接、二维码、口令、活跃线路状态、重新生成、停用与可选自定义中继地址浮层）
  - `web/src/qrcode.ts`（极简零外链本地 SVG 二维码生成，或轻量合规依赖）
- **修改文件**：
  - `server/device-center/hub-auth.ts`：复用既有 `hashPassword`/`verifyPassword`，扩展支持“仅记失败 + 成功清零 + 有界桶”的限速器供口令/未来激活码核验使用（不跨边界改本机 `server/auth-throttle.ts`）
  - `server/device-center/hub.ts`：新增 `PI_DEVICE_HUB_MANAGED_TUNNEL=1` 托管中继模式、`/tunnel-connect` 握手端点、`t-<sha256(clientKeyId).slice(0,24)>` 路由 ID 派生、接入 `TunnelEntitlementGate.checkConnect()` 与单隧道限流配额
  - `server/device-center/relay.ts`：接入 `TunnelLinkManager`（`/t/<token>` 路由、`capabilities.scope` 与同步内存 `isGrantActive`、`capabilityStreams` 按链接秒踢活跃流/WS、隧道作用域禁用 `/__desktop_*`、`/__tunnel_route` 限频上报）、`safePath` 屏蔽 `/api/remote-access/*` 及隧道态 `/api/device-center/*`
  - `server/device-center/path-portal.ts`：支持“穿透访客”模式的包装页文案（不引导回 Hub 管理员首页 `/`、不注入 `desktopOpenPath`）与到期冻结/失效提示页
  - `server/device-center/connector.ts`：抽离或扩展支持托管中继控制 RPC（`tunnel_link_create` / `tunnel_link_rotate` / `tunnel_link_revoke` / `tunnel_link_list`）及 `tunnel_link_revoked` / `tunnel_entitlement_changed` 接收处理
  - `server/device-center/device-p2p.ts`：兼容嵌套 `{ op: "open", signal, tunnelLinkId, maxLifetimeMs }` 信封（保留 `validDeviceP2PSignal` 2 键校验）、按 `tunnelLinkId` 索引即时销毁、单次会话夹紧 `min(30m, maxLifetimeMs)` 单调超时
  - `server/index.ts`：挂载本机 `/api/remote-access/*` 路由（遇 `StorageBlockedError` 返回 503）
  - `server/env-registry.ts`、`docs/env-vars.md`、`docs/device-center.md`：同步登记 `PI_WEB_TUNNEL_RELAY_URL` 与 `PI_DEVICE_HUB_MANAGED_TUNNEL` 环境变量（满足 `env-registry.test.ts` 守卫）
  - `web/src/components/host-icon.tsx`、`TopBar.tsx`、`SideDock`（`BarHostProps` 透传）、`web/src/styles.css`、`web/src/i18n/`：接入顶栏/侧栏图标、浮层（`useFloatingPanel` + `useOverlayZIndex`）、样式与多语言文案
- **线上托管中继部署（`https://link.lence.top`）**：
  - 配置独立域名解析与自动续期 HTTPS 证书、独立 Nginx 反代（开启 WS 透传、关闭缓冲与请求限流）、独立 `len-tunnel-relay.service` 与 `/var/lib/len-tunnel` 数据目录。

### Phase 2：P2P 体验与穿透率打磨

- 核验并优化 `native/device-p2p/main.go` 对浏览器 `.local` mDNS 候选的同局域网直连表现；
- 优化 `server/device-center/browser-peer-client.ts` 与前端状态栏在中转切 P2P 窗口期的静默重连体验（无红色断线闪烁）；
- 按需增加链接权限档位（完整控制 vs 只读旁观）。

### Phase 3：激活码商业化接入（按需启动）

- 在公网托管中继侧新增 `LicenseStore`（SQLite）+ `LicenseEntitlementGate`（支持 `clientKeyId` 免费白名单与内部永久码）+ `/api/tunnel-license/redeem` 与管理端发码 CLI（如 `len-deck hub license generate --count 100 --days 30`）；
- 前端在 `RemoteAccessPopover.tsx` 的预留位置开启激活码输入/续费表单与到期提醒；
- **传输层、打洞层、包装页、本机回环网关均无需改动**。

---

## 8. 验证矩阵与已知风险

### 8.1 分级验证计划

| 层级                                      | 验证内容                                                                                                                                                                                                                                                                                                                                                                                                                         | 执行方式                                              |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| 单元测试（`tests/unit/tunnel-*.test.ts`） | `TunnelLinkManager` 哈希存储/SQLite 持久化/双 TTL 模式/口令失败限速/并发上限/`rotate` 永久作废旧链/级联关闭活跃流与 WS；隧道 `scope` 阻断 `/__desktop_*` 与 `/api/device-center/*`；`t-<hash>` 路由 ID 正则校验；`device_browser_p2p` 嵌套信封兼容 `validDeviceP2PSignal`；实时派生 `paused_expired` 与续费复活、`max_devices` 单机/多机不重复送时长；`remote-tunnel.json` 版本化 `StorageBlockedError` 503；`env-registry` 守卫 | `npx vitest run`                                      |
| 真实浏览器集成测试                        | 扩展 `tests/device-browser-p2p-test.mjs`：真实 Chrome 打开 `/t/<token>` → 输口令 `POST` 兑换 → 首屏中转加载 → 后台打洞切 Pion P2P → 执行对话与文件传输 → 本机撤销/轮换链接验证已建公网 WS 与 P2P 双双秒断且不误伤同设备其他链接                                                                                                                                                                                                  | `node --import tsx tests/device-browser-p2p-test.mjs` |
| 前端组件与样式测试                        | 顶栏/侧栏透传（`side-dock-host-callbacks` / `host-icon` / `bar-item-unified`）、浮层（`floating-panel` / `overlay-stack`）、二维码渲染、对比度守卫                                                                                                                                                                                                                                                                               | `npm run test:browser` + `npm run typecheck`          |
| 真机跨网验收                              | ① 同 Wi-Fi 手机扫桌面二维码（验证首屏公网 → 1-5s 内切 `局域网直连`）；② 手机 5G 扫家里 Wi-Fi 桌面二维码（验证切 `P2P 直连` 或平滑保持中转）；③ 模拟 P2P 中断回退中转；④ 模拟微信内置浏览器 `GET` 预览不消耗会话                                                                                                                                                                                                                  | 真机实测                                              |

### 8.2 已知风险与应对

1. **对称 NAT / 企业防火墙下无法打洞**
   - 风险：部分 4G/5G 运营商 CGNAT 与严格企业内网为 Symmetric NAT 或封禁 UDP，纯 STUN 打洞必然失败。
   - 应对：首屏已由公网中转兜底，打洞失败自动安静保持公网中转，不影响可用性；商业化阶段如需提升跨网直连体验，可在托管中继同机部署 `coturn` 并通过 `entitlement.limits.allowTurn` 按套餐放行。
2. **源码运行缺少 Go/Pion P2P 助手**
   - 风险：源码目录直接启动若未运行 `npm run build:device-p2p -- --host`，本机无助手二进制，永远走公网中转。
   - 应对：桌面发行版与 `pack:p2p` 包已内置全平台助手；开发态在 UI 明确展示 `helper-missing` 提示与构建命令。
3. **公共托管中继的合规与滥用风险**
   - 风险：免费/匿名公网中继容易被当作通用代理滥用。
   - 应对：中继只代理严格经过 `safePath()` 校验的 LenDeck 自身协议路径，不提供任意 TCP/HTTP 代理；叠加连接时长、速率与并发上限，商业化后通过激活码实名/付费门槛进一步控风险。
4. **HTTPS 与跨境中继延迟**
   - 风险：公网中继若仅用 HTTP，浏览器会限制剪贴板与 WebCodecs；且海外节点跨境线路在晚高峰持续走纯公网中转会有一定延迟。
   - 应对：生产托管中继强制部署 HTTPS（独立反代 + 自动续期 TLS 证书）；同时首屏建立后立即后台打洞切局域网/P2P 直连，绝大多数非对称 NAT 场景流量直接绕过中继，将中继带宽与延迟影响降到最低。
