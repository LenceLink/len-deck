# Phase 2 · Linux X11 H.264 视频编码通道

> 所属总规划：[`README.md`](./README.md) · **优先级：P1（第二阶段，轻量高收益）**
> 目标：解决现网 Linux X11 被控端硬编码 MJPEG 导致 1080p 动态画面带宽飙升至几十上百 Mbps、手机与跨网几乎不可用的痛点；全面复用现有 `createH264Splitter`、`desktop-video-flow.ts` 拥塞流控与前端 WebCodecs 硬解，把 Linux 被控端带宽降低约 **10 倍**。

### 本阶段核心参考与取舍边界

| 优先级                | 参考项目（协议）                                         | 精确参考路径                                                                                               | 本阶段借鉴要点                                                                                                          | 明确不要学 / 禁令                                                                            |
| --------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **主参考 · 硬编参数** | **`sunshine`**（GPL-3.0 · ⚠️ 仅参考思路/参数，禁拷源码） | `/projects/remote-desktop-refs/sunshine/src/video.cpp`、`src/platform/linux/vaapi.cpp`、`vaapi_compat.cpp` | `h264_nvenc` 零延迟 CBR 关键参数（`zerolatency`、`tune ull/ll`、`forced-idr`）、VA-API 渲染节点扫描与驱动不兼容降级避坑 | **严禁拷贝源码**；本阶段只做 X11 + `ffmpeg` 通道，暂不引入 KMS/PipeWire/Wayland 重型原生采集 |
| **内部基线复用**      | **LenDeck 现网**                                         | `server/device-center/desktop-video.ts`、`desktop-video-flow.ts`、`desktop.ts`                             | 100% 复用 `createH264Splitter`、`videoBitrate()`、`videoFlow` 拥塞控制与前端 WebCodecs 解码器                           | 不新建独立视频协议或第二套流控逻辑；`alma` 的 `XGetImage` 抓图不作为参考                     |

---

## 1. 现状诊断（源码实证）

- `server/device-center/desktop.ts:810-811` 目前仅对 `win32` 和 `darwin` 开启了 `useVideo / useNativeVideo`，`linux` 被排除在 H.264 通道之外。
- `server/device-center/desktop-linux.ts:311-334` 硬编码 `ffmpeg -f x11grab ... -c:v mjpeg -f image2pipe pipe:1`，即使浏览器已携带 `video=1` 且支持 WebCodecs 硬解，Linux 被控端仍然只能吐 MJPEG。
- 前端播放器（`desktop-page.ts`）与流控层（`desktop-video-flow.ts`）、Annex-B 分帧器（`desktop-video.ts:20` `createH264Splitter`）与码率预算函数（`desktop-video.ts:98` `videoBitrate(profile)`）**全部已经就绪且平台无关**，只需打通 Linux 采集/编码端即可闭环。

---

## 2. 编码器探测与三级降级链

新增轻量异步探测（启动前缓存探测结果，全程走 `runProcess` 2 秒超时单源，**严禁同步子进程**；首次启动时与 `screenSize()` 通过 **`Promise.all` 并行探测**，避免串行叠加超时拉长首帧等待或触发 `connectTimer`）。为避免连续 3 次 2s 超时叠加：先执行一次 `ffmpeg -encoders` 过滤候选名单，并仅在 `/dev/dri/renderD*` 存在且当前用户可读可写时才试编 `h264_vaapi`（同时在 1 帧试编中一并验证 `-bsf:v` 滤镜兼容性）。

> **许可证边界**：Linux 端始终调用宿主系统已安装的 `ffmpeg`（`PATH` 查找，不随 LenDeck 分发打包），不引入 GPL `libx264` 二进制分发义务。

| 优先级                     | 编码器              | 适用条件                                                                                              | 核心 FFmpeg 参数                                                                                                                                                                                                                                                                                                    |
| -------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1（硬件首推）**          | `h264_nvenc`        | 本机具备 NVIDIA 显卡且 `ffmpeg -encoders` 含 `h264_nvenc`、探测试编 1 帧成功                          | `-c:v h264_nvenc -preset p1 -tune ull -zerolatency 1 -rc cbr -forced-idr 1 -b:v <bps> -maxrate <bps> -bufsize <vbv> -g <fps> -bf 0 -pix_fmt yuv420p`（参考 Sunshine `video.cpp` 零延迟 CBR 调优；若旧版 FFmpeg 不支持 `-tune ull` 自动降级为 `-tune ll`）                                                           |
| **2（硬件次选）**          | `h264_vaapi`        | `/dev/dri/renderD128`（或多卡回退扫描 `/dev/dri/renderD*`）可访问且试编 1 帧成功                      | `-vaapi_device <renderNode> -vf 'scale=...,format=nv12,hwupload' -c:v h264_vaapi -rc_mode CBR -b:v <bps> -maxrate <bps> -bufsize <vbv> -g <fps> -bf 0`（参考 Sunshine `platform/linux/vaapi.cpp` & `vaapi_compat.cpp` 驱动兼容避坑：部分 Intel/AMD 驱动不支持 `CBR` 或高 Profile 时探测失败须自动降级至 `libx264`） |
| **3（通用软件兜底）**      | `libx264`           | 任意无独显/云主机/ARM Linux（含本机无 GPU 服务器）                                                    | `-c:v libx264 -preset ultrafast -tune zerolatency -profile:v high -level:v 4.2 -pix_fmt yuv420p -b:v <bps> -maxrate <bps> -bufsize <vbv> -g <fps> -bf 0 -x264-params 'scenecut=0:repeat-headers=1:aud=1'`                                                                                                           |
| **4（旧浏览器/缺编兜底）** | `mjpeg`（现网逻辑） | 客户端未请求 `video=1`、非安全上下文无 WebCodecs、`preview` 低频预览、或 `ffmpeg` 无任何 H.264 编码器 | 保持现网 `mjpeg` 路径 100% 不变                                                                                                                                                                                                                                                                                     |

### 关键编码参数细节（保证 WebCodecs 零兼容问题与低延迟）

1. **在 Node 端直接计算偶数目标宽高（兼容竖屏与奇数分辨率）**：`screenSize()` 在启动 `ffmpeg` 前已拿到真实 `[width, height]`，直接用与 `DesktopVideo.cs:103-104` / `macos.ts:430-432` 一致的公式计算 `scale = Math.min(1, profile.maxEdge / Math.max(width, height))`、`outW = Math.max(2, Math.floor((width * scale) / 2) * 2)`、`outH = Math.max(2, Math.floor((height * scale) / 2) * 2)`，再传固定尺寸 `-vf scale=${outW}:${outH}:in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p`（VAAPI 为 `scale=${outW}:${outH},format=nv12,hwupload`），彻底规避 FFmpeg `ow/a` 滤镜表达式在竖屏（`ih > iw`）时高边超限的 Bug。
2. **VBV 突发限制（对标 `docs/device-desktop.md:86`）**：`-bufsize` 设为目标码率的 `100–200 ms`，限制 IDR 关键帧体积，防止单帧关键帧阻塞有序 WebSocket / DataChannel 数百毫秒。
3. **无 B 帧 + 立即冲刷 + AUD 边界 + 关键帧重复 SPS/PPS**：所有编码器统一加 `-flags low_delay -fps_mode passthrough -bf 0 -flush_packets 1 -f h264 pipe:1`，并通过 `-bsf:v dump_extra=freq=keyframe,h264_metadata=aud=insert:matrix_coefficients=1:video_full_range_flag=0:colour_primaries=1:transfer_characteristics=13`（在试编阶段验证旧版发行版 FFmpeg 支持，不支持 `h264_metadata` 时降级为 `dump_extra=freq=keyframe` + `-colorspace bt709 -color_primaries bt709 -color_trc iec61966-2-1`），既让 `createH264Splitter` 借助 AUD 零额外帧延迟即时切帧，也确保 VAAPI/NVENC 在丢帧后任意 IDR 都携带完整 SPS/PPS 不黑屏。
4. **诚实汇报后端（需同步扩展现网白名单）**：现网 `server/device-center/desktop-displays.ts:6-7,61-64` 与 `server/device-center/desktop-page.ts:102` 均未收录 `x11grab` 和 `h264_vaapi`，须同步将其加入白名单，并在 `desktop-linux.ts` 接入 `onDisplays` 上报真实显示尺寸、编码器（`x11grab / h264_nvenc | h264_vaapi | libx264`）及有界回退原因 `fallback`。

---

## 3. 与 `desktop.ts` 流控、动态画质和关键帧恢复集成

1. **开启 Linux 视频分支（`server/device-center/desktop.ts:810-845`）**：
   - 放开 `const useLinuxVideo = videoRequested && !native && !ended && !failing && process.platform === "linux";`
   - 当 `useLinuxVideo` 为真时，向 `startLinuxDesktop` 传入可选参数 `{ video: true, onVideo: sendVideo, onVideoAlive, onDisplays }`（全部为可选字段，保持存量 `tests/unit/device-desktop-linux.test.ts` 的 MJPEG 调用零破坏）；预览模式（`options.preview === true`）始终维持低频 MJPEG，不受影响。
2. **接入 `createH264Splitter` 与流复位**：
   - `desktop-linux.ts` 在 H.264 模式下把 `ffmpeg` stdout 喂给 `createH264Splitter`（复用 `server/device-center/desktop-video.ts:20`），从首个 SPS 提取真实 `codec = h264Codec(frame.data)`。
   - 当 `configure(profile)` 修改分辨率、帧率或码率，或者 `setCursorMode()` 切换 `-draw_mouse` 时：重启 `ffmpeg` 进程、创建全新 `splitter` 实例，并在新流首帧附带 `reset: true`，驱动前端重建 `VideoDecoder` 无缝切换（画面保留旧帧直到新 IDR 到达，零黑屏闪烁）；旧进程退出与输出回调严格由 `active()` 门控并及时清理定时器，杜绝旧流残片污染新 `splitter`。
3. **接入 `videoFeedback(paused)` 与 `requestKeyframe()`（防拥塞重启风暴与看门狗误断连）**：
   - **拥塞暂停与保活心跳**：实现 `videoFeedback(paused)`——当 `desktop.ts:452` 因链路拥塞置 `paused = true` 时，暂停向 `onVideo` 推送新帧（标记等待下一个关键帧恢复），同时在暂停期间每 2 秒触发一次 `onVideoAlive?.()`（与 `macos.ts:503-506` 对齐），防止 `desktop.ts:466` 的 15 秒 `videoStall` 看门狗误断连。
   - **带冷却的关键帧恢复**：当 `desktop.ts` 收到前端 `video_recover` 或丢帧恢复请求时，由于 `ffmpeg` CLI 无热请求 IDR 指令，采用带冷却时间（`>= 1500ms`）的轻量重启编码器触发新 IDR + `reset: true`（平时 `-g <fps>` 已保证每 1 秒自然出一个关键帧，大多数丢帧 1 秒内自然恢复，避免在弱网下陷入重启循环）。
4. **运行态首帧降级状态机与进程防泄漏**：
   - `ffmpeg` 进程在 `close()` / 切换配置时走 `spawnChildPiped` 或沿用 `SIGTERM` + 1 秒 `SIGKILL` 并于 `close` 清除定时器；stderr 缓冲严格有界（上限 8 KiB）。
   - **严格首帧前降级边界**：硬编（`h264_nvenc` / `h264_vaapi`）启动后挂 4 秒首帧超时或未出首帧即异常退出时，**自动降级到 `libx264` 重试一次**；若 `libx264` 在**尚未发出任何视频帧（`!videoDeclared`）**前也失败，再回退至现网 MJPEG；一旦已向前端发出首帧（进入 `videoMode`），运行中途不可静默切回 MJPEG，须按正常错误上报触发重连。

---

## 4. 新增与改动文件清单及验证计划

| 落位 | 文件                                                           | 职责                                                                                                                                                                         |
| ---- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新增 | `server/device-center/desktop-linux-encoder.ts`                | 异步探测 `h264_nvenc` / `h264_vaapi` / `libx264`（带结果缓存与首帧失败自动降级）、构造 FFmpeg H.264 参数                                                                     |
| 修改 | `server/device-center/desktop-linux.ts`                        | 接入 H.264 采集分支、`createH264Splitter`、流复位 `reset: true`、`videoFeedback`/`onVideoAlive`、`onDisplays`、切画质/光标重启同步、4 秒首帧超时与硬件降级 `libx264` / MJPEG |
| 修改 | `server/device-center/desktop.ts`                              | 放开 Linux `video=1` 协商分支，复用现有 `videoFlow` 拥塞控制与统计字段                                                                                                       |
| 修改 | `server/device-center/desktop-displays.ts` & `desktop-page.ts` | 白名单补齐 `x11grab` 与 `h264_vaapi` 以诚实展示编码后端与回退原因                                                                                                            |
| 修改 | `docs/device-desktop.md`                                       | 补充 Linux X11 H.264 编码通道说明与回退链                                                                                                                                    |

### 验证清单

- **单测**：`tests/unit/desktop-linux-video.test.ts` —— 覆盖编码器探测降级顺序（NVENC → VAAPI → libx264 → MJPEG）、横/竖屏与奇数分辨率偶数取整、切画质产生 `reset: true` 与旧进程清理、`videoFeedback(paused)` 期间 `onVideoAlive` 心跳、4 秒硬编首帧超时降级、`preview` 强制走 MJPEG、以及 `desktop-displays.ts` 对 `x11grab / h264_vaapi` 的校验；同步复跑 `tests/unit/device-desktop-linux.test.ts` 确认 MJPEG 存量路径零回归。
- **端到端实测**：在 Linux 环境使用 `Xvfb`（或虚拟合成源）+ 真实 `ffmpeg` (`libx264`) + Playwright Chromium WebCodecs 解码，验证首帧渲染、动态切分辨率/帧率不断连、相同画面下码率相较 MJPEG 显著下降。
