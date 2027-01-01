import { createLogger } from "../../logger.js";
import type { AgentEventSink, AgentTurnMeta } from "../driver-base.js";
import type { AcpConnection } from "../acp/index.js";
import { AcpSessionRestartRequested } from "../acp/acp-session-slot.js";
import { ACP_EFFORT_LEVELS } from "../acp/index.js";
import { isMagpieGatewayModelId } from "../../domains/agy-magpie-route.js";
import { stripAgyEnginePrefix } from "./agy.js";
import { ensureAgyQuickAskDir } from "../agy/agy-quick-ask-prompt.js";
import { quickAskAttachmentText } from "../../quick-ask-context.js";
import { clearAgyHookRetryTimers, finalizeAgyTurn, readLatestAgyCheckpoint } from "./agy-acp-hooks.js";
import type { AgyCompactResult } from "./agy.js";
import type { AgyTurnState } from "./agy-acp-protocol.js";

const agyAcpLog = createLogger("driver-agy-acp");

export interface AgyAcpEphemeralPromptParams {
	messages: import("../../protocol.js").QuickAskMessage[];
	model?: string | null;
	thinkingLevel?: string;
	systemPrompt?: string;
	signal?: AbortSignal;
	onDelta?: (delta: string) => void;
}

export interface AgyEphemeralHost {
	cwd: string;
	currentModel: string;
	lastContextWindow: number;
	lastContextTokens: number;
	activeTurns: Map<string, AgyTurnState>;
	loadedSessions: Map<string, { cwd: string; modelId: string; effort: string; mode?: string }>;
	compactingPromise: Promise<AgyCompactResult> | null;
	getSessionId(): string;
	hasActiveTurn(): boolean;
	getMcpServers(): any[];
	buildSystemPromptMeta(overridePrompt?: string): Record<string, unknown> | undefined;
	ensurePersistentConnection(opts?: {
		allowBusyReuse?: boolean;
		model?: string;
		canRestart?: () => boolean;
	}): Promise<AcpConnection>;
	stopPersistentProcess(): void;
	stopPersistentAsync(): Promise<void>;
	hasOtherActiveWork(selfPrepareCount?: number, selfTurnSid?: string, excludeCompact?: boolean): boolean;
	resetSessionConfigRetry(): void;
	beginPrepare(): void;
	endPrepare(): void;
	withCompactRequestHandler<T>(
		connection: AcpConnection,
		sid: string,
		sink: AgentEventSink,
		fn: () => Promise<T>,
	): Promise<T>;
	cancelPendingElicitations(): void;
	prepareIdleSession(
		connection: AcpConnection,
		sink: AgentEventSink,
	): Promise<{ sid: string; connection: AcpConnection }>;
	noteSessionId(sessionId: unknown, sink: AgentEventSink | null): void;
	ensureLoadedEntry(sessionId: string): { cwd: string; modelId: string; effort: string; mode?: string };
	configureIdleSession(connection: AcpConnection, sessionId: string, sink: AgentEventSink): Promise<void>;
	setContextTokens(tokens: number): void;
	setCompactingPromise(promise: Promise<AgyCompactResult> | null): void;
	maybeCleanupAfterPermissionChange(): void;
	afterAgyTurnCleanup(): void;
}

export async function prepareIdleSessionWithHost(
	host: AgyEphemeralHost,
	connection: AcpConnection,
	sink: AgentEventSink,
	allowRestartRetry = true,
): Promise<{ sid: string; connection: AcpConnection }> {
	if (allowRestartRetry) host.resetSessionConfigRetry();
	let activeConn = connection;
	let sid = host.getSessionId();
	let entry = sid ? host.loadedSessions.get(sid) : undefined;
	if (!sid || !entry || entry.cwd !== host.cwd) {
		const sessionMeta = host.buildSystemPromptMeta();
		if (sid) {
			const payload: Record<string, unknown> = {
				sessionId: sid,
				cwd: host.cwd,
				mcpServers: host.getMcpServers(),
				...(sessionMeta ? { _meta: sessionMeta } : {}),
			};
			try {
				await activeConn.request("session/resume", payload, 30_000);
			} catch (firstErr) {
				try {
					await activeConn.request("session/resume", payload, 30_000);
				} catch (retryErr) {
					const reason = retryErr instanceof Error ? retryErr.message : String(firstErr);
					throw new Error(`恢复历史会话失败（${sid}）：${reason}`);
				}
			}
		} else {
			const created = await activeConn.request<{ sessionId?: string }>(
				"session/new",
				{ cwd: host.cwd, mcpServers: host.getMcpServers(), ...(sessionMeta ? { _meta: sessionMeta } : {}) },
				30_000,
			);
			const createdSid = created?.sessionId;
			if (!createdSid) throw new Error("ACP session/new 未返回 sessionId");
			sid = createdSid;
			host.noteSessionId(sid, sink);
		}
		entry = host.ensureLoadedEntry(sid);
	}
	try {
		await host.configureIdleSession(activeConn, sid, sink);
	} catch (err) {
		if (allowRestartRetry && err instanceof AcpSessionRestartRequested) {
			await host.stopPersistentAsync();
			activeConn = await host.ensurePersistentConnection({
				canRestart: () => !host.hasOtherActiveWork(1, undefined, true),
			});
			return prepareIdleSessionWithHost(host, activeConn, sink, false);
		}
		throw err;
	}
	return { sid, connection: activeConn };
}

export async function compactSessionWithHost(host: AgyEphemeralHost, instructions?: string): Promise<AgyCompactResult> {
	if (host.compactingPromise) return host.compactingPromise;
	const run = async (): Promise<AgyCompactResult> => {
		const sessionId = host.getSessionId();
		if (!sessionId) return { ok: false, error: "当前是空白新对话，无需压缩" };
		if (host.activeTurns.has(sessionId)) {
			return { ok: false, error: "当前会话正在生成中，请等待完成或停止后再压缩" };
		}
		const preCheckpoint = readLatestAgyCheckpoint(sessionId);
		let tokensBefore = host.lastContextTokens > 0 ? host.lastContextTokens : undefined;
		let firstObservedUsed: number | undefined;
		let replyText = "";
		let compactError: string | undefined;
		const compactSink: AgentEventSink = {
			onTextDelta: (delta) => {
				replyText += delta;
			},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: () => {},
			onTurnComplete: () => {},
			onError: (msg) => {
				if (!compactError) compactError = typeof msg === "string" ? msg : msg.message;
			},
			onContextUsageUpdate: (info) => {
				if (typeof info.contextTokens === "number" && info.contextTokens > 0 && firstObservedUsed === undefined) {
					firstObservedUsed = info.contextTokens;
				}
			},
		};
		let connection: AcpConnection;
		let sid: string;
		host.beginPrepare();
		let compactTurn: AgyTurnState | undefined;
		try {
			try {
				connection = await host.ensurePersistentConnection({
					canRestart: () => !host.hasOtherActiveWork(1, undefined, true),
				});
				({ sid, connection } = await host.prepareIdleSession(connection, compactSink));
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				agyAcpLog.warn("agy_acp.compact.prepare_failed", { sid: sessionId, error: msg });
				return { ok: false, error: `启动或恢复 Antigravity ACP 失败: ${msg}` };
			}
			compactTurn = {
				sessionId: sid,
				sink: compactSink,
				aborted: false,
				completed: false,
				hadText: false,
				inTextBlock: false,
				contextTokens: 0,
				contextWindow: host.lastContextWindow,
				seenToolStarts: new Set(),
				seenToolEnds: new Set(),
				pendingToolOutputs: new Map(),
				toolCallMeta: new Map(),
			};
			const cmdText = instructions?.trim() ? `/compact ${instructions.trim()}` : "/compact";
			host.activeTurns.set(sid, compactTurn);
			try {
				const res = await host.withCompactRequestHandler(connection, sid, compactSink, () =>
					connection.request<{ stopReason?: string; usage?: any }>(
						"session/prompt",
						{ sessionId: sid, prompt: [{ type: "text", text: cmdText }] },
						180_000,
					),
				);
				finalizeAgyTurn(compactTurn);
				compactTurn.completed = true;
				const postCheckpoint = readLatestAgyCheckpoint(sid);
				const hasNewCheckpoint = postCheckpoint.stepIndex > preCheckpoint.stepIndex && Boolean(postCheckpoint.content);
				const trimmedReply = replyText.trim();
				if (compactError && !hasNewCheckpoint && !trimmedReply) return { ok: false, error: compactError };
				if (!hasNewCheckpoint && !trimmedReply) return { ok: false, error: "ACP /compact 未生成新的压缩摘要" };
				if (tokensBefore === undefined && firstObservedUsed !== undefined) tokensBefore = firstObservedUsed;
				const usage = res?.usage;
				const fallbackAfter =
					usage?.totalTokens ??
					(usage ? (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0) + (usage.outputTokens ?? 0) : 0);
				const tokensAfter =
					(compactTurn.contextTokens ?? 0) > 0
						? compactTurn.contextTokens
						: fallbackAfter > 0
							? fallbackAfter
							: undefined;
				if (typeof tokensAfter === "number" && tokensAfter > 0) host.setContextTokens(tokensAfter);
				const firstLine =
					trimmedReply
						.split(/\r?\n/)
						.find((l) => l.trim())
						?.trim() ?? "";
				return {
					ok: true,
					summary: firstLine,
					checkpointSummary: hasNewCheckpoint ? postCheckpoint.content : undefined,
					tokensBefore,
					tokensAfter,
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				agyAcpLog.warn("agy_acp.compact.failed", { sid, error: msg });
				return { ok: false, error: `ACP /compact 执行失败: ${msg}` };
			} finally {
				clearAgyHookRetryTimers(compactTurn);
				if (host.activeTurns.get(sid) === compactTurn) host.activeTurns.delete(sid);
				host.cancelPendingElicitations();
			}
		} finally {
			host.endPrepare();
		}
	};
	const promise = run().finally(() => {
		host.setCompactingPromise(null);
	});
	host.setCompactingPromise(promise);
	return promise;
}

export async function runEphemeralPromptWithHost(
	host: AgyEphemeralHost,
	{ messages, model, thinkingLevel, systemPrompt, signal, onDelta }: AgyAcpEphemeralPromptParams,
): Promise<{ text: string; model: string }> {
	signal?.throwIfAborted?.();
	const qaCwd = ensureAgyQuickAskDir();
	const askedModel = stripAgyEnginePrefix(model);
	const resolvedModel = askedModel && askedModel !== "default" ? askedModel : stripAgyEnginePrefix(host.currentModel);
	host.beginPrepare();
	let connection: AcpConnection | undefined;
	let sid: string | undefined;
	let onAbort: (() => void) | undefined;
	let abortHardTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		connection = await host.ensurePersistentConnection({
			allowBusyReuse: true,
			model: resolvedModel,
			canRestart: () => !host.hasOtherActiveWork(1),
		});
		signal?.throwIfAborted?.();
		const ephemeralMeta = host.buildSystemPromptMeta(systemPrompt);
		const ephemeralNewPayload: Record<string, unknown> = { cwd: qaCwd, mcpServers: [] };
		if (ephemeralMeta) ephemeralNewPayload._meta = ephemeralMeta;
		const created = await connection.request<{ sessionId?: string }>("session/new", ephemeralNewPayload, 30_000);
		sid = created?.sessionId;
		if (!sid) throw new Error("ACP 随手问创建临时会话失败");
		if (resolvedModel && resolvedModel !== "default") {
			try {
				await connection.request("session/set_model", { sessionId: sid, modelId: resolvedModel }, 20_000);
			} catch (err) {
				if (!host.hasOtherActiveWork(1) && isMagpieGatewayModelId(resolvedModel)) {
					await host.stopPersistentAsync();
					connection = await host.ensurePersistentConnection({
						allowBusyReuse: true,
						model: resolvedModel,
						canRestart: () => !host.hasOtherActiveWork(1),
					});
					signal?.throwIfAborted?.();
					const retryCreated = await connection.request<{ sessionId?: string }>(
						"session/new",
						ephemeralNewPayload,
						30_000,
					);
					sid = retryCreated?.sessionId;
					if (!sid) throw new Error("ACP 随手问创建临时会话失败");
					try {
						await connection.request("session/set_model", { sessionId: sid, modelId: resolvedModel }, 20_000);
					} catch (retryErr) {
						const reason = retryErr instanceof Error ? retryErr.message : String(retryErr);
						throw new Error(`切换模型失败（${resolvedModel}）：${reason}`);
					}
				} else {
					const reason = err instanceof Error ? err.message : String(err);
					throw new Error(`切换模型失败（${resolvedModel}）：${reason}`);
				}
			}
		}
		const modelHasEffortSuffix = /[-:](low|medium|high|xhigh|max)$/i.test(resolvedModel || "");
		if (!modelHasEffortSuffix && thinkingLevel && thinkingLevel !== "off") {
			const mapped = thinkingLevel === "minimal" ? "low" : thinkingLevel === "max" ? "xhigh" : thinkingLevel;
			if (ACP_EFFORT_LEVELS.has(mapped)) {
				await connection
					.request("session/set_config_option", { sessionId: sid, configId: "thought_level", value: mapped }, 20_000)
					.catch((err) => {
						agyAcpLog.debug("agy_acp.ephemeral.effort_set_failed", {
							sid,
							effort: mapped,
							error: err instanceof Error ? err.message : String(err),
						});
					});
			}
		}
		const promptBlocks = [];
		const textParts: string[] = [];
		if (messages.length > 1) {
			const historyLines: string[] = [];
			for (const m of messages.slice(0, -1)) {
				const roleLabel = m.role === "user" ? "User" : "Assistant";
				const attTexts = (m.attachments ?? []).map((a) => quickAskAttachmentText(a)).join("\n");
				historyLines.push(`${roleLabel}: ${m.content}${attTexts ? `\n${attTexts}` : ""}`);
			}
			textParts.push(`[Previous Quick Ask Turns]\n${historyLines.join("\n\n")}`);
		}
		const latest = messages.at(-1);
		const latestAttText = (latest?.attachments ?? []).map((a) => quickAskAttachmentText(a)).join("\n");
		textParts.push(`${latest?.content ?? ""}${latestAttText ? `\n\n${latestAttText}` : ""}`);
		promptBlocks.push({ type: "text", text: textParts.join("\n\n") });
		for (const m of messages) {
			for (const att of m.attachments ?? []) {
				if (att?.image?.data && att?.image?.mimeType) {
					promptBlocks.push({ type: "image", data: att.image.data, mimeType: att.image.mimeType });
				}
			}
		}
		let collectedText = "";
		const errState: { error: Error | null } = { error: null };
		const turn: AgyTurnState = {
			sessionId: sid,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
			sink: {
				onThinkingDelta: () => {},
				onTextDelta: (delta) => {
					collectedText += delta;
					onDelta?.(delta);
				},
				onToolStart: () => {},
				onToolEnd: () => {},
				onTurnComplete: () => {},
				onError: (err) => {
					errState.error = new Error(typeof err === "string" ? err : err?.message || "ACP error");
				},
			},
		};
		host.activeTurns.set(sid, turn);
		const activeConn = connection;
		const activeSid = sid;
		const abortRacePromise = new Promise<never>((_resolve, reject) => {
			onAbort = () => {
				turn.aborted = true;
				activeConn.notify("session/cancel", { sessionId: activeSid });
				abortHardTimer = setTimeout(() => {
					// 仅当不存在其他并发回合或准备中请求时才重置共享连接，避免误杀并发随手问/SCM
					if (!host.hasOtherActiveWork(1, activeSid)) host.stopPersistentProcess();
					reject(new Error("ACP 随手问已取消（等待引擎中止超时）"));
				}, 3000);
				abortHardTimer.unref?.();
			};
			if (signal?.aborted) onAbort();
			else signal?.addEventListener?.("abort", onAbort, { once: true });
		});
		abortRacePromise.catch(() => {});
		const promptRpc = activeConn.request("session/prompt", { sessionId: activeSid, prompt: promptBlocks }, 0);
		promptRpc.catch(() => undefined);
		await Promise.race([promptRpc, abortRacePromise]);
		signal?.throwIfAborted?.();
		if (errState.error) throw errState.error;
		const finalText = collectedText.trim();
		if (!finalText) throw new Error("Model returned no answer");
		return {
			text: finalText,
			model: resolvedModel && resolvedModel !== "default" ? `agy-acp/${resolvedModel}` : "agy-acp/default",
		};
	} finally {
		if (abortHardTimer) clearTimeout(abortHardTimer);
		if (onAbort) signal?.removeEventListener?.("abort", onAbort);
		if (sid) {
			host.activeTurns.delete(sid);
			if (connection?.isAlive()) {
				void connection.request("session/close", { sessionId: sid }, 5000).catch((err) =>
					agyAcpLog.debug("agy_acp.ephemeral.close_failed", {
						sid,
						error: err instanceof Error ? err.message : String(err),
					}),
				);
			}
		}
		// 先释放本调用的 prepare 租约再触发收尾清理，确保 billion-context 与权限变更清理不被自身租约阻塞
		host.endPrepare();
		host.afterAgyTurnCleanup();
		host.maybeCleanupAfterPermissionChange();
	}
}
