# Phase 4 · 弱网专项：WebRTC 不可靠 DataChannel 视频传输（远期备选）

> 所属总规划：[`README.md`](./README.md) · **优先级：P3（远期专项，与 Phase 1–3 完全解耦；仅在高丢包弱网刚需时启动）**
> 目标：在不改用 WebRTC MediaTrack（不牺牲现网 WebCodecs 4K 文字清晰度与 BT.709 色彩控制）的前提下，消除高丢包弱网（>3% 丢包，如高铁/弱信号/劣化跨国链路）下有序通道带来的队头阻塞（HOL）。

---

## 1. 为什么不走 WebRTC MediaTrack，而选不可靠 DataChannel

- **保留现网核心优势**：继续使用 Windows DXGI/NVENC·AMF·QSV、macOS `SCStream`、Linux `ffmpeg` 直出 H.264 码流 + 浏览器 WebCodecs 精确渲染，避免浏览器内置 `<video>` WebRTC 码控把桌面静态文字压糊或色域发灰。
- **消除队头阻塞**：控制信令、键鼠输入、文件与剪贴板仍走现网有序通道；视频帧（`PIV1`，可选音频 `PIA1`）改走独立的 **WebRTC 无序不可靠 DataChannel（`ordered: false, maxRetransmits: 0`）**，单个丢包不再卡死后续所有新帧。

---

## 2. 极简架构方案

1. **双通道并存 + 自动回退**：
   - 正常握手与首屏仍走现网有序通道（零首屏延迟回归）；
   - P2P 建连后旁路开启一条不可靠 DataChannel（如 label: `desktop-media-udp`），协商成功后切换视频帧走不可靠通道；通道中断或走 Hub 中继时无缝退回现网有序通道。
2. **应用层轻量媒体分片与抗丢包**：
   - **MTU 级分片**：单帧按 ~1,200 字节切片（包头带 `frameId`、`fragIdx`、`fragCount`、`flags`），规避 SCTP/UDP 分片放大；
   - **按丢包率动态 FEC**：丢包 < 1% 时关闭零冗余；丢包升高时对关键帧及大帧开启 10%–20% 轻量 XOR / Reed-Solomon 冗余片，多数单包丢包当场算回、零重传延迟；
   - **有界 NACK + 过期即弃**：仅对仍有时效余量（`< 1 RTT`）的缺片发快速 NACK；超时未凑齐直接丢弃残帧并触发 `video_recover` 请求新 IDR，绝不堆积延迟。
3. **流控协同**：
   - 沿用 `desktop-video-flow.ts` 思路，结合应用层实测丢包率与到达抖动动态调节码率与 FEC 冗余比例。

---

## 3. 涉及范围与立项门槛

- **主要改动面**：`native/device-p2p`（新增不可靠媒体 DataChannel）、`server/device-center/browser-peer-gateway.ts`（或直通 UDP 媒体桥）、`server/device-center/desktop.ts`（分片/FEC/NACK 发送端）、`shared/device-center/` 新增前端组包与恢复模块、`server/device-center/desktop-page.ts` 接入。
- **暂缓理由**：正常 Wi-Fi / 4G·5G（丢包 < 0.5%）下与现网有序 DataChannel 体感几乎无差异，而整套分片 + FEC/NACK 属重型专项，待 Phase 1–2 落地且确有高频弱网痛点时再启动。
