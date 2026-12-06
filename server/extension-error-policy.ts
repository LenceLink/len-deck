import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * 清理超过 maxAgeMs 未修改的子代理 / 临时会话目录（单写者语义，只在启动期调用一次）。
 */
export function cleanupOrphanedSessionDirs(agentDir: string, maxAgeMs = 24 * 3600_000): void {
	const cutoff = Date.now() - maxAgeMs;
	for (const sub of ["subagent-sessions", "ephemeral-sessions"]) {
		const root = join(agentDir, sub);
		if (!existsSync(root)) continue;
		try {
			const entries = readdirSync(root, { withFileTypes: true });
			for (const e of entries) {
				if (!e.isDirectory()) continue;
				const p = join(root, e.name);
				try {
					const st = statSync(p);
					if (st.mtimeMs < cutoff) {
						rmSync(p, { recursive: true, force: true });
					}
				} catch {}
			}
		} catch {}
	}
}

/** 判定扩展钩子报错是否为「回合已被中止」的边界错误（issue #411 / upstream pi#10149）。 */
export function isAbortedTurnBoundaryError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const e = err as { extensionPath?: unknown; event?: unknown; error?: unknown };
	if (e.extensionPath === "<boundary>" && e.event === "turn_end") return true;
	if (typeof e.error === "string" && e.error.includes("turn_end could not resolve the persisted assistant entry ID")) {
		return true;
	}
	return false;
}

/**
 * 扩展报错去重策略（#958）。
 *
 * 同一个「扩展 · 钩子 · 报错」在**一个会话内**只在首次带堆栈打一条，之后每跨一个数量级补一条不带堆栈的计数行。
 * 原先是先 `console.error` 再判重：长会话里被复读的同一个错误按「每轮每扩展一条」线性膨胀
 * （实测单会话 3,659 条、9.7 MB 日志、单核 53% 的时间耗在拼堆栈 + 写日志上），而判重只挡了界面通知。
 */
export function extensionErrorLogPlan(count: number): { log: boolean; withStack: boolean } {
	if (count <= 0) return { log: false, withStack: false };
	if (count === 1) return { log: true, withStack: true };
	// 10 / 100 / 1000 …：复读再久，日志行数也是 O(log n)。
	const zeros = count < 10 ? 0 : (String(count).match(/^1(0+)$/)?.[1].length ?? 0);
	return { log: zeros > 0, withStack: false };
}

/** 单个会话内允许记住的「不同报错」上限；超过就重置计数（防止报错文案带变量时把内存吃满）。 */
export const EXTENSION_ERROR_KEY_CAP = 128;

/** 记一次扩展报错并返回它在本会话内的序号；键数超上限时重置（仅防无界增长，不静默丢报错）。 */
export function countExtensionError(counts: Map<string, number>, key: string, cap = EXTENSION_ERROR_KEY_CAP): number {
	if (!counts.has(key) && counts.size >= cap) counts.clear();
	const count = (counts.get(key) ?? 0) + 1;
	counts.set(key, count);
	return count;
}
