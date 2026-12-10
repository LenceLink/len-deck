/**
 * 定时任务无头会话驱动与持有方释放（从 agent-service-daemon 抽出，零反向依赖）。
 *
 * 本模块只接收调用方注入的客户端登记簿与 attach 入口，不反向 import
 * agent-service-daemon / agent-service / index；会话对象以最小结构接口描述。
 * 行为、报错文案、超时与轮询节奏与原 daemon 内实现保持完全一致。
 */
import { statSync } from "node:fs";
import { sleep } from "./async-utils.js";
import type { Conversation } from "./contracts/agent-contracts.js";
import { classifyModelError, formatModelErrorBrief } from "./model-error.js";
import type { PluginConversationSnapshot } from "./plugins.js";
import type { ServerMessage } from "./protocol.js";

/** 定时任务无头会话所需的最小 ClientSession 结构（ClientSession 结构兼容）。 */
export interface SchedulerClient {
	readonly cwd: string;
	setCwd(newCwd: string, options?: { forBotChat?: boolean; forNewChat?: boolean }): Promise<void>;
	switchModelOrThrow(modelId: string): Promise<void>;
	setThinking(level: string, conv?: Conversation): void;
	readConversationForPlugins(opts?: {
		preferActive?: boolean;
		includeSubagents?: boolean;
	}): PluginConversationSnapshot | null;
	renameConversation(id: string, name: string): Promise<void>;
	conversationSessionFile(id: string): string | undefined;
	prompt(text: string): Promise<void>;
	abort(): Promise<void>;
	dispose(): Promise<void>;
}

/** 定时任务驱动与释放所需的宿主能力（登记簿与计时器仍归 daemon 持有）。 */
export interface SchedulerHost {
	readonly clients: Map<string, SchedulerClient>;
	readonly disposingClients: Set<string>;
	isQuiesced(): boolean;
	attach(clientId: string, send: (msg: ServerMessage) => void): Promise<SchedulerClient>;
	pokeExternalRunning(clientId: string): void;
}

export async function chatFromScheduler(
	host: SchedulerHost,
	task: {
		id: string;
		name?: string;
		cwd: string;
		prompt: string;
		model?: string;
		thinkingLevel?: string;
	},
): Promise<{ ok: boolean; conversationId?: string; sessionFile?: string; error?: string }> {
	const safe = String(task.id ?? "task").replace(/[^A-Za-z0-9_-]/g, "") || "task";
	const clientId = `scheduler:${safe}`;
	const text = String(task.prompt ?? "");
	if (!text.trim()) return { ok: false, error: "触发指令为空" };
	if (host.isQuiesced()) return { ok: false, error: "服务器正忙（quiesced），请稍后重试" };
	const cwd = String(task.cwd ?? "").trim();
	try {
		if (!cwd || !statSync(cwd).isDirectory()) throw new Error("not-a-dir");
	} catch {
		return { ok: false, error: `目标项目不存在或不是目录：${cwd || "（空）"}` };
	}
	try {
		const cs = await host.attach(clientId, () => {});
		if (cs.cwd !== cwd) await cs.setCwd(cwd);
		const model = String(task.model ?? "").trim();
		if (model) {
			try {
				await cs.switchModelOrThrow(model);
			} catch (err) {
				return { ok: false, error: `切换模型失败（${model}）：${(err as Error).message}` };
			}
		}
		const thinking = String(task.thinkingLevel ?? "").trim();
		if (thinking) {
			try {
				cs.setThinking(thinking);
			} catch (err) {
				return { ok: false, error: `切换思考强度失败（${thinking}）：${(err as Error).message}` };
			}
		}
		const conversationId = cs.readConversationForPlugins()?.conversationId ?? "";
		const taskTitle = (task.name || "").trim() || (text.length > 30 ? text.slice(0, 30) : text);
		if (conversationId && taskTitle) {
			void cs.renameConversation(conversationId, taskTitle);
		}
		// 无人值守持有方没人给它开浏览器，跑完的会话只靠任务记录里的 sessionFile 打开
		// （面板「查看对话」/历史直接开），不再往侧栏「另一处」里透一条常驻行。
		const sessionFileOf = (id: string): string | undefined => (id ? cs.conversationSessionFile(id) : undefined);
		const done = (r: {
			ok: boolean;
			error?: string;
		}): { ok: boolean; conversationId?: string; sessionFile?: string; error?: string } => {
			// 跑这一轮的过程中对话可能已经被重建（用户打开即接手 → 后台客户端被收掉再建），
			// 所以用「此刻的」对话 id 取文件，而不是起跑时抓到的那份。
			const liveId = cs.readConversationForPlugins()?.conversationId || conversationId;
			const sessionFile = sessionFileOf(liveId);
			return {
				...r,
				...(liveId ? { conversationId: liveId } : {}),
				...(sessionFile ? { sessionFile } : {}),
			};
		};
		if (cs.readConversationForPlugins()?.isStreaming === true) {
			return done({ ok: false, error: "上一轮后台任务仍在执行中，跳过本次触发" });
		}
		let promptError: string | undefined;
		void cs.prompt(`[定时任务] ${text}`).catch((err) => {
			promptError = String((err as Error)?.message ?? err);
		});
		const deadline = Date.now() + 10 * 60 * 1000;
		for (;;) {
			await sleep(2000);
			if (promptError) {
				return done({ ok: false, error: promptError });
			}
			let streaming = false;
			let lastError: string | undefined;
			try {
				const snap = cs.readConversationForPlugins();
				streaming = snap?.isStreaming === true;
				const msgs = snap?.messages ?? [];
				for (let i = msgs.length - 1; i >= 0; i--) {
					const m = msgs[i];
					if (m.role === "assistant" && m.errorMessage) {
						lastError = m.errorMessage;
						break;
					}
					if (m.role === "assistant") break;
				}
			} catch {
				streaming = false;
			}
			if (!streaming) {
				// 机读字段仍是原文，但通知文案要给可读摘要（issue #978：不要把 <html>408… 推给手机）。
				if (lastError) {
					// 这里就是给用户看的通知文案（issue #978）：不要把 <html>408… 原样推给手机。
					return done({ ok: false, error: formatModelErrorBrief(classifyModelError(lastError)) });
				}
				return done({ ok: true });
			}
			if (Date.now() >= deadline) {
				try {
					await cs.abort();
				} catch {}
				return done({ ok: false, error: "运行超时（10 分钟），已中止后台会话" });
			}
		}
	} catch (err) {
		return { ok: false, error: (err as Error).message };
	}
}

export function releaseSchedulerClient(host: SchedulerHost, taskId: string): void {
	const safe = String(taskId ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "task";
	// 无人值守持有方与「按转录唤醒」的后台持有方都是这个任务的，一起放手。
	for (const clientId of [`scheduler:${safe}`, `scheduler:wake-${safe}`]) {
		const cs = host.clients.get(clientId);
		if (!cs) continue;
		// 先标记「正在释放」，再在 dispose 完成后才从登记簿里摘掉（issue #975）：
		// 先 delete 再 fire-and-forget dispose，会留下一段「登记簿查不到、runtime 还没清完」的真空，
		// 此刻打开同一对话会判成无主，多出一个 writer。
		host.disposingClients.add(clientId);
		void cs
			.dispose()
			.catch(() => {})
			.finally(() => {
				host.disposingClients.delete(clientId);
				if (host.clients.get(clientId) === cs) host.clients.delete(clientId);
				host.pokeExternalRunning(clientId);
			});
	}
}
