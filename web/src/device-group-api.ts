/**
 * 设备群组 HTTP API 单源（叶子模块）。
 *
 * 只依赖 `device-center-client.ts` 与浏览器内建能力，严禁反向引用任何 React 组件：
 * 组件层（`components/DeviceGroupSection.tsx` 等）与根级业务模块（`bot-import.ts` 等）
 * 都从这里取请求器、错误类型与刷新器，避免再次形成组件间运行时循环依赖。
 */
import { requestDeviceCenter } from "./device-center-client";

/** 左栏群组投影：本地与共享房间合并后的最小字段。 */
export type SidebarDeviceGroup = { id: string; name: string; botIds: string[]; scope?: "local" | "shared" };

/** 群组数据变化事件：任何写操作成功后广播，侧栏与管理页监听后刷新。 */
export const DEVICE_GROUPS_CHANGED = "pi-web-ui:device-groups-changed";

export class DeviceGroupRequestError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		/**
		 * 本地接口（目前只有 `bot-drafts`）明确允许展示的原因文本；Hub 上游的 `error` 永远不会落到这里。
		 * 见 `server/device-center/local.ts` 的 `draftDetail`。
		 */
		readonly detail = "",
	) {
		super(`Device group request failed (${status})`);
	}
}

/** 只有本地草案接口会写 `detail`：路径写死，避免把 Hub 上游文本读上来。 */
const DETAIL_PATHS = ["bot-drafts"];

/** 普通设备中心请求的默认超时。 */
const DEVICE_REQUEST_TIMEOUT_MS = 15_000;
/**
 * 起草/确认草案要等一次真实模型调用（服务端上限 90s），15s 会先把客户端超时掉：
 * 界面报"失败"，服务端其实还在跑。这里给足余量，且只对 `bot-drafts` 生效。
 */
export const BOT_DRAFT_REQUEST_TIMEOUT_MS = 120_000;

function mayCarryDetail(path: string): boolean {
	return DETAIL_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export async function deviceGroupRequest<T>(path: string, signal: AbortSignal, body?: object): Promise<T> {
	return requestDeviceCenter<T>(path, {
		signal,
		body,
		timeoutMs: mayCarryDetail(path) ? BOT_DRAFT_REQUEST_TIMEOUT_MS : DEVICE_REQUEST_TIMEOUT_MS,
		// 只有本地接口允许把 detail 展示给用户；Hub 上游的 error 永远不落到这里。
		errorFor: (failure) =>
			new DeviceGroupRequestError(failure.status, failure.code, mayCarryDetail(path) ? failure.detail.trim() : ""),
	});
}

/** 判断错误是否为远程访问隧道主动拦截（403 + tunnel_path_forbidden / tunnel_readonly）。 */
export function isTunnelRestrictedError(error: unknown): boolean {
	return (
		error instanceof DeviceGroupRequestError &&
		error.status === 403 &&
		(error.code === "tunnel_path_forbidden" || error.code === "tunnel_readonly")
	);
}

export function deviceGroupErrorKind(error: unknown): "bind" | "running" | "tunnel" | "forbidden" | "failed" {
	if (!(error instanceof DeviceGroupRequestError)) return "failed";
	if (["NOT_PAIRED", "REPAIR_REQUIRED", "DEVICE_CHANGED"].includes(error.code)) return "bind";
	if (["ROOM_BUSY", "ROOM_RUNNING", "TASKS_RUNNING", "ACTIVE_TASKS"].includes(error.code)) return "running";
	if (isTunnelRestrictedError(error)) return "tunnel";
	if (error.status === 403) return "forbidden";
	return "failed";
}

export interface DeviceGroupRefreshOptions {
	/** 瞬态失败后静默快速重试次数；默认 0（不重试），仅对 `isTransient` 命中的错误生效。 */
	transientRetries?: number;
	/** 瞬态失败静默重试延迟毫秒数，默认 1500ms。 */
	retryDelayMs?: number;
	/** 判定错误是否属于可静默重试的瞬态失败（默认仅 `deviceGroupErrorKind(err) === "failed"`）。 */
	isTransient?: (error: unknown) => boolean;
}

export function createDeviceGroupRefresh(
	load: (signal: AbortSignal) => Promise<SidebarDeviceGroup[]>,
	onResult: (rooms: SidebarDeviceGroup[]) => void,
	onError: (error: unknown) => void,
	options?: DeviceGroupRefreshOptions,
) {
	const transientRetries = Math.max(0, Math.floor(options?.transientRetries ?? 0));
	const retryDelayMs = Math.max(0, options?.retryDelayMs ?? 1_500);
	const isTransient = options?.isTransient ?? ((error: unknown) => deviceGroupErrorKind(error) === "failed");
	let controller: AbortController | undefined;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let generation = 0;
	let queued = false;
	let stopped = false;
	let consecutiveTransientFailures = 0;
	const clearRetry = () => {
		if (retryTimer !== undefined) {
			clearTimeout(retryTimer);
			retryTimer = undefined;
		}
	};
	const refresh = () => {
		if (stopped) return;
		clearRetry();
		const current = ++generation;
		if (controller) {
			queued = true;
			return;
		}
		const request = new AbortController();
		controller = request;
		void load(request.signal)
			.then(
				(rooms) => {
					if (!stopped && current === generation) {
						consecutiveTransientFailures = 0;
						onResult(rooms);
					}
				},
				(error) => {
					if (stopped || current !== generation || request.signal.aborted) return;
					if (transientRetries > 0 && isTransient(error) && consecutiveTransientFailures < transientRetries) {
						consecutiveTransientFailures++;
						clearRetry();
						retryTimer = setTimeout(() => {
							retryTimer = undefined;
							refresh();
						}, retryDelayMs);
						return;
					}
					onError(error);
				},
			)
			.finally(() => {
				controller = undefined;
				if (queued && !stopped) {
					queued = false;
					refresh();
				}
			});
	};
	return {
		refresh,
		pause: () => {
			generation++;
			queued = false;
			clearRetry();
			controller?.abort();
		},
		stop: () => {
			stopped = true;
			generation++;
			queued = false;
			clearRetry();
			controller?.abort();
		},
	};
}
