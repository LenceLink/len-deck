import type { DeviceAccess } from "./hub";

/** 默认 8h TTL 下，超过 7.5h 触发静默续期 */
export const CAPABILITY_RENEW_AFTER_MS = 7.5 * 60 * 60 * 1000;
/** 若服务端下发精确 expiresAt，则在到期前 30 分钟触发静默续期 */
export const CAPABILITY_RENEW_LEAD_MS = 30 * 60 * 1000;

export type CapabilityRenewOutcome =
	| { status: "skipped" }
	| { status: "renewed"; access: DeviceAccess }
	| { status: "auth_expired"; error: Error }
	| { status: "device_unavailable"; error: Error }
	| { status: "retryable_error"; error: Error };

export interface CapabilityRenewerOptions {
	renew: (deviceId: string, previousServerUrl?: string) => Promise<DeviceAccess>;
	applyEndpoint: (access: DeviceAccess) => void;
	onAuthExpired?: (error: Error) => void;
	onDeviceUnavailable?: (error: Error) => void;
	now?: () => number;
}

export interface CapabilityRenewer {
	record(deviceId: string, access: Pick<DeviceAccess, "serverUrl" | "expiresAt">): void;
	clear(): void;
	isDue(now?: number): boolean;
	/** 返回距离下次需要静默续期的毫秒数；已到期返回 0，未激活返回 null */
	nextDueInMs(now?: number): number | null;
	maybeRenew(force?: boolean): Promise<CapabilityRenewOutcome>;
}

/**
 * 移动端 Hub capability 静默续期状态机：
 * - 单飞去重（并发唤醒只发一次续期请求）
 * - 成功后通过 `applyEndpoint` 动态替换端点并触发平滑重连，不刷新整页
 * - 按状态码分级兜底：401 登出失效交由上层切登录页，404 设备解绑提示重选，503/网络抖动保留现场待下次恢复重试
 */
export function createCapabilityRenewer(options: CapabilityRenewerOptions): CapabilityRenewer {
	const now = options.now ?? (() => Date.now());
	let deviceId: string | null = null;
	let serverUrl: string | undefined;
	let createdAt = 0;
	let expiresAt: number | undefined;
	let generation = 0;
	let inFlight: { gen: number; promise: Promise<CapabilityRenewOutcome> } | null = null;

	const nextDueInMs = (at = now()): number | null => {
		if (!deviceId || createdAt <= 0) return null;
		const dueAt =
			typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0
				? expiresAt - CAPABILITY_RENEW_LEAD_MS
				: createdAt + CAPABILITY_RENEW_AFTER_MS;
		return Math.max(0, dueAt - at);
	};

	const isDue = (at = now()): boolean => {
		const remaining = nextDueInMs(at);
		return remaining !== null && remaining <= 0;
	};

	const writeState = (nextDeviceId: string, access: Pick<DeviceAccess, "serverUrl" | "expiresAt">): void => {
		deviceId = nextDeviceId;
		serverUrl = access.serverUrl;
		createdAt = now();
		expiresAt =
			typeof access.expiresAt === "number" && Number.isFinite(access.expiresAt) ? access.expiresAt : undefined;
	};

	const record = (nextDeviceId: string, access: Pick<DeviceAccess, "serverUrl" | "expiresAt">): void => {
		generation += 1;
		inFlight = null;
		writeState(nextDeviceId, access);
	};

	const clear = (): void => {
		generation += 1;
		inFlight = null;
		deviceId = null;
		serverUrl = undefined;
		createdAt = 0;
		expiresAt = undefined;
	};

	const maybeRenew = (force = false): Promise<CapabilityRenewOutcome> => {
		if (!deviceId || (!force && !isDue())) return Promise.resolve({ status: "skipped" });
		const reqGen = generation;
		if (inFlight && inFlight.gen === reqGen) return inFlight.promise;
		const targetDeviceId = deviceId;
		const prevUrl = serverUrl;
		const promise = options
			.renew(targetDeviceId, prevUrl)
			.then((access): CapabilityRenewOutcome => {
				// 期间若已切设备、clear 或重新 record，放弃覆盖
				if (generation !== reqGen || deviceId !== targetDeviceId) return { status: "skipped" };
				options.applyEndpoint(access);
				writeState(targetDeviceId, access);
				return { status: "renewed", access };
			})
			.catch((cause): CapabilityRenewOutcome => {
				if (generation !== reqGen) return { status: "skipped" };
				const error = cause instanceof Error ? cause : new Error(String(cause));
				const status = (cause as { status?: number })?.status;
				if (status === 401) {
					options.onAuthExpired?.(error);
					return { status: "auth_expired", error };
				}
				if (status === 404) {
					options.onDeviceUnavailable?.(error);
					return { status: "device_unavailable", error };
				}
				return { status: "retryable_error", error };
			})
			.finally(() => {
				if (inFlight?.gen === reqGen) inFlight = null;
			});
		inFlight = { gen: reqGen, promise };
		return promise;
	};

	return { record, clear, isDue, nextDueInMs, maybeRenew };
}
