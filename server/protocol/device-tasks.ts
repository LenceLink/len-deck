/** 设备中心协议域（一）：设备任务生命周期、租约、产物与工作契约、任务日志与上报。 */
import type { PlanStep } from "./interaction.js";
import type { DeviceTaskBlockReason } from "./workspace.js";

export interface DeviceTaskActivity {
	phase: "model" | "tool" | "waiting";
	text?: string;
	toolName?: string;
}

export interface DeviceTaskProgress extends DeviceTaskActivity {
	taskId: string;
	botId: string;
	attemptId: string;
	sequence: number;
}

export interface DeviceTaskPlanReadyFrame {
	type: "task_plan_ready";
	taskId: string;
	botId: string;
	attemptId: string;
	plan: {
		state: "ready";
		steps: PlanStep[];
		summary?: string;
	};
}

export interface DeviceTaskPlanAckFrame {
	type: "task_plan_ack";
	taskId: string;
	botId: string;
	attemptId: string;
	accepted: boolean;
}

export type DeviceTaskEventKind =
	| "user_message"
	| "bot_request"
	| "bot_reply"
	| "worker_result"
	| "execution_started"
	| "execution_completed"
	| "execution_failed"
	| "execution_interrupted"
	| "attention_requested"
	| "attention_resolved"
	| "delivery_recorded"
	| "review_recorded"
	| "conversation_closed"
	| "task_updated";

export interface DeviceTaskEvent {
	id: string;
	sequence: number;
	type: DeviceTaskEventKind;
	taskId?: string;
	sourceId: string;
	createdAt: number;
	text?: string;
}

export interface DeviceTaskReportedProgress {
	taskId: string;
	botId: string;
	updatedAt: number;
	provenance: "bot_reported";
	constraints: string[];
	progress: string;
	blockers: string[];
	nextSteps: string[];
}

export interface DeviceTaskState {
	revision: number;
	objective: string;
	currentTaskId: string;
	phase: "queued" | "running" | "waiting" | "completed" | "failed" | "interrupted" | "closed";
	latestRequest?: { taskId: string; sourceId: string; text: string };
	blocker?: { attentionId: string; taskId: string; question: string };
	lastOutcome?: { taskId: string; status: "completed" | "failed" | "interrupted"; text?: string };
	decisions: {
		attentionId: string;
		messageId: string;
		taskId: string;
		question?: string;
		answer?: string;
		questionTruncated?: boolean;
		answerTruncated?: boolean;
	}[];
	artifacts: { deliveryId: string; taskId: string }[];
	reported?: DeviceTaskReportedProgress;
}

export interface DeviceTaskUpdateRequest {
	sourceBotId: string;
	parentTaskId: string;
	expectedRevision: number;
	constraints?: string[];
	progress?: string;
	blockers?: string[];
	nextSteps?: string[];
}

export interface DeviceTaskStateResponse {
	taskState: DeviceTaskState;
	events: DeviceTaskEvent[];
}

export interface DeviceTaskClaim {
	taskId: string;
	attemptId: string;
	botId: string;
	leaseToken?: string;
	leaseGeneration?: number;
}

export interface DeviceTaskClaimResult {
	taskId: string;
	attemptId: string;
	accepted: boolean;
	reason?: string;
}

export interface DeviceTaskLeaseRenew {
	taskId: string;
	attemptId: string;
	botId: string;
	leaseToken?: string;
	leaseGeneration?: number;
	activitySequence?: number;
	hasActivity: boolean;
}

export interface DeviceTaskLeaseResult {
	taskId: string;
	attemptId: string;
	accepted: boolean;
	reason?: string;
}

export type DeviceExecutionMode = "chat" | "code";

export interface DeviceArtifactProducer {
	deviceId: string;
	botId: string;
	taskId: string;
	attemptId: string;
	contractDigest?: string;
	manifestDigest?: string;
}

export interface DeviceArtifactBaseline {
	repositoryId: string;
	commit: string;
}

export interface DeviceArtifact {
	id: string;
	digest: string;
	producer: DeviceArtifactProducer;
	baseline?: DeviceArtifactBaseline;
	inputTree?: string;
	outputTree?: string;
	patchBase64?: string;
	patchSha256?: string;
	createdAt: number;
}

export interface DeviceWorkContractInput {
	id?: string;
	revision?: number;
	executionMode?: DeviceExecutionMode;
	goal?: string;
	constraints?: string[];
	acceptanceCriteria?: string[];
	baseline?: DeviceArtifactBaseline;
	inputArtifacts?: DeviceArtifact[];
}

export interface DeviceWorkContract {
	id: string;
	revision: number;
	digest: string;
	executionMode: DeviceExecutionMode;
	goal: string;
	constraints?: string[];
	acceptanceCriteria?: string[];
	baseline?: DeviceArtifactBaseline;
	inputArtifacts?: DeviceArtifact[];
	createdAt?: number;
}

export interface ContextManifest {
	version: 1;
	digest: string;
	contractId: string;
	contractRevision: number;
	contractDigest: string;
	executionPolicy?: { deviceId: string; botId: string; botRevision: number };
	context: unknown;
	taskState?: unknown;
	inputs?: unknown;
	policyRef?: string;
	truncationBudget?: number;
	createdAt: number;
}

export interface DeviceTaskEventFrame {
	type: "task_event";
	taskId: string;
	botId: string;
	attemptId: string;
	status: "running" | "completed" | "failed" | "interrupted";
	leaseToken?: string;
	leaseGeneration?: number;
	report?: string;
	error?: string;
	reportMetadata?: DeviceTaskReportMetadata;
	fingerprint?: string;
	artifact?: DeviceArtifact;
	executionCompleted?: boolean;
	artifactProduced?: boolean;
}

export type DeviceTaskResultRejectReasonCode = "terminal_conflict" | "attempt_expired" | "legacy_lease_missing";

export interface DeviceTaskResultAck {
	taskId: string;
	attemptId: string;
	status: "completed" | "failed" | "interrupted";
	fingerprint?: string;
	accepted: boolean;
	reason?: string;
	permanent?: boolean;
	reasonCode?: DeviceTaskResultRejectReasonCode;
	contractDigest?: string;
	manifestDigest?: string;
	artifactDigest?: string;
}

export interface DeviceTaskResultAckFrame extends DeviceTaskResultAck {
	type: "task_result_ack";
}

export interface DeviceTaskToolLifecycleFrame {
	type: "task_tool_lifecycle";
	taskId: string;
	botId: string;
	attemptId: string;
	sequence?: number;
	toolName: string;
	phase: "start" | "progress" | "end" | "failed";
	callId?: string;
	summary?: string;
	parametersPreview?: Record<string, unknown>;
	outputSnippet?: string;
	durationMs?: number;
}

export interface DeviceTaskJournalEntry {
	id: string;
	sequence: number;
	timestamp: number;
	taskId: string;
	botId: string;
	attemptId: string;
	type: "progress" | "tool_start" | "tool_progress" | "tool_end" | "tool_failed" | "status" | "error";
	phase?: "queued" | "running" | "waiting" | "completed" | "failed" | "interrupted";
	toolName?: string;
	toolCallId?: string;
	summary?: string;
	output?: string;
	parametersPreview?: Record<string, unknown>;
	reason?: string;
	metadata?: Record<string, string | number | boolean>;
}

export interface DeviceTaskJournalPage {
	taskId: string;
	items: DeviceTaskJournalEntry[];
	nextCursor?: string;
	hasMore: boolean;
	totalEvents: number;
	truncated: boolean;
	droppedCount: number;
	cursorExpired?: boolean;
	corrupted?: boolean;
	journalUnavailable?: boolean;
}

export interface DeviceTaskReportLocation {
	role: "hub" | "device";
	reportRef: string;
}

export interface DeviceTaskReportMetadata {
	sha256?: string;
	totalBytes: number;
	missing: boolean;
	rejected: boolean;
	uploadPending: boolean;
	publicError?: "report_quota_exceeded" | "report_missing" | "report_upload_pending";
}

export interface DeviceTaskReportMeta {
	taskId: string;
	attemptId: string;
	roomId: string;
	accountId: string;
	createdAt: number;
	updatedAt: number;
	totalBytes: number;
	totalChunks: number;
	receivedChunks: number;
	storageLocation: DeviceTaskReportLocation;
	quotaLimit: number;
	quotaExceeded: boolean;
	rejected: boolean;
	complete: boolean;
	sha256?: string;
	uploadPending?: boolean;
	missing?: boolean;
	publicError?: DeviceTaskReportMetadata["publicError"];
}

export interface DeviceTask {
	id: string;
	roomId: string;
	accountId: string;
	deviceId: string;
	botId: string;
	botName?: string;
	deviceName?: string;
	text: string;
	status: "queued" | "waiting" | "running" | "completed" | "failed" | "interrupted";
	executionMode?: DeviceExecutionMode;
	contract?: DeviceWorkContract;
	contextManifest?: ContextManifest;
	artifact?: DeviceArtifact;
	executionCompleted?: boolean;
	artifactProduced?: boolean;
	resourceLocks?: string[];
	blockReason?: DeviceTaskBlockReason;
	blockReasonDetail?: string;
	createdAt: number;
	updatedAt: number;
	attemptId: string;
	parentTaskId?: string;
	conversationId?: string;
	queuedReason?: string;
	interruptedReason?: string;
	report?: string;
	attenuatedTools?: string[];
	dependsOnTaskId?: string;
}

export interface HubTask {
	id: string;
	attemptId: string;
	roomId: string;
	accountId: string;
	deviceId: string;
	botId: string;
	botRevision: number;
	text: string;
	status: "queued" | "waiting" | "running" | "completed" | "failed" | "interrupted";
	createdAt: number;
	updatedAt: number;
	executionMode?: DeviceExecutionMode;
	contract?: DeviceWorkContract;
	contextManifest?: ContextManifest;
	artifact?: DeviceArtifact;
	executionCompleted?: boolean;
	artifactProduced?: boolean;
	sourceBotId?: string;
	sourceConversationId?: string;
	conversationId?: string;
	parentTaskId?: string;
	rootTaskId?: string;
	dispatchDepth?: number;
	dispatchCount?: number;
	kind?: "message" | "request" | "reply" | "result";
	requestId?: string;
	resultOfTaskId?: string;
	resume?: boolean;
	planOnly?: boolean;
	resourceLocks?: string[];
	blockReason?: DeviceTaskBlockReason;
	blockReasonDetail?: string;
	report?: string;
	error?: string;
	reportMetadata?: DeviceTaskReportMetadata;
	cancelRequested?: boolean;
	stopConfirmed?: boolean;
	outcomeFingerprint?: string;
	outcomeCanonicalFingerprint?: string;
	terminalAcceptedLeaseGeneration?: number;
	leaseToken?: string;
	leaseGeneration?: number;
	lastHeartbeatAt?: number;
	recoveryUntil?: number;
	attenuatedTools?: string[];
	dependsOnTaskId?: string;
	[key: string]: unknown;
}
