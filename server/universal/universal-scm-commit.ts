/**
 * Universal SCM 提交信息生成协作者（从 universal-session.ts 拆出）。
 *
 * 复用随手问配置与隔离通道生成提交信息，避免污染当前主会话或抢占主对话 turnSeq。
 */
import { runQuickAskStatelessPrompt } from "../domains/quick-ask.js";
import type { ServerLang } from "../i18n.js";
import type { ClientStateStore } from "../client-state.js";
import { scmCommitContext } from "../scm.js";
import {
	SCM_COMMITMSG_TIMEOUT_MS,
	buildCommitMsgInput,
	buildCommitMsgPrompt,
	sanitizeCommitMessage,
} from "../scm-commitmsg.js";
import type { ServerMessage } from "../protocol.js";
import { getQuickAskAcpDriver } from "./drivers/agy-acp.js";
import type { BaseAgentDriver } from "./driver-base.js";
import * as universalDelivery from "./universal-delivery-host.js";

/** SCM 提交信息生成所需的最小宿主视图（可变字段均为实时 getter） */
export interface UniversalScmCommitHost {
	readonly cwd: string;
	readonly clientId: string;
	readonly currentModel: string;
	readonly driver: BaseAgentDriver;
	readonly agentDir: string;
	readonly stateStore?: ClientStateStore;
	readonly isStreaming: boolean;
	getLang(): string;
	send(msg: ServerMessage): void;
}

/** 生成并回传当前工作区的提交信息（带硬超时与流式中保护） */
export async function scmGenCommitMessage(host: UniversalScmCommitHost, reqId: number): Promise<void> {
	const reply = (ok: boolean, extra: { text?: string; error?: string }) => {
		host.send({ type: "scm_data", reqId, kind: "commitmsg", ok, ...extra });
	};
	const lang = host.getLang();
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), SCM_COMMITMSG_TIMEOUT_MS);
	try {
		const ctx = await scmCommitContext(host.cwd, () => lang as ServerLang);
		const input = buildCommitMsgInput(ctx, lang === "zh" ? "zh" : "en");
		if (!input) {
			reply(false, {
				error: lang === "zh" ? "没有可描述的更改（工作区干净）" : "Nothing to describe (working tree clean)",
			});
			return;
		}

		// 复用随手问配置与隔离通道，避免污染当前主会话或抢占主对话 turnSeq
		const rawSettings = (host.stateStore?.getSettingsSnapshot?.(host.clientId) ??
			host.stateStore?.getSettings?.(host.clientId) ??
			{}) as Record<string, unknown>;
		const promptMode = rawSettings.commitMsgPromptMode === "replace" ? "replace" : "append";
		const customPrompt = typeof rawSettings.commitMsgCustomPrompt === "string" ? rawSettings.commitMsgCustomPrompt : "";
		const baseSystemPrompt = buildCommitMsgPrompt(promptMode, customPrompt);
		const systemPrompt = `${baseSystemPrompt}\n\nIMPORTANT: Do NOT call any tools, read files, or run any commands. Use ONLY the diff and status provided in the user message, and output ONLY the single commit subject line immediately.`;

		const currentModelSpec = host.currentModel.includes("/")
			? host.currentModel
			: `${host.driver.id}/${host.currentModel}`;

		type EphemeralCapableDriver = {
			runEphemeralPrompt?: (params: {
				messages: Array<{ role: "user" | "assistant"; content: string }>;
				model?: string;
				thinkingLevel?: string;
				systemPrompt?: string;
				signal?: AbortSignal;
			}) => Promise<{ text: string; model: string }>;
		};
		const ephemeralDriver = host.driver as unknown as EphemeralCapableDriver;

		let commitText = await runQuickAskStatelessPrompt({
			rawSettings,
			fallbackModelSpec: currentModelSpec,
			defaultDriverId: host.driver.id,
			agentDir: host.agentDir,
			systemPrompt,
			userPrompt: input,
			signal: ac.signal,
			maxTokens: 4096,
			runEphemeral: async ({ isAgySpec, specModelId, thinkingLevel }) => {
				const targetDriver = isAgySpec ? getQuickAskAcpDriver() : ephemeralDriver;
				if (typeof targetDriver.runEphemeralPrompt === "function") {
					const res = await targetDriver.runEphemeralPrompt({
						messages: [{ role: "user", content: input }],
						model: isAgySpec ? specModelId : undefined,
						thinkingLevel,
						systemPrompt,
						signal: ac.signal,
					});
					return res.text;
				}
				return null;
			},
		});

		if (!commitText) {
			// 其他未实现 runEphemeralPrompt 的 Universal 引擎兜底：禁止抢占正在流式输出的主对话，并带超时保护
			if (host.isStreaming) {
				reply(false, {
					error:
						lang === "zh"
							? "当前会话正在生成中，请先在设置中配置随手问 API 模型或等待回答结束后再生成提交信息"
							: "Session is busy streaming; configure a Quick Ask API model or wait for the turn to finish",
				});
				return;
			}
			const prompt = `${systemPrompt}\n\n${input}`;
			let doneResolve!: () => void;
			const p = new Promise<void>((res) => {
				doneResolve = res;
			});
			const onAbort = () => doneResolve();
			ac.signal.addEventListener("abort", onAbort, { once: true });
			const sink = {
				onThinkingDelta: () => {},
				onTextDelta: (d: string) => {
					commitText += d;
				},
				onToolStart: () => {},
				onToolEnd: () => {},
				onTurnComplete: () => doneResolve(),
				onError: () => doneResolve(),
			};
			try {
				await Promise.race([
					(async () => {
						await universalDelivery.sendTurnPrompt(host.driver, prompt, undefined, sink);
						await p;
					})(),
					new Promise<void>((res) => ac.signal.addEventListener("abort", () => res(), { once: true })),
				]);
			} finally {
				ac.signal.removeEventListener("abort", onAbort);
			}
			ac.signal.throwIfAborted();
		}

		const clean = sanitizeCommitMessage(commitText.trim());
		if (clean) {
			reply(true, { text: clean });
		} else {
			reply(false, {
				error: lang === "zh" ? "未能生成提交信息" : "Failed to generate commit message",
			});
		}
	} catch (err: unknown) {
		if (ac.signal.aborted || (err instanceof Error && /abort/i.test(`${err.name} ${err.message}`))) {
			const secs = Math.round(SCM_COMMITMSG_TIMEOUT_MS / 1000);
			reply(false, {
				error: lang === "zh" ? `生成提交信息超时（${secs} 秒）` : `Commit-message generation timed out (${secs}s)`,
			});
			return;
		}
		reply(false, { error: err instanceof Error ? err.message : String(err) });
	} finally {
		clearTimeout(timer);
	}
}
