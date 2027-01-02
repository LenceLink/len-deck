# LenDeck 远程桌面全平台商业级体验升级规划

> 目标：在**纯浏览器即可使用**（PC 浏览器 + 手机浏览器统一实现，预留未来手机 App 原生桥）的前提下，补齐 LenDeck 远程桌面在**操控交互、输入协议、低延迟远程音频与 Linux H.264 视频通道**上的核心短板，使整体体验达到接近商业级远程桌面产品（Parsec / RustDesk / 向日葵 / Alma / Selkies）的水准。

---

## 1. 文档拆分与目录索引

本规划按职责与可独立交付的阶段拆分为 **1 份总览 + 4 份独立实施专题**，每份专题均可单独评审、分批实施与验收，互不阻塞：

| 文档                                                                   | 阶段        | 范围概要                                                                                                                                                                                                                                                                                               | 建议优先级         |
| ---------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| [`README.md`](./README.md)（本文件）                                   | 总览        | 现状诊断、全景架构、分阶段路线图、参考开源源码索引与客观边界                                                                                                                                                                                                                                           | —                  |
| [`01-control-and-input-upgrade.md`](./01-control-and-input-upgrade.md) | **Phase 1** | 手机浏览器触控（对标 Alma/Guacamole/noVNC）+ PC 浏览器商业级增强（对标 Selkies）+ App / 桌面壳能力桥 + `path-portal` 沙箱对齐 + 鼠标侧键 3/4 & 横向滚轮 `deltaX`（含 Windows 服务 `extended-input-v1`）+ **P0 后端快修**（Linux `xdotool` 高频移动合并/常驻管道 + macOS H.264 High/Main Profile 升级） | **P0（立即实施）** |
| [`02-linux-h264-video.md`](./02-linux-h264-video.md)                   | **Phase 2** | Linux X11 接入 H.264 视频通道（`h264_nvenc` / `h264_vaapi` / `libx264 ultrafast zerolatency` 探测降级），复用 `createH264Splitter`、`desktop-video-flow.ts` 与前端 WebCodecs 硬解，带宽降至 MJPEG 的 ~1/10（轻量高收益，~200–300 行）                                                                  | **P1（第二阶段）** |
| [`03-remote-audio.md`](./03-remote-audio.md)                           | **Phase 3** | 三端远程系统音频采集（Windows WASAPI Loopback / macOS ScreenCaptureKit / Linux PulseAudio·PipeWire）、Opus 编码、复用 WS 的 `PIA1` 二进制音频帧与浏览器低延迟播放（与前两阶段解耦，按需选做）                                                                                                          | **P2（按需后置）** |
| [`04-weak-network-udp-video.md`](./04-weak-network-udp-video.md)       | **Phase 4** | 弱网专项：旁路 WebRTC 无序不可靠 DataChannel（`ordered: false, maxRetransmits: 0`）传输 `PIV1` 视频帧 + 轻量分片/FEC/NACK，在保留 WebCodecs 满血文字清晰度的前提下消除 >3% 丢包队头阻塞                                                                                                                | **P3（远期专项）** |

---

## 2. 现有底座评估：哪些已达商业级，哪些是核心短板

### 已具备商业级底座（无需推倒重来）

- **Windows**：SYSTEM 级锁屏/UAC 服务（`PiWebDesktop`）+ GPU 纹理直编（DXGI → NVENC/AMF/QSV）4K/240FPS + BT.709 色彩管理 + 独立鼠标指针形状/热点通道。
- **macOS**：macOS 14+ `ScreenCaptureKit`（持续 `SCStream`）+ `VideoToolbox` H.264 硬编 + 多显示器切换。
- **网络穿透**：`docs/device-center.md:316-334` 已内置**纯浏览器 WebRTC DataChannel 局域网/P2P 直连 + TURN 中继 + Hub 兜底**（首屏不等协商，后台静默升级直连）。
- **流控与文件/剪贴板**：基于额外排队延迟的自适应流控（`desktop-video-flow.ts`）、低频预览复用（`desktop-preview.ts`）、双栏文件传输、localhost 双向 16 GiB 流式文件剪贴板。

### 实测发现的 4 大体验短板（本次 3 个 Phase 逐一闭环）

1. **操控与输入层薄弱（Phase 1）**：手机端缺少触控板、双指缩放/惯性滚轮、锚点拖拽与悬浮快捷栏；PC 端缺少全屏锁键、自动隐藏工具栏、Pointer Lock、直接中文上屏且存在同鼠标多键并发 Bug；协议缺少鼠标侧键（3/4）与横向滚轮（`deltaX`）。
2. **Linux 输入风暴 & macOS 编码 Profile 偏低（Phase 1 顺带修复）**：`desktop-linux.ts:201-249` 每帧 `pointer move` 都 fork `xdotool --sync` 且不合并连续移动，高刷鼠标/触控板易打满 `MAX_QUEUE=128` 断连；`native-desktop/macos.ts:70` 仍用 `H264_Baseline` 缺少 CABAC 导致文字锐度偏弱。
3. **Linux X11 仅 MJPEG（Phase 2）**：`desktop-linux.ts:311-334` 硬编码 MJPEG，1080p 动态画面带宽高达几十上百 Mbps，手机与跨网几乎不可用。
4. **无远程音频（Phase 3 · 按需后置）**：全 `server/device-center/` 零音频实现，看视频/开会/听提示音全部静音；与视频/操控完全解耦，留作独立可选阶段。

---

## 3. 升级后全景架构

```text
                      ┌───────────────────────────────────────────────┐
                      │   浏览器端统一播放器 (desktop-page.ts)          │
                      │  · 鼠标/笔零延迟直通 + 多键并发 + PointerLock    │
                      │  · 触控板/直点双模式 + 视口变换 + 悬浮快捷键盘   │
                      │  · 统一 IME 中文上屏 + 预留 App 原生能力桥       │
                      │  · WebCodecs 视频硬解(PIV1) + 音频播放(PIA1)     │
                      └───────────────────────┬───────────────────────┘
                                              │
                         WebSocket /desktop-ws（经 LAN / WebRTC P2P / TURN / Hub）
                         ├─ 下行二进制：PIV1 (H.264) │ PIA1 (Opus) │ JPEG
                         ├─ 下行控制：ready / video / audio / cursor / displays / stats
                         └─ 上行控制：pointer(0..4) / wheel(dy,dx) / key / text / audio
                                              │
                      ┌───────────────────────┴───────────────────────┐
                      │        Node 服务端 (server/device-center/)     │
                      │  desktop.ts · desktop-video-flow.ts · 能力协商  │
                      └───────┬───────────────┬───────────────┬───────┘
                              │               │               │
                 ┌────────────┴──┐   ┌────────┴────┐   ┌──────┴─────────┐
                 │   Windows     │   │    macOS    │   │   Linux X11    │
                 │ · SYSTEM 服务 │   │ · SCStream  │   │ · ffmpeg H.264 │
                 │   (视频/输入) │   │   (High264  │   │   NVENC/VAAPI/ │
                 │ · 用户态音频  │   │   + 原生音频)│   │   libx264/MJPEG│
                 │   WASAPI      │   │ · CGEvent   │   │ · xdotool 管道 │
                 └───────────────┘   └─────────────┘   │ · Pulse/PipeW  │
                                                       └────────────────┘
```

---

## 4. 参考开源项目优先级、取舍边界与源码索引（`/projects/remote-desktop-refs/`）

6 个对照开源项目均已浅克隆至 `/projects/remote-desktop-refs/`。按不可替代度与许可证风险排序，**实施时核心盯住前 3 组主力，后 2 个只借微算法**，绝不盲目照搬底层：

> **许可证合规红线**：`rustdesk`（**AGPL-3.0**）与 `sunshine`（**GPL-3.0**）均为强传染性开源协议，**仅参考其架构设计、系统 API 标志位、编码参数与避坑经验，严禁直接复制或改写其源码进入 LenDeck**；`selkies` / `noVNC` 为 **MPL-2.0**（文件级弱传染），同样仅参考交互思路与 Web API 用法并独立实现，不拷贝原文件。

| 优先级与定位                | 项目与协议                              | 源码路径                                                                                                       | 最值得借鉴的精华                                                                                                                                                                                                                                                                                                                                                                                                         | 明确不要学的部分                                                                                                                                        |
| --------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **第 1 · 手机交互主力**     | **`alma`**（MIT）                       | `/projects/remote-desktop-refs/alma/android-native/app/src/main/java/me/yetone/alma/artifacts/`                | `ScreenMouse.kt`（竖屏下置触控板、smoothstep 滤波加速、跟光标、惯性滑行+触停、1× 吸附、首次引导、阴影光标）、`AnchorDrag.kt`（锚点接力拖）、`ScreenScrollStrip.kt`（边缘滚轮条）、`ScreenTapMark.kt`（涟漪）、`ScreenQuickRow.kt` & `ScreenKeys.kt`（贴键盘玻璃快捷栏、一键粘贴、F1–F12、顶底翻转）、`ScreenWindowOrb.kt`（悬浮球）                                                                                      | **不要学它的底层采集与桌面观看端**：其 Windows 仍走 GDI `StretchBlt` + JPEG 软编（无锁屏/无 GPU 硬编）、Linux 走 `XGetImage`，明显弱于 LenDeck 现网底座 |
| **第 2 · PC 浏览器主力**    | **`selkies`**（MPL-2.0）                | `/projects/remote-desktop-refs/selkies/web/selkies-web-core/lib/`                                              | `input.ts`（无参 `keyboard.lock()`、`requestPointerLock({ unadjustedMovement: true })`、IME 组合态、分数滚轮累积、捏合防误缩放）、`audio-buffer.ts`（浏览器端低延迟抖动缓冲目标控制）                                                                                                                                                                                                                                    | 服务端绑定 Linux 容器场景，不搬其后端架构                                                                                                               |
| **第 3 · 音视频后端双标杆** | **`sunshine`**（GPL-3.0 · 仅参考思路）  | `/projects/remote-desktop-refs/sunshine/src/`                                                                  | `platform/windows/audio.cpp` & `silence_pacer.h`（WASAPI Loopback + `AUTOCONVERTPCM` 系统自动 48 kHz 重采样、`IMMNotificationClient` 热切、`AUDCLNT_E_DEVICE_INVALIDATED` 重连、`BUFFERFLAGS_SILENT` 静音判定）、`video.cpp`（`h264_nvenc` 零延迟 CBR 参数）、`platform/linux/vaapi.cpp` & `vaapi_compat.cpp`（VA-API 探测与兼容避坑）、`platform/macos/vt_encoder.mm` & `sc_capture.mm`（VideoToolbox / SCStream 对照） | 强传染协议禁抄代码；不搬其游戏串流协议与重型壳                                                                                                          |
| **第 3 · 音视频后端双标杆** | **`rustdesk`**（AGPL-3.0 · 仅参考思路） | `/projects/remote-desktop-refs/rustdesk/src/server/`                                                           | `audio_service.rs`（三端 WASAPI/ScreenCaptureKit/PulseAudio + Opus LowDelay 选型与采样布局校验）、`audio_service/audio_capture_queue.rs`（10 包 / 100 ms 有界复用池隔离采集与编码）、`audio_service/audio_capture_encoder.rs`（`sequence` 断序检测 + **5 ms De-click 抗丢包爆音**）、`video_qos.rs`（同信道延迟基线流控对照）                                                                                            | 强传染协议禁抄代码；不引入悬浮虚拟鼠标（避免手机 UI 臃肿）与重型客户端壳                                                                                |
| **辅助 · 微算法补充**       | **`guacamole-client`**（Apache-2.0）    | `/projects/remote-desktop-refs/guacamole-client/guacamole-common-js/src/main/webapp/modules/Mouse.js:852-1150` | `Guacamole.Mouse.Touchpad`（1/2/3 指左/右/中键、`250ms` 双击按住拖拽）与 `Touchscreen` 状态机                                                                                                                                                                                                                                                                                                                            | 整套老式 `guacd` 代理协议栈直接忽略                                                                                                                     |
| **辅助 · 微算法补充**       | **`noVNC`**（MPL-2.0）                  | `/projects/remote-desktop-refs/noVNC/core/input/gesturehandler.js`、`core/rfb.js`                              | 50 ms 多指手势窗口（矢量夹角防捏合/滚轮误判）、视口缩放平移灵敏度                                                                                                                                                                                                                                                                                                                                                        | 整套传统 RFB/VNC 协议栈直接忽略                                                                                                                         |

> **总取舍原则**：**保留 LenDeck 现有的强底层底座**（Windows SYSTEM 锁屏服务 + DXGI/WGC GPU 纹理直编 + macOS `SCStream` + WebRTC P2P/Hub 穿透），向上嫁接 **Alma（手机交互）+ Selkies（PC 浏览器操控）+ Sunshine/RustDesk（Linux H.264 与音频避坑参数）**。

---

## 5. 商业级达成度与客观边界（纯浏览器范围外项）

完成 Phase 1–3 后，LenDeck 在**纯浏览器（手机 + PC）**下即可实现：**4K/高刷三端 H.264 硬解视频 + 低延迟远程系统音频 + 商业级手机触控板/手势/悬浮快捷栏 + 商业级 PC 全屏锁键/多键/侧键/横滚/直接中文上屏 + P2P 直连/中继 + 文件与剪贴板**。

以下能力属于**浏览器硬限制**或**重型驱动/协议底座改造**，本规划暂不纳入（留作远期按需演进）：

1. **自适应手机竖屏虚拟副屏**（如 Alma `ScreenPhoneFit.kt`）：需维护 Windows IddCx / macOS VirtualDisplay 虚拟显卡驱动。
2. **弱网无队头阻塞传输（见 [`04-weak-network-udp-video.md`](./04-weak-network-udp-video.md)）**：不采用会牺牲桌面文字清晰度的浏览器 WebRTC MediaTrack；远期如遇高频高丢包弱网刚需，按 Phase 4 旁路不可靠 DataChannel + 轻量分片/FEC/NACK 演进。
3. **Linux Wayland 采集与注入**：需对接 xdg-desktop-portal + PipeWire + libei，非刚需可后置。
4. **纯浏览器直连 Hub 剪贴板高级增强（图片/双向一键）**：可在 Phase 1–3 完成后作为轻量 P2 独立增强。
5. **浏览器安全规范与沙箱硬限制**：非 HTTPS 环境下的 WebCodecs（含视频与音频硬解）、Clipboard API 与 Fullscreen Keyboard Lock；iOS Safari 网页不支持 Fullscreen API（需“添加到主屏幕”或后续 Capacitor App 壳接管）；嵌套 iframe 禁止 `keyboard.lock()`（需独立标签页）；远程设备页运行于 opaque sandbox iframe（`origin === 'null'`），`clipboard.readText()`、`wakeLock` 等权限敏感能力必须通过 `DesktopHostCapabilities` `postMessage` 桥委托可信外层（Web 父页 / Capacitor App / Electron 壳）代为执行，且 `path-portal.ts` 需同步补齐 `allow-pointer-lock`。
