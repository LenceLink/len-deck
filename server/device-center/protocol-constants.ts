/**
 * Device Center 协议层共享常量与弱网心跳配置单源。
 * 本模块只允许依赖标准库/环境变量，禁止反向依赖 relay.ts 或 hub.ts，避免 Hub/Relay 循环引用。
 */

export const RELAY_LIMITS = {
	frame: 512 * 1024,
	chunk: 32 * 1024,
	queue: 4 * 1024 * 1024,
	body: 64 * 1024 * 1024,
	// HTTP/2 浏览器首屏并行拉取 JS/CSS/字体/API 可超 40 个并发流，放宽至 128 避免静态资源 503
	streams: 128,
	cancellations: 16,
	steerings: 16,
	devices: 128,
	sessions: 2048,
};

export const COMMANDS = [
	"device_lan",
	"device_p2p",
	"device_browser_p2p",
	"group_router_models",
	"transfer_stage",
	"transfer_preview",
	"transfer_apply",
	"transfer_init",
	"transfer_chunk",
	"transfer_status",
	"transfer_abort",
	"transfer_prepare_export",
	"transfer_read_chunk",
	"transfer_fence",
	"integration_prepare",
	"integration_verify",
	"integration_confirm",
	"integration_publication_status",
	"integration_cancel",
] as const;
export type DeviceCommand = (typeof COMMANDS)[number];

export interface RelayHeartbeatConfig {
	/** 向设备发送 WebSocket ping 的间隔（毫秒） */
	intervalMs: number;
	/** 连续多少个 tick 未收到 pong 后判定连接失效并 terminate */
	missedLimit: number;
}

export interface ConnectorHeartbeatConfig {
	/** 连接器心跳 tick 与 ping 发送间隔（毫秒） */
	intervalMs: number;
	/** 距最近一次 pong 超过该时长判定连接器心跳超时（毫秒） */
	timeoutMs: number;
}

type EnvLike = Record<string, string | undefined>;

/** 读取整型环境变量：非法值回退默认值，越界值钳制到合法区间。 */
function envInt(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

/**
 * Relay 侧弱网心跳配置。
 * 默认 15s / missedLimit=1 与旧版 alive 语义完全一致（tick 发 ping，下一个 tick 仍未收到 pong 才断开），
 * 兼容尚未升级的老节点；可通过环境变量灰度放宽弱网容忍度。
 */
export function resolveRelayHeartbeatConfig(env: EnvLike = process.env): RelayHeartbeatConfig {
	return {
		intervalMs: envInt(env.PI_RELAY_HEARTBEAT_INTERVAL_MS, 15_000, 3_000, 120_000),
		missedLimit: envInt(env.PI_RELAY_HEARTBEAT_MISSED_LIMIT, 1, 1, 10),
	};
}

/**
 * Connector 侧弱网心跳配置。
 * 默认 15s tick / 45s 超时保持旧行为；timeoutMs 始终至少为 2 * intervalMs，避免一两个 tick 抖动即误断线。
 */
export function resolveConnectorHeartbeatConfig(env: EnvLike = process.env): ConnectorHeartbeatConfig {
	const intervalMs = envInt(env.PI_CONNECTOR_HEARTBEAT_INTERVAL_MS, 15_000, 3_000, 120_000);
	const configuredTimeout = envInt(env.PI_CONNECTOR_HEARTBEAT_TIMEOUT_MS, 45_000, 10_000, 300_000);
	return {
		intervalMs,
		timeoutMs: Math.max(configuredTimeout, intervalMs * 2),
	};
}
