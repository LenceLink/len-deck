import type { DispatchSession } from "./engine-service.js";
import type { EngineId } from "./protocol.js";
import type { UnifiedSessionIndex } from "./unified-sessions.js";

export interface LifecycleDeleteOptions {
	path: string;
	cwd?: string;
	engine?: EngineId;
	force?: boolean;
	cs: DispatchSession;
	sessionIndex?: UnifiedSessionIndex;
}

/**
 * 统一协调跨引擎会话删除生命周期：
 * - 非强制删除：直接走索引移除与目标引擎 `deleteSession`（若引擎仍在运行中由其给出保护提示）；
 * - 强制删除（`force: true`）：先对运行中对话执行 `dismissConversation(id, true, true)`（自动中止并移出），
 *   再落盘删除并清理统一索引，实现「停止并删除」一步到位。
 */
export async function deleteSessionWithLifecycle(opts: LifecycleDeleteOptions): Promise<void> {
	const { path, cwd, engine, force, cs, sessionIndex } = opts;
	const running = sessionIndex?.findRunningConversation(path, engine);
	if (force && running?.conv.isStreaming) {
		try {
			await cs.dismissConversation(running.conv.id, true, true);
		} catch {}
	}
	sessionIndex?.removeSession(path, engine);
	await (cwd !== undefined ? cs.deleteSession(path, cwd) : cs.deleteSession(path));
}
