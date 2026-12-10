/**
 * 设备中心 HTTP 客户端单源：统一 `/api/device-center/*` 的 URL 前缀、超时组合与失败映射。
 *
 * 此前 6 个设备中心组件各自维护一份 `request<T>`：同样的 URL 前缀与 `AbortSignal.any`
 * 写了 6 遍，超时口径（15s / 30s / 无超时）与错误类型散落各处。底层请求仍复用
 * `api-client.ts`，本模块只负责设备中心域内的默认参数合并。
 */
import { type ApiFailure, type ApiRequestInit, requestJson } from "./api-client";

export interface DeviceCenterRequestOptions {
	/** 调用方取消信号；与超时信号组合，任一触发即中断。 */
	signal?: AbortSignal;
	/** JSON 请求体；传了即 POST。 */
	body?: object;
	/** 超时毫秒，默认 15s；传 0 表示不叠加超时（仅受 signal 控制）。 */
	timeoutMs?: number;
	/** 领域错误映射；不传则抛 api-client 的 ApiError。 */
	errorFor?: (failure: ApiFailure) => Error;
}

/** 组合调用方信号与超时信号：两者任一触发都应中断请求。 */
function composeAbortSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal | undefined {
	if (timeoutMs <= 0) return signal;
	if (!signal) return AbortSignal.timeout(timeoutMs);
	return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

/** 请求设备中心接口：`path` 为 `/api/device-center/` 之后的相对路径。 */
export function requestDeviceCenter<T>(path: string, options: DeviceCenterRequestOptions = {}): Promise<T> {
	const { signal, body, timeoutMs = 15_000, errorFor } = options;
	const init: ApiRequestInit = { body };
	const composed = composeAbortSignal(signal, timeoutMs);
	if (composed) init.signal = composed;
	if (errorFor) init.errorFor = errorFor;
	return requestJson<T>(`/api/device-center/${path}`, init);
}

/**
 * 创建带固定默认值的设备中心请求器：各组件只声明自己的超时/错误映射差异，
 * 调用点仍可按次覆盖（如个别接口需要更长超时）。
 */
export function createDeviceCenterRequester(defaults: DeviceCenterRequestOptions = {}) {
	return <T>(path: string, options: DeviceCenterRequestOptions = {}): Promise<T> =>
		requestDeviceCenter<T>(path, { ...defaults, ...options });
}
