import type { CompactionGate, ConversationDelivery } from "../conversation-delivery.js";
import type { UiMessage } from "../protocol.js";
import type { SubagentState } from "../subagents.js";
import type { SubagentTemplate } from "../subagent-templates.js";

import type { UiTurnDiff } from "../protocol.js";

export interface UniversalConversationStats {
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage: {
		tokens: number | null;
		contextWindow: number;
		percent: number | null;
	};
}

export interface UniversalTurnTiming {
	startedAt: number;
	finishedAt?: number;
	firstTokenAt?: number;
	ttftMs?: number;
	activeGenMs?: number;
	genDurationMs?: number;
	outputTokens?: number;
	tokensPerSec?: number;
	inToolWait?: boolean;
	/** 本轮最近一次上游请求的 token 用量（用于实时展示单次请求缓存率） */
	lastRequestUsage?: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
	};
	/** 本轮全部上游请求的累计 token 用量（用于结束后展示本轮总缓存率） */
	turnUsage?: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
	};
	/** 本轮每一步上游请求的拆分明细（供实时阶段与刚结束时展示逐次调用缓存率） */
	stepUsages?: Array<{
		label: string;
		source?: "bili";
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
	}>;
	/** 本轮实时费用（USD，来自引擎流式 costSummary） */
	costUSD?: number;
}

export interface UniversalConversation {
	engine?: string;
	cwd?: string;
	id: string;
	title: string;
	/** 用户是否手动重命名过标题（为 true 时禁止引擎异步推送的自动标题覆盖） */
	titleManual?: boolean;
	/**
	 * 列表快路径（listConversationSummaries）返回的元信息对象：messages 为空数组，
	 * 真实条数放在这里。消费方取条数请用 `messageCount ?? messages.length`。
	 */
	messageCount?: number;
	/** 列表快路径携带的首条用户消息文本（摘要对象 messages 为空，显示名仍需要它） */
	firstUserText?: string;
	driverSessionId?: string;
	/** 回滚或降级分叉后标记：下一轮将从本地历史消息重建上下文并开启新的引擎会话 */
	pendingContextRebuild?: boolean;
	lastModel?: string;
	/** 会话最近一次实际使用的思考强度（新建会话按全局记忆，切回历史会话按此恢复） */
	lastThinking?: string;
	/** 会话最近一次使用的权限模式（切回历史会话时按此恢复） */
	lastPermissionMode?: string;
	agySyncedStep?: number;
	/** 上次同步时 transcript.jsonl + transcript_full.jsonl 的联合文件指纹（mtimeMs + size） */
	agyTranscriptFingerprint?: string;
	/** 外部原生会话（如 agy-*）当前仍在后台运行中（仅内存态展示用） */
	externalWorking?: boolean;
	createdAt: number;
	turnTiming?: UniversalTurnTiming | null;
	turnDiffs?: UiTurnDiff[];
	updatedAt: number;
	messages: UiMessage[];
	pinned?: boolean;
	isEphemeral?: boolean;
	parentSessionPath?: string;
	stats?: UniversalConversationStats;
	/** 投递门：压缩的「已请求 / 进行中」两相唯一真相（见 conversation-delivery.ts） */
	compaction?: CompactionGate | null;
	/** 门关时停泊、门开时排空的投递意图队列（纯内存态，不落盘） */
	delivery?: ConversationDelivery;
	/** 会话已关闭，不再接受投递（纯内存态） */
	deliveryClosed?: boolean;
	/** 从开始发送 prompt 到收到首事件或失败的 starting 窗口（纯内存态） */
	promptInFlight?: boolean;
	/** 最近一轮发起请求的真实 Web 客户端 ID（纯内存态；伪客户端/外部触发留空）。 */
	lastTurnClientId?: string;

	isSubagent?: boolean;
	subagentType?: string;
	subagentPrompt?: string;
	subagentParentId?: string;
	subagentState?: SubagentState;
	subagentStreaming?: boolean;
	subagentError?: string;
	subagentCanceled?: boolean;
	subagentTemplate?: SubagentTemplate;
	subagentModel?: string;
	subagentHandoffTo?: string[];
	subagentHandoffFrom?: string[];
}

export interface ActiveTurnState {
	userMessageId: string;
	assistantMessageId: string;
	thinkingText: string;
	assistantText: string;
	activeToolCalls: Map<
		string,
		{
			id: string;
			name: string;
			argumentsText: string;
			startTime: number;
		}
	>;
}
