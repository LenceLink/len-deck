/** 画布协议域：节点/边/图、运行与产物、版本与内联材料采样覆盖。 */

export type CanvasEngineId = "pi" | "dsh" | "codex" | "claude" | "durable";

export type CanvasNodeRole =
	| "architect"
	| "coder"
	| "reviewer"
	| "tester"
	| "devops"
	| "custom"
	| "trigger"
	| "planner"
	| "researcher"
	| "writer"
	| "analyst"
	| "condition"
	| "ai_judge"
	| "loop"
	| "human"
	| "knowledge"
	| "tool"
	| "code"
	| "api"
	| "merge"
	| "memory"
	| "evaluator"
	| "end"
	| "subflow"
	| "cron"
	| "webhook"
	| "transform"
	| "pstack"
	| "skill";

export type CanvasNodeStatus =
	"idle" | "queued" | "running" | "waiting_approval" | "done" | "error" | "paused" | "skipped" | "cancelled";

export interface CanvasArtifact {
	runId: string;
	attempt: number;
	summary: string;
	text?: string;
	files?: string[];
	patchPath?: string;
	baseCommit?: string;
	workspace?: {
		repoRoot: string;
		baseCommit: string;
		patchPath: string;
		outputTree: string;
		layers: { id: string; patchPath: string; sha256: string }[];
	};
	cwd?: string;
	createdAt: number;
}

export interface CanvasRun {
	id: string;
	graphRev: number;
	startedAt: number;
	finishedAt?: number;
	scope: "all" | "node";
	nodeId?: string;
	error?: string;
}

export type CanvasEdgeType =
	"handoff" | "review" | "parallel" | "condition_true" | "condition_false" | "loop_back" | "approve" | "reject";

export type CanvasNodeLogKind =
	"prompt" | "text" | "tool" | "error" | "steer" | "handoff" | "review" | "system" | "done";

/** Localize server-owned Canvas messages at the viewing client; keep text as a legacy fallback. */

export interface CanvasMessage {
	key: string;
	vars?: Record<string, string | number>;
}

export interface CanvasNodeLogEntry {
	id: string;
	ts: number;
	kind: CanvasNodeLogKind;
	text: string;
	message?: CanvasMessage;
	toolName?: string;
}

export interface CanvasNode {
	id: string;
	title: string;
	role: CanvasNodeRole;
	x: number;
	y: number;
	width?: number;
	height?: number;
	engine: CanvasEngineId;
	model: string;
	thinkingLevel?: string;
	cwd: string;
	useWorktree: boolean;
	systemPromptOverride?: string;
	instruction?: string;
	/** 节点材料指针（工作区相对路径）；渲染给执行者的清单由 server/material.ts 单源生成 */
	materials?: string[];
	config?: Record<string, string | number | boolean | undefined>;
	status: CanvasNodeStatus;
	activeConvId?: string;
	currentAction?: string;
	currentActionMessage?: CanvasMessage;
	lastOutputSummary?: string;
	aiVerdict?: boolean;
	error?: string;
	errorMessage?: CanvasMessage;
	runId?: string;
	attempt?: number;
	artifact?: CanvasArtifact;
	actualEngine?: CanvasEngineId;
	actualModel?: string;
}

export type CanvasPortKey = string;

export interface CanvasEdge {
	id: string;
	sourceNodeId: string;
	targetNodeId: string;
	type: CanvasEdgeType;
	sourcePort?: CanvasPortKey;
	targetPort?: CanvasPortKey;
	label?: string;
	maxLoopRetries?: number;
	currentLoopCount?: number;
	lastHandoffSummary?: string;
	runId?: string;
	active?: boolean;
}

export interface CanvasGraph {
	id: string;
	name: string;
	viewport: { x: number; y: number; zoom: number };
	nodes: CanvasNode[];
	edges: CanvasEdge[];
	status: "idle" | "running" | "paused" | "completed" | "error" | "blocked" | "waiting_approval";
	run?: CanvasRun;
	executionMode?: "real" | "simulate";
	createdAt: number;
	updatedAt: number;
	rev?: number;
}

export interface CanvasCustomCard {
	id: string;
	title: string;
	role: CanvasNodeRole;
	instruction?: string;
	systemPrompt?: string;
	model?: string;
	engine?: CanvasEngineId;
	config?: Record<string, string | number | boolean>;
	updatedAt: number;
}

export interface CanvasGraphSummary {
	id: string;
	name: string;
	nodeCount: number;
	edgeCount: number;
	updatedAt: number;
}

export interface SamplingOverrides {
	profile?: "default" | "gemma4";
	thinkingEnabled?: boolean;
	thinkingEffort?: "low" | "medium" | "high";
	preserveThinking?: boolean;
}
