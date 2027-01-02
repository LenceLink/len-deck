# Phase 3 · 三端远程系统音频传输与浏览器播放

> 所属总规划：[`README.md`](./README.md) · **优先级：P2（独立可选阶段，与 Phase 1/2 完全解耦，按需实施）**
> 目标：为 LenDeck 远程桌面补齐**低延迟单向系统音频传输（听被控电脑声音）**，纯浏览器开箱即用，复用现有 `/desktop-ws` 与网络穿透链路（LAN / WebRTC P2P / TURN / Hub），不入侵 Windows SYSTEM 服务核心安全边界，静音/弱网下绝不拖垮视频流。

### 本阶段核心参考与取舍边界

| 优先级                        | 参考项目（协议）                                             | 精确参考路径                                                                                                               | 本阶段借鉴要点                                                                                                                                                                                                                          | 明确不要学 / 禁令                                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **主参考 · Windows WASAPI**   | **`sunshine`**（GPL-3.0 · ⚠️ 仅参考思路/API 标志，禁拷源码） | `/projects/remote-desktop-refs/sunshine/src/platform/windows/audio.cpp`、`silence_pacer.h`                                 | `AUDCLNT_STREAMFLAGS_LOOPBACK \| EVENTCALLBACK \| AUTOCONVERTPCM \| SRC_DEFAULT_QUALITY` 系统自动 48 kHz 重采样、`IMMNotificationClient` 默认设备热切、`AUDCLNT_E_DEVICE_INVALIDATED` 自动重建、`BUFFERFLAGS_SILENT` 静音判定与静音步进 | **严禁拷贝源码**；不引入虚拟声卡驱动；不把音频采集塞进 Session 0 SYSTEM 服务                                                                                                     |
| **主参考 · 三端队列与抗爆音** | **`rustdesk`**（AGPL-3.0 · ⚠️ 仅参考思路，禁拷源码）         | `/projects/remote-desktop-refs/rustdesk/src/server/audio_service.rs`、`audio_capture_queue.rs`、`audio_capture_encoder.rs` | 三端采集路线（WASAPI / ScreenCaptureKit / PulseAudio + Opus LowDelay）、10 包有界复用池防采集反压、基于 `seq` 断序的 **5 ms De-click 线性过渡抗丢包爆音**                                                                               | **严禁拷贝源码**；不做双向麦克风回传以控制复杂度                                                                                                                                 |
| **主参考 · 浏览器播放缓冲**   | **`selkies`**（MPL-2.0 · 仅参考思路，独立实现）              | `/projects/remote-desktop-refs/selkies/web/selkies-web-core/lib/audio-buffer.ts`                                           | 浏览器端低延迟抖动缓冲水位控制与超阈值跳帧追赶策略                                                                                                                                                                                      | 现网 `desktop.ts:278` 与 `path-portal.ts:50`（`worker-src 'none'` 且 `script-src` 禁 `blob:`）禁用 Blob Worker/Worklet，主路径直接采用零 CSP 改动的 `AudioBufferSourceNode` 调度 |

---

## 1. 架构决策与关键设计原则

### 1.1 复用现有 WebSocket 二进制流（`"PIA1"` 帧头），零路由改造

现网 `server/device-center/desktop.ts:529-536` 已经用 4 字节魔数 `"PIV1"` 封装 H.264 视频帧。音频沿用完全对称的二进制封装格式 **`"PIA1"`**：

```text
Offset  Size  Field
0       4     Magic: "PIA1" (0x50 0x49 0x41 0x31)
4       4     uint32 BE: seq（音频包递增序号，独立于视频 seq）
8       8     float64 BE: ptsMs（采样时间戳，毫秒）
16      4     uint32 BE: flags（bit 0..3 编码格式：0=Opus 48kHz 2ch；bit 4=静音/恢复重置标记）
20      N     Payload（一帧 20ms Opus 包，约 160–320 字节）
```

- **收益**：无需新增独立 WebSocket 端点、无需改动 Hub `relay.ts` / `browser-peer-gateway.ts` 的路由与鉴权逻辑，天然兼容 LAN / WebRTC P2P / TURN / Hub 中继；`"PIA1"`（`0x50 0x49 0x41 0x31`）与 `"PIV1"`、裸 JPEG（`0xFF 0xD8`）及裸 Annex-B（`0x00 0x00 0x00 0x01`）魔数完全正交。
- **前端二进制分包必改点（P0 防崩溃）**：现网 `desktop-page.ts:414,423,429-434` 默认 `binaryType = 'blob'`，仅在收到 `video` 控制消息后切 `'arraybuffer'`，且 `onmessage` 仅按 `videoMode` 二选一路由给 `decodeVideo` 或 `decodeFrames`（`createImageBitmap`）；若直接发 `PIA1`，JPEG 模式下会送进 `createImageBitmap` 报错断连，视频模式下会被 `decodeVideo` 的 `PIV1` 魔数校验拒收断连。因此须改为：只要协商了 `videoProbe || audioRequested` 即统一设 `binaryType = 'arraybuffer'`，二进制分发前统一读取前 4 字节魔数：**`PIV1` → `decodeVideo`、`PIA1` → `decodeAudio`、`0xFF 0xD8` → 包装 `new Blob([buf], { type: 'image/jpeg' })` 送 `decodeFrames`**（兼容旧裸 Annex-B 流）。
- **与视频流严格隔离**：
  - 音频包**不进入 `videoFlow` 窗口计数**，不触发视频降画质或视频丢关键帧。
  - **采集与编码/发送有界解耦**（借鉴 RustDesk `audio_capture_queue.rs` 思路）：内部维护固定容量有界队列（上限 **10 包 ≈ 100–200 ms**），队列满时直接丢最旧包并递增丢包统计，绝不让慢消费者反压卡死采集回调。
  - 发送前检查 `ws.bufferedAmount > 128 KiB`（远低于 `DESKTOP_LIMITS.queue` 的 4 MiB，且在 `videoFlow.blocked(currentProfile.fps)` 期间同步限流）：一旦链路拥塞，**直接静默丢弃最新/过旧音频帧保实时**，绝不让音频挤占画面队列或堆积延迟。
- **默认静音感知（Silence Suppression）**：采集端检测到连续静音帧（如 500 ms 全零或系统静音标记）后停止发送音频包（空闲桌面音频带宽为 **0 kbps**）；静音恢复的首个有效包在 `flags` 置 `bit 4`（静音恢复重置标记），通知播放端平滑淡入防爆音。

### 1.2 握手协商与客户端控制

- **连接参数**：前端仅在安全上下文确认 WebCodecs `AudioDecoder` 支持 Opus（`AudioDecoder.isConfigSupported({ codec: "opus", sampleRate: 48000, numberOfChannels: 2 })`）且 `AudioContext` 可用时，连接 `/desktop-ws` 附带 `audio=1`（默认按用户偏好 `audioEnabled` 控制，首次开启后等待用户手势解锁播放，避免浏览器自动播放策略报错）。非 HTTPS 局域网无 `AudioDecoder` 时不传 `audio=1`，静默隐藏/提示“声音需要 HTTPS 或 localhost”，绝不报错。
- **`ready` 声明（向后兼容存量单测）**：**仅当客户端请求携带 `audio=1` 时**，服务端才在 `ready` 中附加 `audio: { supported: boolean, codec: "opus", sampleRate: 48000, channels: 2, reason?: string }`；未请求 `audio=1` 时完全省略 `audio` 键，确保 `tests/unit/device-desktop-relay.test.ts:341` 等存量精确匹配断言零破坏。
- **动态开关控制消息**（上行 JSON，无需重连 WebSocket）：
  - `{ type: "audio", enabled: boolean }`：在 `server/device-center/desktop.ts` 的 `ws.on("message")` 中须位于 `parseDesktopInput(value)` 与 `if (!readOnly)` **之前**处理（校验 `Object.keys(value).length === 2 && typeof value.enabled === "boolean"`），用户在工具栏点「静音 / 开启声音」时**直接启停被控端音频采集进程**（静音时不白白消耗被控端 CPU 和网络带宽！）。
  - **只读连接（`viewOnly=1`）同样允许听声音**：音频属于只读感知通道，不构成远程控制权限扩张。

### 1.3 编码格式选择：v1 聚焦 Opus 单一主路径（与 H.264 WebCodecs 边界一致）

| 编码                      | 码率（48kHz 立体声）        | 单包时长 | 延迟      | 浏览器解码                                                                                      |
| ------------------------- | --------------------------- | -------- | --------- | ----------------------------------------------------------------------------------------------- |
| **Opus（v1 唯一主路径）** | 64–96 kbps（语音/桌面极清） | 20 ms    | ~25–45 ms | WebCodecs `AudioDecoder`（Chrome / Edge / Safari 16.4+ / Firefox 130+，HTTPS / localhost 可用） |

> **取舍说明**：本期刻意砍掉非 HTTPS 局域网下的 PCM16（~1.5 Mbps）第二套编解码分支，避免引入额外采样率/声道重采样与大带宽占位；与现网 H.264 WebCodecs（`docs/device-desktop.md:186`）保持完全一致的“安全上下文启用、HTTP 诚实提示”边界。若未来确有纯 HTTP 局域网听音刚需，可再利用 `flags` 预留位扩展。

---

## 2. 三端音频采集实现方案

### 2.1 Windows：用户态 WASAPI Loopback（**关键架构避坑：绝不放进 Session 0 SYSTEM 服务**）

- **源码实证约束**：Windows SYSTEM 服务（`PiWebDesktop`）运行在 Session 0，无法直接调用活动交互用户的 WASAPI Audio Endpoint 进行 Loopback 采集（而且锁屏/UAC 桌面本身无用户媒体声音需求）。
- **实现方案**：
  - 独立模块 `server/device-center/desktop-audio-windows.ts`，在被控端 Node（当前登录用户会话）启动轻量只读音频采集进程，**完全不修改 `PiDesktopService.exe` 的高权限攻击面**。
  - **采集与编码管线（零第三方 DLL）**：Windows 标准 `ffmpeg` 的 `dshow` 不原生支持免虚拟声卡的 Loopback，因此采用 ~150 行纯 C# COM Interop（直接调用 Windows 内置 `IMMDeviceEnumerator` + `IAudioClient` `AUDCLNT_STREAMFLAGS_LOOPBACK`，首次用系统 `csc.exe` 异步编译缓存至数据目录或沿用 PowerShell `Add-Type` 用户态模式）吐出 48 kHz 立体声 s16le PCM 到 stdout，再喂给发布包内置的 `resolveFfmpeg()`（`ffmpeg.exe -nostdin -hide_banner -loglevel error -f s16le -ar 48000 -ac 2 -i pipe:0 -c:a libopus -application lowdelay -frame_duration 20 -b:a 96k -page_duration 20000 -flush_packets 1 -f ogg pipe:1`）编码后解析 Ogg 页提取纯 Opus 包。
  - **关键低延迟坑点（P0）**：FFmpeg `-f ogg` 默认会攒满 **1 秒** 音频才吐出一个 Ogg 页，**必须显式加 `-page_duration 20000 -flush_packets 1`**（每 20 ms 立即刷出一页），否则端到端音频会凭空多出 +1000 ms 延迟！
  - **WASAPI Loopback 关键避坑点**（参考 Sunshine `src/platform/windows/audio.cpp` & `silence_pacer.h` 工程经验）：
    - **系统底层自动重采样**：调用 `IAudioClient::Initialize` 时组合传入 `AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY`，直接由 Windows Audio Engine 把任意采样率/声道数设备（44.1 kHz / 96 kHz / 5.1 声道）自动转换到标准 **48 kHz 立体声**，免去在采集助手内手写重采样器。
    - **原生静音与事件空转处理**：读取 `IAudioCaptureClient::GetBuffer` 时直接检查 `AUDCLNT_BUFFERFLAGS_SILENT` 判定静音，并在设备完全无音频流事件唤醒（WASAPI Loopback 在系统无播放源时不会持续触发事件）时通过定时器步进判定进入静音抑制态，避免误判为采集假死。
    - **默认设备热切换与失效自愈**：注册 `IMMNotificationClient.OnDefaultDeviceChanged` 监听插拔耳机/切换蓝牙声卡，并在捕获 `AUDCLNT_E_DEVICE_INVALIDATED` 时自动释放并重建采集器，绝不中断远程桌面主连接。
  - **只读与生命周期**：纳入 `killPidTree` / job object，WS 关闭、用户点静音或服务退出时 1 秒内必杀。

### 2.2 macOS（≥ 14）：直接复用现有 `ScreenCaptureKit`（零虚拟声卡、零新增权限！）

- **源码实证优势**：`server/device-center/native-desktop/macos.ts` 已基于 macOS 14+ `SCStream` 实现视频采集。`SCStreamConfiguration` 原生支持：
  - `config.capturesAudio = true`
  - `config.sampleRate = 48000`
  - `config.channelCount = 2`
  - `config.excludesCurrentProcessAudio = true`（防回声）
  - `try stream.addStreamOutput(output, type: .audio, sampleHandlerQueue: audioQueue)`
- **编码方式与协议帧**：
  - 优先在 Swift 助手内用 Apple 原生 `AudioConverter`（`kAudioFormatOpus`，48 kHz 立体声，960 帧 = 20 ms 包）系统级直编 Opus 包（零外部依赖！），通过不与现网 `0x02`/`0x05`/`0x7B`/`0xFF` 冲突的独立包类型 **`0x07`**（`[0x07][flags:1][ptsMs:8 BE][opus payload]`）写入现有长度前缀 stdout 协议帧，`desktop-native.ts` 仅在 `options.audio && options.onAudio` 时分发。
  - `macos.ts` 支持动态 `audio_mode` 控制指令（开启/关闭时仅切换 `capturesAudio` 或静音丢弃，不中断视频流）。
- **权限**：复用已授予的「屏幕录制」权限，macOS 14+ 无需安装 BlackHole 等任何第三方虚拟声卡！

### 2.3 Linux（X11）：PulseAudio / PipeWire Monitor 源 + FFmpeg Opus

- **实现文件**：`server/device-center/desktop-audio-linux.ts`。
- **源探测**（走 `runProcess` 2 秒超时单源探测，禁同步子进程）：
  - 优先 `pactl get-default-sink` → 得到 `<sink>.monitor`（PulseAudio 与 PipeWire 的 `pipewire-pulse` 兼容层均原生支持！）。
  - 启动异步 `ffmpeg -nostdin -hide_banner -loglevel error -f pulse -i <default_sink>.monitor -ac 2 -ar 48000 -c:a libopus -application lowdelay -frame_duration 20 -b:a 96k -page_duration 20000 -flush_packets 1 -f ogg pipe:1`（必须带 `-page_duration 20000 -flush_packets 1` 防 Ogg 默认 1 秒缓冲），实时解析 Ogg 页提取纯 Opus packet。
  - 缺少 `pactl` / 无声卡环境（如无头服务器）时 `ready.audio.supported = false`，界面诚实隐藏或灰显音频开关并附说明，绝不影响视频与控制。

---

## 3. 浏览器端低延迟音频播放：`shared/device-center/desktop-audio-player.ts`

遵循 `shared/device-center/` 单自包含工厂函数规范，内联注入 `desktop-page.ts`：

1. **自动播放策略合规（防 Chrome/Safari 静音报错）**：
   - 浏览器禁止在无用户交互前启动 `AudioContext`。进入桌面时先创建静音待命态，若工具栏声音开关为开启但 `ctx.state === 'suspended'`，在画面首次 `pointerdown` / `keydown` 或点击工具栏「声音」按钮时立即 `await ctx.resume()`；在未解锁前在工具栏音频图标上显示轻提示「点一下恢复声音」。
2. **解码与播放管线（零 CSP 放宽，全面兼容严格沙箱）**：
   - **Opus → `AudioBufferSourceNode` 主路径**：由于 `desktop.ts:278`（`default-src 'none'; script-src 'self' 'unsafe-inline'`）与 `path-portal.ts:50`（`worker-src 'none'` 且 `script-src` 禁 `blob:`）均明确阻止 `AudioWorklet` 通过 `Blob` URL 加载，播放器直接采用 **WebCodecs `AudioDecoder`（`{ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 }`）→ `AudioData` 拷贝 Float32 PCM → `AudioBufferSourceNode` 精确时间轴前瞻调度 → `GainNode`（音量/静音控制）** 作为唯一主路径（20 ms 包频率仅 50 次/秒，Chrome 音频线程无缝衔接，零 CSP 弱化、零外部脚本、零 Blob 泄漏，桌面/手机/Capacitor/Electron 全端行为一致）。
   - **抖动缓冲控制与 5 ms De-click 抗爆音**（借鉴 Selkies `audio-buffer.ts` 与 RustDesk `audio_capture_encoder.rs` 思路）：
     - 维护目标缓冲水位 `nextPlayTime`（默认 **60 ms**，局域网可自动贴近 30–40 ms，弱网短暂拉高至 100 ms）；
     - 缓存上一包的尾帧采样（`lastFrame[channels]`）并跟踪 `PIA1.seq`：一旦发现 **`seq !== expectedSeq`**（网络丢包/拥塞跳包）、收到 `flags bit 4`（静音抑制后恢复）、或缓冲 underrun 刚重置时间轴，在写入 `AudioBuffer` 时直接拿 `lastFrame` 与新包前 **5 ms**（48 kHz 下 240 帧）做线性交叉过渡（linear crossfade），彻底消除“啪嗒”电流爆音；
     - 缓冲积压超过 **180 ms**（`nextPlayTime - ctx.currentTime > 0.18`）时直接丢弃旧音频包并重锚时间轴至 `ctx.currentTime + targetBufferSec`，配合上述 5 ms crossfade 追赶最新时间轴，绝不出现“画面已过去 2 秒声音才慢悠悠播完”的滞后感。
3. **UI 控件（遵守存量测试切片边界）**：
   - 顶部工具栏（及手机悬浮球/快捷栏）新增「声音开关 + 音量滑块（0–100%）」按钮（桌面非触屏下保持单行不撑高 `#toolbar`，避免触发 `device-desktop-relay.test.ts:300` 高度断言），音量状态存入 `desktop-preferences.ts`（`audioEnabled?: boolean`、`audioVolume?: number`）。
   - 连接信息面板新增音频状态行（`Opus 48kHz · 缓冲 42ms` / `已静音` / `当前设备无可用音频源`）；若在 `updateStatistics()` 内读取音频状态，须对新增变量做 `typeof !== 'undefined'` 保护且不破坏 `desktop-statistics.test.ts:36` 的函数切片边界。

---

## 4. 新增与改动文件清单及验证计划

| 落位 | 文件                                                                                                | 职责                                                                                                     |
| ---- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 新增 | `server/device-center/desktop-audio.ts`                                                             | 跨平台音频采集抽象、Ogg/Opus 包解析器、静音抑制与发送背压控制                                            |
| 新增 | `server/device-center/desktop-audio-windows.ts`                                                     | Windows 用户态 WASAPI Loopback + Opus 采集器                                                             |
| 新增 | `server/device-center/desktop-audio-linux.ts`                                                       | Linux PulseAudio / PipeWire monitor + FFmpeg Opus 采集器                                                 |
| 修改 | `server/device-center/native-desktop/macos.ts` & `desktop-native.ts`                                | `SCStream` 增加 `capturesAudio` + `AudioConverter` Opus 输出（`0x07` 包）与 Node 侧分发                  |
| 新增 | `shared/device-center/desktop-audio-player.ts`                                                      | 自包含浏览器端 `AudioDecoder` + `AudioBufferSourceNode` 抖动缓冲与 5 ms De-click 播放器（零 CSP 放宽）   |
| 修改 | `server/device-center/desktop.ts`、`desktop-page.ts`、`shared/device-center/desktop-preferences.ts` | `PIA1` 二进制帧发送/魔数路由（兼容 JPEG/PIV1）、`audio` 开关消息（只读放行）、工具栏音量 UI 与偏好持久化 |

### 验证清单

- **单测**：`PIA1` 封装/解包边界、前端 `PIV1`/`PIA1`/JPEG 混合二进制魔数路由（验证 JPEG+音频及 H.264+音频不触发 `createImageBitmap`/`decodeVideo` 误报）、Ogg-Opus 20 ms 分包器、10 包有界采集队列溢出丢旧包、音频拥塞自动丢包且不阻断视频流、静音启停清理、未传 `audio=1` 时 `ready` 零增量字段兼容、`desktop-audio-player.ts` 的 `new Function` 独立求值、抖动缓冲跳帧追赶与 `seq` 断序触发 **5 ms De-click 线性过渡**单测。
- **本机实测（Linux）**：合成音频流 → `desktop-audio-linux.ts` → Playwright Chromium 验证无报错解码与静音切换零泄漏。
- **跨平台实机核验（交付说明注明）**：Windows WASAPI Loopback 耳机热插拔、macOS 14+ `SCStream` 系统音频采集。
