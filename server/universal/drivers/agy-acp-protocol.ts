import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { AcpRpcError } from "../acp/connection.js";
import type { AgentEventSink } from "../driver-base.js";
import type { PromptAttachment, QuestionAnswer, UiQuestion, UiQuestionOption } from "../../protocol.js";
import { decodeInlineImage, describeCliAttachment } from "../../domains/attachments.js";
import {
	AGY_QUICK_ASK_AGENT_NAME,
	ensureAgyQuickAskDir,
	buildAgyQuickAskPromptParts,
} from "../agy/agy-quick-ask-prompt.js";
import { cleanAgyToolOutput } from "./agy.js";
import { extractAcpToolOutputText } from "../acp/index.js";
import type { AcpContentBlock, AcpPermissionOption } from "../acp/types.js";

/** AGY 权限模式：官方 4 项（含 auto）+ 全跳过 bypassPermissions + 驱动层虚拟 autoPick。 */
export const AGY_PERMISSION_MODES = [
	"default",
	"acceptEdits",
	"plan",
	"auto",
	"bypassPermissions",
	"autoPick",
] as const;
export const AGY_DEFAULT_PERMISSION_MODE = "bypassPermissions";

export function agyEngineModeFor(uiMode: string): string {
	if (uiMode === "acceptEdits") return "accept-edits";
	if (uiMode === "plan") return "plan";
	if (uiMode === "auto") return "auto";
	return "default";
}

export function agyUsesSkipPermissions(uiMode: string): boolean {
	return uiMode === "bypassPermissions";
}

/** 仅匹配 allow_once 或通用 allow，禁止选择 allow_always 污染永久权限。 */
export function pickAgyAllowOnceOption(options: ReadonlyArray<AcpPermissionOption>): AcpPermissionOption | undefined {
	const isAllowOnceOrGeneric = (o: AcpPermissionOption) => {
		const key = String(o.kind || o.optionId || "");
		return !/reject|deny|allow_always/i.test(key) && /(?:^|_)allow(?:_|$)/i.test(key);
	};
	return (
		options.find((o) => /^allow_once$/i.test(String(o.kind || o.optionId || ""))) ?? options.find(isAllowOnceOrGeneric)
	);
}

/** pi-web-ui 自身管理状态或已有专门实现的斜杠命令，不交给 ACP 原生透传。 */
export const PI_OWNED_SLASH = new Set([
	"new",
	"name",
	"model",
	"compact",
	"usage",
	"cwd",
	"plan",
	"thinking",
	"resume",
	"reload",
	"help",
	"copy",
	"subagent",
	"pi-web-ui:quit",
]);

/** 预置 agy acp 已知原生命令（首次连接尚未收到 available_commands_update 前立即可用）。 */
export const DEFAULT_ACP_SLASH_COMMANDS: ReadonlyArray<readonly [string, string, string]> = [
	["goal", "持续执行直到目标完成", "Run until the specified goal is completely finished."],
	["schedule", "创建定时任务或一次性定时器", "Run an instruction on a recurring schedule or as a one-time timer."],
	["browser", "调用浏览器子智能体执行网页任务", "Invoke a browser agent for web tasks."],
	["grill-me", "通过多轮访谈对齐方案细节", "Interview me to align on a plan."],
	["teamwork", "派发智能体团队协作处理复杂项目", "Invoke a team of agents to autonomously tackle large projects."],
	[
		"learn",
		"复盘并沉淀可复用技能或规则",
		"Reflect on recent successes or corrections to capture reusable skills or rules.",
	],
	["boost", "调用 Boost 多智能体编排器处理复杂任务", "Invoke the Boost multi-agent orchestrator for complex tasks."],
	["swarm", "并行启动多智能体协作群组", "Run a swarm of parallel agents collaborating on a shared board."],
	["run-workflow", "运行 Python 多智能体编排工作流", "Run a dynamic Python workflow orchestrating many agents."],
	[
		"agy-customizations",
		"Antigravity 自定义系统（技能/规则/插件/MCP）参考",
		"Guide and reference for Antigravity Customizations.",
	],
	["antigravity-guide", "Antigravity CLI/IDE/SDK 使用指南", "Guide and sitemap for Google Antigravity."],
	[
		"video-transcribe",
		"提取在线或本地音视频逐字稿与文案",
		"Extract transcript/subtitles from video URLs or local media files.",
	],
];

export interface AgySlashCommandEntry {
	name?: unknown;
	description?: unknown;
}

export interface AgyToolOutputObject {
	output?: unknown;
	error?: unknown;
	exit_code?: number;
}

export interface AgySessionUpdate {
	sessionUpdate?: string;
	title?: string;
	availableCommands?: AgySlashCommandEntry[];
	content?: { text?: string } | Array<{ text?: string; content?: { text?: string } }>;
	toolCallId?: string;
	name?: string;
	kind?: string;
	status?: string;
	args?: Record<string, unknown>;
	rawInput?: Record<string, unknown>;
	rawOutput?: string | AgyToolOutputObject | unknown;
	used?: number;
	size?: number;
}

export interface AgyElicitationChoice {
	const?: string | number;
	title?: string;
	description?: string;
}

export interface AgyElicitationProperty {
	type?: string;
	title?: string;
	description?: string;
	oneOf?: AgyElicitationChoice[];
	anyOf?: AgyElicitationChoice[];
	enum?: Array<string | number>;
	items?: {
		type?: string;
		oneOf?: AgyElicitationChoice[];
		anyOf?: AgyElicitationChoice[];
		enum?: Array<string | number>;
	};
}

export interface AgyElicitationSchema {
	type?: string;
	properties?: Record<string, AgyElicitationProperty>;
	required?: string[];
}

export interface AgyPendingElicitation {
	connection: { respond(id: number | string, result: unknown): boolean };
	rpcId: number | string;
	toolCallId?: string;
	schemaProps: Record<string, AgyElicitationProperty>;
	/** 问题 id -> (展示文案 label -> ACP 协议 const 值) */
	labelToConst: Map<string, Map<string, string>>;
	resolve: (result: Record<string, unknown>) => void;
}

export interface AgyToolCallMeta {
	name: string;
	args: Record<string, unknown>;
}

/** AGY 回合运行态：由基类 runPromptTurn 驱动，并承载方言流式/插队/工具对账状态。 */
export interface AgyTurnState {
	seq?: number;
	sessionId: string;
	model?: string;
	sink: AgentEventSink | null;
	aborted: boolean;
	completed: boolean;
	hadText: boolean;
	inTextBlock?: boolean;
	contextTokens?: number;
	contextWindow?: number;
	promptRpcId?: number;
	steerAcceptCallbacks?: Map<number, () => void>;
	accumulatedUsage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number };
	pendingSynthesizedSteers?: string[];
	segmentHasOutput?: boolean;
	lastEmittedSteerPendingOutput?: boolean;
	deferredSteers?: Array<() => void>;
	lastTextChunkAt?: number;
	steerTailTimer?: ReturnType<typeof setTimeout> | null;
	currentTextBuf?: string;
	steerReplayBase?: string;
	steerReplayCursor?: number;
	seenToolStarts: Set<string>;
	seenToolEnds: Set<string>;
	pendingToolOutputs: Map<string, string>;
	toolCallMeta?: Map<string, AgyToolCallMeta>;
	transcriptPath?: string;
	transcriptOffset?: number;
	lastToolReconcileSize?: number;
	pendingHookCheck?: boolean;
	seenHookSteps?: Set<number>;
	hookRetryTimers?: Set<ReturnType<typeof setTimeout>>;
}

/** 组装常驻 `agy acp --stdio` 子进程启动参数，并在需要时预挂载随手问目录。 */
export function buildAgyAcpSpawnArgs(
	cwd: string,
	options: {
		skipPermissions?: boolean;
		extraArgs?: ReadonlyArray<string>;
		quickAskDir?: string;
		geminiDir?: string | null;
	},
): string[] {
	const extraArgs = options.extraArgs ?? [];
	const quickAskDir = options.quickAskDir ?? ensureAgyQuickAskDir();
	const resolvedQuickAsk = resolve(quickAskDir);
	const hasExplicitAddDir = extraArgs.some(
		(arg, i) =>
			(arg === "--add-dir" && extraArgs[i + 1] && resolve(extraArgs[i + 1]) === resolvedQuickAsk) ||
			(arg.startsWith("--add-dir=") && resolve(arg.slice("--add-dir=".length)) === resolvedQuickAsk),
	);
	const hasLocalQuickAskAgent = existsSync(join(cwd, ".agents", "agents", AGY_QUICK_ASK_AGENT_NAME, "agent.md"));
	const preloadArgs =
		resolve(cwd) !== resolvedQuickAsk && !hasExplicitAddDir && !hasLocalQuickAskAgent ? ["--add-dir", quickAskDir] : [];
	const hasExplicitGeminiDir = extraArgs.some(
		(arg) =>
			arg === "--gemini-dir" ||
			arg === "--gemini_dir" ||
			arg.startsWith("--gemini-dir=") ||
			arg.startsWith("--gemini_dir="),
	);
	const geminiDirArgs = options.geminiDir && !hasExplicitGeminiDir ? ["--gemini-dir", options.geminiDir] : [];
	if (options.skipPermissions === false) {
		return ["acp", "--stdio", ...geminiDirArgs, ...preloadArgs, ...extraArgs];
	}
	return ["acp", "--stdio", "--dangerously-skip-permissions", ...geminiDirArgs, ...preloadArgs, ...extraArgs];
}

/** 构造官方 ACP `_meta.antigravity.systemPrompt.append` 载荷（无追加内容时返回 undefined）。 */
export function buildAgySystemPromptMeta(
	cwd: string,
	appendix: string,
	options: { quickAskDir?: string; extraArgs?: ReadonlyArray<string>; overridePrompt?: string },
): Record<string, unknown> | undefined {
	const isQuickAskMode = Boolean(options.quickAskDir || options.extraArgs?.includes(AGY_QUICK_ASK_AGENT_NAME));
	const base = (typeof options.overridePrompt === "string" ? options.overridePrompt : appendix).trim();
	const quickParts =
		typeof options.overridePrompt !== "string" && isQuickAskMode ? buildAgyQuickAskPromptParts(cwd) : [];
	const append = [...quickParts, base].filter(Boolean).join("\n\n");
	if (!append) return undefined;
	return { antigravity: { systemPrompt: { append } } };
}

/** 构造发送给 ACP session/prompt 的内容块（支持内联图片与其余附件说明）。 */
export function buildAgyPromptBlocks(prompt: string, attachments?: PromptAttachment[]): AcpContentBlock[] {
	const notes: string[] = [];
	const imageBlocks: AcpContentBlock[] = [];
	for (const att of attachments ?? []) {
		const image = decodeInlineImage(att);
		if (image) {
			imageBlocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
			continue;
		}
		const note = describeCliAttachment(att);
		if (note) notes.push(note);
	}
	const effectivePrompt = notes.length > 0 ? `${prompt}\n\n[Attachments]\n${notes.join("\n")}` : prompt;
	return [{ type: "text", text: effectivePrompt }, ...imageBlocks];
}

/** 合并服务端推送的原生斜杠命令，保留预置中文说明并过滤 pi 自有命令。 */
export function mergeAgySlashCommands(
	current: Map<string, { zh: string; en: string }>,
	commands: AgySlashCommandEntry[],
): { nextMap: Map<string, { zh: string; en: string }>; changed: boolean } {
	const nextMap = new Map<string, { zh: string; en: string }>();
	const presetZh = new Map<string, string>(DEFAULT_ACP_SLASH_COMMANDS.map(([name, zh]) => [name, zh]));
	for (const cmd of commands) {
		const name = typeof cmd?.name === "string" ? cmd.name.trim() : "";
		if (!name || PI_OWNED_SLASH.has(name)) continue;
		const en = typeof cmd?.description === "string" ? cmd.description.trim() : "";
		const zh = presetZh.get(name) || en;
		nextMap.set(name, { zh, en });
	}
	let changed = nextMap.size !== current.size;
	if (!changed) {
		for (const [k, v] of nextMap) {
			const prev = current.get(k);
			if (!prev || prev.en !== v.en) {
				changed = true;
				break;
			}
		}
	}
	return { nextMap, changed };
}

/** 将 ACP elicitation/create 表单 schema 转换为原生问卷（无有效问题时返回 null）。 */
export function buildAgyElicitationQuestions(schemaProps: Record<string, AgyElicitationProperty>): {
	questions: UiQuestion[];
	labelToConst: Map<string, Map<string, string>>;
} | null {
	const questions: UiQuestion[] = [];
	const labelToConst = new Map<string, Map<string, string>>();
	for (const [key, prop] of Object.entries(schemaProps)) {
		if (!prop || typeof prop !== "object") continue;
		if (key.endsWith("_other") && Object.prototype.hasOwnProperty.call(schemaProps, key.slice(0, -6))) {
			continue;
		}
		const isArray = prop.type === "array";
		const rawChoices: AgyElicitationChoice[] = isArray
			? (prop.items?.anyOf ??
				prop.items?.oneOf ??
				(prop.items?.enum ?? []).map((v) => ({ const: v, title: String(v) })))
			: (prop.oneOf ?? prop.anyOf ?? (prop.enum ?? []).map((v) => ({ const: v, title: String(v) })));

		const options: UiQuestionOption[] = [];
		const optMap = new Map<string, string>();
		for (const c of rawChoices) {
			const constVal = c.const !== undefined ? String(c.const) : String(c.title ?? "");
			const rawTitle = typeof c.title === "string" && c.title.trim() ? c.title.trim() : constVal;
			if (!rawTitle) continue;
			const recommended = /\(Recommended\)/i.test(rawTitle);
			const label = recommended ? rawTitle.replace(/\s*\(Recommended\)\s*/gi, " ").trim() || rawTitle : rawTitle;
			optMap.set(label, constVal);
			options.push({
				label,
				...(c.description ? { description: c.description } : {}),
				...(recommended ? { recommended: true } : {}),
			});
		}
		labelToConst.set(key, optMap);
		questions.push({
			id: key,
			question: (typeof prop.title === "string" && prop.title.trim()) || key,
			...(typeof prop.description === "string" && prop.description.trim() ? { detail: prop.description.trim() } : {}),
			...(options.length > 0 ? { options } : {}),
			...(isArray ? { multiSelect: true } : {}),
		});
	}
	if (questions.length === 0) return null;
	return { questions, labelToConst };
}

/** 将前端问卷答案映射为 ACP elicitation/create 响应与工具输出摘要。 */
export function buildAgyElicitationResponse(
	entry: Pick<AgyPendingElicitation, "toolCallId" | "schemaProps" | "labelToConst">,
	answers: QuestionAnswer[],
	cancelled?: boolean,
	cancelReason?: string,
): {
	response: Record<string, unknown>;
	completed?: { toolCallId: string; output: string; isError: boolean };
} {
	if (cancelled) {
		const reasonLine = cancelReason?.trim() ? `\n附言: ${cancelReason.trim()}` : "";
		return {
			response: { action: "cancel" },
			completed: entry.toolCallId
				? { toolCallId: entry.toolCallId, output: `User cancelled${reasonLine}`, isError: true }
				: undefined,
		};
	}
	const content: Record<string, unknown> = {};
	const answerMap = new Map(answers.map((a) => [a.id, a]));
	const summaryLines: string[] = [];
	for (const [key, prop] of Object.entries(entry.schemaProps)) {
		if (key.endsWith("_other") && Object.prototype.hasOwnProperty.call(entry.schemaProps, key.slice(0, -6))) {
			continue;
		}
		const ans = answerMap.get(key);
		if (!ans) continue;
		const optMap = entry.labelToConst.get(key);
		const selectedLabels = (ans.selected ?? []).filter((s) => typeof s === "string" && s.trim().length > 0);
		const mapped = selectedLabels.map((sel) => optMap?.get(sel) ?? sel);
		const customText = typeof ans.custom === "string" ? ans.custom.trim() : "";
		const hasOtherField = Object.prototype.hasOwnProperty.call(entry.schemaProps, `${key}_other`);
		const selText = selectedLabels.length > 0 ? selectedLabels.join(", ") : "(no selection)";
		const customSuffix = customText ? ` (wrote: ${customText})` : "";
		summaryLines.push(`${key}: ${selText}${customSuffix}`);
		if (prop.type === "array") {
			if (mapped.length > 0) content[key] = mapped;
			if (customText && hasOtherField) content[`${key}_other`] = customText;
		} else {
			if (mapped.length > 0) {
				content[key] = mapped[0];
			} else if (customText && !hasOtherField) {
				content[key] = customText;
			}
			if (customText && hasOtherField) {
				content[`${key}_other`] = customText;
			}
		}
	}
	return {
		response: { action: "accept", content },
		completed:
			entry.toolCallId && summaryLines.length > 0
				? { toolCallId: entry.toolCallId, output: summaryLines.join("\n"), isError: false }
				: undefined,
	};
}

/** 从 ACP tool_call_update 事件提取可读工具输出（AGY 主通道为 rawOutput，并清洗时间戳）。 */
export function extractAgyToolOutput(update: AgySessionUpdate | null | undefined): string {
	return cleanAgyToolOutput(extractAcpToolOutputText(update, { preferRawOutput: true }));
}

export interface AgyInteractionRun {
	pendingApprovals: Map<
		string,
		{ params?: unknown; resolve: (decision: "approve" | "edit" | "deny" | "cancel") => void }
	>;
}
export interface AgyInteractionHost {
	permissionMode: string;
	activeTurns: Map<string, AgyTurnState>;
	pendingElicitations: Map<string, AgyPendingElicitation>;
	completedElicitationOutputs: Map<string, { output: string; isError: boolean }>;
	getActiveAcpRun(): AgyInteractionRun | undefined;
}
export interface AgyInteractionContext {
	sessionId: string;
	sink?: AgentEventSink | null;
	connection: { respond(id: number | string, result: unknown): boolean };
}
let agyElicitSeq = 0;
let agyPermissionSeq = 0;

/** 处理 AGY 权限审批请求：autoPick 直接选 allow_once，否则走活跃回合的审批通道。 */
export async function handleAgyPermissionRequest(
	host: AgyInteractionHost,
	request: { params?: Record<string, any> },
	ctx: AgyInteractionContext,
): Promise<unknown> {
	const params = (request.params ?? {}) as import("../acp/types.js").AcpPermissionRequestParams;
	const options = Array.isArray(params.options) ? params.options : [];
	const cancelled = { outcome: { outcome: "cancelled" } };
	if (params.sessionId && ctx.sessionId && params.sessionId !== ctx.sessionId) return cancelled;
	if (host.permissionMode === "autoPick") {
		const allowOpt = pickAgyAllowOnceOption(options);
		if (allowOpt?.optionId) return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
		console.warn("[agy-acp] autoPick missing allow_once/allow option:", JSON.stringify(options));
		return cancelled;
	}
	let turn = host.activeTurns.get(ctx.sessionId);
	if (!turn && host.activeTurns.size === 1) turn = host.activeTurns.values().next().value;
	const sink = turn && !turn.aborted ? turn.sink : ctx.sink;
	if (sink?.supportsApproval === true && typeof sink.onApprovalRequest === "function") {
		const toolCall = (params as any).toolCall ?? {};
		const callId = toolCall?.toolCallId || (params as any).toolCallId || "";
		const cachedMeta = callId ? turn?.toolCallMeta?.get(callId) : undefined;
		const toolName =
			(typeof toolCall?.title === "string" && toolCall.title.trim()) ||
			(typeof toolCall?.name === "string" && toolCall.name.trim()) ||
			cachedMeta?.name ||
			(typeof toolCall?.kind === "string" && toolCall.kind.trim()) ||
			"tool";
		const raw = toolCall?.rawInput ?? toolCall?.input ?? toolCall?.args ?? cachedMeta?.args;
		const paramsObj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
		const requestId = `agyperm:${++agyPermissionSeq}`;
		const run = host.getActiveAcpRun();
		if (!run) return cancelled;
		const decision = await new Promise<"approve" | "edit" | "deny" | "cancel">((resolve) => {
			run.pendingApprovals.set(requestId, { params, resolve });
			sink.onApprovalRequest!(requestId, toolName, paramsObj, { suggestions: options, disableEdit: true });
		});
		if (decision === "cancel") return cancelled;
		if (decision === "deny") {
			const picked =
				options.find((o) => /^reject_once$/i.test(String(o.kind || o.optionId || ""))) ??
				options.find((o) => /reject|deny/i.test(String(o.kind || o.optionId || "")));
			return picked?.optionId ? { outcome: { outcome: "selected", optionId: picked.optionId } } : cancelled;
		}
		const picked = pickAgyAllowOnceOption(options);
		if (!picked?.optionId) {
			console.warn("[agy-acp] respondApproval missing allow option:", JSON.stringify(options));
			return cancelled;
		}
		return { outcome: { outcome: "selected", optionId: picked.optionId } };
	}
	return cancelled;
}

/** 处理 AGY elicitation/create 表单：转换为 UiQuestion 并通过活跃回合 sink 提问。 */
export async function handleAgyElicitationCreate(
	host: AgyInteractionHost,
	request: { id: number | string; params?: Record<string, any> },
	ctx: AgyInteractionContext,
): Promise<Record<string, unknown>> {
	const params = (request.params ?? {}) as Record<string, any>;
	const paramSid = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
	if (paramSid && ctx.sessionId && paramSid !== ctx.sessionId) {
		throw new AcpRpcError(`elicitation/create session mismatch: ${paramSid} !== ${ctx.sessionId}`, -32601);
	}
	const targetSid = paramSid || ctx.sessionId;
	let turn = targetSid ? host.activeTurns.get(targetSid) : undefined;
	if (!turn && !paramSid && host.activeTurns.size === 1) turn = host.activeTurns.values().next().value;
	if (!turn || turn.aborted || !turn.sink?.supportsQuestion || !turn.sink.onQuestionRequest) {
		throw new AcpRpcError("elicitation/create is not supported by the active turn sink", -32601);
	}
	const schemaProps = params.requestedSchema?.properties;
	if (!schemaProps || typeof schemaProps !== "object") {
		throw new AcpRpcError("elicitation/create missing requestedSchema.properties", -32601);
	}
	const built = buildAgyElicitationQuestions(schemaProps);
	if (!built) {
		throw new AcpRpcError("elicitation/create produced empty questions", -32601);
	}
	const requestId = `elicit-${++agyElicitSeq}-${String(request.id)}`;
	const resultPromise = new Promise<Record<string, unknown>>((resolve) => {
		host.pendingElicitations.set(requestId, {
			connection: ctx.connection,
			rpcId: request.id,
			toolCallId: params.toolCallId,
			schemaProps,
			labelToConst: built.labelToConst,
			resolve,
		});
	});
	turn.sink.onQuestionRequest(requestId, built.questions, {
		toolCallId: params.toolCallId,
		message: params.message,
	});
	return resultPromise;
}

/** 应答 AGY elicitation 问卷并记录工具输出摘要。 */
export function respondAgyQuestion(
	host: AgyInteractionHost,
	requestId: string,
	answers: QuestionAnswer[],
	cancelled?: boolean,
	cancelReason?: string,
): boolean {
	const entry = host.pendingElicitations.get(requestId);
	if (!entry) return false;
	host.pendingElicitations.delete(requestId);
	const { response, completed } = buildAgyElicitationResponse(entry, answers, cancelled, cancelReason);
	if (completed) {
		host.completedElicitationOutputs.set(completed.toolCallId, {
			output: completed.output,
			isError: completed.isError,
		});
	}
	entry.resolve(response);
	return true;
}

/** 取消所有挂起 elicitation 并写入取消输出。 */
export function cancelPendingAgyElicitations(host: AgyInteractionHost): void {
	if (host.pendingElicitations.size === 0) return;
	const entries = [...host.pendingElicitations.values()];
	host.pendingElicitations.clear();
	for (const entry of entries) {
		if (entry.toolCallId) {
			host.completedElicitationOutputs.set(entry.toolCallId, {
				output: "User cancelled",
				isError: true,
			});
		}
		entry.resolve({ action: "cancel" });
	}
}
