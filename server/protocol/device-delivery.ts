/** 设备中心协议域（二）：交付与评审、房间锁、黑板与设备对话、集成校验与发布生命周期。 */
import type {
	DeviceArtifact,
	DeviceArtifactBaseline,
	DeviceExecutionMode,
	DeviceTaskState,
	DeviceWorkContract,
	DeviceWorkContractInput,
} from "./device-tasks.js";

export type DeviceDeliveryCheckInput = {
	command: string;
	status: "passed" | "failed" | "not_run";
	result?: string;
	exitCode?: number;
};

export type DeviceDeliveryCheck = DeviceDeliveryCheckInput & { source: "bot_reported" };

export interface DeviceDeliveryArtifactRef {
	artifactTaskId: string;
	attemptId: string;
	artifactId: string;
	artifactDigest: string;
	contractId: string;
	contractRevision: number;
	contractDigest: string;
	manifestDigest: string;
	baselineCommit: string;
	repositoryId: string;
	inputTree: string;
	outputTree: string;
}

export interface DeviceReviewCriterionResult {
	criterionIndex: number;
	verdict: "met" | "not_met";
	evidence: string;
}

export interface DeviceDeliveryRequest {
	sourceBotId: string;
	parentTaskId: string;
	idempotencyKey: string;
	artifactTaskId?: string;
	repository?: string;
	baseCommit?: string;
	commit?: string;
	branch?: string;
	summary: string;
	checks: DeviceDeliveryCheckInput[];
	limitations?: string[];
}

export interface DeviceDelivery extends Omit<
	DeviceDeliveryRequest,
	"sourceBotId" | "parentTaskId" | "idempotencyKey" | "checks" | "limitations" | "repository" | "baseCommit"
> {
	repository: string;
	baseCommit: string;
	artifactRef?: DeviceDeliveryArtifactRef;
	acceptanceCriteria?: string[];
	id: string;
	conversationId: string;
	accountId: string;
	roomId: string;
	botId: string;
	taskId: string;
	checks: DeviceDeliveryCheck[];
	limitations: string[];
	createdAt: number;
}

export interface DeviceReviewRequest {
	sourceBotId?: string;
	parentTaskId?: string;
	idempotencyKey: string;
	deliveryId: string;
	commit?: string;
	artifactDigest?: string;
	integrationId?: string;
	verificationDigest?: string;
	criteriaResults?: DeviceReviewCriterionResult[];
	verdict: "accepted" | "changes_requested";
	summary: string;
}

export interface DeviceReview extends Pick<
	DeviceReviewRequest,
	| "deliveryId"
	| "commit"
	| "verdict"
	| "summary"
	| "artifactDigest"
	| "integrationId"
	| "verificationDigest"
	| "criteriaResults"
> {
	artifactRef?: DeviceDeliveryArtifactRef;
	id: string;
	conversationId: string;
	accountId: string;
	roomId: string;
	reviewer: { type: "human" | "bot"; id: string };
	createdAt: number;
}

export interface DeviceHumanAttention {
	id: string;
	taskId: string;
	kind: "answer" | "decision";
	question: string;
	createdAt: number;
}

export interface DeviceConversation {
	taskState?: DeviceTaskState;
	attention?: DeviceHumanAttention;
	closed?: boolean;
	sourceBotId?: string;
	sourceConversationId?: string;
	parentTaskId?: string;
	id: string;
	accountId: string;
	roomId: string;
	botId: string;
	deviceId: string;
	botRevision: number;
	name: string;
	rootTaskId: string;
	dispatchDepth: number;
	latestTaskId: string;
	createdAt: number;
	updatedAt: number;
	status: "queued" | "waiting" | "running" | "completed" | "failed" | "interrupted" | "closed";
	latestDelivery?: DeviceDelivery;
	latestReview?: DeviceReview;
	deliveryCount: number;
	reviewCount: number;
	deliverySummaryTruncated?: boolean;
	latestIntegration?: DeviceIntegration;
	integrationCount?: number;
}

export interface DeviceConversationListResponse {
	conversations: DeviceConversation[];
}

export interface DeviceConversationDetailResponse {
	conversation: DeviceConversation;
	deliveries: DeviceDelivery[];
	reviews: DeviceReview[];
	integrations?: DeviceIntegration[];
}

export interface DeviceDeliveryResponse {
	delivery: DeviceDelivery;
}

export interface DeviceReviewResponse {
	review: DeviceReview;
}

// Global Resource Leases & Room Lock Info

export interface RoomActiveLock {
	lockKey: string;
	roomId: string;
	taskId: string;
	botId: string;
	deviceId?: string;
	acquiredAt: number;
	expiresAt: number;
}

export interface RoomLockWaiter {
	taskId: string;
	roomId: string;
	botId: string;
	lockKeys: string[];
	queuedAt: number;
}

export interface RoomLockInfo {
	roomId: string;
	activeLocks: RoomActiveLock[];
	waitingQueue: RoomLockWaiter[];
}

export interface RoomTaskCreateInput {
	text?: string;
	targetBotId?: string;
	targetBotIds?: string[];
	resourceLocks?: string[];
	kind?: "message" | "request" | "reply";
	requestId?: string;
	parentTaskId?: string;
	idempotencyKey?: string;
	planOnly?: boolean;
	replyToMessageId?: string;
	executionMode?: DeviceExecutionMode;
	contract?: DeviceWorkContractInput | DeviceWorkContract;
	goal?: string;
	constraints?: string[];
	acceptanceCriteria?: string[];
	baseline?: DeviceArtifactBaseline;
	inputArtifacts?: DeviceArtifact[];
	policyRef?: string;
	truncationBudget?: number;
}

export interface BlackboardSection {
	id: string;
	title: string;
	content: string;
	updatedAt: number;
	updatedBy: { type: "human" | "bot"; id: string; name: string };
}

export interface GroupBlackboard {
	version: number;
	updatedAt: number;
	updatedBy: { type: "human" | "bot"; id: string; name: string };
	title?: string;
	content: string;
	sections?: Record<string, BlackboardSection>;
}

export type DeviceIntegrationStatus =
	| "preparing"
	| "prepared"
	| "conflict"
	| "verifying"
	| "verified"
	| "applying"
	| "applied"
	| "cancelling"
	| "failed"
	| "cancelled";

export interface DeviceIntegrationValidationCommand {
	command: string;
	status: "pending" | "running" | "passed" | "failed";
	exitCode?: number;
	output?: string;
}

export interface DeviceIntegrationVerificationPlan {
	commands: string[];
	digest: string;
	authorizedByAccountId: string;
	authorizedAt: number;
}

export interface DeviceIntegrationVerificationResult {
	command: string;
	status: "passed" | "failed";
	exitCode: number;
	outputDigest: string;
	outputPreview: string;
}

export interface DeviceIntegrationVerificationFacts {
	planDigest: string;
	artifactDigest?: string;
	materializedCommit: string;
	treeBefore: string;
	treeAfter: string;
	results: DeviceIntegrationVerificationResult[];
}

export interface DeviceIntegrationVerification extends DeviceIntegrationVerificationFacts {
	digest: string;
	verifiedAt: number;
}

export type DeviceGitObjectFormat = "sha1" | "sha256";

export interface DevicePublishIntentFacts {
	version: 1;
	id: string;
	accountId: string;
	roomId: string;
	conversationId: string;
	integrationId: string;
	targetDeviceId: string;
	targetBotId: string;
	targetBotRevision: number;
	actor: { accountId: string; botId?: string; botRevision?: number; botDeviceId?: string; taskId?: string };
	repositoryId: string;
	objectFormat: DeviceGitObjectFormat;
	targetRef: string;
	expectedOld: string;
	preparedTree: string;
	materializedCommit: string;
	createdAt: number;
	delivery: { id: string; commit?: string; artifactRef?: DeviceDeliveryArtifactRef };
	review: DeviceReview;
	verificationPlan: DeviceIntegrationVerificationPlan;
	verification: DeviceIntegrationVerification;
}

export interface DevicePublishIntent extends DevicePublishIntentFacts {
	digest: string;
	candidateSha: string;
}

export interface DevicePublishReceipt {
	intentId: string;
	intentDigest: string;
	candidateSha: string;
	outcome: "applied";
	proof: "cas_exit" | "target_exact" | "target_descendant";
	observedAt: number;
	targetSha?: string;
}

export interface DevicePublishObservation {
	intentId: string;
	intentDigest: string;
	candidateSha: string;
	observedAt: number;
	target: "candidate" | "descendant" | "expected_old" | "other" | "missing" | "unknown";
	targetSha?: string;
	phase: "absent" | "prepared" | "cas_started" | "cas_rejected" | "applied" | "closed" | "unknown";
	retryable: boolean;
	error?: string;
}

export interface DevicePublishStop {
	intentId: string;
	intentDigest: string;
	candidateSha: string;
	closed: boolean;
	stopConfirmed: boolean;
	pastEffect: "applied" | "not_applied" | "unknown";
	fencedAt: number;
	stoppedAt?: number;
}

export interface DevicePublicationResult {
	status: "applied" | "pending" | "cancelled";
	publishReceipt?: DevicePublishReceipt;
	publishObservation?: DevicePublishObservation;
	publishStop?: DevicePublishStop;
	cleanupPending?: boolean;
}

export interface DeviceIntegrationResumeRequest {
	intentId: string;
	intentDigest: string;
	candidateSha: string;
}

export interface DeviceIntegration {
	id: string;
	accountId: string;
	roomId: string;
	conversationId: string;
	deliveryId: string;
	commit?: string;
	reviewId?: string;
	artifactRef?: DeviceDeliveryArtifactRef;
	materializedCommit?: string;
	preparedTree?: string;
	objectFormat?: DeviceGitObjectFormat;
	repositoryId?: string;
	publishIntent?: DevicePublishIntent;
	publishReceipt?: DevicePublishReceipt;
	publishObservation?: DevicePublishObservation;
	publishStop?: DevicePublishStop;
	verificationPlan?: DeviceIntegrationVerificationPlan;
	verification?: DeviceIntegrationVerification;
	targetBotId: string;
	targetBotRevision: number;
	targetDeviceId?: string;
	targetBranch: string;
	expectedTargetSha: string;
	newCommitSha?: string;
	status: DeviceIntegrationStatus;
	conflicts?: string[];
	diff?: string;
	validationCommands: DeviceIntegrationValidationCommand[];
	error?: string;
	cleanupPending?: boolean;
	verificationMayBeRunning?: boolean;
	currentOpId?: string;
	createdAt: number;
	updatedAt: number;
}
