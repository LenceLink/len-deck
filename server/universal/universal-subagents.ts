/**
 * Universal 子代理流程协作者（从 universal-session.ts 拆出）。
 *
 * 负责派发、运行、停止、等待、列举、插话与交接；
 * 子代理集合/驱动表/等待监听器/交接记录均归属 UniversalSession，仅通过 host 活引用读写。
 * 本模块零 agy-* 依赖：思考块写入经 host.appendSubagentThinkingDelta 回调注入。
 */
import { randomUUID } from "node:crypto";
import { pick, type ServerLang } from "../i18n.js";
import { createLogger } from "../logger.js";
import type { UiContentBlock, UiMessage, UiTextBlock, UiThinkingBlock } from "../protocol.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import type { SandboxManager } from "../sandbox-service.js";
import {
	formatSubagentHandoffMessage,
	recordSubagentHandoff,
	type SubagentHandoffRecord,
} from "../subagent-handoff.js";
import type { SettleWakeReason } from "../subagent-settle.js";
import { pickTemplatePrompt, type SubagentTemplate, type SubagentTemplatesStore } from "../subagent-templates.js";
import { subagentTitle, type SubagentSnapshot } from "../subagents.js";
import type { AgentEventSink, AgentTurnMeta, BaseAgentDriver } from "./driver-base.js";
import type { DriverSessionHooks } from "./driver-session-hooks.js";
import type { UniversalSessionStore } from "./session-store.js";
import * as universalDelivery from "./universal-delivery-host.js";
import { formatMessageModelForEngine } from "./universal-model-stats.js";
import {
	notifyWaitListeners,
	subagentToSnapshot,
	waitForSubagentChangeImpl,
	waitSubagentsImpl,
} from "./universal-subagent-helpers.js";
import type { UniversalConversation } from "./universal-types.js";
import type { DriverFactory } from "./universal-service.js";

const sessionLog = createLogger("universal-subagents");

/** 子代理流程所需的最小宿主视图（全部成员均为 UniversalSession 实时读写） */
export interface UniversalSubagentsHost {
	readonly conversations: Map<string, UniversalConversation>;
	readonly activeConvId: string;
	readonly cwd: string;
	readonly disposed: boolean;
	readonly switchingProject: boolean;
	readonly projectGeneration: number;
	readonly engine: string;
	readonly driver: BaseAgentDriver;
	readonly driverFactory?: DriverFactory;
	readonly currentModel: string;
	readonly subagentTemplates: SubagentTemplatesStore;
	readonly subagentDrivers: Map<string, BaseAgentDriver>;
	readonly subagentWaitListeners: Set<() => void>;
	subagentHandoffs: SubagentHandoffRecord[];
	readonly store: UniversalSessionStore;
	readonly sandboxes: SandboxManager;
	readonly driverHooks: DriverSessionHooks;
	getLang(): string;
	resolveCurrentModelContextWindow(): number;
	flushSnapshot(forceFull?: boolean): void;
	refreshSessions(opts?: { force?: boolean }): Promise<void>;
	requestApproval(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		driver: BaseAgentDriver,
		opts?: {
			idPrefix?: string;
			reason?: string;
			reasonEn?: string;
			conversationTitle?: string;
			suggestions?: unknown[];
			conversationId?: string;
			disableEdit?: boolean;
		},
	): void;
	/** 思考块增量写入（由宿主注入，避免本模块直接依赖引擎专属辅助模块） */
	appendSubagentThinkingDelta(
		msg: UiMessage,
		delta: string,
		recordTimestamps: boolean,
		finishPrev: () => void,
		setActive: (block: UiThinkingBlock) => void,
	): void;
	markMessagesMutated(schedule?: boolean): void;
	applyContextUsageUpdate(conv: UniversalConversation, usage: { contextTokens?: number; contextWindow?: number }): void;
	scheduleThrottledSnapshot(): void;
	guardSink(sink: AgentEventSink, isCurrent: () => boolean): AgentEventSink;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
}

/** 统计当前仍在流式运行的子代理数量 */
function getLiveSubagentsCount(host: UniversalSubagentsHost): number {
	let count = 0;
	for (const conv of host.conversations.values()) {
		if (conv.isSubagent && conv.subagentStreaming) {
			count++;
		}
	}
	return count;
}

/** 派发后台异步子代理（保留每个 await 前后的世代与驱动归属检查） */
export async function spawnSubagent(
	host: UniversalSubagentsHost,
	prompt: string,
	type: string,
	cwd: string,
	templateName?: string,
	model?: string,
	parentId?: string,
	persist = false,
	title?: string,
	_thinking?: string,
	_notifyOnDone?: boolean | "manual",
): Promise<{ convId: string }> {
	if (_notifyOnDone === "manual") {
		throw new Error("notifyOnDone=manual is only supported by the pi engine.");
	}
	assertEngineWorkspaceSupported(host.sandboxes, cwd, host.engine);
	if (host.switchingProject || host.disposed) throw new Error("Workspace is switching");
	const generation = host.projectGeneration;
	const maxSubagents = Number(process.env.PI_WEB_MAX_SUBAGENTS) || 8;
	const liveCount = getLiveSubagentsCount(host);
	if (liveCount >= maxSubagents) {
		throw new Error(
			pick(
				host.getLang() as ServerLang,
				`同时运行的子代理数量已达上限（${maxSubagents} 个），请先用 wait 等一部分完成、或用 stop 停掉不需要的再派发`,
				`Active subagent limit reached (${maxSubagents} live). Wait for some with wait_all or stop unneeded ones with stop before spawning more`,
			),
		);
	}

	let template: SubagentTemplate | undefined;
	let effectivePrompt = prompt;
	if (templateName) {
		template = host.subagentTemplates.get(templateName);
		if (!template) {
			throw new Error(`Subagent template "${templateName}" not found`);
		}
		if (template.enabled === false) {
			throw new Error(`Subagent template "${templateName}" is disabled`);
		}
		const tplPrompt = pickTemplatePrompt(template, host.getLang() as ServerLang);
		if (tplPrompt?.trim()) {
			effectivePrompt = `${tplPrompt.trim()}\n\n${prompt}`;
		}
	}

	const now = Date.now();
	const convId = `subconv-${now}-${randomUUID().slice(0, 8)}`;
	const effectiveParentId = parentId || host.activeConvId;
	const effectiveType = type || "general";
	const effectiveTitle = title ?? subagentTitle(prompt);
	const effectiveModel = model ?? (template?.model?.trim() || null) ?? host.currentModel;
	const targetCwd = cwd || host.cwd;
	sessionLog.info("subagent_spawn", {
		convId,
		type: effectiveType,
		parentId: effectiveParentId,
		model: effectiveModel,
	});

	const subConv: UniversalConversation = {
		id: convId,
		title: effectiveTitle,
		createdAt: now,
		updatedAt: now,
		messages: [
			{
				id: `u-${now}-${randomUUID().slice(0, 6)}`,
				role: "user",
				content: [{ type: "text", text: prompt }],
				timestamp: now,
			},
		],
		isEphemeral: !persist,
		isSubagent: true,
		subagentType: effectiveType,
		subagentPrompt: prompt,
		subagentParentId: effectiveParentId,
		subagentState: "running",
		subagentStreaming: true,
		subagentTemplate: template,
		subagentModel: effectiveModel,
		stats: {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow: host.resolveCurrentModelContextWindow(), percent: null },
		},
	};

	host.conversations.set(convId, subConv);
	if (persist) {
		await host.store.saveConversation(targetCwd, subConv);
	}

	host.flushSnapshot();
	void host.refreshSessions();

	let subDriver: BaseAgentDriver;
	if (host.driverFactory) {
		subDriver = host.driverFactory(targetCwd);
	} else {
		const DriverCtor = host.driver.constructor as unknown as (new (cwd: string) => BaseAgentDriver) | undefined;
		if (typeof DriverCtor === "function") {
			try {
				subDriver = new DriverCtor(targetCwd);
			} catch (err) {
				sessionLog.warn("subagent_driver_create_failed", {
					convId,
					err: err instanceof Error ? err.message : String(err),
				});
				subDriver = host.driver;
			}
		} else {
			subDriver = host.driver;
		}
	}

	host.subagentDrivers.set(convId, universalDelivery.guardDriver(subDriver));

	if (effectiveModel && subDriver.setModel) {
		try {
			await subDriver.setModel(effectiveModel);
		} catch (err) {
			sessionLog.warn("model_set_failed", { convId, model: effectiveModel, err });
		}
	}

	if (host.disposed || generation !== host.projectGeneration || host.subagentDrivers.get(convId) !== subDriver)
		return { convId };
	void runSubagent(host, convId, subDriver, effectivePrompt, targetCwd);

	return { convId };
}

/** 在子代理独立 driver 上执行一轮并持续更新子代理消息与状态 */
async function runSubagent(
	host: UniversalSubagentsHost,
	convId: string,
	subDriver: BaseAgentDriver,
	prompt: string,
	cwd: string,
): Promise<void> {
	const conv = host.conversations.get(convId);
	if (!conv) return;
	const generation = host.projectGeneration;
	const isCurrent = () =>
		!host.disposed && generation === host.projectGeneration && host.subagentDrivers.get(convId) === subDriver;

	const now = Date.now();
	const assistantMsgId = `a-${now}-${randomUUID().slice(0, 6)}`;
	let assistantText = "";

	const assistantMsg: UiMessage = {
		id: assistantMsgId,
		role: "assistant",
		content: [],
		timestamp: now,
		model: conv.subagentModel,
	};
	conv.messages.push(assistantMsg);

	// 子代理思考块同样记录块级起止（仅支持引擎 transcript 同步的驱动，与主对话保持一致）
	const isAgySubDriver = host.driverHooks.supportsEngineTranscriptSync(subDriver.id);
	let activeSubThinking: UiThinkingBlock | null = null;
	const finishSubThinking = () => {
		if (
			activeSubThinking &&
			typeof activeSubThinking.timestamp === "number" &&
			typeof activeSubThinking.durationMs !== "number"
		) {
			activeSubThinking.durationMs = Math.max(0, Date.now() - activeSubThinking.timestamp);
		}
		activeSubThinking = null;
	};

	const sink: AgentEventSink = {
		// Subagent prompts surface in the PARENT conversation. Without this the driver
		// cannot tell it has a channel (see AgentEventSink.supportsApproval) and the CLI
		// would wait forever on a prompt nobody answers.
		supportsApproval: true,
		onApprovalRequest: (requestId, toolName, params, options) => {
			const title = conv.title || "子代理";
			// Same rails as the parent: deny when nobody is attached, watchdog for
			// unattended clients, and answer on the subagent's own driver.
			host.requestApproval(requestId, toolName, params, subDriver, {
				idPrefix: `sa-${conv.id}-`,
				reason: `子代理请求执行（${title}）`,
				reasonEn: `Subagent request (${title})`,
				conversationTitle: title,
				disableEdit: options?.disableEdit,
				// The prompt is answered while the user sits in the parent conversation; `activeConvId`
				// would send the dialog's "jump to conversation" to whatever tab happens to be open.
				conversationId: conv.subagentParentId ?? host.activeConvId ?? undefined,
			});
		},
		onSessionStarted: (sessionId) => {
			conv.driverSessionId = sessionId;
			if (!conv.isEphemeral) host.store.queueWrite(cwd, conv);
		},
		onThinkingDelta: (delta: string) => {
			host.appendSubagentThinkingDelta(assistantMsg, delta, isAgySubDriver, finishSubThinking, (block) => {
				activeSubThinking = block;
			});
			host.markMessagesMutated(host.activeConvId === convId);
		},
		onTextDelta: (delta: string) => {
			finishSubThinking();
			assistantText += delta;
			const lastBlock = assistantMsg.content[assistantMsg.content.length - 1];
			if (lastBlock && lastBlock.type === "text" && !lastBlock.truncated) {
				(lastBlock as UiTextBlock).text += delta;
			} else {
				assistantMsg.content.push({ type: "text", text: delta });
			}
			host.markMessagesMutated(host.activeConvId === convId);
		},
		onToolStart: (callId: string, toolName: string, args: Record<string, unknown>) => {
			finishSubThinking();
			const toolBlock: UiContentBlock = {
				type: "toolCall",
				id: callId,
				name: toolName,
				argumentsText: JSON.stringify(args, null, 2),
			};
			assistantMsg.content.push(toolBlock);
			host.markMessagesMutated(host.activeConvId === convId);
		},
		onToolEnd: (callId: string, result: { output?: string; error?: string }) => {
			const toolMsg: UiMessage = {
				id: `t-${callId}`,
				role: "toolResult",
				toolCallId: callId,
				content: [{ type: "text", text: result.output ?? result.error ?? "" }],
				isError: Boolean(result.error),
				timestamp: Date.now(),
			};
			conv.messages.push(toolMsg);
			if (host.activeConvId === convId) host.scheduleThrottledSnapshot();
		},
		onContextUsageUpdate: (usage) => {
			host.applyContextUsageUpdate(conv, usage);
			if (host.activeConvId === convId) host.scheduleThrottledSnapshot();
		},
		onTurnComplete: (meta?: AgentTurnMeta) => {
			finishSubThinking();
			conv.subagentStreaming = false;
			conv.subagentState = conv.subagentCanceled ? "canceled" : "done";
			conv.updatedAt = Date.now();
			if (meta?.usage && conv.stats) {
				conv.stats.tokens.input += meta.usage.inputTokens ?? 0;
				conv.stats.tokens.output += meta.usage.outputTokens ?? 0;
				conv.stats.tokens.cacheRead += meta.usage.cacheReadTokens ?? 0;
				conv.stats.tokens.cacheWrite += meta.usage.cacheWriteTokens ?? 0;
				conv.stats.tokens.total =
					conv.stats.tokens.input +
					conv.stats.tokens.output +
					conv.stats.tokens.cacheRead +
					conv.stats.tokens.cacheWrite;
				if (typeof meta.costUSD === "number") {
					conv.stats.cost += meta.costUSD;
				}
				const lastAssistant = [...conv.messages].reverse().find((m) => m?.role === "assistant");
				if (lastAssistant && !lastAssistant.usage) {
					lastAssistant.usage = {
						inputTokens: meta.usage.inputTokens ?? 0,
						outputTokens: meta.usage.outputTokens ?? 0,
						cacheReadTokens: meta.usage.cacheReadTokens ?? 0,
						cacheWriteTokens: meta.usage.cacheWriteTokens ?? 0,
						...(typeof meta.costUSD === "number" ? { costUSD: meta.costUSD } : {}),
					};
					lastAssistant.model = formatMessageModelForEngine(
						lastAssistant.model ?? conv.lastModel ?? host.currentModel,
						host.engine,
					);
				}
			}
			if (!conv.isEphemeral) {
				host.store.queueWrite(cwd, conv);
			}
			host.subagentDrivers.delete(convId);
			try {
				if (subDriver !== host.driver) {
					void Promise.resolve(subDriver.dispose()).catch((err) =>
						sessionLog.warn("driver_dispose_failed", { convId, err }),
					);
				}
			} catch (err) {
				sessionLog.warn("driver_dispose_failed", { convId, err });
			}
			notifyWaitListeners(host.subagentWaitListeners);
			host.flushSnapshot();
			void host.refreshSessions();
		},
		onError: (err: Error | string) => {
			finishSubThinking();
			const errMsg = typeof err === "string" ? err : err.message;
			sessionLog.warn("subagent_failed", { convId, type: conv.subagentType, err: errMsg });
			conv.subagentError = errMsg;
			conv.subagentStreaming = false;
			conv.subagentState = "done";
			conv.updatedAt = Date.now();
			if (!conv.isEphemeral) {
				host.store.queueWrite(cwd, conv);
			}
			host.subagentDrivers.delete(convId);
			try {
				if (subDriver !== host.driver) {
					void Promise.resolve(subDriver.dispose()).catch((err) =>
						sessionLog.warn("driver_dispose_failed", { convId, err }),
					);
				}
			} catch (err) {
				sessionLog.warn("driver_dispose_failed", { convId, err });
			}
			notifyWaitListeners(host.subagentWaitListeners);
			host.flushSnapshot();
			void host.refreshSessions();

			host.emitNotice(
				"error",
				`子代理 ${conv.id.slice(0, 8)}（${conv.subagentType ?? "general"}）运行失败：${errMsg}`,
				`Subagent ${conv.id.slice(0, 8)} (${conv.subagentType ?? "general"}) failed: ${errMsg}`,
			);
		},
	};

	try {
		if (subDriver.createSession) {
			const sid = await subDriver.createSession();
			conv.driverSessionId = sid;
		}
		if (!isCurrent()) return;
		await universalDelivery.sendTurnPrompt(subDriver, prompt, undefined, host.guardSink(sink, isCurrent));
	} catch (err: unknown) {
		if (!isCurrent()) return;
		const msg = err instanceof Error ? err.message : String(err);
		sink.onError(msg);
	}
}

/** 读取指定子代理快照（不存在或非子代理时抛错） */
export async function getSubagentResult(host: UniversalSubagentsHost, convId: string): Promise<SubagentSnapshot> {
	const conv = host.conversations.get(convId);
	if (!conv || !conv.isSubagent) {
		throw new Error(`Subagent ${convId} not found`);
	}
	return subagentToSnapshot(conv);
}

/** 停止指定子代理并释放其独立 driver */
export async function stopSubagent(host: UniversalSubagentsHost, convId: string): Promise<void> {
	const conv = host.conversations.get(convId);
	if (!conv) return;

	conv.subagentCanceled = true;
	conv.subagentStreaming = false;
	conv.subagentState = "canceled";
	conv.updatedAt = Date.now();

	const driver = host.subagentDrivers.get(convId);
	if (driver) {
		host.subagentDrivers.delete(convId);
		try {
			await driver.abort();
			if (driver !== host.driver) {
				void Promise.resolve(driver.dispose()).catch((err) =>
					sessionLog.warn("driver_dispose_failed", { convId, err }),
				);
			}
		} catch (err) {
			sessionLog.warn("driver_dispose_failed", { convId, err });
		}
	}

	notifyWaitListeners(host.subagentWaitListeners);
	host.flushSnapshot();
	void host.refreshSessions();
}

/** 等待一组子代理全部进入终态（或超时返回当前快照） */
export async function waitSubagents(
	host: UniversalSubagentsHost,
	timeoutSeconds?: number,
	runIds?: string[],
	callerId?: string,
): Promise<SubagentSnapshot[]> {
	return waitSubagentsImpl(host.conversations, host.subagentWaitListeners, timeoutSeconds, runIds, callerId);
}

/** 等待任意子代理状态变化（供结算循环唤醒后重新判定） */
export function waitForSubagentChange(
	host: UniversalSubagentsHost,
	ids: string[],
	opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<SettleWakeReason> {
	return waitForSubagentChangeImpl(host.subagentWaitListeners, ids, opts);
}

/** 按作用域列举子代理快照 */
export function listSubagents(
	host: UniversalSubagentsHost,
	scope: "all" | "subagent" | "persistent" = "all",
): SubagentSnapshot[] {
	const snaps: SubagentSnapshot[] = [];
	for (const conv of host.conversations.values()) {
		if (!conv.isSubagent) continue;
		if (scope === "persistent" && conv.isEphemeral) continue;
		if (scope === "subagent" && !conv.isEphemeral) continue;
		snaps.push(subagentToSnapshot(conv));
	}
	return snaps;
}

/** 向子代理追加一条用户消息（排队等待其下一轮消费） */
export async function steerSubagent(host: UniversalSubagentsHost, convId: string, message: string): Promise<void> {
	const conv = host.conversations.get(convId);
	if (!conv || !conv.isSubagent) {
		throw new Error(`Subagent ${convId} not found`);
	}
	conv.messages.push({
		id: `u-${Date.now()}-${randomUUID().slice(0, 6)}`,
		role: "user",
		content: [{ type: "text", text: message }],
		timestamp: Date.now(),
	});
	conv.updatedAt = Date.now();
	if (!conv.isEphemeral) host.store.queueWrite(conv.cwd || host.cwd, conv);
	host.flushSnapshot();
}

/** 将工作负载从源子代理交接给目标子代理（记录交接链并写入目标消息） */
export async function handoffSubagent(
	host: UniversalSubagentsHost,
	fromRunId: string,
	toRunId: string,
	payload: string,
): Promise<void> {
	const fromConv = host.conversations.get(fromRunId);
	const toConv = host.conversations.get(toRunId);
	if (!toConv) {
		throw new Error(`Target subagent ${toRunId} not found`);
	}

	const now = Date.now();
	if (fromConv) {
		fromConv.subagentHandoffTo = fromConv.subagentHandoffTo ? [...fromConv.subagentHandoffTo, toRunId] : [toRunId];
		fromConv.updatedAt = now;
		if (!fromConv.isEphemeral) host.store.queueWrite(fromConv.cwd || host.cwd, fromConv);
	}
	toConv.subagentHandoffFrom = toConv.subagentHandoffFrom ? [...toConv.subagentHandoffFrom, fromRunId] : [fromRunId];

	const record: SubagentHandoffRecord = {
		fromRunId,
		toRunId,
		timestamp: now,
	};
	host.subagentHandoffs = recordSubagentHandoff(host.subagentHandoffs, record, 50);

	const fromType = fromConv?.subagentType ?? "peer";
	toConv.messages.push({
		id: `handoff-${now}-${randomUUID().slice(0, 6)}`,
		role: "user",
		content: [{ type: "text", text: formatSubagentHandoffMessage(fromType, fromRunId, payload) }],
		timestamp: now,
	});
	toConv.updatedAt = now;
	if (!toConv.isEphemeral) host.store.queueWrite(toConv.cwd || host.cwd, toConv);
	host.flushSnapshot();
}
