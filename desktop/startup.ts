export const DEFAULT_HEALTH_TIMEOUT_MS = 60_000;

export const MIN_HEALTH_TIMEOUT_MS = 1_000;

export const DEFAULT_DESKTOP_PORT = 8790;

export function resolveHealthTimeoutMs(env: Record<string, string | undefined> = process.env): number {
	const raw = env.PI_WEB_HEALTH_TIMEOUT_MS?.trim();
	if (!raw) return DEFAULT_HEALTH_TIMEOUT_MS;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_HEALTH_TIMEOUT_MS;
	return Math.max(MIN_HEALTH_TIMEOUT_MS, Math.floor(parsed));
}

export function buildDesktopLoadUrl(baseUrl: string, env: Record<string, string | undefined> = process.env): string {
	const token = env.PI_WEB_TOKEN?.trim();
	if (!token) return baseUrl;
	try {
		const u = new URL(baseUrl);
		if (!u.searchParams.has("token")) {
			u.searchParams.set("token", token);
		}
		return u.toString();
	} catch {
		return baseUrl;
	}
}

export interface WaitForHealthOptions {
	timeoutMs?: number;
	pollIntervalMs?: number;
	shouldAbort?: () => Error | null | undefined;
	fetchFn?: (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean }>;
}

export async function waitForHealth(url: string, opts: number | WaitForHealthOptions = {}): Promise<void> {
	const options: WaitForHealthOptions = typeof opts === "number" ? { timeoutMs: opts } : opts;
	const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
	const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 200);
	const fetchImpl = options.fetchFn ?? ((u: string, init?: { signal?: AbortSignal }) => fetch(u, init));
	const deadline = Date.now() + timeoutMs;
	const healthUrl = `${url.replace(/\/+$/, "")}/api/health`;

	for (;;) {
		const abortErr = options.shouldAbort?.();
		if (abortErr) throw abortErr;
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			throw new Error(`server 未在 ${timeoutMs}ms 内就绪：${url}`);
		}
		// 单次探测绑定剩余预算的 AbortSignal 与竞态定时器，避免 fetch 挂起导致 timeoutMs 失效
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const res = await Promise.race([
				fetchImpl(healthUrl, { signal: AbortSignal.timeout(remaining) }),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("health fetch timeout")), remaining);
				}),
			]);
			if (res.ok) return;
		} catch {
		} finally {
			if (timer) clearTimeout(timer);
		}
		const abortAfter = options.shouldAbort?.();
		if (abortAfter) throw abortAfter;
		const left = deadline - Date.now();
		if (left <= 0) {
			throw new Error(`server 未在 ${timeoutMs}ms 内就绪：${url}`);
		}
		await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, left)));
	}
}
