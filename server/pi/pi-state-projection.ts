/**
 * Pi 引擎 Layer 2：状态投影与会话列表广播协调器。
 *
 * 职责：承载轻量快照投影（buildLightState）、别处运行摘要（streamingSummariesAll）、
 * 会话列表广播（emitConversations）与历史对话切换（switchConversation）。
 * 严禁反向导入 server/agent-service.ts。
 */

import { resolve } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONV_TITLE } from "../agent-formatters.js";
import type { ClientStateStore } from "../client-state.js";
import { isUnattendedClientId } from "../client-id-utils.js";
import { compactionBanner } from "../conversation-delivery.js";
import { conversationRowKind } from "../conversation-rows.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { WorkspaceFilesHost } from "../domains/session-core/index.js";
import { computeConversationCostBreakdown } from "../domains/model-pricing.js";
import { DEFAULT_PI_CAPABILITIES } from "../engine-capabilities.js";
import type { GoalService } from "../goal-service.js";
import type { ServerLang } from "../i18n.js";
import { createLogger } from "../logger.js";
import type { MarkerService } from "../marker-service.js";
import { classifyModelError, modelErrorReport } from "../model-error.js";
import type { PlanManager } from "../plan-manager.js";
import { DESKTOP_WIRE, HOME_WIRE, type ElsewhereClientRow } from "../pi-session-helpers.js";
import type {
	ConversationSummary,
	ElsewhereRunning,
	ServerMessage,
	UiState,
	UiTurnDiff,
	WorktreeInfo,
} from "../protocol.js";
import { toQueuedPromptItems } from "../queue-utils.js";
import type { SandboxManager } from "../sandbox-service.js";
import { serializeStreamingMessage } from "../serialize.js";
import type { SettingsService } from "../settings-service.js";
import type { SubagentHandoffRecord } from "../subagent-handoff.js";
import { localizedName, PI_AGENT_PRESETS } from "../tool-manager.js";
import type { WebUIContext } from "../webui-context.js";
import type { PiHousekeeper } from "./pi-housekeeper.js";

const agentLog = createLogger("agent-service");

/** 状态投影与会话切换依赖接口（由 ClientSession 组装注入，严禁反向依赖 ClientSession 类） */
export interface PiStateProjectionDeps {
	convs: Map<string, Conversation>;
	activeId: string;
	cwd: string;
	roots: string[];
	clientId: string;
	disposed: boolean;
	sandboxes: SandboxManager;
	worktreeInfo: WorktreeInfo | null;
	markerSvc: MarkerService;
	planManager: PlanManager;
	settingsSvc: SettingsService;
	subagentHandoffs: SubagentHandoffRecord[];
	piHousekeeper: PiHousekeeper;
	stateStore: ClientStateStore;
	webUi: WebUIContext;
	files: WorkspaceFilesHost;
	goalSvc: GoalService;
	setActiveId: (id: string) => void;
	setCwd: (cwd: string) => void;
	setRoots: (roots: string[]) => void;
	getConv: () => Conversation;
	getLang: () => ServerLang;
	sessionStats: (session: AgentSession) => ReturnType<AgentSession["getSessionStats"]>;
	currentBaseTokens: (conv: Conversation) => number | null;
	getEffectiveContextTokens: (conv: Conversation) => number;
	hasSettledAssistantUsage: (conv: Conversation) => boolean;
	isBlankConversation: (conv: Conversation) => boolean;
	activeSoftCap: (contextWindow: number) => number | null;
	contextCategories: (conv: Conversation, tokens: number) => UiState["stats"]["contextUsage"]["categories"];
	completionPending: (conv: Conversation) => boolean;
	getTurnDiffs: (conv: Conversation) => UiTurnDiff[];
	getAvailableThinkingLevels: (session: AgentSession) => string[];
	parkedUserPrompts: (conv: Conversation) => string[];
	pendingQuestionForSnapshot: (conv: Conversation) => UiState["pendingQuestion"];
	pendingApprovalForSnapshot: (conv: Conversation) => UiState["pendingApproval"];
	pendingApprovalsForSnapshot: () => NonNullable<UiState["pendingApprovals"]>;
	draftForSnapshot: (conv: Conversation) => UiState["draft"];
	nextVersion: () => number;
	isPiConfigured: () => boolean;
	isPiCliInstalled: () => boolean;
	conversationStreaming: (conv: Conversation) => boolean;
	getPendingQuestionForConv: (convId: string) => { id: string; title?: string } | undefined;
	localParentId: (conv: Conversation) => string | undefined;
	notifyConversationCompletion: (conv: Conversation) => void;
	drainDeliveries: (conv: Conversation) => Promise<void>;
	listPeerStreamingConversations?: () => ConversationSummary[];
	onLocalConversations?: (conversations: ConversationSummary[]) => void;
	listExternalRunning?: () => ElsewhereRunning[];
	subagentRunOutcome: (conv: Conversation) => { error?: string; canceled?: boolean };
	isWaitingOnUser: (conversationId: string) => boolean;
	getLastRunningSig: () => string;
	setLastRunningSig: (sig: string) => void;
	onRunningChanged?: () => void;
	emitQuestionQueue: () => void;
	emit: (msg: ServerMessage) => void;
	isTranscriptStaleForConv: (conv: Conversation, targetPath: string) => boolean;
	isConversationBusyForReload: (conv: Conversation) => boolean;
	switchSession: (path: string) => Promise<void>;
	refreshTranscriptSig: (conv: Conversation) => void;
	displaceActive: () => Conversation | null;
	removeConversation: (id: string, runtimeDisposed?: boolean) => void;
	flushSnapshot: (forceFull?: boolean) => void;
	emitConversations: () => void;
	pushTerminals: () => void;
	pushSlashCommands: () => void;
	restoreProjectProviderKeysForCwd: (cwd: string) => Promise<void>;
	restoreProjectModelForCwd: (cwd: string) => Promise<void>;
	applyCwdSideEffects: (abs: string) => void;
	notifyConversationChanged: () => void;
	pushSettings: () => void;
}

/** 轻量快照投影（完整等价迁出 ClientSession.buildLightState） */
export function runPiBuildLightState(
	deps: PiStateProjectionDeps,
	rev: number,
	withDraft = false,
	conv = deps.getConv(),
): Omit<UiState, "messages" | "rev"> & { rev: number } {
	const state = conv.session.agent.state;
	const model = state.model;
	let stats: UiState["stats"] = {
		totalMessages: 0,
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		cost: 0,
		contextUsage: { tokens: null, contextWindow: 0, percent: null },
	};
	try {
		const s = deps.sessionStats(conv.session);
		// 统一按 API 价格表计算费用，忽略 Pi SDK 基于 models.json cost 字段算出的驱动值
		const pricingMessages: Array<{
			role: "assistant";
			model?: string;
			usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
		}> = [];
		for (const m of state.messages) {
			if (m.role !== "assistant" || !m.usage) continue;
			pricingMessages.push({
				role: "assistant",
				model: m.model ?? model?.id,
				usage: {
					inputTokens: m.usage.input ?? 0,
					outputTokens: m.usage.output ?? 0,
					cacheReadTokens: m.usage.cacheRead ?? 0,
					cacheWriteTokens: m.usage.cacheWrite ?? 0,
				},
			});
		}
		const costInfo = computeConversationCostBreakdown(
			{ lastModel: model?.id, messages: pricingMessages, stats: { cost: s.cost, tokens: s.tokens } },
			model?.id,
			model?.provider,
		);
		stats = {
			totalMessages: s.totalMessages,
			tokens: s.tokens,
			cost: costInfo.total,
			costBreakdown: costInfo.breakdown
				? {
						input: costInfo.breakdown.input,
						output: costInfo.breakdown.output,
						cacheRead: costInfo.breakdown.cacheRead,
						cacheWrite: costInfo.breakdown.cacheWrite,
					}
				: null,
			contextUsage: (() => {
				const cu = s.contextUsage;
				if (!cu || cu.contextWindow <= 0) return stats.contextUsage;
				deps.currentBaseTokens(conv);
				const effectiveTokens = deps.getEffectiveContextTokens(conv);
				const isEstimated =
					cu.tokens != null && !deps.hasSettledAssistantUsage(conv) && !deps.isBlankConversation(conv);
				return {
					tokens: effectiveTokens,
					contextWindow: cu.contextWindow,
					percent: (effectiveTokens / cu.contextWindow) * 100,
					estimated: isEstimated,
					softCap: deps.activeSoftCap(cu.contextWindow),
					categories: deps.contextCategories(conv, effectiveTokens),
				};
			})(),
		};
	} catch {}
	let streamingMessage = state.streamingMessage ? serializeStreamingMessage(state.streamingMessage) : null;
	if (streamingMessage?.stopReason === "error") {
		// 重试窗口里的流式错误不出错气泡（等重试结果）：原文与它的分类投影一起收起来，不留半状态。
		streamingMessage = { ...streamingMessage, errorMessage: undefined, errorInfo: undefined };
	}
	return {
		clientId: deps.clientId,
		...(conv.lastTurnClientId ? { lastTurnClientId: conv.lastTurnClientId } : {}),
		cwd: deps.cwd,
		workspaceRoots: deps.roots,
		homeDir: HOME_WIRE,
		desktopDir: DESKTOP_WIRE,
		sessionId: conv.session.sessionId,
		sessionFile: conv.session.sessionFile,
		conversationId: conv.id,
		sharedConversation: null,
		isEphemeral: !!conv.isEphemeral,
		...(conv.nativeCli ? { nativeCli: conv.nativeCli } : {}),
		sandbox: deps.sandboxes?.getByCwd(conv.cwd) ?? null,
		worktree: conv.cwd === deps.cwd ? (deps.worktreeInfo ?? null) : null,
		rev,
		streamingMessage,
		isStreaming: conv.session.isStreaming,
		completionPending: deps.completionPending(conv),
		turnTiming: conv.turnTiming ?? null,
		turnDiffs: deps.getTurnDiffs(conv),
		model: model
			? {
					id: model.id,
					name: model.name,
					provider: model.provider,
					vision: model.input?.includes("image") ?? false,
				}
			: null,
		thinkingLevel: state.thinkingLevel,
		availableThinkingLevels: deps.getAvailableThinkingLevels(conv.session),
		queue: (() => {
			const parked = deps.parkedUserPrompts(conv);
			const followUp = parked.length > 0 ? [...conv.queueFollowUp, ...parked] : conv.queueFollowUp;
			const followUpEntries =
				parked.length > 0
					? [
							...toQueuedPromptItems(conv.queuedFollowUpEntries ?? []),
							...parked.map((text, idx) => ({ id: `parked:${idx}:${text.slice(0, 24)}`, text })),
						]
					: toQueuedPromptItems(conv.queuedFollowUpEntries ?? []);
			return {
				steering: conv.queueSteering,
				followUp,
				entries: {
					steering: toQueuedPromptItems(conv.queuedSteeringEntries ?? []),
					followUp: followUpEntries,
				},
			};
		})(),
		errorMessage: state.errorMessage,
		retry: conv.retryState ?? null,
		compaction: compactionBanner(conv.compaction),
		pendingQuestion: deps.pendingQuestionForSnapshot(conv),
		actionSuggestions: deps.markerSvc.getActionSuggestions(conv.id) ?? null,
		pendingApproval: deps.pendingApprovalForSnapshot(conv),
		pendingApprovals: deps.pendingApprovalsForSnapshot(),
		plan: deps.planManager.getPlan(conv.id) ?? null,
		planMode: conv?.planMode === true,
		delegateMode: conv?.delegateMode === true,
		delegateConvId: conv?.delegateConvId ?? null,
		subagentHandoffs: deps.subagentHandoffs.length > 0 ? [...deps.subagentHandoffs] : undefined,
		agentPreset: conv
			? {
					id: conv.agentPreset ?? "standard",
					name: localizedName(
						PI_AGENT_PRESETS.find((p) => p.id === conv.agentPreset),
						deps.getLang(),
						"全功能",
					),
					locked: conv.presetLocked || !deps.isBlankConversation(conv),
				}
			: null,
		bot: conv?.botId ? { id: conv.botId, name: conv.botName ?? conv.botId } : null,
		permission: conv
			? (conv.permissionPreset ?? deps.settingsSvc.current.defaultPermissionPreset ?? "workspace-write-never")
			: null,
		...(withDraft ? { draft: deps.draftForSnapshot(conv) } : {}),
		engineCapabilities: DEFAULT_PI_CAPABILITIES,
		tools: state.tools.map((t) => t.name),
		version: deps.nextVersion(),
		piConfigured: deps.isPiConfigured(),
		piAgentInstalled: deps.isPiCliInstalled(),
		stats,
	};
}

/** 会话是否应出现在运行中列表（完整等价迁出 ClientSession.shownInRunningList） */
function shownInRunningList(deps: PiStateProjectionDeps, conv: Conversation): boolean {
	if (conv.listed || conv.nativeCli) return true;
	if (conv.id !== deps.activeId) return false;
	if (conv.title !== DEFAULT_CONV_TITLE) return true;
	try {
		return conv.session.getSessionStats().totalMessages > 0;
	} catch {
		return false;
	}
}

/** 别处运行摘要（完整等价迁出 ClientSession.streamingSummariesAll） */
export function runPiStreamingSummariesAll(deps: PiStateProjectionDeps): ElsewhereClientRow[] {
	if (deps.clientId?.startsWith("canvas:") || deps.clientId?.startsWith("canvas-")) {
		return [];
	}
	// 无人值守持有方（定时任务 / 插件 / 设备任务）没人给它开浏览器，子代理行只能靠
	// 「别处运行中」列表透出去；普通浏览器持有方的子代理仍由自己的对话列表负责，
	// 不往别处列表重复推。
	const exposeSubagents = isUnattendedClientId(deps.clientId ?? "");
	const out: ElsewhereClientRow[] = [];
	const seenFiles = new Set<string>();
	for (const conv of deps.convs.values()) {
		const streaming = deps.conversationStreaming(conv);
		// issue #964：浏览器持有方也要能看到「正在跑的子代理」，否则左栏只有计数没有行。
		// 非流式的子代理仍不往别处列表推（不要让历史子代理刷屏）。
		if (conv.isSubagent && !exposeSubagents && !streaming) continue;
		if (!streaming && !shownInRunningList(deps, conv)) continue;
		const pq = deps.getPendingQuestionForConv(conv.id);
		let sessionFile: string | undefined;
		try {
			sessionFile = conv.session.sessionFile ? resolve(conv.session.sessionFile) : undefined;
		} catch {
			sessionFile = undefined;
		}
		if (sessionFile) {
			if (seenFiles.has(sessionFile)) continue;
			seenFiles.add(sessionFile);
		}
		const parentId = conv.isSubagent ? deps.localParentId(conv) : undefined;
		out.push({
			title: conv.title,
			cwd: conv.cwd,
			isStreaming: streaming,
			convId: conv.id,
			independent: conv.independent !== false,
			forked: Boolean(conv.forkFrom || conv.forkedFromSessionPath),
			hasQuestion: !!pq,
			isSubagent: !!conv.isSubagent,
			...(parentId ? { parentId } : {}),
			...(pq?.title ? { questionTitle: pq.title } : {}),
			...(sessionFile ? { sessionFile } : {}),
			activity: Math.max(conv.lastActiveAt || 0, conv.lastSdkEventAt || 0),
		});
	}
	return out;
}

/** 会话列表广播（完整等价迁出 ClientSession.emitConversations） */
export function runPiEmitConversations(deps: PiStateProjectionDeps): void {
	for (const conv of deps.convs.values()) {
		deps.notifyConversationCompletion(conv);
		// 对账兜底：门开着的对话，把排队中的意图推一把（drain 幂等且自带重入保护）。
		if (conv.delivery?.size) void deps.drainDeliveries(conv);
	}
	const conversations: ConversationSummary[] = [];
	const visibleParents = new Set(
		[...deps.convs.values()]
			.filter((conv) => conv.listed)
			.map((conv) => deps.localParentId(conv))
			.filter(Boolean),
	);
	const peerStreaming = deps.listPeerStreamingConversations?.() ?? [];
	const peerStreamingFiles = new Set<string>();
	const peerStreamingSessionIds = new Set<string>();
	for (const p of peerStreaming) {
		if (p.sessionFile) {
			try {
				peerStreamingFiles.add(resolve(p.sessionFile));
			} catch {
				peerStreamingFiles.add(p.sessionFile);
			}
		}
		if (p.sessionId) peerStreamingSessionIds.add(p.sessionId);
	}
	const localCoveredIds = new Set<string>();
	const localCoveredFiles = new Set<string>();
	const localCoveredSessionIds = new Set<string>();
	for (const conv of deps.convs.values()) {
		if (!shownInRunningList(deps, conv) && !visibleParents.has(conv.id)) continue;
		let messageCount = 0;
		let isStreaming = false;
		let sessionId: string | undefined;
		let sessionFile: string | undefined;
		try {
			messageCount = conv.session.getSessionStats().totalMessages;
			isStreaming = conv.session.isStreaming;
			sessionId = conv.session.sessionId;
			sessionFile = conv.session.sessionFile;
		} catch {}
		const normFile = sessionFile
			? (() => {
					try {
						return resolve(sessionFile);
					} catch {
						return sessionFile;
					}
				})()
			: undefined;
		if (!isStreaming) {
			if ((normFile && peerStreamingFiles.has(normFile)) || (sessionId && peerStreamingSessionIds.has(sessionId))) {
				isStreaming = true;
			}
		}
		localCoveredIds.add(conv.id);
		if (normFile) localCoveredFiles.add(normFile);
		if (sessionId) localCoveredSessionIds.add(sessionId);
		const completionPending = deps.completionPending(conv);
		const parentId = deps.localParentId(conv);
		const pendingQuestion = deps.getPendingQuestionForConv(conv.id);
		const subagentOutcome = conv.isSubagent ? deps.subagentRunOutcome(conv) : {};
		let modified = sessionFile ? deps.piHousekeeper.conversationFileMtime(sessionFile) : undefined;
		const headerTs = Date.parse(conv.session?.sessionManager?.getHeader?.()?.timestamp ?? "");
		const createdAt = Number.isFinite(headerTs) ? headerTs : undefined;
		if (conv.nativeCli) {
			const cliTime = Math.max(conv.nativeCli.status?.lastActivityAt ?? 0, conv.nativeCli.status?.updatedAt ?? 0);
			if (cliTime > 0) modified = Math.max(modified ?? 0, cliTime);
		}
		conversations.push({
			id: conv.id,
			rowKind: conversationRowKind({
				isStreaming,
				completionPending,
				hasQuestion: Boolean(pendingQuestion),
				isSubagent: !!conv.isSubagent,
				parentId,
				pinned: conv.pinned,
				isEphemeral: conv.isEphemeral,
				nativeCli: conv.nativeCli,
				hasHistoryRow: Boolean(sessionFile),
				forceOpen: visibleParents.has(conv.id),
			}),
			...(conv.nativeCli ? { nativeCli: conv.nativeCli } : {}),
			independent: conv.independent !== false,
			title: conv.title,
			cwd: conv.cwd,
			messageCount,
			isStreaming,
			completionPending,
			...(conv.lastTurnClientId ? { lastTurnClientId: conv.lastTurnClientId } : {}),
			isSubagent: !!conv.isSubagent,
			...(conv.isEphemeral ? { isEphemeral: true as const } : {}),
			...(sessionId ? { sessionId } : {}),
			...(sessionFile ? { sessionFile } : {}),
			...(createdAt ? { createdAt } : {}),
			...(modified ? { modified } : {}),
			...(conv.isSubagent ? subagentOutcome : {}),
			...(subagentOutcome.error ? { errorInfo: modelErrorReport(classifyModelError(subagentOutcome.error)) } : {}),
			...(conv.subagentEvidence ? { subagentVerdict: conv.subagentEvidence.verdict } : {}),
			...(pendingQuestion
				? { hasQuestion: true as const, questionId: pendingQuestion.id, questionTitle: pendingQuestion.title }
				: {}),
			parentId,
			model: conv.session.model
				? `${conv.session.model.provider}/${conv.session.model.id}`
				: (conv.subagentTemplate?.model ?? undefined),
			thinkingLevel: conv.session.thinkingLevel ?? conv.subagentThinking ?? undefined,
			...(conv.pinned ? { pinned: true as const } : {}),
			...(conv.terminals.countUserBlockingLive() > 0 ? { hasUserTerminals: true as const } : {}),
			...(conv.forkFrom ? { forkFrom: conv.forkFrom } : {}),
			...(conv.forkFrom || conv.forkedFromSessionPath ? { forked: true as const } : {}),
			// 私聊 = 普通对话 + Bot 身份：左栏/头部据此显示是谁，并高亮「智能体」区那一行。
			...(conv.botId ? { botId: conv.botId } : {}),
			...(conv.botName ? { botName: conv.botName } : {}),
		});
	}
	// 直报纯本地会话列表（不含对端流式会话），供服务端全局运行态注册表使用
	deps.onLocalConversations?.(conversations.slice());
	// 补充其他客户端正在流式运行的普通 Pi 会话（piElsewhereEnabled 关闭时启用，不与本端已有条目重复）
	for (const p of peerStreaming) {
		const normFile = p.sessionFile
			? (() => {
					try {
						return resolve(p.sessionFile);
					} catch {
						return p.sessionFile;
					}
				})()
			: undefined;
		if (localCoveredIds.has(p.id)) continue;
		if (normFile && localCoveredFiles.has(normFile)) continue;
		if (p.sessionId && localCoveredSessionIds.has(p.sessionId)) continue;
		conversations.push(p);
	}
	try {
		const sig = JSON.stringify(
			[...deps.convs.values()]
				.filter((c) => deps.conversationStreaming(c) || (!c.isSubagent && shownInRunningList(deps, c)))
				.map((c) => {
					let sf = "";
					try {
						sf = c.session.sessionFile ?? "";
					} catch {}
					return `${c.id}:${deps.conversationStreaming(c) ? 1 : 0}:${deps.isWaitingOnUser(c.id) ? 1 : 0}:${c.title || ""}:${sf}`;
				})
				.sort(),
		);
		if (sig !== deps.getLastRunningSig()) {
			deps.setLastRunningSig(sig);
			deps.onRunningChanged?.();
		}
	} catch {}
	deps.emitQuestionQueue();
	const elsewhere = deps.listExternalRunning?.() ?? [];
	deps.emit({
		type: "conversations",
		conversations,
		activeId: deps.activeId,
		...(elsewhere.length > 0 ? { elsewhere } : {}),
	});
}

/** 历史对话切换（完整等价迁出 ClientSession.switchConversation） */
export async function runPiSwitchConversation(deps: PiStateProjectionDeps, id: string): Promise<void> {
	const existing = deps.convs.get(id);
	if (existing) {
		let sessionFile = "";
		try {
			sessionFile = existing.session.sessionFile ?? "";
		} catch {}
		// 文件被外部追加（如 pi-delegate 恢复写入）后，内存会话已陈旧：重载磁盘再切换。
		if (
			sessionFile &&
			deps.isTranscriptStaleForConv(existing, resolve(sessionFile)) &&
			!deps.isConversationBusyForReload(existing)
		) {
			await deps.switchSession(sessionFile);
			return;
		}
	}
	if (id === deps.activeId) {
		deps.flushSnapshot(true);
		deps.emit({
			type: "transition_progress",
			kind: "conversation",
			target: id,
			phase: "done",
			progress: 100,
			text: "对话切换完成",
			textEn: "Conversation switched",
		});
		return;
	}
	if (!deps.convs.has(id)) {
		agentLog.warn("conversation_switch_missing", { convId: id });
		deps.emit({
			type: "transition_progress",
			kind: "conversation",
			target: id,
			phase: "error",
			progress: 100,
			text: "对话已不存在或已结束",
			textEn: "Conversation no longer exists or has finished",
		});
		deps.flushSnapshot();
		return;
	}
	// 离开当前会话前记录其自身写入后的磁盘指纹，避免把本端写入误判为外部变化。
	if (deps.activeId && deps.activeId !== id) deps.refreshTranscriptSig(deps.getConv());
	const displaced = deps.displaceActive();
	deps.setActiveId(id);
	const newCwd = deps.getConv().cwd;
	const cwdChanged = newCwd !== deps.cwd;
	if (displaced) deps.removeConversation(displaced.id);
	deps.getConv().promptedSinceActive = false;
	deps.getConv().lastActiveAt = Date.now();
	deps.webUi.refresh();
	deps.emitConversations();
	deps.goalSvc.emitGoalStatus();
	deps.pushTerminals();

	if (cwdChanged) {
		deps.setCwd(newCwd);
		deps.files.unwatchGit();
		deps.setRoots(deps.stateStore.getWorkspaceRoots(deps.clientId, newCwd));
	}

	deps.flushSnapshot();
	deps.emit({
		type: "transition_progress",
		kind: "conversation",
		target: id,
		phase: "done",
		progress: 100,
		text: "对话切换完成",
		textEn: "Conversation switched",
	});

	void deps.pushSlashCommands();
	if (cwdChanged) {
		{
			const convId = id;
			void (async () => {
				try {
					await deps.restoreProjectProviderKeysForCwd(newCwd);
					if (deps.disposed || deps.activeId !== convId || deps.cwd !== newCwd) return;
					await deps.restoreProjectModelForCwd(newCwd);
					if (deps.disposed || deps.activeId !== convId || deps.cwd !== newCwd) return;
					deps.flushSnapshot();
				} catch (err) {
					agentLog.warn("project_restore_failed", { convId, cwd: newCwd, err });
				}
			})();
		}
		deps.applyCwdSideEffects(newCwd);
	}
	agentLog.info("conversation_switch", { convId: id, cwd: newCwd, cwdChanged });
	deps.notifyConversationChanged();
	deps.pushSettings();
}
