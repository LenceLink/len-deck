/**
 * DSH 快照构造纯 helper（buildLightState / buildRoomSnapshot），零反向依赖。
 * 从 dsh-agent-service 抽离以压回巨型文件行数上限。
 */
import { homedir } from "node:os";
import { desktopDirWire } from "../files-service.js";
import { buildDshEngineChrome } from "../domains/engine-chrome.js";
import { computeConversationCostBreakdown } from "../domains/model-pricing.js";
import { DEFAULT_DSH_CAPABILITIES } from "../engine-capabilities.js";
import { stripTurnDiffPatches } from "../domains/session-core/snapshot-emitter.js";
import type { DshPermissionOption, ServerMessage, UiState, UiTurnDiff } from "../protocol.js";
import type { DshAgentPreset } from "./dsh-client.js";
import type { DshConversation } from "./dsh-conversation.js";
import type { DshSettings } from "./dsh-settings-host.js";
import { DSH_CONTEXT_WINDOW, estimateCost } from "./dsh-session-helpers.js";
import { dshContextUsage } from "./dsh-usage.js";
import { DSH_MODELS } from "./dsh-models-host.js";

const HOME_WIRE = homedir().replace(/\\/g, "/");
const DESKTOP_WIRE = desktopDirWire(HOME_WIRE);

/** 观战端快照身份：用于在 buildRoomSnapshot 中注入 sharedConversation。 */
export interface DshRoomSnapshotViewer {
	clientId: string;
	readOnly: boolean;
}

/** 快照构造所需的最小宿主面（DshClientSession 结构兼容）。 */
export interface DshSnapshotHost {
	readonly clientId: string;
	readonly cwd: string;
	roots: string[];
	model: string;
	modelProvider: string;
	modelDisplayName: string;
	modelVision: boolean;
	thinkingLevel: string;
	dshSettings: DshSettings;
	agentPresets: DshAgentPreset[];
	agentPresetDefault: string;
	agentPresetsAvailable: boolean;
	permissionOptions: DshPermissionOption[];
	sandboxes: { getByCwd(cwd: string): UiState["sandbox"] };
	sessionDrafts: { get(sessionId: string): UiState["draft"] };
	markerSvc: { getActionSuggestions(convId: string): UiState["actionSuggestions"] };
	version: number;
	snapRev: number;
	convs: Map<string, DshConversation>;
	readonly conv: DshConversation;
	guessSessionFile(conv: DshConversation): string | undefined;
	buildLightState(rev: number, conv?: DshConversation): Omit<UiState, "messages" | "rev"> & { rev: number };
	getTurnDiffs(conv: DshConversation): UiTurnDiff[];
	pendingQuestionForSnapshot(): NonNullable<UiState["pendingQuestion"]> | null;
	isDshConfigured(): boolean;
	presetName(id: string): string;
}

export function buildDshRoomSnapshot(
	host: DshSnapshotHost,
	convId?: string,
	viewer?: DshRoomSnapshotViewer,
): ServerMessage | null {
	const conv = convId ? host.convs.get(convId) : host.conv;
	if (!conv) return null;
	const { dshSettings, agentPresetsAvailable, agentPresets, agentPresetDefault, permissionOptions } = host;
	const pending = host.pendingQuestionForSnapshot();
	const light = host.buildLightState(host.snapRev, conv);
	const state: UiState = {
		...light,
		turnDiffs: stripTurnDiffPatches(light.turnDiffs),
		messages: [...conv.messages],
		cwd: conv.cwd || host.cwd,
		sandbox: host.sandboxes.getByCwd(conv.cwd || host.cwd) ?? null,
		// 待答问题只属于其所属会话，避免跨会话泄漏给观战端
		pendingQuestion: pending && pending.conversationId === conv.id ? pending : null,
		...(viewer && viewer.clientId !== host.clientId
			? {
					sharedConversation: {
						owner: host.clientId,
						conversationId: conv.id,
						readOnly: viewer.readOnly === true,
					},
				}
			: {}),
	};
	return {
		type: "snapshot",
		state,
		engineChrome: buildDshEngineChrome({
			settings: dshSettings,
			agentPresetsAvailable,
			agentPresets,
			agentPresetDefault,
			permissionOptions,
		}),
	};
}

export function buildDshLightState(
	host: DshSnapshotHost,
	rev: number,
	conv: DshConversation = host.conv,
): Omit<UiState, "messages" | "rev"> & { rev: number } {
	const tokens = conv.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	// 统一按 API 价格表计算费用，不再使用 DSH 内置价或上游返回的费用
	const pricingMessages: Array<{
		role: "assistant";
		model?: string;
		usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
	}> = [];
	for (const m of conv.messages) {
		if (m.role !== "assistant" || !m.usage) continue;
		pricingMessages.push({
			role: "assistant",
			model: m.model ?? host.model,
			usage: {
				inputTokens: m.usage.inputTokens ?? 0,
				outputTokens: m.usage.outputTokens ?? 0,
				cacheReadTokens: m.usage.cacheReadTokens ?? 0,
				cacheWriteTokens: m.usage.cacheWriteTokens ?? 0,
			},
		});
	}
	const costInfo = computeConversationCostBreakdown(
		{
			lastModel: host.model,
			messages: pricingMessages,
			stats: {
				// 无价格表规则时回退到 DSH 内置价，避免金额归零
				cost: estimateCost(tokens),
				tokens: {
					input: tokens.input,
					output: tokens.output,
					cacheRead: tokens.cacheRead,
					cacheWrite: tokens.cacheWrite,
				},
			},
		},
		host.model,
		host.modelProvider || "deepseek",
	);
	const stats: UiState["stats"] = {
		totalMessages: conv.messages.length,
		tokens: {
			input: tokens.input,
			output: tokens.output,
			cacheRead: tokens.cacheRead,
			cacheWrite: tokens.cacheWrite,
			total: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
		},
		cost: costInfo.total,
		costBreakdown: costInfo.breakdown
			? {
					input: costInfo.breakdown.input,
					output: costInfo.breakdown.output,
					cacheRead: costInfo.breakdown.cacheRead,
					cacheWrite: costInfo.breakdown.cacheWrite,
				}
			: null,
		contextUsage: dshContextUsage(conv.usageSeen ? tokens : null, DSH_CONTEXT_WINDOW),
	};
	const pendingQuestion = host.pendingQuestionForSnapshot();
	const convCwd = conv.cwd || host.cwd;
	return {
		clientId: host.clientId,
		cwd: convCwd,
		workspaceRoots: host.roots,
		homeDir: HOME_WIRE,
		desktopDir: DESKTOP_WIRE,
		sessionId: conv.sessionId,
		sessionFile: host.guessSessionFile(conv),
		conversationId: conv.id,
		sandbox: host.sandboxes.getByCwd(convCwd) ?? null,
		rev,
		streamingMessage: conv.streaming ? conv.streaming.toUiMessage(conv.lastEventAt, host.model, "deepseek") : null,
		isStreaming: conv.isStreaming,
		turnTiming: conv.turnTiming ?? null,
		turnDiffs: host.getTurnDiffs(conv),
		draft: host.sessionDrafts.get(conv.sessionId) ?? null,
		model: {
			id: host.model,
			name: host.modelDisplayName || (DSH_MODELS.find((m) => m.id === host.model)?.name ?? host.model),
			provider: host.modelProvider || "deepseek",
			vision: host.modelVision,
		},
		thinkingLevel: host.thinkingLevel,
		availableThinkingLevels: ["high"],
		engineCapabilities: DEFAULT_DSH_CAPABILITIES,
		agentPreset: { id: conv.agentPreset, name: host.presetName(conv.agentPreset), locked: conv.presetLocked },
		permission: conv.permissionPreset ?? null,
		queue: { steering: conv.queue.steering, followUp: conv.queue.followUp },
		pendingQuestion: pendingQuestion && pendingQuestion.conversationId === conv.id ? pendingQuestion : null,
		actionSuggestions: host.markerSvc.getActionSuggestions(conv.id) ?? null,
		tools: [],
		version: ++host.version,
		piConfigured: host.isDshConfigured(),
		piAgentInstalled: true,
		stats,
	};
}
