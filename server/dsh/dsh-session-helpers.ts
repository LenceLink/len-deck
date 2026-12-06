import { join } from "node:path";

/** DSH 会话持久化目录名（数据目录下）。 */
export function dshSessionRoot(dataDir: string): string {
	return join(dataDir, "dsh-sessions");
}

/**
 * 恢复尚未在当前 DSH SDK runtime 中打开的持久化会话。
 * 若 SDK 返回「already open or opening」，说明该 sessionId 已在当前 runtime 内就绪或正在打开，
 * 后续 session/prompt 内部会自动复用或等待同一创建任务，因此可安全幂等放行。
 */
export async function resumeDshSdkSession(
	runtime: { _request(method: string, params: unknown): Promise<unknown> },
	sessionId: string,
): Promise<void> {
	try {
		await runtime._request("session/resume", { sessionId });
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (/SDK session is already open or opening/i.test(msg)) return;
		throw err;
	}
}

export const DSH_CONTEXT_WINDOW = 1_000_000;
const DSH_PRICE_INPUT = 0.14;
const DSH_PRICE_CACHE_READ = 0.0028;
const DSH_PRICE_OUTPUT = 0.28;

/** 按 DSH 定价（美元 / 百万 token）估算单回合费用。 */
export function estimateCost(t: { input: number; output: number; cacheRead: number; cacheWrite: number }): number {
	if (t.input + t.output === 0) return 0;
	return (
		((t.input + (t.cacheWrite ?? 0)) * DSH_PRICE_INPUT +
			(t.cacheRead ?? 0) * DSH_PRICE_CACHE_READ +
			t.output * DSH_PRICE_OUTPUT) /
		1e6
	);
}

/** 把任意工具返回值规整成给模型看的纯文本（content 数组只取 text 块）。 */
export function normalizeToolResult(result: unknown): string {
	if (typeof result === "string") return result;
	if (result === null || result === undefined) return "";
	if (typeof result === "object") {
		const content = (result as { content?: unknown }).content;
		if (Array.isArray(content)) {
			const texts = content
				.filter(
					(b): b is { type: string; text?: unknown } =>
						!!b && typeof b === "object" && (b as { type?: unknown }).type === "text",
				)
				.map((b) => String(b.text ?? ""));
			if (texts.length) return texts.join("\n");
		}
		try {
			return JSON.stringify(result);
		} catch {
			return String(result);
		}
	}
	return String(result);
}
