import { existsSync } from "node:fs";
import type { ClientStateStore } from "../client-state.js";
import { RESTART_RESUME_PROMPT, runEngineInterruptedResume } from "../domains/restart-resume.js";
import { createLogger } from "../logger.js";

const log = createLogger("dsh-restart-resume");

export interface DshRestartResumeClient {
	cwd: string;
	setCwd(path: string): Promise<void>;
	switchSession(path: string, wantSessionId?: string): Promise<void>;
	prompt(text: string): Promise<void>;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	streamingSummariesForRestart(): Array<{ title: string; cwd: string; sessionId: string; sessionFile?: string }>;
}

/** 记录 DSH 引擎下所有客户端仍在运行的会话 */
export function recordDshInterruptedRuns(
	clients: Iterable<[string, DshRestartResumeClient]>,
	stateStore: ClientStateStore,
): void {
	const now = Date.now();
	for (const [clientId, cs] of clients) {
		try {
			const running = cs.streamingSummariesForRestart();
			if (running.length === 0) continue;
			stateStore.saveInterrupted(
				clientId,
				running.map((r) => ({
					title: r.title,
					cwd: r.cwd,
					at: now,
					engineId: "dsh",
					sessionId: r.sessionId,
					sessionFile: r.sessionFile,
				})),
				"dsh",
			);
		} catch (err) {
			log.warn("dsh.record_interrupted_failed", {
				clientId,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}

/** 恢复并继续 DSH 引擎下某客户端被重启中断的会话 */
export async function resumeDshInterruptedRuns(options: {
	clientId: string;
	client: DshRestartResumeClient;
	stateStore: ClientStateStore;
	isQuiesced: () => boolean;
}): Promise<void> {
	const { clientId, client, stateStore, isQuiesced } = options;
	await runEngineInterruptedResume({
		clientId,
		engineId: "dsh",
		stateStore,
		isQuiesced,
		emitNotice: (msg) => client.emitNotice(msg.level, msg.text, msg.textEn),
		restoreAndContinue: async (entry) => {
			if (entry.cwd && entry.cwd !== client.cwd && existsSync(entry.cwd)) {
				await client.setCwd(entry.cwd);
			}
			await client.switchSession(entry.sessionFile ?? "", entry.sessionId);
			void client.prompt(RESTART_RESUME_PROMPT).catch((err) => {
				const msg = err instanceof Error ? err.message : String(err);
				log.warn("dsh.resume_prompt_failed", { clientId, title: entry.title, error: msg });
				console.warn(`[resume:dsh] 自动续跑发送失败「${entry.title}」:`, msg);
				client.emitNotice(
					"warning",
					`重启后自动续跑「${entry.title}」失败（${msg}），请手动发送消息继续。`,
					`Failed to automatically continue "${entry.title}" after restart (${msg}). Send a message to continue manually.`,
				);
			});
		},
	});
}

/** 在后台预创建 DSH 客户端会话并恢复中断任务（保持 dsh-agent-service.ts 行数在基线内） */
export async function resumeDshInBackground(opts: {
	clientId: string;
	quiesced: boolean;
	attach: (
		clientId: string,
		send: () => void,
	) => Promise<DshRestartResumeClient & { detachSink(send: () => void): void }>;
	detach?: (clientId: string, send: () => void) => void;
	stateStore: ClientStateStore;
	isQuiesced: () => boolean;
}): Promise<void> {
	if (opts.quiesced) return;
	const noop = () => {};
	const cs = await opts.attach(opts.clientId, noop);
	if (opts.detach) opts.detach(opts.clientId, noop);
	else cs.detachSink(noop);
	await resumeDshInterruptedRuns({
		clientId: opts.clientId,
		client: cs,
		stateStore: opts.stateStore,
		isQuiesced: opts.isQuiesced,
	});
}

/** 汇总同项目其他 DSH 客户端的运行中会话 */
export function listDshProjectRunners(
	clients: Iterable<[string, { streamingInCwd(cwd: string): Array<{ title: string }> }]>,
	cwd: string,
	excludeClientId: string,
): Array<{ clientId: string; title: string }> {
	const out: Array<{ clientId: string; title: string }> = [];
	for (const [clientId, cs] of clients) {
		if (clientId === excludeClientId) continue;
		for (const r of cs.streamingInCwd(cwd)) out.push({ clientId, title: r.title });
	}
	return out;
}

/** 汇总除指定客户端外所有 DSH 客户端的运行中会话 */
export function listDshExternalRunning<T>(
	clients: Iterable<[string, { streamingSummariesAll(): T[] }]>,
	excludeClientId: string,
): T[] {
	const out: T[] = [];
	for (const [clientId, cs] of clients) {
		if (clientId === excludeClientId) continue;
		for (const r of cs.streamingSummariesAll()) out.push(r);
	}
	return out;
}

/** 通知除指定客户端外所有 DSH 客户端刷新外部运行态列表 */
export function pokeDshExternalRunning(
	clients: Iterable<[string, { refreshExternalRunning(): void }]>,
	excludeClientId: string,
): void {
	for (const [clientId, cs] of clients) {
		if (clientId === excludeClientId) continue;
		try {
			cs.refreshExternalRunning();
		} catch (err) {
			log.warn("dsh.external_running_refresh_failed", {
				clientId,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}

/** 供 DshAgentService 调用的插件 LLM 独立完成逻辑（保持 dsh-agent-service.ts 行数在基线内） */
export async function completeDshForPlugins(opts: {
	quiesced: boolean;
	pluginId: string;
	cwd: string;
	agentDir: string;
	req: { prompt?: string; system?: string; model?: string; maxChars?: number; timeoutMs?: number };
}): Promise<{
	ok: boolean;
	text?: string;
	model?: string;
	usage?: { input: number; output: number };
	error?: string;
}> {
	try {
		if (opts.quiesced) return { ok: false, error: "插件 LLM 调用被拒绝，请等服务器恢复后重试" };
		const env = { cwd: opts.cwd, agentDir: opts.agentDir };
		const mod = await import("../plugin-llm.js");
		const r = await mod.completeWithIsolatedSession(env, { ...opts.req, prompt: String(opts.req?.prompt ?? "") });
		if (!r.ok) return r;
		console.log(`[plugin:${opts.pluginId}] dsh llm.complete ok（模型 ${r.model}，输出 ${r.text.length} 字）`);
		return r;
	} catch (err) {
		log.error("dsh.plugin_llm_failed", {
			pluginId: opts.pluginId,
			cwd: opts.cwd,
			error: err instanceof Error ? err.message : String(err),
		});
		return { ok: false, error: (err as Error).message };
	}
}
