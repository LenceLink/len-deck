/** DSH 对话运行时结构（从 dsh-agent-service.ts 外迁，控制主文件行数基线）。 */
import type { ConversationDelivery } from "../conversation-delivery.js";
import type { GoalStatus, UiMessage, UiState } from "../protocol.js";
import type { TerminalManager } from "../terminals.js";
import type { DshTurnMetricTracker } from "./dsh-metrics.js";
import type { DshStreamAccumulator } from "./dsh-serialize.js";

export interface DshConversation {
	id: string;
	sessionId: string;
	sessionFile?: string;
	agentPreset: string;
	presetLocked: boolean;
	assignedGen: number;
	permissionPreset: string | null;
	fromDisk?: boolean;
	dsGoal: {
		id: string;
		revision: number;
		phase: string;
		objective: string;
		maxGoalRounds: number;
		roundsStarted: number;
		blockedReason?: string;
	} | null;
	goal: GoalStatus;
	turnWaiter?: {
		resolve: () => void;
		reject: (err: Error) => void;
	};
	title: string;
	cwd: string;
	createdAt: number;
	messages: UiMessage[];
	messageIds: Set<string>;
	streaming: DshStreamAccumulator | null;
	isStreaming: boolean;
	/** 已提交提示词、runtime 首事件/轮次尚未落定（starting 门相）。 */
	promptInFlight?: boolean;
	turnTiming?: UiState["turnTiming"];
	queue: { steering: string[]; followUp: string[] };
	delivery?: ConversationDelivery;
	deltaSeq: number;
	lastEventAt: number;
	listed: boolean;
	promptedSinceActive: boolean;
	terminals: TerminalManager;
	metrics: DshTurnMetricTracker;
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
	usageSeen: boolean;
	liveChunks: boolean;
	streamAnchor: number;
	streamTurn: number;
}
