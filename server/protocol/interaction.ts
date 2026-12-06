/** 交互协议域：提问、审批、计划状态。 */

export interface UiQuestionOption {
	label: string;
	description?: string;
	preview?: string;
	recommended?: boolean;
}

export interface UiQuestion {
	id: string;
	question: string;
	detail?: string;
	header?: string;
	options?: UiQuestionOption[];
	multiSelect?: boolean;
	dependsOn?: {
		questionId: string;
		value?: string | string[];
	};
	optionsMap?: Record<string, UiQuestionOption[]>;
}

export interface DeviceTaskInteractionBinding {
	taskId: string;
	attemptId: string;
	roomId: string;
	botId: string;
	deviceId: string;
}

export interface DeviceTaskInteraction extends DeviceTaskInteractionBinding {
	id: string;
	kind: "question" | "approval";
	createdAt: number;
	deadline?: number;
	questions?: UiQuestion[];
	toolName?: string;
	paramsPreview?: string;
	reason?: string;
}

export interface DeviceTaskInteractionAnswer {
	taskId: string;
	attemptId: string;
	interactionId: string;
	answers?: QuestionAnswer[];
	cancelled?: boolean;
	decision?: "approve" | "deny";
}

export interface QuestionAnswer {
	id: string;
	selected: string[];
	custom?: string;
}

export interface UiPendingQuestion {
	owner?: string;
	global?: boolean;
	createdAt?: number;
	id: string;
	questions: UiQuestion[];
	deadline?: number;
	conversationId?: string;
	conversationTitle?: string;
}

export interface UiQueuedQuestion extends UiPendingQuestion {
	owner: string;
	rootConversationId?: string;
	createdAt: number;
	audience?: "user" | "parent";
	/** Project directory of the source conversation; cross-project rows are labelled with it. */
	cwd?: string;
}

export interface UiActionSuggestion {
	id: string;
	label: string;
	prompt: string;
}

export interface UiApprovalCategory {
	id: string;
	label: string;
	labelEn: string;
}

export interface UiApprovalRule {
	id: string;
	enabled: boolean;
	tools: string[];
	field: "command" | "path" | "params";
	match: "regex" | "glob" | "contains" | "prefix" | "outside_workspace";
	value: string;
	action: "ask" | "deny" | "allow";
	label: string;
	labelEn?: string;
	reason?: string;
	reasonEn?: string;
	categoryId?: string;
	builtin?: boolean;
}

export interface UiApprovalPolicyState {
	conversationId?: string;
	allowAll: boolean;
	categories: UiApprovalCategory[];
}

export interface UiApprovalHit {
	ruleId: string;
	label: string;
	labelEn?: string;
	field: "command" | "path" | "params";
	index: number;
	length: number;
	text: string;
}

export interface UiToolApproval {
	owner?: string;
	global?: boolean;
	id: string;
	createdAt?: number;
	toolCallId: string;
	toolName: string;
	params: Record<string, unknown> | unknown;
	reason?: string;
	reasonEn?: string;
	category?: UiApprovalCategory;
	hits?: UiApprovalHit[];
	parentTool?: string;
	conversationId?: string;
	conversationTitle?: string;
	/** Engine-issued approval (e.g. Claude Code) that has no durable rule store behind it:
	 *  the dialog must not offer "always allow for this conversation", because answering it
	 *  once cannot persist anything. */
	scopeless?: boolean;
	/** 底层引擎不支持在审批时修改工具参数（如 CodeBuddy ACP）：弹窗隐藏「修改并放行」并将参数框设为只读 */
	disableEdit?: boolean;
}

export type PlanStepStatus = "pending" | "in_progress" | "done" | "failed";

export interface PlanStep {
	id: string;
	title: string;
	status: PlanStepStatus;
	description?: string;
}

export interface PlanState {
	steps: PlanStep[];
	activeStepId?: string | null;
	updatedAt?: number;
	/**
	 * `plans.json` 这份缓存镜像自哪条转录事件（issue #979）。
	 * 只作游标：真值仍是会话转录里的 `plan/update` 事件；游标不在当前分支时缓存判废。
	 */
	sourceEntryId?: string;
}
