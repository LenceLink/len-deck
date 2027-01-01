/**
 * LenDeck 服务默认 HTTP/WebSocket 监听端口的唯一代码事实源。
 *
 * 服务端、Vite 开发代理、CLI（经 `bin/lib/default-port.mjs` 镜像）、FRP 管理器与开发脚本
 * 均由此处派生默认值，避免多处硬编码漂移。
 */
export const DEFAULT_PORT = 8788;
