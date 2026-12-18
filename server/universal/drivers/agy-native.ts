/**
 * Antigravity (agy) 原生内核驱动（ConnectRPC）：
 * - 复用本机共享 `agy server`（跨目录单实例），不再为每个 cwd 拉起短命 CLI 子进程；
 * - 通过 `StreamAgentStateUpdates` 实时消费状态流，经 `AgyCascadeProjection` 转成 `AgentEventSink` 事件；
 * - 支持原生插队（steer）、中断（abort）、步级回滚（revertToTurn）与审批/提问交互应答；
 * - 预留 `agentPath` / `customAgentSpec`，供后续 `agy-quick` 复用同一驱动；
 * - `dispose()` 仅释放本驱动持有的流订阅与本地缓存，绝不关闭或杀掉共享 `agy server`。
 */
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	PromptAttachment,
	QuestionAnswer,
	SlashCommandInfo,
	UiQuestion,
	UiQuestionOption,
} from "../../protocol.js";
import { describeCliAttachment } from "../../domains/attachments.js";
import {
	fetchAgyMagpieModels,
	getAgyMagpieDualRoute,
	onAgyMagpieRouteChange,
	resolveAgyGeminiRoute,
} from "../../domains/agy-magpie-route.js";
import {
	AgyPermissionPreset,
	type AgyConnectClient,
	type AgyCustomAgentSpec,
	type AgyMcpServerSpec,
	type AgyMediaPayload,
	type AgyModelConfigData,
	type AgyModelOrAlias,
	type AgyStateUpdateEnvelope,
	dotSlugifyAgyModelLabel,
	getSharedAgyConnectClient,
	isAgyModelEnumId,
	slugifyAgyModelLabel,
} from "../agy-connect-client.js";
import { claimAgyDriverStream, releaseAgyDriverStream } from "../agy-live-bridge.js";
import { rebuildAgyConversationFromTranscript } from "../agy-session-sync.js";
import { AgyCascadeProjection, type AgyProjectionDelta, type AgyProjectedSnapshot } from "../agy-state-mapper.js";
import {
	type AgyPendingInteractionMeta,
	buildAgyApprovalInteractionPayload,
	buildAgyQuestionInteractionPayload,
	classifyAgyWaitingStep,
	collectAgyWaitingCandidates,
	extractAgyWaitingApproval,
	extractAgyWaitingQuestions,
	resolveAgyWaitingStepKey,
} from "../agy-interaction.js";
import { collectEnabledMcpServers, withInternalMcpServer } from "../engine-mcp.js";
import {
	type AgentCapabilities,
	type AgentEventSink,
	BaseAgentDriver,
	type DriverModelInfo,
	type InternalMcpEndpoint,
} from "../driver-base.js";
import {
	AGY_DEFAULT_MODELS,
	fetchAgyUsage,
	formatAgyUsageText,
	mergeAgyModels,
	namespacedAgyModelId,
	stripAgyEnginePrefix,
	type AgyUsageData,
} from "./agy.js";
import { AgyAcpDriver, ensureAgyQuickAskDir } from "./agy-acp.js";

export interface AgyNativeDriverOptions {
	/** 显式指定的自定义 agent.md 路径（优先级高于 quickAskMode 自动解析） */
	agentPath?: string;
	/** 是否以极简模式（quick-ask）启动：优先读取当前目录 .agents/agents/quick-ask/agent.md，其次 quickAskFallbackDir，最后兜底零工具目录 */
	quickAskMode?: boolean;
	/** 极简模式兜底配置目录（通常为 ~/lbrain/mode/quick） */
	quickAskFallbackDir?: string;
	/** 预留给后续 agy-quick 接入的结构化 customAgentSpec */
	customAgentSpec?: Record<string, unknown>;
	/** 路由键（默认 "official"，预留给 Magpie 双路） */
	routeKey?: string;
	/** 测试注入自定义 AgyConnectClient */
	client?: AgyConnectClient;
	/** 测试注入 Magpie 双路委托驱动工厂（默认懒加载 AgyAcpDriver） */
	createMagpieDelegate?: (cwd: string, options: { agentDir?: string; dataDir?: string }) => AgyAcpDriver;
	/** 可选驱动接管回调（用于通知 live-bridge 暂停外部旁观写入） */
	onDriverOwnershipChange?: (sessionId: string, owned: boolean) => void;
	/** 宿主 agent 目录（用于收集项目级 MCP 配置，与 AgyAcpDriver 对齐） */
	agentDir?: string;
	/** 宿主数据目录（用于收集项目级 MCP 配置，与 AgyAcpDriver 对齐） */
	dataDir?: string;
}

/** 驱动层斜杠命令上下文（与 BaseAgentDriver 契约保持一致） */
interface AgyNativeSlashCommandContext {
	emitNotice?: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	emitUsageCard?: (payload: { text: string; usageData?: unknown; fetchedAt?: number }) => void;
	sink?: AgentEventSink;
}

/** 模型能力元信息（来自 GetCascadeModelConfigData，缺失字段保持 undefined 不伪造） */
interface AgyModelCapabilityInfo {
	supportsImages?: boolean;
	supportedMimeTypes?: Record<string, boolean>;
	contextWindow?: number;
	label?: string;
}

/** 挂起中的原生交互（审批 / 提问）登记项 */
interface PendingAgyInteraction {
	cascadeId: string;
	trajectoryId?: string;
	stepIndex?: number;
	stepKey: string;
	kind: "approval" | "question";
	interactionType?: string;
	proposedCommandLine?: string;
	absolutePathUri?: string;
	questionIds?: string[];
	questionOptionIds?: Array<Array<{ id: string; label: string }>>;
	turnSeq?: number;
}

const AGY_NATIVE_THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_MODEL_ID = "default";
const DEFAULT_MODEL_LABEL = AGY_DEFAULT_MODELS[0]?.name ?? "Default (Antigravity CLI config)";

/** 权限模式选项与默认值：与 agy-acp 完全一致（UI 复用同一套通道） */
const AGY_PERMISSION_MODES = ["default", "acceptEdits", "plan", "bypassPermissions", "autoPick"] as const;
const AGY_DEFAULT_PERMISSION_MODE = "bypassPermissions";
/** 单会话权限模式 → proto AgentPermissionPreset 数值映射（仅走 cascadeConfig 覆盖，不污染全局） */
const AGY_PERMISSION_PRESET_BY_MODE: Record<string, number> = {
	default: AgyPermissionPreset.DEFAULT,
	plan: AgyPermissionPreset.REQUEST_REVIEW,
	bypassPermissions: AgyPermissionPreset.TURBO,
	acceptEdits: AgyPermissionPreset.VETTED,
	autoPick: AgyPermissionPreset.AUTO,
};

/** 思考档位 → proto CompletionConfiguration.thinking_level int32（0=UNSPECIFIED,1=LOW,2=MEDIUM,3=HIGH,4=MINIMAL,5=XHIGH） */
const AGY_THINKING_LEVEL_TO_INT: Record<string, number> = {
	minimal: 4,
	low: 1,
	medium: 2,
	high: 3,
	xhigh: 5,
	max: 5,
};

/** pi-web-ui 自身管理的斜杠命令，不交给原生引擎透传（与 agy-acp 对齐） */
const PI_OWNED_SLASH = new Set([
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

/** GetSlashCommands 失败时的内置基础命令降级列表（与 agy-acp 预置清单对齐） */
const DEFAULT_NATIVE_SLASH_COMMANDS: ReadonlyArray<readonly [string, string, string]> = [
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
];

/** 多模态原生分流阈值（与原生 TUI 的 maxSizeForMIME 对齐） */
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_MEDIA_BYTES = 50 * 1024 * 1024;
const MAX_DOC_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_MEMORY_INLINE_MEDIA_BYTES = 4 * 1024 * 1024;
const STANDARD_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const CODE_OR_TEXT_MIMES = new Set([
	"application/json",
	"application/xml",
	"application/javascript",
	"application/x-javascript",
	"application/typescript",
	"application/x-typescript",
	"application/x-yaml",
	"application/yaml",
	"application/toml",
	"application/x-sh",
	"application/sql",
	"application/graphql",
	"application/csv",
]);

/** 常见扩展名 → MIME 推断表（仅用于附件缺少 mimeType 时判定分流层级） */
const AGY_MIME_BY_EXT: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	avif: "image/avif",
	bmp: "image/bmp",
	heic: "image/heic",
	heif: "image/heif",
	tif: "image/tiff",
	tiff: "image/tiff",
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	avi: "video/x-msvideo",
	mkv: "video/x-matroska",
	mpeg: "video/mpeg",
	mpg: "video/mpeg",
	flv: "video/x-flv",
	wmv: "video/x-ms-wmv",
	"3gp": "video/3gpp",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	aac: "audio/aac",
	ogg: "audio/ogg",
	opus: "audio/opus",
	flac: "audio/flac",
	pdf: "application/pdf",
	doc: "application/msword",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xls: "application/vnd.ms-excel",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	ppt: "application/vnd.ms-powerpoint",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	odt: "application/vnd.oasis.opendocument.text",
	ods: "application/vnd.oasis.opendocument.spreadsheet",
	odp: "application/vnd.oasis.opendocument.presentation",
	rtf: "application/rtf",
	txt: "text/plain",
	md: "text/markdown",
	json: "application/json",
	xml: "application/xml",
	yaml: "application/x-yaml",
	yml: "application/x-yaml",
	toml: "application/toml",
	js: "application/javascript",
	mjs: "application/javascript",
	cjs: "application/javascript",
	ts: "application/typescript",
	tsx: "application/typescript",
	jsx: "application/javascript",
	py: "text/plain",
	go: "text/plain",
	rs: "text/plain",
	java: "text/plain",
	c: "text/plain",
	cpp: "text/plain",
	h: "text/plain",
	css: "text/plain",
	html: "text/plain",
	htm: "text/plain",
	sh: "application/x-sh",
	sql: "application/sql",
	csv: "application/csv",
	ipynb: "application/json",
};

function inferMimeFromNameOrPath(name?: string, filePath?: string): string {
	for (const candidate of [name, filePath]) {
		if (!candidate) continue;
		const clean = candidate.split(/[?#]/)[0];
		const dot = clean.lastIndexOf(".");
		if (dot < 0) continue;
		const ext = clean.slice(dot + 1).toLowerCase();
		const mime = AGY_MIME_BY_EXT[ext];
		if (mime) return mime;
	}
	return "";
}

/** 判断是否为代码/纯文本类 MIME（一律不塞 media，走文本路径引用） */
function isCodeOrPlainTextMime(mime: string): boolean {
	const m = (mime || "").toLowerCase();
	if (!m) return false;
	if (m === "image/svg+xml") return true;
	if (m.startsWith("text/")) return true;
	return CODE_OR_TEXT_MIMES.has(m) || /\+(?:json|xml)$/i.test(m);
}

/** 判断是否 Office 文档类 MIME */
function isOfficeDocumentMime(mime: string): boolean {
	const m = mime.toLowerCase();
	return (
		m.startsWith("application/vnd.openxmlformats-officedocument.") ||
		m.startsWith("application/vnd.oasis.opendocument.") ||
		m === "application/msword" ||
		m === "application/vnd.ms-excel" ||
		m === "application/vnd.ms-powerpoint" ||
		m === "application/rtf"
	);
}

/** 富媒体（第 2 层）大小上限：视频 50 MiB，其余音频/PDF/Office 20 MiB；未归类返回 undefined */
function richMediaSizeLimitForMime(mime: string): number | undefined {
	const m = mime.toLowerCase();
	if (m.startsWith("video/")) return MAX_VIDEO_MEDIA_BYTES;
	if (m.startsWith("audio/")) return MAX_DOC_MEDIA_BYTES;
	if (m === "application/pdf") return MAX_DOC_MEDIA_BYTES;
	if (isOfficeDocumentMime(m)) return MAX_DOC_MEDIA_BYTES;
	return undefined;
}

/** 提取 base64 负载（兼容带参数如 ;charset=utf-8 的 data URL 前缀与空白字符） */
function extractBase64Payload(raw: string | undefined): string {
	if (!raw) return "";
	const trimmed = raw.trim();
	const match = /^data:[^,]+;base64,([\s\S]+)$/i.exec(trimmed);
	return (match ? match[1] : trimmed).replace(/\s+/g, "");
}

/** 从 RequestAgentQuota 响应中提取标准配额结构（groups） */
function extractAgyUsageData(raw: unknown): AgyUsageData | null {
	const rec = readRecord(raw);
	if (!rec) return null;
	const candidates = [rec, readRecord(rec.data), readRecord(rec.quota), readRecord(rec.usage)];
	for (const candidate of candidates) {
		if (candidate && Array.isArray(candidate.groups)) return candidate as AgyUsageData;
	}
	return null;
}

/** 兜底格式化非 groups 结构的配额响应（仅在服务端返回 buckets/quotas 时输出，不伪造数据） */
function formatQuotaFallbackText(raw: Record<string, unknown>): string {
	const list = Array.isArray(raw.buckets)
		? raw.buckets
		: Array.isArray(raw.quotas)
			? raw.quotas
			: Array.isArray(raw.quotaBuckets)
				? raw.quotaBuckets
				: [];
	const lines: string[] = [];
	for (const item of list) {
		const bucket = readRecord(item);
		if (!bucket) continue;
		const label =
			(typeof bucket.name === "string" && bucket.name) || (typeof bucket.id === "string" && bucket.id) || "Quota";
		const frac =
			typeof bucket.remainingFraction === "number"
				? bucket.remainingFraction
				: typeof bucket.remaining_fraction === "number"
					? bucket.remaining_fraction
					: undefined;
		const pct = typeof frac === "number" ? `${(Math.max(0, Math.min(1, frac)) * 100).toFixed(2)}%` : "—";
		const reset =
			typeof bucket.resetTime === "string"
				? `（重置：${bucket.resetTime}）`
				: typeof bucket.reset_time === "string"
					? `（重置：${bucket.reset_time}）`
					: "";
		lines.push(`- **${label}**: ${pct} ${reset}`.trim());
	}
	return lines.join("\n");
}

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** 从 `AgyModelOrAlias` 中解析可用于展示/路由的原始模型标识 */
function resolveModelOrAliasId(modelOrAlias: AgyModelOrAlias | undefined): string {
	if (!modelOrAlias) return "";
	if (typeof modelOrAlias.model === "string" && modelOrAlias.model.trim()) return modelOrAlias.model.trim();
	if (typeof modelOrAlias.alias === "string" && modelOrAlias.alias.trim()) return modelOrAlias.alias.trim();
	return "";
}

/** 为 waitingStep 计算稳定去重键（优先工具调用 id，其次元数据标识，最后退回类型+下标） */
function resolveWaitingStepKey(step: Record<string, unknown>, index: number): string {
	const meta = readRecord(step.metadata);
	const toolCall = readRecord(meta?.toolCall);
	const candidates: unknown[] = [
		toolCall?.id,
		meta?.toolCallId,
		step.id,
		step.stepId,
		meta?.createdAt,
		meta?.timestamp,
	];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
		if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
	}
	const type = typeof step.type === "string" && step.type ? step.type : "step";
	return `${type}#${index}`;
}

const REQUESTED_INTERACTION_TYPES = [
	"askQuestion",
	"elicitation",
	"runCommand",
	"filePermission",
	"mcp",
	"permission",
	"approvalInteraction",
	"sendCommandInput",
	"openBrowserUrl",
	"readUrlContent",
	"browserAction",
	"clickBrowserPixel",
	"captureBrowserScreenshot",
	"executeBrowserJavascript",
	"openBrowserSetup",
	"confirmBrowserSetup",
	"runExtensionCode",
	"deploy",
] as const;

/** 提取 step.requestedInteraction 中命中的交互类型键与载荷 */
function extractRequestedInteractionEntry(step: Record<string, unknown>): {
	type: string;
	payload: Record<string, unknown>;
} | null {
	const req = readRecord(step.requestedInteraction);
	if (!req) return null;
	for (const key of REQUESTED_INTERACTION_TYPES) {
		const payload = readRecord(req[key]);
		if (payload) return { type: key, payload };
	}
	for (const [key, val] of Object.entries(req)) {
		const payload = readRecord(val);
		if (payload) return { type: key, payload };
	}
	return null;
}

/** 判定 waitingStep 属于交互式提问还是工具审批 */
function classifyWaitingStep(step: Record<string, unknown>): "question" | "approval" {
	const reqEntry = extractRequestedInteractionEntry(step);
	if (reqEntry) {
		if (reqEntry.type === "askQuestion" || reqEntry.type === "elicitation") return "question";
		return "approval";
	}
	const type = typeof step.type === "string" ? step.type.toUpperCase() : "";
	if (/QUESTION|ASK_USER|ELICIT/.test(type)) return "question";
	if (/APPROVAL|PERMISSION|CONFIRM/.test(type)) return "approval";
	if (
		readRecord(step.userQuestion) ||
		readRecord(step.askUser) ||
		readRecord(step.question) ||
		Array.isArray(step.questions)
	) {
		return "question";
	}
	return "approval";
}

/** 从 waitingStep 中尽力还原审批所需的工具名、参数及 proto 交互元信息 */
function extractWaitingApproval(step: Record<string, unknown>): {
	toolName: string;
	params: Record<string, unknown>;
	interactionType?: string;
	proposedCommandLine?: string;
	absolutePathUri?: string;
} {
	const meta = readRecord(step.metadata);
	const toolCall = readRecord(meta?.toolCall);
	const reqEntry = extractRequestedInteractionEntry(step);
	const runCmdSpec = reqEntry?.type === "runCommand" ? reqEntry.payload : readRecord(step.runCommand);
	const filePermSpec = reqEntry?.type === "filePermission" ? reqEntry.payload : undefined;
	const proposedCommandLine =
		(typeof runCmdSpec?.proposedCommandLine === "string" && runCmdSpec.proposedCommandLine.trim()) ||
		(typeof runCmdSpec?.commandLine === "string" && runCmdSpec.commandLine.trim()) ||
		undefined;
	const absolutePathUri =
		(typeof filePermSpec?.absolutePathUri === "string" && filePermSpec.absolutePathUri.trim()) || undefined;
	const toolName =
		(typeof toolCall?.name === "string" && toolCall.name.trim()) ||
		(typeof meta?.toolName === "string" && meta.toolName.trim()) ||
		(typeof step.toolName === "string" && step.toolName.trim()) ||
		(reqEntry?.type === "runCommand"
			? "run_command"
			: reqEntry?.type === "filePermission"
				? "file_permission"
				: reqEntry?.type) ||
		(typeof step.type === "string" && step.type.trim()) ||
		"tool";
	const rawArgs =
		toolCall?.arguments ??
		toolCall?.argumentsJson ??
		meta?.arguments ??
		step.arguments ??
		step.params ??
		reqEntry?.payload;
	const direct = readRecord(rawArgs);
	if (direct) {
		return {
			toolName,
			params: direct,
			...(reqEntry?.type ? { interactionType: reqEntry.type } : {}),
			...(proposedCommandLine ? { proposedCommandLine } : {}),
			...(absolutePathUri ? { absolutePathUri } : {}),
		};
	}
	if (typeof rawArgs === "string" && rawArgs.trim()) {
		try {
			const parsed = JSON.parse(rawArgs) as unknown;
			const parsedRecord = readRecord(parsed);
			if (parsedRecord) {
				return {
					toolName,
					params: parsedRecord,
					...(reqEntry?.type ? { interactionType: reqEntry.type } : {}),
					...(proposedCommandLine ? { proposedCommandLine } : {}),
					...(absolutePathUri ? { absolutePathUri } : {}),
				};
			}
		} catch {
			return {
				toolName,
				params: { raw: rawArgs },
				...(reqEntry?.type ? { interactionType: reqEntry.type } : {}),
				...(proposedCommandLine ? { proposedCommandLine } : {}),
				...(absolutePathUri ? { absolutePathUri } : {}),
			};
		}
	}
	return {
		toolName,
		params: {},
		...(reqEntry?.type ? { interactionType: reqEntry.type } : {}),
		...(proposedCommandLine ? { proposedCommandLine } : {}),
		...(absolutePathUri ? { absolutePathUri } : {}),
	};
}

/** 从 waitingStep 中尽力还原交互式提问的 UiQuestion[] 及选项 ID 映射 */
function extractWaitingQuestions(step: Record<string, unknown>): {
	questions: UiQuestion[];
	questionIds: string[];
	questionOptionIds: Array<Array<{ id: string; label: string }>>;
	interactionType?: string;
} {
	const reqEntry = extractRequestedInteractionEntry(step);
	const askSpec = reqEntry?.type === "askQuestion" ? reqEntry.payload : undefined;
	const elicitSpec = reqEntry?.type === "elicitation" ? reqEntry.payload : undefined;
	const container = askSpec ?? readRecord(step.userQuestion) ?? readRecord(step.askUser) ?? readRecord(step.question);
	const rawList: unknown[] = Array.isArray(askSpec?.questions)
		? (askSpec?.questions as unknown[])
		: Array.isArray(step.questions)
			? step.questions
			: Array.isArray(container?.questions)
				? (container?.questions as unknown[])
				: elicitSpec
					? [elicitSpec]
					: container
						? [container]
						: [];
	const questions: UiQuestion[] = [];
	const questionIds: string[] = [];
	const questionOptionIds: Array<Array<{ id: string; label: string }>> = [];
	rawList.forEach((raw, index) => {
		const item = readRecord(raw);
		if (!item) return;
		const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `q${index + 1}`;
		const question =
			(typeof item.question === "string" && item.question.trim()) ||
			(typeof item.prompt === "string" && item.prompt.trim()) ||
			(typeof item.message === "string" && item.message.trim()) ||
			(typeof item.title === "string" && item.title.trim()) ||
			id;
		const rawOptions = Array.isArray(item.options) ? item.options : Array.isArray(item.choices) ? item.choices : [];
		const options: UiQuestionOption[] = [];
		const optIds: Array<{ id: string; label: string }> = [];
		for (const rawOption of rawOptions) {
			const option = readRecord(rawOption);
			if (!option) continue;
			const label =
				(typeof option.text === "string" && option.text.trim()) ||
				(typeof option.label === "string" && option.label.trim()) ||
				(typeof option.title === "string" && option.title.trim()) ||
				(typeof option.id === "string" && option.id.trim()) ||
				"";
			if (!label) continue;
			const optId = typeof option.id === "string" && option.id.trim() ? option.id.trim() : label;
			optIds.push({ id: optId, label });
			options.push({
				label,
				...(typeof option.description === "string" && option.description.trim()
					? { description: option.description.trim() }
					: {}),
				...(option.recommended === true ? { recommended: true } : {}),
			});
		}
		const detail =
			(typeof item.detail === "string" && item.detail.trim()) ||
			(typeof item.description === "string" && item.description.trim()) ||
			"";
		questionIds.push(id);
		questionOptionIds.push(optIds);
		questions.push({
			id,
			question,
			...(detail ? { detail } : {}),
			...(options.length > 0 ? { options } : {}),
			...(item.multiSelect === true || item.multi_select === true || item.isMultiSelect === true
				? { multiSelect: true }
				: {}),
		});
	});
	return {
		questions,
		questionIds,
		questionOptionIds,
		...(reqEntry?.type ? { interactionType: reqEntry.type } : {}),
	};
}

/** 单会话长驻状态流连接项（1 个 cascadeId 最多维持 1 条活跃订阅 + 1 份投影） */
interface SessionStreamEntry {
	cascadeId: string;
	abortController: AbortController;
	/** 本条长驻连接建立后是否仍需静默吃掉首帧完整历史基线 */
	needsInitialBaseline: boolean;
	/** 首帧基线是否已就绪（或无需等待） */
	baselineReady: boolean;
	/** 等待首帧基线就绪的回调队列 */
	baselineResolvers: Array<() => void>;
	/** 外部旁观快照节流定时器 */
	externalTimer: NodeJS.Timeout | null;
	/** 本条流是否已被主动关闭（不自动重连） */
	manualStop: boolean;
	/** 流是否已退出 */
	closed: boolean;
	/** 最近活跃时间戳（用于超限时淘汰最久未用的空闲流） */
	lastActiveAt: number;
}

/** 活跃发送轮次上下文（挂载在对应会话的长驻流上，回合结束后仅摘除不关流） */
interface ActiveTurnState {
	seq: number;
	cascadeId: string;
	sink: AgentEventSink;
	clientMessageId: string;
	baselineStepWaterline: number;
	userStepIndex?: number;
	lastTimingKey?: string;
	dispatched: boolean;
	sawRunning: boolean;
	sawActivity: boolean;
	sawOutputDelta: boolean;
	reachedTerminal: boolean;
	aborted: boolean;
	stepError: string | null;
	streamError: string | null;
	finished: boolean;
	finish: () => void;
}

/** 单驱动实例最多同时维持的长驻会话流数量（避免长周期切会话累积空闲连接） */
const MAX_SESSION_STREAMS = 8;
/** 长驻流异常断开后的重连退避参数（最大约 2 分钟窗口覆盖共享 cli-server 重启） */
const STREAM_RECONNECT_BASE_MS = 500;
const STREAM_RECONNECT_MAX_MS = 15_000;
const STREAM_RECONNECT_MAX_ATTEMPTS = 10;
/** 外部原生 TUI 旁观状态推送节流间隔（ms） */
const EXTERNAL_SNAPSHOT_DEBOUNCE_MS = 120;

export class AgyNativeDriver extends BaseAgentDriver {
	readonly id = "agy";
	readonly name = "Antigravity";
	/** 10 MiB 以内图片可内联走原生 media.inlineData（与原生 TUI maxSizeForMIME 上限 0xa00000 一致） */
	readonly maxInlineImageBytes = MAX_INLINE_IMAGE_BYTES;
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		supportsSubagents: true,
		steerAsQueue: false,
		systemPromptChannel: "append-flag",
	};

	private readonly options: AgyNativeDriverOptions;
	private readonly client: AgyConnectClient;
	private readonly agentDir?: string;
	private readonly dataDir?: string;
	/** Magpie 双路委托驱动（agy server 不支持 --gemini-dir，选中 Magpie 网关模型时懒加载委托至 AgyAcpDriver） */
	private magpieDelegate: AgyAcpDriver | null = null;
	private unsubscribeMagpieRoute: (() => void) | null = null;
	/** 宿主注入的会话级内部 MCP 端点（pi_host） */
	private internalMcp: InternalMcpEndpoint | null = null;
	/** 追加到原生系统提示词末尾的自定义指令（走 customAgentSpec.promptSectionCustomization） */
	private systemPromptAppendix = "";
	/** 单会话权限模式（只走 cascadeConfig.toolConfig.permissionConfig 覆盖，不修改全局设置） */
	private permissionMode: string = AGY_DEFAULT_PERMISSION_MODE;
	/** 原生斜杠命令缓存与可透传命令名集合 */
	private slashCommandsCache: SlashCommandInfo[] | null = null;
	private slashCommandsLoaded = false;
	private nativeSlashCommandNames = new Set<string>();

	private activeSessionId: string | null = null;
	/** 每个 cascadeId 对应的唯一状态流投影器（本端发送与外部原生 TUI 共享同一份投影） */
	private readonly projections = new Map<string, AgyCascadeProjection>();
	/** 每个 cascadeId 对应的唯一长驻流连接 */
	private readonly sessionStreams = new Map<string, SessionStreamEntry>();
	/** 刚通过 createSession 创建、尚无任何历史步骤的全新会话集合（首次建流无需等待历史基线） */
	private readonly brandNewSessions = new Set<string>();
	/** 已注册外部旁观的 cascadeId 集合（无活跃轮次时自动维持长驻流并回推外部快照） */
	private readonly externalWatchedSessions = new Set<string>();
	/** 重连计数与退避定时器（按 cascadeId 隔离） */
	private readonly streamReconnectAttempts = new Map<string, number>();
	private readonly streamReconnectTimers = new Map<string, NodeJS.Timeout>();
	/** 外部原生 TUI 状态回调（由 UniversalSession 绑定，取代 transcript.jsonl 轮询与 agy-live-bridge 双流） */
	private externalStateListener: ((cascadeId: string, snapshot: AgyProjectedSnapshot) => void) | null = null;
	/** 每个会话最近一次 waitingSteps 的去重键集合（用于审批/提问增量派发与消框） */
	private readonly waitingKeysBySession = new Map<string, Set<string>>();
	/** 每个会话最近一次上报的上下文用量（去重键 + 真实数值，供 getContextWindow 使用） */
	private readonly lastContextUsageBySession = new Map<
		string,
		{ key: string; tokens: number; contextWindow?: number }
	>();
	/** 挂起中的原生交互（requestId → 登记项） */
	private readonly pendingInteractions = new Map<string, PendingAgyInteraction>();

	private activeTurn: ActiveTurnState | null = null;
	private turnSeq = 0;
	private aborted = false;
	private disposed = false;
	/** 最近一次连接是否健康（同步供 hasLiveProcess() 读取，不做任何阻塞 I/O） */
	private connected = false;
	private interactionSeq = 0;

	private currentModelId = DEFAULT_MODEL_ID;
	private selectedModelOrAlias: AgyModelOrAlias | null = null;
	private defaultModelOrAlias: AgyModelOrAlias | null = null;
	/** label / slug / 原始 id / 命名空间 id → ModelOrAlias 的解析表（由 listModels 填充） */
	private readonly modelAliasMap = new Map<string, AgyModelOrAlias>();
	/** 内部枚举 id（如 MODEL_PLACEHOLDER_M403）→ 对外可读展示 id（如 claude-sonnet-5-5-low）的反查表 */
	private readonly modelDisplayIdMap = new Map<string, string>();
	/** 原始模型 id → 能力元信息（supportsImages / supportedMimeTypes / contextWindow） */
	private readonly modelCapsByRawId = new Map<string, AgyModelCapabilityInfo>();
	/** 最近一次拉取的模型配置快照（用于思考档位同系列变体自动匹配） */
	private cachedModelConfigs: Array<{ label: string; modelOrAlias: AgyModelOrAlias }> = [];
	private thinkingLevel = "off";

	private sessionTitleListener: ((sessionId: string, title: string) => void) | null = null;
	private readonly lastTitleBySession = new Map<string, string>();

	constructor(cwd: string, options: AgyNativeDriverOptions = {}) {
		super(cwd);
		this.options = options;
		this.agentDir = options.agentDir;
		this.dataDir = options.dataDir;
		this.client = options.client ?? getSharedAgyConnectClient(options.routeKey ?? "official");
		this.unsubscribeMagpieRoute = onAgyMagpieRouteChange(() => {
			this.slashCommandsCache = null;
			this.slashCommandsLoaded = false;
		});
	}

	/** 判断目标模型（或当前选中模型）是否命中 Magpie 双路网关路由 */
	private isMagpieRoute(modelId?: string): boolean {
		const bare = stripAgyEnginePrefix((modelId ?? this.currentModelId ?? "").trim());
		return Boolean(resolveAgyGeminiRoute(bare).geminiDir);
	}

	/** 解析极简模式或显式配置对应的 agent.md 路径（支持切换 cwd 后动态生效） */
	private resolveAgentPath(): string | undefined {
		if (this.options.agentPath) return this.options.agentPath;
		if (!this.options.quickAskMode) return undefined;
		const localAgentMd = join(this.cwd, ".agents", "agents", "quick-ask", "agent.md");
		if (existsSync(localAgentMd)) return localAgentMd;
		if (this.options.quickAskFallbackDir) {
			const fallbackAgentMd = join(this.options.quickAskFallbackDir, ".agents", "agents", "quick-ask", "agent.md");
			if (existsSync(fallbackAgentMd)) return fallbackAgentMd;
		}
		return join(ensureAgyQuickAskDir(), ".agents", "agents", "quick-ask", "agent.md");
	}

	/** 懒加载并同步 Magpie 双路委托驱动（通过 AgyAcpDriver 的 `--gemini-dir .gemini-magpie` 隔离通道执行） */
	private ensureMagpieDelegate(): AgyAcpDriver {
		if (!this.magpieDelegate) {
			const delegate = this.options.createMagpieDelegate
				? this.options.createMagpieDelegate(this.cwd, { agentDir: this.agentDir, dataDir: this.dataDir })
				: new AgyAcpDriver(this.cwd, {
						agentDir: this.agentDir,
						dataDir: this.dataDir,
						...(this.options.quickAskMode
							? { extraArgs: ["--agent", "quick-ask"], quickAskDir: this.options.quickAskFallbackDir }
							: {}),
					});
			delegate.setPermissionMode(this.permissionMode);
			delegate.setThinkingLevel(this.thinkingLevel);
			if (this.systemPromptAppendix) delegate.setSystemPromptAppendix(this.systemPromptAppendix);
			if (this.internalMcp && typeof delegate.setInternalMcp === "function") {
				delegate.setInternalMcp(this.internalMcp);
			}
			if (this.sessionTitleListener) {
				delegate.onSessionTitleUpdate(this.sessionTitleListener);
			}
			this.magpieDelegate = delegate;
		}
		return this.magpieDelegate;
	}

	/** 更新当前工作目录：斜杠命令（项目级技能/命令）与 cwd 相关，需清空缓存 */
	override setCwd(cwd: string): void {
		super.setCwd(cwd);
		this.slashCommandsCache = null;
		this.slashCommandsLoaded = false;
		this.nativeSlashCommandNames = new Set();
		this.magpieDelegate?.setCwd(cwd);
	}

	/** 保存宿主注入的内部 MCP 端点（经 customAgentSpec.mcpServers 透传，不污染全局 MCP） */
	override setInternalMcp(endpoint: InternalMcpEndpoint | null): void {
		this.internalMcp = endpoint;
		if (this.magpieDelegate && typeof this.magpieDelegate.setInternalMcp === "function") {
			this.magpieDelegate.setInternalMcp(endpoint);
		}
	}

	/** 设置追加到原生系统提示词末尾的自定义指令 */
	override setSystemPromptAppendix(appendix: string): void {
		this.systemPromptAppendix = (appendix || "").trim();
		this.magpieDelegate?.setSystemPromptAppendix(this.systemPromptAppendix);
	}

	/** 构造发往 StartCascade / SendUserCascadeMessage 的 customAgentSpec（无任何内容时返回 undefined） */
	private buildCustomAgentSpec(): AgyCustomAgentSpec | undefined {
		const base: Record<string, unknown> = this.options.customAgentSpec ? { ...this.options.customAgentSpec } : {};
		const enabledServers = withInternalMcpServer(
			collectEnabledMcpServers({ cwd: this.cwd, agentDir: this.agentDir, dataDir: this.dataDir }),
			this.internalMcp,
		);
		const mcpServers: AgyMcpServerSpec[] = [];
		for (const [name, raw] of Object.entries(enabledServers)) {
			if (!raw) continue;
			const spec: AgyMcpServerSpec = { serverName: name };
			const rawRec = raw as unknown as Record<string, unknown>;
			// 远端 URL 与本地 stdio command 互斥，避免同一 MCP 同时写入两种传输字段
			if (raw.url) {
				spec.serverUrl = raw.url;
				if (raw.headers && Object.keys(raw.headers).length > 0) spec.headers = raw.headers;
			} else if (raw.command) {
				spec.command = raw.command;
				if (raw.args && raw.args.length > 0) spec.args = raw.args;
				if (raw.env && Object.keys(raw.env).length > 0) spec.env = raw.env;
				if (raw.cwd) spec.cwd = raw.cwd;
			}
			if (raw.enabled === false) spec.disabled = true;
			if (Array.isArray(rawRec.enabledTools) && rawRec.enabledTools.length > 0) {
				spec.enabledTools = rawRec.enabledTools.filter((t): t is string => typeof t === "string");
			}
			if (Array.isArray(rawRec.disabledTools) && rawRec.disabledTools.length > 0) {
				spec.disabledTools = rawRec.disabledTools.filter((t): t is string => typeof t === "string");
			}
			mcpServers.push(spec);
		}
		const existingMcp = Array.isArray(base.mcpServers) ? (base.mcpServers as AgyMcpServerSpec[]) : [];
		const mergedMcp = [
			...existingMcp.filter((item) => !mcpServers.some((next) => next.serverName === item?.serverName)),
			...mcpServers,
		];
		if (mergedMcp.length > 0) base.mcpServers = mergedMcp;

		const appendix = this.systemPromptAppendix.trim();
		if (appendix) {
			const existingPrompt = readRecord(base.promptSectionCustomization);
			const existingAppend = Array.isArray(existingPrompt?.appendPromptSections)
				? (existingPrompt?.appendPromptSections as unknown[])
				: [];
			base.promptSectionCustomization = {
				...(existingPrompt ?? {}),
				appendPromptSections: [...existingAppend, { title: "LenDeck Custom Instructions", content: appendix }],
			};
		}
		if (Object.keys(base).length === 0) return undefined;
		return base as AgyCustomAgentSpec;
	}

	// ───────────────────────────── 权限与思考档位 ─────────────────────────────

	override permissionModeOptions(): string[] {
		return [...AGY_PERMISSION_MODES];
	}

	override currentPermissionMode(): string {
		return this.permissionMode;
	}

	override setPermissionMode(mode: string): void {
		if (!(AGY_PERMISSION_MODES as readonly string[]).includes(mode)) return;
		this.permissionMode = mode;
		this.magpieDelegate?.setPermissionMode(mode);
	}

	// ───────────────────────────── 会话生命周期 ─────────────────────────────

	async createSession(): Promise<string> {
		if (this.isMagpieRoute()) {
			const delegate = this.ensureMagpieDelegate();
			await delegate.setModel(this.currentModelId);
			const sid = await delegate.createSession();
			this.activeSessionId = sid;
			return sid;
		}
		const workspaceUri = pathToFileURL(this.cwd).href;
		const cascadeId = await this.client.startCascade([workspaceUri], {
			agentPath: this.resolveAgentPath(),
			customAgentSpec: this.buildCustomAgentSpec(),
		});
		this.activeSessionId = cascadeId;
		this.closeSessionStream(cascadeId);
		this.brandNewSessions.add(cascadeId);
		this.projections.set(cascadeId, new AgyCascadeProjection(cascadeId));
		this.waitingKeysBySession.delete(cascadeId);
		this.connected = true;
		return cascadeId;
	}

	async resumeSession(sessionId: string): Promise<void> {
		if (!sessionId) {
			this.activeSessionId = null;
			await this.magpieDelegate?.resumeSession("");
			return;
		}
		this.activeSessionId = sessionId;
		if (this.isMagpieRoute()) {
			await this.ensureMagpieDelegate().resumeSession(sessionId);
			return;
		}
		if (!this.projections.has(sessionId)) {
			this.projections.set(sessionId, new AgyCascadeProjection(sessionId));
		}
	}

	invalidateSession(sessionId: string): void {
		if (!sessionId) return;
		this.magpieDelegate?.invalidateSession(sessionId);
		this.closeSessionStream(sessionId);
		this.brandNewSessions.delete(sessionId);
		this.externalWatchedSessions.delete(sessionId);
		this.projections.delete(sessionId);
		this.waitingKeysBySession.delete(sessionId);
		this.lastContextUsageBySession.delete(sessionId);
		this.lastTitleBySession.delete(sessionId);
		for (const [requestId, entry] of this.pendingInteractions) {
			if (entry.cascadeId === sessionId) this.pendingInteractions.delete(requestId);
		}
	}

	/** 绑定外部原生 TUI 状态监听（由 UniversalSession 注入，共享同一条长驻流与投影） */
	setExternalStateListener(listener: ((cascadeId: string, snapshot: AgyProjectedSnapshot) => void) | null): void {
		this.externalStateListener = listener;
	}

	/** 为指定原生 agy 会话预热/维持长驻流，实时感知外部原生 TUI 的新增步骤与耗时 */
	attachExternalSession(sessionId: string): void {
		if (this.isMagpieRoute()) return;
		const cascadeId = (sessionId || "").trim();
		if (!cascadeId || this.disposed) return;
		this.externalWatchedSessions.add(cascadeId);
		this.streamReconnectAttempts.delete(cascadeId);
		this.ensureProjection(cascadeId);
		const existing = this.sessionStreams.get(cascadeId);
		if (existing && !existing.closed) {
			existing.lastActiveAt = Date.now();
			return;
		}
		// 外部旁观不强制拉起离线 server（autoStart: false），仅当共享 cli-server 在线时直连
		this.openSessionStream(cascadeId, { autoStart: false, expectBaseline: true });
	}

	/** 停止指定会话的外部旁观并关闭空闲长驻流 */
	detachExternalSession(sessionId: string): void {
		const cascadeId = (sessionId || "").trim();
		if (!cascadeId) return;
		this.externalWatchedSessions.delete(cascadeId);
		if (this.activeTurn?.cascadeId !== cascadeId) {
			this.closeSessionStream(cascadeId);
		}
	}

	/** 判断指定会话当前是否已有活跃的原生单会话长驻流（供 agy-wakeup-sync 抑制 transcript 双源争写） */
	hasActiveSessionStream(sessionId: string): boolean {
		const cascadeId = (sessionId || "").trim();
		if (!cascadeId) return false;
		const entry = this.sessionStreams.get(cascadeId);
		return Boolean(entry && !entry.closed && !entry.abortController.signal.aborted);
	}

	/** 获取指定会话投影当前已知的最大 stepIndex（供 UniversalSession 在回合收尾时对齐水位线） */
	getProjectionMaxStepIndex(sessionId: string): number {
		return this.projections.get(sessionId)?.getMaxStepIndex() ?? -1;
	}

	getSessionId(): string | null {
		if (this.isMagpieRoute() && this.magpieDelegate) {
			return this.magpieDelegate.getSessionId() ?? this.activeSessionId;
		}
		return this.activeSessionId;
	}

	getActiveSessionId(): string | null {
		if (this.isMagpieRoute() && this.magpieDelegate) {
			return this.magpieDelegate.getActiveSessionId() ?? this.activeSessionId;
		}
		return this.activeSessionId;
	}

	/** 同步返回最近一次连接状态（综合活跃长驻流与最近 RPC 健康，不做任何阻塞 I/O） */
	hasLiveProcess(): boolean {
		if (this.isMagpieRoute()) {
			return this.magpieDelegate?.hasLiveProcess() ?? false;
		}
		return this.sessionStreams.size > 0 || this.connected;
	}

	override setThinkingLevel(level: string): void {
		const normalized = (level || "off").trim().toLowerCase();
		this.thinkingLevel = normalized || "off";
		this.magpieDelegate?.setThinkingLevel(this.thinkingLevel);
	}

	getThinkingLevel(): string {
		return this.thinkingLevel;
	}

	override getSupportedThinkingLevels(modelId?: string): string[] {
		const fixed = this.resolveExplicitThinkingVariant(modelId ?? this.currentModelId ?? undefined);
		if (fixed) return [fixed];
		// 无内置档位后缀的模型开放完整档位，并通过 completionConfigOverride.thinkingLevel 透传
		return [...AGY_NATIVE_THINKING_LEVELS];
	}

	/** 将当前思考档位映射为 proto CompletionConfiguration.thinking_level（off/未知返回 undefined） */
	private resolveThinkingLevelInt(): number | undefined {
		const level = (this.thinkingLevel || "").trim().toLowerCase();
		if (!level || level === "off") return undefined;
		const mapped = AGY_THINKING_LEVEL_TO_INT[level];
		return typeof mapped === "number" ? mapped : undefined;
	}

	/**
	 * 从模型标识、展示名或 AgyModelOrAlias 中提取内置思考档位后缀（唯一判定单源）。
	 * 例如 "agy/gemini-4-hydrogen-low" / "Gemini 4 Hydrogen (Low)" / 对应枚举 → "low"；
	 * 无内置档位后缀则返回 undefined。
	 */
	private resolveExplicitThinkingVariant(target: string | AgyModelOrAlias | null | undefined): string | undefined {
		if (!target) return undefined;
		const parseText = (text: string): string | undefined => {
			const trimmed = text.trim();
			if (!trimmed) return undefined;
			const paren = /\((minimal|low|medium|high|xhigh|max|extra high)\)\s*$/i.exec(trimmed);
			if (paren) {
				const norm = paren[1].toLowerCase();
				return norm === "extra high" ? "xhigh" : norm;
			}
			const noNs = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
			const suffix = /(?:^|[-_:])(minimal|low|medium|high|xhigh|max)$/i.exec(noNs);
			return suffix ? suffix[1].toLowerCase() : undefined;
		};

		if (typeof target !== "string") {
			const rawId = resolveModelOrAliasId(target);
			if (!rawId) return undefined;
			const current = this.cachedModelConfigs.find((entry) => resolveModelOrAliasId(entry.modelOrAlias) === rawId);
			if (current?.label) {
				const fromLabel = parseText(current.label);
				if (fromLabel) return fromLabel;
			}
			return parseText(this.resolveDisplayModelId(target) || rawId);
		}

		const trimmed = target.trim();
		if (!trimmed) return undefined;
		const direct = parseText(trimmed);
		if (direct) return direct;
		const normalized = trimmed.toLowerCase();
		const stripped = normalized.startsWith("agy/") ? normalized.slice(4) : normalized;
		const matched = this.cachedModelConfigs.find((entry) => {
			const raw = resolveModelOrAliasId(entry.modelOrAlias)?.toLowerCase() ?? "";
			const label = entry.label.trim().toLowerCase();
			const slug = slugifyAgyModelLabel(entry.label).toLowerCase();
			return raw === normalized || raw === stripped || label === normalized || slug === normalized || slug === stripped;
		});
		if (matched?.label) {
			return parseText(matched.label);
		}
		return undefined;
	}

	/** 判断当前模型是否已显式自带思考档位后缀 */
	private hasExplicitThinkingVariant(base: AgyModelOrAlias | null): boolean {
		return Boolean(this.resolveExplicitThinkingVariant(base));
	}

	/** 构建单会话 cascadeConfig：严格尊重用户所选模型，绝不暗中替换为其他变体；仅无内置档位后缀的模型透传 thinkingLevel */
	private buildCascadeConfig(requestedModel: AgyModelOrAlias | null): Record<string, unknown> {
		const plannerConfig: Record<string, unknown> = {};
		if (requestedModel) plannerConfig.requestedModel = requestedModel;
		const thinkingInt = this.resolveThinkingLevelInt();
		if (typeof thinkingInt === "number" && !this.hasExplicitThinkingVariant(requestedModel)) {
			plannerConfig.completionConfigOverride = { thinkingLevel: thinkingInt };
		}
		const preset = AGY_PERMISSION_PRESET_BY_MODE[this.permissionMode] ?? AgyPermissionPreset.TURBO;
		const config: Record<string, unknown> = {
			toolConfig: { permissionConfig: { effectivePermissionPreset: preset } },
		};
		if (Object.keys(plannerConfig).length > 0) config.plannerConfig = plannerConfig;
		return config;
	}

	// ───────────────────────────── 单会话长驻流管理 ─────────────────────────────

	/** 判断状态字符串是否为非运行终态 */
	private isTerminalRunStatus(status: string): boolean {
		const upper = status.toUpperCase();
		return (
			upper === "CASCADE_RUN_STATUS_IDLE" ||
			upper === "IDLE" ||
			upper === "CASCADE_RUN_STATUS_DONE" ||
			upper === "DONE" ||
			upper === "CASCADE_RUN_STATUS_COMPLETED" ||
			upper === "COMPLETED" ||
			upper === "CASCADE_RUN_STATUS_CANCELLED" ||
			upper === "CANCELLED" ||
			upper === "CASCADE_RUN_STATUS_FAILED" ||
			upper === "FAILED" ||
			upper === "CASCADE_RUN_STATUS_ERROR" ||
			upper === "ERROR"
		);
	}

	/** 唤醒等待该会话首帧基线就绪的所有调用方 */
	private markStreamBaselineReady(entry: SessionStreamEntry): void {
		if (entry.baselineReady) return;
		entry.baselineReady = true;
		const resolvers = entry.baselineResolvers.splice(0, entry.baselineResolvers.length);
		for (const resolve of resolvers) resolve();
	}

	/** 清除指定会话的断线重连定时器 */
	private clearReconnectTimer(cascadeId: string): void {
		const timer = this.streamReconnectTimers.get(cascadeId);
		if (timer) {
			clearTimeout(timer);
			this.streamReconnectTimers.delete(cascadeId);
		}
	}

	/** 主动关闭指定会话的长驻流与节流/重连定时器（不会触发自动重连） */
	private closeSessionStream(cascadeId: string): void {
		this.clearReconnectTimer(cascadeId);
		this.streamReconnectAttempts.delete(cascadeId);
		const entry = this.sessionStreams.get(cascadeId);
		if (!entry) return;
		this.sessionStreams.delete(cascadeId);
		entry.manualStop = true;
		entry.closed = true;
		if (entry.externalTimer) {
			clearTimeout(entry.externalTimer);
			entry.externalTimer = null;
		}
		this.markStreamBaselineReady(entry);
		try {
			entry.abortController.abort();
		} catch {
			// 已中止时重复 abort 无副作用
		}
	}

	/** 超限时优先淘汰非外部旁观的最久未用空闲流；若全为外部旁观流再淘汰最老一条并同步解除旁观标记 */
	private evictIdleSessionStreamsIfNeeded(keepCascadeId: string): void {
		if (this.sessionStreams.size < MAX_SESSION_STREAMS) return;
		const pickOldest = (skipWatched: boolean): string | null => {
			let oldestKey: string | null = null;
			let oldestAt = Infinity;
			for (const [cid, entry] of this.sessionStreams) {
				if (cid === keepCascadeId || cid === this.activeSessionId || this.activeTurn?.cascadeId === cid) continue;
				if (skipWatched && this.externalWatchedSessions.has(cid)) continue;
				if (entry.lastActiveAt < oldestAt) {
					oldestAt = entry.lastActiveAt;
					oldestKey = cid;
				}
			}
			return oldestKey;
		};
		const candidate = pickOldest(true) ?? pickOldest(false);
		if (candidate) {
			this.externalWatchedSessions.delete(candidate);
			this.closeSessionStream(candidate);
		}
	}

	/** 建立指定会话的唯一长驻 StreamAgentStateUpdates 连接 */
	private openSessionStream(
		cascadeId: string,
		options: { autoStart: boolean; expectBaseline: boolean },
	): SessionStreamEntry {
		const existing = this.sessionStreams.get(cascadeId);
		if (existing && !existing.closed && !existing.abortController.signal.aborted) {
			existing.lastActiveAt = Date.now();
			return existing;
		}
		this.clearReconnectTimer(cascadeId);
		this.evictIdleSessionStreamsIfNeeded(cascadeId);
		this.ensureProjection(cascadeId);

		const abortController = new AbortController();
		const entry: SessionStreamEntry = {
			cascadeId,
			abortController,
			needsInitialBaseline: options.expectBaseline,
			baselineReady: !options.expectBaseline,
			baselineResolvers: [],
			externalTimer: null,
			manualStop: false,
			closed: false,
			lastActiveAt: Date.now(),
		};
		this.sessionStreams.set(cascadeId, entry);

		void this.client
			.streamAgentState(
				cascadeId,
				(envelope) => {
					if (entry.closed || entry.abortController.signal.aborted || this.disposed) return;
					entry.lastActiveAt = Date.now();
					this.connected = true;
					this.streamReconnectAttempts.delete(cascadeId);
					this.handleStreamEnvelope(entry, envelope);
				},
				{ signal: abortController.signal, autoStart: options.autoStart },
			)
			.then(
				() => {
					this.handleStreamClosed(entry, null);
				},
				(err) => {
					this.handleStreamClosed(entry, err);
				},
			);

		return entry;
	}

	/** 长驻流退出收尾：严格校验 entry 身份避免旧流误杀新回合，清理粘滞工作态并按需退避重连 */
	private handleStreamClosed(entry: SessionStreamEntry, err: unknown): void {
		const { cascadeId } = entry;
		const isCurrentStream = this.sessionStreams.get(cascadeId) === entry;
		entry.closed = true;
		if (entry.externalTimer) {
			clearTimeout(entry.externalTimer);
			entry.externalTimer = null;
		}
		this.markStreamBaselineReady(entry);
		if (isCurrentStream) {
			this.sessionStreams.delete(cascadeId);
		}
		if (err && !entry.manualStop && !entry.abortController.signal.aborted && this.sessionStreams.size === 0) {
			this.connected = false;
		}

		// 仅当前活跃流非主动关闭时，才允许向活跃轮次报告断流错误（防止旧流关闭延迟误杀同 cascadeId 的新回合）
		const turn = this.activeTurn;
		if (isCurrentStream && !entry.manualStop && turn && turn.cascadeId === cascadeId && !turn.finished) {
			if (!turn.reachedTerminal && !turn.aborted && !this.disposed && !this.aborted) {
				turn.streamError = turn.streamError ?? (err ? messageOf(err) : "Antigravity 状态流意外中断");
			}
			turn.finish();
		}

		// 外部旁观断流时若投影仍停留在运行态，主动复位并推送一次非工作态快照，避免前端 Working 粘滞
		if (isCurrentStream && !this.disposed && this.activeTurn?.cascadeId !== cascadeId && this.externalStateListener) {
			const projection = this.projections.get(cascadeId);
			if (projection && projection.isRunning()) {
				projection.status = "CASCADE_RUN_STATUS_IDLE";
				projection.fullyIdle = true;
				const snapshot = projection.buildSnapshot({
					resolveModelId: (rawId) => this.resolveDisplayModelId({ model: rawId }),
				});
				this.externalStateListener(cascadeId, snapshot);
			}
		}

		// 非主动关闭且仍需外部旁观时，按指数退避自动重连（重连后首帧静默快进基线）
		if (!isCurrentStream || entry.manualStop || this.disposed || !this.externalWatchedSessions.has(cascadeId)) return;
		const attempt = this.streamReconnectAttempts.get(cascadeId) ?? 0;
		if (attempt >= STREAM_RECONNECT_MAX_ATTEMPTS) return;
		this.streamReconnectAttempts.set(cascadeId, attempt + 1);
		const delayMs = Math.min(STREAM_RECONNECT_MAX_MS, STREAM_RECONNECT_BASE_MS * Math.pow(2, attempt));
		this.clearReconnectTimer(cascadeId);
		const timer = setTimeout(() => {
			this.streamReconnectTimers.delete(cascadeId);
			if (this.disposed || !this.externalWatchedSessions.has(cascadeId)) return;
			this.openSessionStream(cascadeId, { autoStart: false, expectBaseline: true });
		}, delayMs);
		timer.unref?.();
		this.streamReconnectTimers.set(cascadeId, timer);
	}

	/** 等待长驻流的首帧基线就绪（热流直接 0ms 返回；冷流最多等 timeoutMs，超时后移除自身防闭包累积） */
	private waitForStreamBaseline(entry: SessionStreamEntry, timeoutMs: number): Promise<void> {
		if (entry.baselineReady || entry.closed) return Promise.resolve();
		return new Promise<void>((resolve) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				const idx = entry.baselineResolvers.indexOf(done);
				if (idx >= 0) entry.baselineResolvers.splice(idx, 1);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			timer.unref?.();
			entry.baselineResolvers.push(done);
		});
	}

	/** 节流向 UniversalSession 推送外部原生 TUI 的状态快照（终态立即推送；空空闲会话跳过无效构造） */
	private scheduleExternalSnapshot(entry: SessionStreamEntry, immediate = false): void {
		if (!this.externalStateListener || this.disposed) return;
		const emitNow = () => {
			if (entry.externalTimer) {
				clearTimeout(entry.externalTimer);
				entry.externalTimer = null;
			}
			const listener = this.externalStateListener;
			if (!listener || this.disposed || this.activeTurn?.cascadeId === entry.cascadeId) return;
			const projection = this.projections.get(entry.cascadeId);
			if (!projection || (projection.getMaxStepIndex() < 0 && !projection.isRunning())) return;
			const snapshot = projection.buildSnapshot({
				resolveModelId: (rawId) => this.resolveDisplayModelId({ model: rawId }),
			});
			listener(entry.cascadeId, snapshot);
		};
		if (immediate) {
			emitNow();
			return;
		}
		if (entry.externalTimer) return;
		entry.externalTimer = setTimeout(emitNow, EXTERNAL_SNAPSHOT_DEBOUNCE_MS);
		entry.externalTimer.unref?.();
	}

	/** 统一处理长驻流收到的单帧状态更新：有 activeTurn 喂给 sink，无 activeTurn 同步给外部旁观 */
	private handleStreamEnvelope(entry: SessionStreamEntry, envelope: AgyStateUpdateEnvelope): void {
		const { cascadeId } = entry;
		const projection = this.ensureProjection(cascadeId);
		const turn = this.activeTurn?.cascadeId === cascadeId ? this.activeTurn : null;

		this.handleEnvelopeTitle(cascadeId, envelope);

		const stepsUpdate = envelope.update?.mainTrajectoryUpdate?.stepsUpdate;
		const indices = Array.isArray(stepsUpdate?.indices) ? stepsUpdate.indices : [];
		const totalLength = typeof stepsUpdate?.totalLength === "number" ? stepsUpdate.totalLength : undefined;
		// 严格判定完整基线：空历史、或覆盖全部 totalLength、或无 totalLength 时包含首步 0（不以 turn.dispatched 放宽）
		const hasBaselineSteps = Boolean(
			stepsUpdate &&
			(totalLength === 0 ||
				(indices.length > 0 &&
					((totalLength !== undefined && indices.length >= totalLength) ||
						(totalLength === undefined && indices.includes(0))))),
		);

		let suppressInitialDeltas = false;
		let suppressUpToStepIndex: number | undefined = undefined;
		let pureBaselineFastForward = false;

		if (entry.needsInitialBaseline) {
			let localUserStep = -1;
			let lastUserStep = -1;
			if (turn?.dispatched && indices.length > 0 && Array.isArray(stepsUpdate?.steps)) {
				const count = Math.min(indices.length, stepsUpdate.steps.length);
				for (let i = 0; i < count; i++) {
					const st = stepsUpdate.steps[i] as Record<string, unknown> | undefined;
					const ui = st?.userInput as Record<string, unknown> | undefined;
					const idx = Number(indices[i]);
					if (!Number.isInteger(idx) || idx < 0) continue;
					if (ui) lastUserStep = idx;
					if (ui?.clientMessageId === turn.clientMessageId) {
						localUserStep = idx;
					}
				}
			}

			if (hasBaselineSteps || localUserStep >= 0) {
				entry.needsInitialBaseline = false;
				this.markStreamBaselineReady(entry);
				if (turn?.dispatched) {
					const frameStatus = typeof envelope.update?.status === "string" ? envelope.update.status.toUpperCase() : "";
					const isRunningFrame = frameStatus.includes("RUNNING") || frameStatus.includes("GENERATING");
					if (localUserStep >= 0) {
						suppressUpToStepIndex = localUserStep;
					} else if (isRunningFrame && turn.baselineStepWaterline >= 0) {
						suppressUpToStepIndex = turn.baselineStepWaterline;
					} else if (isRunningFrame && lastUserStep >= 0) {
						// waterline < 0 且服务端未回传 clientMessageId 的 RUNNING 帧：抑制最后一个 USER_INPUT 及之前的旧历史，仅放行本轮回复
						suppressUpToStepIndex = lastUserStep;
					} else {
						// 非 RUNNING 迟到基线或不含本轮边界：整帧按纯基线静默吃掉，绝不重放旧历史
						suppressInitialDeltas = true;
						pureBaselineFastForward = true;
					}
				} else {
					suppressInitialDeltas = true;
					pureBaselineFastForward = true;
				}
			} else if (stepsUpdate && indices.length > 0) {
				// 基线尚未完整前到达的稀疏分片帧：一律静默写入投影，防止重放旧历史
				suppressInitialDeltas = true;
				pureBaselineFastForward = true;
			}
		}

		// 无活跃轮次（外部原生 TUI / 后台任务）或发消息前尚未 dispatched 或纯基线快进：一律静默同步投影
		if (!turn || !turn.dispatched || pureBaselineFastForward) {
			this.handleWaitingSteps(cascadeId, envelope.update, null, true);
			projection.applyEnvelope(envelope, { suppressInitialDeltas: true });
			if (!turn && this.externalStateListener) {
				const isIdle = !projection.isRunning() && (this.isTerminalRunStatus(projection.status) || projection.fullyIdle);
				this.scheduleExternalSnapshot(entry, isIdle);
			}
			return;
		}

		// 活跃轮次已发消息：先更新投影再派发审批/提问与增量 delta 给 turn.sink
		const deltas = projection.applyEnvelope(envelope, {
			suppressInitialDeltas,
			...(!suppressInitialDeltas && suppressUpToStepIndex !== undefined ? { suppressUpToStepIndex } : {}),
		});
		this.handleWaitingSteps(cascadeId, envelope.update, turn.sink, suppressInitialDeltas, projection);

		for (const delta of deltas) {
			if (delta.type === "error") {
				turn.stepError = delta.message;
				turn.sawActivity = true;
				continue;
			}
			if (
				delta.type === "text_delta" ||
				delta.type === "thinking_delta" ||
				delta.type === "tool_start" ||
				delta.type === "tool_end"
			) {
				turn.sawActivity = true;
				turn.sawOutputDelta = true;
			} else if (delta.type === "hook_event") {
				turn.sawActivity = true;
			}
			this.dispatchDelta(cascadeId, delta, turn.sink);
		}

		// 上下文窗口用量与步级真实生成耗时更新（合并为单次 onContextUsageUpdate 推送）
		const usage = projection.contextUsage;
		let contextPayload: { contextTokens: number; contextWindow?: number } | null = null;
		if (usage && typeof usage.tokens === "number") {
			const prevUsage = this.lastContextUsageBySession.get(cascadeId);
			const nextKey = `${usage.tokens}|${usage.contextWindow ?? ""}`;
			if (prevUsage?.key !== nextKey) {
				this.lastContextUsageBySession.set(cascadeId, {
					key: nextKey,
					tokens: usage.tokens,
					...(typeof usage.contextWindow === "number" ? { contextWindow: usage.contextWindow } : {}),
				});
				contextPayload = {
					contextTokens: usage.tokens,
					...(typeof usage.contextWindow === "number" ? { contextWindow: usage.contextWindow } : {}),
				};
			}
		}

		if (turn.userStepIndex === undefined && turn.clientMessageId) {
			const foundUserStep = projection.findUserStepIndexByClientMessageId(turn.clientMessageId);
			if (foundUserStep >= 0) turn.userStepIndex = foundUserStep;
		}
		const afterStepIndex = turn.userStepIndex ?? turn.baselineStepWaterline;
		const stepTiming = projection.getTurnStepTimingSummary(afterStepIndex);
		const nextTimingKey = stepTiming ? `${stepTiming.ttftMs ?? ""}|${stepTiming.genDurationMs ?? ""}` : "";
		let timingPayload: { ttftMs?: number; genDurationMs?: number } | null = null;
		if (stepTiming && turn.lastTimingKey !== nextTimingKey) {
			turn.lastTimingKey = nextTimingKey;
			timingPayload = stepTiming;
		}

		if (contextPayload || timingPayload) {
			turn.sink.onContextUsageUpdate?.({
				...(contextPayload ?? {}),
				...(timingPayload ?? {}),
			});
		}

		if (projection.isRunning()) turn.sawRunning = true;

		if (
			(turn.sawRunning || turn.sawActivity || Boolean(turn.stepError)) &&
			!projection.isRunning() &&
			(this.isTerminalRunStatus(projection.status) || projection.fullyIdle === true)
		) {
			turn.reachedTerminal = true;
			turn.finish();
		}
	}

	// ───────────────────────────── 回合执行 ─────────────────────────────

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) return;
		this.aborted = false;
		if (this.isMagpieRoute()) {
			const delegate = this.ensureMagpieDelegate();
			await delegate.setModel(this.currentModelId);
			if (this.activeSessionId && delegate.getActiveSessionId() !== this.activeSessionId) {
				await delegate.resumeSession(this.activeSessionId);
			}
			await delegate.sendPrompt(prompt, attachments, sink);
			const nextSid = delegate.getActiveSessionId();
			if (nextSid) this.activeSessionId = nextSid;
			return;
		}

		let cascadeId = this.activeSessionId;
		if (!cascadeId) {
			try {
				cascadeId = await this.createSession();
			} catch (err) {
				this.connected = false;
				if (!this.aborted && !this.disposed) {
					sink.onError(`创建 Antigravity 会话失败: ${messageOf(err)}`);
				}
				return;
			}
			// createSession 期间被用户 abort 或 dispose：不再继续发射事件或发消息
			if (this.aborted || this.disposed) return;
			sink.onSessionStarted?.(cascadeId);
		}
		const isBrandNewSession = this.brandNewSessions.delete(cascadeId);

		const projection = this.ensureProjection(cascadeId);
		const turnSeq = ++this.turnSeq;
		const clientMessageId = `lendeck-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		projection.registerLocalClientMessageId(clientMessageId);

		let resolveDone!: () => void;
		const donePromise = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		const turnState: ActiveTurnState = {
			seq: turnSeq,
			cascadeId,
			sink,
			clientMessageId,
			baselineStepWaterline: projection.getMaxStepIndex(),
			dispatched: false,
			sawRunning: false,
			sawActivity: false,
			sawOutputDelta: false,
			reachedTerminal: false,
			aborted: false,
			stepError: null,
			streamError: null,
			finished: false,
			finish: () => {
				if (turnState.finished) return;
				turnState.finished = true;
				resolveDone();
			},
		};
		this.activeTurn = turnState;
		this.connected = true;
		claimAgyDriverStream(cascadeId);
		this.options.onDriverOwnershipChange?.(cascadeId, true);

		// 先确保长驻流存在，再直接按 streamEntry.baselineReady 决定是否等待首帧基线（避免回滚后刚重开流却漏等）
		const streamEntry = this.openSessionStream(cascadeId, {
			autoStart: true,
			expectBaseline: !isBrandNewSession,
		});

		let turnRequestedModel: AgyModelOrAlias | null = null;
		try {
			if (!isBrandNewSession && !streamEntry.baselineReady) {
				await this.waitForStreamBaseline(streamEntry, 1500);
			}
			if (!turnState.finished && !turnState.aborted && !this.aborted && !this.disposed) {
				let requestedModel: AgyModelOrAlias | null = null;
				let effectiveText = "";
				let media: AgyMediaPayload[] = [];
				let customAgentSpec: AgyCustomAgentSpec | undefined;
				try {
					requestedModel = await this.resolveRequestedModelForTurn();
					turnRequestedModel = requestedModel;
					const prepared = await this.preparePromptAndMedia(prompt, attachments);
					effectiveText = prepared.text;
					media = prepared.media;
					customAgentSpec = this.buildCustomAgentSpec();
				} catch (err) {
					if (!turnState.aborted && !this.aborted && !this.disposed) {
						turnState.streamError = `准备消息失败: ${messageOf(err)}`;
					}
					turnState.finish();
				}

				// 准备期完成后二次检查中止状态，防止用户点停止后仍发出 RPC
				if (!turnState.finished && !turnState.aborted && !this.aborted && !this.disposed) {
					try {
						this.waitingKeysBySession.delete(cascadeId);
						turnState.baselineStepWaterline = projection.getMaxStepIndex();
						turnState.dispatched = true;
						await this.client.sendCascadeUserMessage({
							cascadeId,
							clientMessageId,
							items: [{ text: effectiveText }],
							...(media.length > 0 ? { media } : {}),
							...(customAgentSpec ? { customAgentSpec } : {}),
							cascadeConfig: this.buildCascadeConfig(requestedModel),
						});
						// 若发送 RPC 期间用户触发了 abort/dispose，补发一次 cancelInvocation 防幽灵运行
						if (turnState.aborted || this.aborted || this.disposed) {
							void this.client.cancelInvocation(cascadeId).catch(() => {});
						}
					} catch (err) {
						if (!turnState.aborted && !this.aborted && !this.disposed) {
							this.connected = false;
							turnState.streamError = `发送消息失败: ${messageOf(err)}`;
						}
						turnState.finish();
					}
				}
			}

			await donePromise;

			// 仅在用户主动中止或驱动销毁时静默退出；长驻流本身保持活跃供后续轮次与外部旁观复用
			if (turnState.aborted || this.aborted || this.disposed) {
				return;
			}
			const finalError =
				turnState.streamError ?? (!turnState.sawOutputDelta && turnState.stepError ? turnState.stepError : null);
			if (finalError) {
				sink.onError(finalError);
				return;
			}
			if (turnState.stepError) {
				sink.onTurnStatus?.("warning", turnState.stepError);
			}
			sink.onTurnComplete({
				model: this.resolveDisplayModelId(turnRequestedModel),
				sessionId: cascadeId,
				...(turnState.stepError ? { stopReason: "error" } : {}),
			});
		} finally {
			const isCurrentTurn = this.activeTurn?.seq === turnSeq;
			const isReplacedByNewerTurn = this.activeTurn !== null && !isCurrentTurn;
			if (isCurrentTurn) {
				this.activeTurn = null;
				this.waitingKeysBySession.delete(cascadeId);
			}
			for (const [reqId, entry] of this.pendingInteractions) {
				if (entry.cascadeId === cascadeId && (entry.turnSeq === turnSeq || entry.turnSeq === undefined)) {
					this.pendingInteractions.delete(reqId);
				}
			}
			releaseAgyDriverStream(cascadeId);
			if (!isReplacedByNewerTurn) {
				this.options.onDriverOwnershipChange?.(cascadeId, false);
			}
		}
	}

	/** 从原始帧中提取会话标题（协议若推送新标题字段则回调已注册监听器） */
	private handleEnvelopeTitle(cascadeId: string, envelope: AgyStateUpdateEnvelope): void {
		const update = readRecord(envelope?.update);
		if (!update) return;
		const mainUpdate = readRecord(update.mainTrajectoryUpdate);
		const candidates: unknown[] = [
			update.trajectoryTitle,
			update.conversationTitle,
			update.cascadeTitle,
			update.title,
			mainUpdate?.title,
		];
		for (const candidate of candidates) {
			if (typeof candidate !== "string") continue;
			const title = candidate.trim();
			if (!title) continue;
			if (this.lastTitleBySession.get(cascadeId) === title) return;
			this.lastTitleBySession.set(cascadeId, title);
			this.sessionTitleListener?.(cascadeId, title);
			return;
		}
	}

	/** 处理 `mainTrajectoryUpdate.waitingSteps` 与投影内待交互步骤：按 Proxy 安全标记派发审批 / 提问请求 */
	private handleWaitingSteps(
		cascadeId: string,
		update: AgyStateUpdateEnvelope["update"],
		sink: AgentEventSink | null,
		suppressDispatch = false,
		projection?: AgyCascadeProjection,
	): void {
		// 静默路径（外部旁观 / 发消息前基线快进）不写入 waitingKeysBySession，防止吞掉后续活跃回合的新审批
		if (suppressDispatch || !sink) return;
		const rawWaiting = update?.mainTrajectoryUpdate?.waitingSteps;
		const waiting = Array.isArray(rawWaiting) ? rawWaiting : [];
		const prevKeys = this.waitingKeysBySession.get(cascadeId) ?? new Set<string>();
		const nextKeys = new Set<string>();
		const candidates: Array<{ step: Record<string, unknown>; stepIndex?: number }> = [];

		waiting.forEach((rawItem, index) => {
			if (typeof rawItem === "number" && Number.isInteger(rawItem) && rawItem >= 0) {
				const mapped = projection?.getStep(rawItem);
				if (mapped) candidates.push({ step: mapped, stepIndex: rawItem });
				return;
			}
			const record = readRecord(rawItem);
			if (!record) return;
			const nestedStep = readRecord(record.step);
			const step = nestedStep ?? record;
			const explicitIdx =
				typeof record.stepIndex === "number" && Number.isInteger(record.stepIndex)
					? record.stepIndex
					: typeof step.stepIndex === "number" && Number.isInteger(step.stepIndex)
						? step.stepIndex
						: undefined;
			candidates.push({ step, ...(explicitIdx !== undefined ? { stepIndex: explicitIdx } : { stepIndex: index }) });
		});

		// 补充扫描投影中处于 WAITING 或携带 requestedInteraction 的步骤，确保不漏报
		if (projection) {
			for (const item of projection.getWaitingSteps()) {
				candidates.push({ step: item.step, stepIndex: item.stepIndex });
			}
		}

		const trajectoryId = projection?.trajectoryId;
		candidates.forEach(({ step, stepIndex: rawIndex }, idx) => {
			const stepKey = resolveWaitingStepKey(step, rawIndex ?? idx);
			if (nextKeys.has(stepKey)) return;
			nextKeys.add(stepKey);
			if (prevKeys.has(stepKey)) return;

			const meta = readRecord(step.metadata);
			const tc = readRecord(meta?.toolCall);
			const tcId = typeof tc?.id === "string" ? tc.id : typeof meta?.toolCallId === "string" ? meta.toolCallId : "";
			const resolvedStepIndex = (tcId ? projection?.findStepIndexByToolCallId(tcId) : undefined) ?? rawIndex;

			const kind = classifyWaitingStep(step);
			const requestId = `agy-native-${kind}-${++this.interactionSeq}`;
			if (kind === "question") {
				// Proxy 安全判定：只认显式 supportsQuestion === true，严禁用 typeof 判断
				if (sink.supportsQuestion !== true || typeof sink.onQuestionRequest !== "function") return;
				const extracted = extractWaitingQuestions(step);
				this.pendingInteractions.set(requestId, {
					cascadeId,
					trajectoryId,
					stepIndex: resolvedStepIndex,
					stepKey,
					kind,
					interactionType: extracted.interactionType,
					questionIds: extracted.questionIds,
					questionOptionIds: extracted.questionOptionIds,
					turnSeq: this.activeTurn?.seq,
				});
				sink.onQuestionRequest(requestId, extracted.questions);
				return;
			}
			if (sink.supportsApproval !== true || typeof sink.onApprovalRequest !== "function") return;
			const approval = extractWaitingApproval(step);
			this.pendingInteractions.set(requestId, {
				cascadeId,
				trajectoryId,
				stepIndex: resolvedStepIndex,
				stepKey,
				kind,
				interactionType: approval.interactionType,
				proposedCommandLine: approval.proposedCommandLine,
				absolutePathUri: approval.absolutePathUri,
				turnSeq: this.activeTurn?.seq,
			});
			sink.onApprovalRequest(requestId, approval.toolName, approval.params);
		});

		// 已消失的 waitingStep：同步清理挂起登记（实现多端审批消框）
		for (const oldKey of prevKeys) {
			if (nextKeys.has(oldKey)) continue;
			for (const [requestId, entry] of this.pendingInteractions) {
				if (entry.cascadeId === cascadeId && entry.stepKey === oldKey) {
					this.pendingInteractions.delete(requestId);
				}
			}
		}
		this.waitingKeysBySession.set(cascadeId, nextKeys);
	}

	/** 将投影差分事件转发到 AgentEventSink */
	private dispatchDelta(_cascadeId: string, delta: AgyProjectionDelta, sink: AgentEventSink): void {
		switch (delta.type) {
			case "thinking_delta":
				sink.onThinkingDelta(delta.delta);
				return;
			case "text_delta":
				sink.onTextDelta(delta.delta);
				return;
			case "tool_start":
				sink.onToolStart(delta.toolCallId, delta.toolName, delta.args);
				return;
			case "tool_end":
				if (delta.isError) {
					sink.onToolEnd(delta.toolCallId, { error: delta.resultText || "工具执行失败" });
				} else {
					sink.onToolEnd(delta.toolCallId, { output: delta.resultText });
				}
				return;
			case "hook_event":
				sink.onHookEvent?.({
					callId: `agy-hook-${delta.stepIndex}`,
					hookEvent: delta.event,
					message: delta.message,
					phase: delta.event.startsWith("Post") ? "after" : "before",
				});
				return;
			case "background_tasks":
				sink.onBackgroundTasksUpdate?.(delta.tasks);
				return;
			case "compaction":
				sink.onTurnStatus?.("info", "上下文已由 Antigravity 自动压缩");
				return;
			case "subtrajectory_status":
				if (delta.activeCount > 0) {
					const desc = delta.summary ? `（${delta.summary}）` : "";
					sink.onTurnStatus?.("info", `正在运行 ${delta.activeCount} 个子代理任务${desc}`);
				}
				return;
			case "external_user_message":
			case "status":
				// 外部用户消息经单流外部快照路径渲染；状态事件在 handleStreamEnvelope 内处理
				return;
			default:
				return;
		}
	}

	/** 读取当前模型能力元信息（必要时静默拉取一次在线模型配置；未知时保持保守默认） */
	private async resolveActiveModelCapabilities(): Promise<{
		supportsImages?: boolean;
		supportedMimeTypes?: Record<string, boolean>;
		known: boolean;
	}> {
		const findCaps = (): { rawId: string; cap?: AgyModelCapabilityInfo } => {
			let rawId = resolveModelOrAliasId(this.selectedModelOrAlias ?? undefined);
			if (!rawId) {
				const bare = stripAgyEnginePrefix((this.currentModelId ?? "").trim());
				const mapped = bare && bare !== DEFAULT_MODEL_ID ? this.modelAliasMap.get(bare) : undefined;
				rawId = resolveModelOrAliasId(mapped ?? this.defaultModelOrAlias ?? undefined);
			}
			return { rawId, cap: rawId ? this.modelCapsByRawId.get(rawId) : undefined };
		};
		let { cap } = findCaps();
		if (!cap && this.modelAliasMap.size === 0) {
			try {
				const data = await this.client.getModelConfigData({ autoStart: false });
				const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
				if (configs.length > 0 || data?.defaultOverrideModelConfig?.modelOrAlias) {
					this.cacheModelConfigs(data, configs);
					cap = findCaps().cap;
				}
			} catch {
				// 静默降级：能力未知时仅保守允许常见图片内联
			}
		}
		if (!cap) return { known: false };
		return {
			known: true,
			...(typeof cap.supportsImages === "boolean" ? { supportsImages: cap.supportsImages } : {}),
			...(cap.supportedMimeTypes ? { supportedMimeTypes: cap.supportedMimeTypes } : {}),
		};
	}

	/** 第 1 层判定：模型是否支持该图片 MIME 内联 */
	private modelSupportsImageInline(
		mime: string,
		caps: { supportsImages?: boolean; supportedMimeTypes?: Record<string, boolean>; known: boolean },
	): boolean {
		if (caps.supportedMimeTypes && typeof caps.supportedMimeTypes[mime] === "boolean") {
			return caps.supportedMimeTypes[mime] === true;
		}
		if (caps.supportsImages === false) return false;
		return STANDARD_IMAGE_MIMES.has(mime);
	}

	/**
	 * 多模态三层分流（异步读盘，严禁同步 I/O）：
	 * 1) 图片且模型支持、≤10 MiB → media.inlineData；
	 * 2) 视频/音频/PDF/Office 且模型显式支持、大小达标 → media.uri（无本地路径的小体积内存内容走 inlineData）；
	 * 3) 代码/纯文本、超限、模型不支持或读盘失败 → 返回 null 交由文本路径引用，绝不静默丢弃。
	 */
	private async prepareSingleAttachmentMedia(
		att: PromptAttachment,
		getCaps: () => Promise<{
			supportsImages?: boolean;
			supportedMimeTypes?: Record<string, boolean>;
			known: boolean;
		}>,
	): Promise<AgyMediaPayload | null> {
		// 引用类附件（quote/canvas/terminal/page/conversation/lines）始终走文本引用
		if (
			att.mode === "quote" ||
			att.mode === "canvas" ||
			att.mode === "terminal" ||
			att.mode === "page" ||
			att.mode === "conversation" ||
			att.mode === "lines"
		) {
			return null;
		}
		const rawLocalPath = att.uploadPath || att.path || "";
		const isLocalFile = Boolean(rawLocalPath && !/^[a-z][a-z0-9+.-]*:\/\//i.test(rawLocalPath));
		// 相对路径按当前会话工作目录 this.cwd 解析，避免依赖宿主 process.cwd()
		const localPath = isLocalFile
			? isAbsolute(rawLocalPath)
				? rawLocalPath
				: resolvePath(this.cwd, rawLocalPath)
			: "";
		const rawMime = (att.mimeType || inferMimeFromNameOrPath(att.name, localPath) || "").toLowerCase();
		const mime = rawMime.split(";")[0].trim();
		if (!mime || isCodeOrPlainTextMime(mime)) return null;

		// 第 1 层：图片内联（≤ 10 MiB，拒绝空文件）
		if (mime.startsWith("image/")) {
			const caps = await getCaps();
			if (!this.modelSupportsImageInline(mime, caps)) return null;
			if (att.imageData) {
				const base64 = extractBase64Payload(att.imageData);
				if (!base64) return null;
				const bytes = Math.floor((base64.length * 3) / 4);
				if (bytes <= 0 || bytes > MAX_INLINE_IMAGE_BYTES) return null;
				return { mimeType: mime, inlineData: base64 };
			}
			if (!isLocalFile) return null;
			try {
				const st = await stat(localPath);
				if (!st.isFile() || st.size <= 0 || st.size > MAX_INLINE_IMAGE_BYTES) return null;
				const buf = await readFile(localPath);
				if (buf.byteLength <= 0 || buf.byteLength > MAX_INLINE_IMAGE_BYTES) return null;
				return { mimeType: mime, inlineData: buf.toString("base64") };
			} catch {
				return null;
			}
		}

		// 第 2 层：视频/音频/PDF/Office 富媒体（需模型显式声明支持该 MIME，拒绝空文件）
		const caps = await getCaps();
		if (caps.supportedMimeTypes?.[mime] !== true) return null;
		const sizeLimit = richMediaSizeLimitForMime(mime);
		if (sizeLimit === undefined) return null;
		if (isLocalFile) {
			try {
				const st = await stat(localPath);
				if (!st.isFile() || st.size <= 0 || st.size > sizeLimit) return null;
				return { mimeType: mime, uri: pathToFileURL(localPath).href };
			} catch {
				return null;
			}
		}
		// 无本地路径时仅允许小体积内存内容走 inlineData（≤ 4 MiB）
		const memoryBase64 = att.imageData
			? extractBase64Payload(att.imageData)
			: att.fileData
				? extractBase64Payload(att.fileData)
				: "";
		if (!memoryBase64) return null;
		const bytes = Math.floor((memoryBase64.length * 3) / 4);
		if (bytes > Math.min(sizeLimit, MAX_MEMORY_INLINE_MEDIA_BYTES)) return null;
		return { mimeType: mime, inlineData: memoryBase64 };
	}

	/** 组装本轮文本与原生 media（附件三层分流；成功走 media 的附件不再重复拼接文本引用） */
	private async preparePromptAndMedia(
		prompt: string,
		attachments?: PromptAttachment[],
	): Promise<{ text: string; media: AgyMediaPayload[] }> {
		const list = Array.isArray(attachments) ? attachments : [];
		if (list.length === 0) return { text: prompt, media: [] };
		let capsCache: {
			supportsImages?: boolean;
			supportedMimeTypes?: Record<string, boolean>;
			known: boolean;
		} | null = null;
		const getCaps = async () => {
			if (!capsCache) capsCache = await this.resolveActiveModelCapabilities();
			return capsCache;
		};
		const media: AgyMediaPayload[] = [];
		const notes: string[] = [];
		for (const att of list) {
			const prepared = await this.prepareSingleAttachmentMedia(att, getCaps);
			if (prepared) {
				media.push(prepared);
				continue;
			}
			const described = describeCliAttachment(att);
			if (described) notes.push(described);
			else if (att.imageData) notes.push(`Attached image: ${JSON.stringify(att.name || "image")}.`);
			else if (att.fileData || att.name) {
				notes.push(`Attached file: ${JSON.stringify(att.name || "attachment")}.`);
			}
		}
		let text = prompt;
		if (notes.length > 0) {
			text = prompt ? `${prompt}\n\n[Attachments]\n${notes.join("\n")}` : `[Attachments]\n${notes.join("\n")}`;
		}
		if (!text.trim() && media.length > 0) {
			text = media.every((item) => item.mimeType.startsWith("image/")) ? "[图片]" : "[附件]";
		}
		return { text, media };
	}

	private ensureProjection(cascadeId: string): AgyCascadeProjection {
		let projection = this.projections.get(cascadeId);
		if (!projection) {
			projection = new AgyCascadeProjection(cascadeId);
			this.projections.set(cascadeId, projection);
		}
		return projection;
	}

	// ───────────────────────────── 控制面 ─────────────────────────────

	async steerTurn(
		sessionId: string,
		text: string,
		attachments?: PromptAttachment[],
	): Promise<{ ok: boolean; reason?: string }> {
		if (this.isMagpieRoute()) {
			return this.ensureMagpieDelegate().steerTurn(sessionId || this.activeSessionId || "", text, attachments);
		}
		const target = sessionId || this.activeSessionId || "";
		if (!target) return { ok: false, reason: "缺少 sessionId，无法插队发送" };
		const turn = this.activeTurn;
		if (!turn || turn.cascadeId !== target || turn.aborted || turn.finished) {
			return { ok: false, reason: "当前会话没有运行中的轮次" };
		}
		if (!turn.dispatched) {
			return { ok: false, reason: "主消息尚未发出，请稍后排队发送" };
		}
		const clientMessageId = `lendeck-steer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		try {
			this.ensureProjection(target).registerLocalClientMessageId(clientMessageId);
			const requestedModel = await this.resolveRequestedModelForTurn();
			const { text: effectiveText, media } = await this.preparePromptAndMedia(text, attachments);
			const customAgentSpec = this.buildCustomAgentSpec();
			if (this.activeTurn?.seq !== turn.seq || turn.aborted || turn.finished) {
				return { ok: false, reason: "当前会话轮次已结束" };
			}
			await this.client.sendCascadeUserMessage({
				cascadeId: target,
				clientMessageId,
				items: [{ text: effectiveText }],
				...(media.length > 0 ? { media } : {}),
				...(customAgentSpec ? { customAgentSpec } : {}),
				cascadeConfig: this.buildCascadeConfig(requestedModel),
			});
			this.connected = true;
			// 主动合成 onUserMessageChunk，确保前端立即将插队消息落为正式用户气泡并切分助手输出段（与 agy-acp 对齐）
			const hasAttachments = (attachments?.length ?? 0) > 0;
			const hasImage = Boolean(
				attachments?.some((att) => Boolean(att.imageData || att.mimeType?.startsWith("image/"))),
			);
			const syntheticText = text.trim() ? text : hasImage ? "[图片]" : hasAttachments ? "[附件]" : effectiveText;
			// RPC 已成功发出即返回 { ok: true }，避免上层误判失败而重复入队发送；仅在轮次仍存活时合成气泡
			if (syntheticText && this.activeTurn?.seq === turn.seq && !turn.aborted && !turn.finished) {
				turn.sink.onUserMessageChunk?.(syntheticText);
			}
			return { ok: true };
		} catch (err) {
			return { ok: false, reason: messageOf(err) };
		}
	}

	async abort(): Promise<void> {
		this.aborted = true;
		if (this.magpieDelegate && this.isMagpieRoute()) {
			await this.magpieDelegate.abort();
			return;
		}
		const turn = this.activeTurn;
		const cascadeId = turn?.cascadeId ?? this.activeSessionId;
		if (turn) {
			turn.aborted = true;
			turn.finish();
		}
		if (cascadeId) {
			this.closeSessionStream(cascadeId);
		}
		if (!cascadeId) return;
		try {
			await this.client.cancelInvocation(cascadeId);
		} catch (err) {
			// 取消失败不应阻断中断链路，记录后可追
			console.warn(`[agy-native] cancelInvocation 失败（cascadeId=${cascadeId}）：${messageOf(err)}`);
		}
		// 若该会话仍在外部旁观中，中止完成后恢复长驻流以继续感知外部原生 TUI 进展
		if (!this.disposed && this.externalWatchedSessions.has(cascadeId) && !this.sessionStreams.has(cascadeId)) {
			this.openSessionStream(cascadeId, { autoStart: false, expectBaseline: true });
		}
	}

	/**
	 * 手动压缩当前会话：向活跃 cascadeId 发送原生 `/compact` 并监听状态流直至终态，
	 * 从投影中提取 CHECKPOINT 的 compactionSummary；无 checkpoint 但成功完成时回退助手摘要。
	 */
	override async compactSession(instructions?: string): Promise<{
		ok: boolean;
		summary?: string;
		checkpointSummary?: string;
		tokensBefore?: number;
		tokensAfter?: number;
		error?: string;
	}> {
		if (this.isMagpieRoute()) {
			return this.ensureMagpieDelegate().compactSession(instructions);
		}
		const cascadeId = this.activeSessionId;
		if (!cascadeId) return { ok: false, error: "当前会话尚未初始化" };
		if (this.activeTurn) return { ok: false, error: "当前会话正在生成中，请稍后再压缩" };

		const tokensBefore = this.lastContextUsageBySession.get(cascadeId)?.tokens;
		const findLastCheckpoint = (): { id: string; text: string } | null => {
			const projection = this.projections.get(cascadeId);
			if (!projection) return null;
			const messages = projection.buildSnapshot().messages;
			for (let i = messages.length - 1; i >= 0; i--) {
				const message = messages[i];
				if (message.role !== "compactionSummary") continue;
				const text = Array.isArray(message.content)
					? message.content
							.filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
							.map((b) => b.text)
							.join("\n")
							.trim()
					: "";
				return { id: message.id, text: text || message.summary || "" };
			}
			return null;
		};
		const preCheckpoint = findLastCheckpoint();

		let replyText = "";
		let compactError: string | undefined;
		const compactSink: AgentEventSink = {
			onTextDelta: (delta) => {
				replyText += delta;
			},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: () => {},
			onTurnComplete: () => {},
			onError: (err) => {
				if (!compactError) compactError = typeof err === "string" ? err : err.message;
			},
		};
		const cmdText = instructions?.trim() ? `/compact ${instructions.trim()}` : "/compact";
		try {
			await this.sendPrompt(cmdText, undefined, compactSink);
		} catch (err) {
			return { ok: false, error: `执行 /compact 失败：${messageOf(err)}` };
		}
		if (compactError && !replyText.trim()) {
			return { ok: false, error: compactError };
		}
		if (this.aborted || this.disposed) {
			return { ok: false, error: "压缩已中止" };
		}
		const postCheckpoint = findLastCheckpoint();
		const hasNewCheckpoint = Boolean(postCheckpoint?.text) && postCheckpoint?.id !== preCheckpoint?.id;
		const checkpointSummary = hasNewCheckpoint ? postCheckpoint?.text : undefined;
		const trimmedReply = replyText.trim();
		const firstLine =
			trimmedReply
				.split(/\r?\n/)
				.find((line) => line.trim())
				?.trim() ?? "";
		if (!checkpointSummary && compactError) {
			return { ok: false, error: compactError };
		}
		const tokensAfter = this.lastContextUsageBySession.get(cascadeId)?.tokens;
		return {
			ok: true,
			...(firstLine ? { summary: firstLine } : {}),
			...(checkpointSummary ? { checkpointSummary } : {}),
			...(typeof tokensBefore === "number" ? { tokensBefore } : {}),
			...(typeof tokensAfter === "number" ? { tokensAfter } : {}),
		};
	}

	/** 分叉当前会话（ForkConversation），失败时脱敏记录并返回空串供上层降级 */
	override async forkSession(sessionId: string, atEntryId?: number): Promise<string> {
		const sid = typeof sessionId === "string" ? sessionId.trim() : "";
		if (!sid) return "";
		if (this.isMagpieRoute()) {
			const newId = await this.ensureMagpieDelegate().forkSession(sid, atEntryId);
			if (newId) this.activeSessionId = newId;
			return newId;
		}
		try {
			const res = await this.client.forkConversation({
				sourceCascadeId: sid,
				...(typeof atEntryId === "number" && atEntryId >= 0 ? { forkAtStepIndex: atEntryId } : {}),
				sourceWorkspaceUris: [pathToFileURL(this.cwd).href],
			});
			const newCascadeId = typeof res?.newCascadeId === "string" ? res.newCascadeId.trim() : "";
			if (!newCascadeId) return "";
			this.activeSessionId = newCascadeId;
			this.closeSessionStream(newCascadeId);
			this.projections.set(newCascadeId, new AgyCascadeProjection(newCascadeId));
			this.waitingKeysBySession.delete(newCascadeId);
			return newCascadeId;
		} catch (err) {
			console.warn(`[agy-native] forkSession 失败（sessionId=${sid}）：${messageOf(err)}`);
			return "";
		}
	}

	/**
	 * 原生回滚到指定用户轮次对应的步骤（原地截断，不产生新 cascadeId）。
	 * 严格遵循 driver-base.ts 三态契约：成功 `{ ok: true }`；未改动底层失败 `{ ok: false, reason }`。
	 */
	override async revertToTurn(
		sessionId: string,
		options: {
			messageId: string;
			userTurnIndex: number;
			messageTimestamp?: number;
			messageText?: string;
			inclusive?: boolean;
		},
	): Promise<{ ok: boolean; reason?: string; mutated?: boolean; newSessionId?: string }> {
		if (!sessionId) return { ok: false, reason: "缺少 sessionId" };
		if (this.isMagpieRoute()) {
			return this.ensureMagpieDelegate().revertToTurn(sessionId, options);
		}
		const resolved = this.resolveRevertStepIndex(sessionId, options);
		if (resolved === null) {
			return {
				ok: false,
				reason: `无法定位可回滚步骤（messageId=${options.messageId}, userTurnIndex=${options.userTurnIndex}）`,
			};
		}
		const resetLocalState = (): void => {
			// 底层已原地截断：关闭旧流、重置本地投影并清理交互状态；若会话在外部旁观中则重连新流吃掉新基线
			this.closeSessionStream(sessionId);
			const projection = this.projections.get(sessionId);
			if (projection) {
				projection.reset();
			}
			this.waitingKeysBySession.delete(sessionId);
			this.lastContextUsageBySession.delete(sessionId);
			for (const [reqId, entry] of this.pendingInteractions) {
				if (entry.cascadeId === sessionId) this.pendingInteractions.delete(reqId);
			}
			if (this.externalWatchedSessions.has(sessionId) && !this.disposed) {
				this.openSessionStream(sessionId, { autoStart: false, expectBaseline: true });
			}
		};
		try {
			await this.client.revertToStep(sessionId, resolved);
			this.connected = true;
			resetLocalState();
			return { ok: true };
		} catch (err) {
			return { ok: false, reason: messageOf(err) };
		}
	}

	/**
	 * 通过本地 projection（或冷恢复时回退 transcript.jsonl）的用户消息快照解析目标 stepIndex。
	 * 无法定位时返回 `null`（严格 fail-closed，遵守三态契约）。
	 */
	private resolveRevertStepIndex(
		sessionId: string,
		options: {
			messageId: string;
			userTurnIndex: number;
			messageTimestamp?: number;
			messageText?: string;
			inclusive?: boolean;
		},
	): number | null {
		const projection = this.projections.get(sessionId);
		const userSteps: Array<{ stepIndex: number; text: string; timestamp?: number }> = [];
		const collectUserSteps = (
			messages: ReadonlyArray<{ id?: string; role?: string; content?: unknown; timestamp?: number }>,
		) => {
			for (const message of messages) {
				if (message.role !== "user") continue;
				const match = /^(?:agy-live-u|agy-u)-(\d+)$/.exec(message.id || "");
				if (!match) continue;
				const stepIndex = Number.parseInt(match[1], 10);
				if (!Number.isInteger(stepIndex) || stepIndex < 0) continue;
				const text = Array.isArray(message.content)
					? message.content
							.filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
							.map((b) => b.text)
							.join("\n")
							.trim()
					: "";
				userSteps.push({
					stepIndex,
					text,
					timestamp: typeof message.timestamp === "number" && message.timestamp > 0 ? message.timestamp : undefined,
				});
			}
			userSteps.sort((a, b) => a.stepIndex - b.stepIndex);
		};
		if (projection) {
			collectUserSteps(projection.buildSnapshot().messages);
		}
		// 冷恢复/服务重启后内存投影为空时，回退读取 transcript.jsonl 定位原生 stepIndex
		if (userSteps.length === 0) {
			try {
				const rebuilt = rebuildAgyConversationFromTranscript(sessionId);
				if (rebuilt?.messages?.length) {
					collectUserSteps(rebuilt.messages);
				}
			} catch {
				// 读盘失败时保持 fail-closed
			}
		}

		let target: { stepIndex: number; text: string; timestamp?: number } | undefined;

		// 1. 优先匹配历史同步下来的 agy-u-<step_index> / agy-live-u-<step_index> ID
		const idMatch = /^(?:agy-u|agy-live-u)-(\d+)$/.exec(options.messageId || "");
		if (idMatch) {
			const targetStep = Number.parseInt(idMatch[1], 10);
			target = userSteps.find((entry) => entry.stepIndex === targetStep);
			if (!target) {
				if (userSteps.length === 0) {
					// 本地无投影快照时仍允许直接按 ID 指定的步骤回滚
					return this.applyInclusiveStepOffset(targetStep, options.inclusive);
				}
				// 有投影但明确指定 ID 不存在时严格 fail-closed，避免误回滚同文本其他轮次
				return null;
			}
		}

		if (userSteps.length === 0) return null;

		let targetTs =
			typeof options.messageTimestamp === "number" && Number.isFinite(options.messageTimestamp)
				? options.messageTimestamp
				: Number.NaN;
		if (!Number.isFinite(targetTs)) {
			const tsMatch = /^u-(\d{10,15})-/.exec(options.messageId || "");
			if (tsMatch) targetTs = Number.parseInt(tsMatch[1], 10);
		}

		// 2. 按文本精确匹配；多条同文时按时间戳最近者消歧
		const normText = options.messageText?.trim();
		if (!target && normText) {
			const textMatches = userSteps.filter((entry) => entry.text === normText);
			if (textMatches.length === 1) {
				target = textMatches[0];
			} else if (textMatches.length > 1) {
				if (Number.isFinite(targetTs)) {
					target = textMatches.reduce((best, cur) => {
						const bestDiff = best.timestamp !== undefined ? Math.abs(best.timestamp - targetTs) : Infinity;
						const curDiff = cur.timestamp !== undefined ? Math.abs(cur.timestamp - targetTs) : Infinity;
						return curDiff < bestDiff ? cur : best;
					});
				} else {
					target = textMatches[textMatches.length - 1];
				}
			}
		}

		// 3. 纯附件等无文本消息：按时间戳近邻匹配（30 秒容差）
		if (!target && Number.isFinite(targetTs)) {
			let bestEntry: (typeof userSteps)[number] | undefined;
			let bestDiff = 30_000;
			for (const entry of userSteps) {
				if (entry.timestamp === undefined) continue;
				const diff = Math.abs(entry.timestamp - targetTs);
				if (diff <= bestDiff) {
					bestDiff = diff;
					bestEntry = entry;
				}
			}
			target = bestEntry;
		}

		// 4. 最后回退按 userTurnIndex 索引匹配；超出范围或无法定位一律 fail-closed 返回 null
		if (!target && options.userTurnIndex >= 0 && options.userTurnIndex < userSteps.length) {
			target = userSteps[options.userTurnIndex];
		}
		if (!target) return null;
		return this.applyInclusiveStepOffset(target.stepIndex, options.inclusive);
	}

	/** inclusive=true 保留目标用户轮次（截到该步）；否则回滚到该轮之前（stepIndex - 1） */
	private applyInclusiveStepOffset(stepIndex: number, inclusive?: boolean): number | null {
		if (inclusive) return stepIndex;
		if (stepIndex <= 0) return null;
		return stepIndex - 1;
	}

	private async resolveInteractionTrajectoryId(entry: PendingAgyInteraction): Promise<string> {
		if (entry.trajectoryId) return entry.trajectoryId;
		const cached = this.projections.get(entry.cascadeId)?.trajectoryId;
		if (cached) return cached;
		try {
			const resp = await this.client.unary<{ trajectory?: { trajectoryId?: string } }>(
				"GetCascadeTrajectory",
				{ cascadeId: entry.cascadeId },
				{ autoStart: false },
			);
			const traj = readRecord(resp?.trajectory);
			const tid = typeof traj?.trajectoryId === "string" && traj.trajectoryId ? traj.trajectoryId : "";
			if (tid) return tid;
		} catch {
			// 回退使用 cascadeId
		}
		return entry.cascadeId;
	}

	override async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		_reason?: string,
	): Promise<boolean> {
		const entry = this.pendingInteractions.get(requestId);
		if (!entry || entry.kind !== "approval") {
			if (this.magpieDelegate) {
				return this.magpieDelegate.respondApproval(requestId, decision, editedParams, _reason);
			}
			return false;
		}
		try {
			const trajectoryId = await this.resolveInteractionTrajectoryId(entry);
			const stepIndex = entry.stepIndex ?? 0;
			const confirm = decision !== "deny";
			const base: Record<string, unknown> = { trajectoryId, stepIndex };
			if (entry.interactionType === "runCommand") {
				const editedCmd =
					typeof editedParams?.commandLine === "string"
						? editedParams.commandLine
						: typeof editedParams?.CommandLine === "string"
							? editedParams.CommandLine
							: undefined;
				base.runCommand = {
					confirm,
					...(entry.proposedCommandLine ? { proposedCommandLine: entry.proposedCommandLine } : {}),
					...(editedCmd
						? { submittedCommandLine: editedCmd }
						: entry.proposedCommandLine
							? { submittedCommandLine: entry.proposedCommandLine }
							: {}),
				};
			} else if (entry.interactionType === "filePermission") {
				base.filePermission = {
					allow: confirm,
					...(entry.absolutePathUri ? { absolutePathUri: entry.absolutePathUri } : {}),
				};
			} else if (entry.interactionType === "mcp") {
				base.mcp = { confirm };
			} else if (entry.interactionType === "permission") {
				base.permission = { confirm };
			} else {
				base.approvalInteraction = { confirm };
			}
			await this.client.handleUserInteraction(entry.cascadeId, base);
			this.pendingInteractions.delete(requestId);
			return true;
		} catch (err) {
			console.warn(`[agy-native] respondApproval 失败（requestId=${requestId}）：${messageOf(err)}`);
			return false;
		}
	}

	override async respondQuestion(
		requestId: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<boolean> {
		const entry = this.pendingInteractions.get(requestId);
		if (!entry || entry.kind !== "question") {
			if (this.magpieDelegate) {
				return this.magpieDelegate.respondQuestion(requestId, answers, cancelled, cancelReason);
			}
			return false;
		}
		try {
			const trajectoryId = await this.resolveInteractionTrajectoryId(entry);
			const stepIndex = entry.stepIndex ?? 0;
			const qIds = entry.questionIds ?? [];
			const qOptMaps = entry.questionOptionIds ?? [];
			const responses = qIds.map((qId, idx) => {
				const ans = answers.find((a) => a.id === qId) ?? answers[idx];
				const rawSelected = Array.isArray(ans?.selected) ? ans.selected : [];
				const optMap = qOptMaps[idx] ?? [];
				const selectedOptionIds: string[] = [];
				const unmatched: string[] = [];
				for (const item of rawSelected) {
					const matched = optMap.find((o) => o.id === item || o.label === item);
					if (matched) selectedOptionIds.push(matched.id);
					else if (item) unmatched.push(item);
				}
				const writeInParts = [...unmatched];
				if (typeof ans?.custom === "string" && ans.custom.trim()) {
					writeInParts.push(ans.custom.trim());
				}
				const writeInResponse = writeInParts.join("\n").trim();
				return {
					selectedOptionIds,
					...(writeInResponse ? { writeInResponse } : {}),
					skipped: !ans || (selectedOptionIds.length === 0 && !writeInResponse),
				};
			});
			await this.client.handleUserInteraction(entry.cascadeId, {
				trajectoryId,
				stepIndex,
				askQuestion: cancelled ? { cancelled: true } : { cancelled: false, responses },
			});
			this.pendingInteractions.delete(requestId);
			return true;
		} catch (err) {
			console.warn(`[agy-native] respondQuestion 失败（requestId=${requestId}）：${messageOf(err)}`);
			return false;
		}
	}

	// ───────────────────────────── 斜杠命令 ─────────────────────────────

	/** 返回原生命令（GetSlashCommands）与本地 /usage 命令列表；失败时静默降级为内置基础命令 */
	override async getSlashCommands(): Promise<SlashCommandInfo[]> {
		if (this.isMagpieRoute()) {
			return this.ensureMagpieDelegate().getSlashCommands();
		}
		if (this.slashCommandsCache && this.slashCommandsLoaded) return this.slashCommandsCache;
		const usageCommand: SlashCommandInfo = {
			name: "usage",
			description: "查看当前 Antigravity 模型配额与重置时间",
			descriptionEn: "Show current Antigravity model quota & reset times",
			source: "builtin",
		};
		const mergeCommands = (nativeCommands: SlashCommandInfo[]): SlashCommandInfo[] => {
			const out: SlashCommandInfo[] = [usageCommand];
			const seen = new Set<string>(["usage"]);
			for (const cmd of nativeCommands) {
				if (!cmd.name || seen.has(cmd.name) || PI_OWNED_SLASH.has(cmd.name)) continue;
				seen.add(cmd.name);
				out.push(cmd);
			}
			return out;
		};
		try {
			const requestedModel = await this.resolveRequestedModelForTurn();
			const fetched = await this.client.getSlashCommands({
				requestedModel: requestedModel ? (requestedModel as unknown as Record<string, unknown>) : {},
				workspaceUris: [pathToFileURL(this.cwd).href],
			});
			const nativeCommands: SlashCommandInfo[] = [];
			for (const item of fetched) {
				const name = typeof item?.name === "string" ? item.name.trim() : "";
				if (!name || PI_OWNED_SLASH.has(name)) continue;
				const zhDesc = item.title || item.displayName || item.description || "Antigravity 原生命令";
				const enDesc = item.description || item.displayName || item.title || "Antigravity command";
				nativeCommands.push({
					name,
					description: zhDesc,
					descriptionEn: enDesc,
					source: item.type && /skill/i.test(item.type) ? "skill" : "extension",
				});
			}
			this.nativeSlashCommandNames = new Set(nativeCommands.map((cmd) => cmd.name));
			this.slashCommandsCache = mergeCommands(nativeCommands);
			this.slashCommandsLoaded = true;
			return this.slashCommandsCache;
		} catch {
			// 静默降级为内置基础命令列表，不抛出未捕获异常
			if (!this.slashCommandsCache) {
				const fallback: SlashCommandInfo[] = DEFAULT_NATIVE_SLASH_COMMANDS.map(([name, zh, en]) => ({
					name,
					description: zh,
					descriptionEn: en,
					source: "extension" as const,
				}));
				this.nativeSlashCommandNames = new Set(fallback.map((cmd) => cmd.name));
				this.slashCommandsCache = mergeCommands(fallback);
			}
			return this.slashCommandsCache;
		}
	}

	/** 处理本地 /usage 配额查询命令，其余命令返回 false 交给上层/原生流处理 */
	override async execSlashCommand(
		name: string,
		args: string,
		context?: AgyNativeSlashCommandContext,
	): Promise<boolean> {
		if (this.isMagpieRoute()) {
			return this.ensureMagpieDelegate().execSlashCommand(name, args, context);
		}
		if (name !== "usage") return false;
		context?.emitNotice?.("info", "正在查询模型配额，请稍候…", "Fetching model quota...");
		try {
			let usageData: AgyUsageData | null = null;
			let text = "";
			try {
				const resp = await this.client.requestAgentQuota();
				usageData = extractAgyUsageData(resp) ?? (resp && Object.keys(resp).length > 0 ? (resp as AgyUsageData) : null);
				text = formatAgyUsageText(usageData) || formatQuotaFallbackText(resp) || "";
			} catch (quotaErr) {
				if (!/unimplemented/i.test(messageOf(quotaErr))) {
					throw quotaErr;
				}
				// local 模式下 agy server 未实现 RequestAgentQuota，回退使用 agy -p /usage --output-format json
				const cliRes = await fetchAgyUsage(undefined, this.cwd);
				if (!cliRes.ok || !cliRes.data) {
					throw new Error(cliRes.error || "暂无可用配额数据");
				}
				usageData = cliRes.data;
				text = cliRes.text ?? formatAgyUsageText(cliRes.data) ?? "";
			}
			if (!text) text = "暂无可用配额数据";
			if (typeof context?.emitUsageCard === "function" && usageData) {
				context.emitUsageCard({ text, usageData, fetchedAt: Date.now() });
			} else {
				context?.emitNotice?.("info", text, text);
			}
		} catch (err) {
			const errMsg = `查询模型配额失败：${messageOf(err)}`;
			context?.emitNotice?.("warning", errMsg, errMsg);
		}
		return true;
	}

	/** 声明哪些斜杠命令交给原生流处理（pi 自有命令与 /usage 一律返回 false） */
	override handlesNativeSlashCommand(name: string): boolean {
		if (this.isMagpieRoute() && this.magpieDelegate) {
			return this.magpieDelegate.handlesNativeSlashCommand(name);
		}
		if (!name || PI_OWNED_SLASH.has(name)) return false;
		return this.nativeSlashCommandNames.has(name);
	}

	// ───────────────────────────── 模型与标题 ─────────────────────────────

	override getContextWindow(): number | undefined {
		if (this.isMagpieRoute() && this.magpieDelegate) {
			return this.magpieDelegate.getContextWindow();
		}
		const sid = this.activeSessionId;
		if (sid) {
			const usage = this.lastContextUsageBySession.get(sid);
			if (usage && typeof usage.contextWindow === "number" && usage.contextWindow > 0) return usage.contextWindow;
		}
		const bare = stripAgyEnginePrefix((this.currentModelId ?? "").trim());
		const mapped = bare && bare !== DEFAULT_MODEL_ID ? this.modelAliasMap.get(bare) : undefined;
		const rawId = resolveModelOrAliasId(this.selectedModelOrAlias ?? mapped ?? this.defaultModelOrAlias ?? undefined);
		if (rawId) {
			const cap = this.modelCapsByRawId.get(rawId);
			if (cap && typeof cap.contextWindow === "number" && cap.contextWindow > 0) return cap.contextWindow;
		}
		return undefined;
	}

	/**
	 * 无状态一次性问答（随手问 / commit message 生成）：走 GetModelResponse，不创建 Cascade 轨迹。
	 */
	async runEphemeralPrompt(params: {
		messages: Array<{ role: "user" | "assistant"; content: string }>;
		model?: string;
		thinkingLevel?: string;
		systemPrompt?: string;
		signal?: AbortSignal;
	}): Promise<{ text: string; model: string }> {
		params.signal?.throwIfAborted?.();
		if (this.isMagpieRoute(params.model || this.currentModelId)) {
			return this.ensureMagpieDelegate().runEphemeralPrompt(params);
		}
		const askedRaw = (params.model ?? "").trim();
		const asked = stripAgyEnginePrefix(askedRaw);
		let modelForRequest: string | undefined;
		if (asked && asked !== DEFAULT_MODEL_ID) {
			if (this.modelAliasMap.size === 0) {
				try {
					const data = await this.client.getModelConfigData({ autoStart: true });
					const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
					if (configs.length > 0 || data?.defaultOverrideModelConfig?.modelOrAlias) {
						this.cacheModelConfigs(data, configs);
					}
				} catch {
					// 模型配置不可用时降级处理
				}
			}
			const mapped = this.modelAliasMap.get(asked) ?? this.modelAliasMap.get(askedRaw);
			if (mapped) {
				modelForRequest = resolveModelOrAliasId(mapped) || undefined;
			} else if (isAgyModelEnumId(asked) || asked.includes("/") || this.modelAliasMap.size === 0) {
				modelForRequest = asked;
			} else {
				// 已获取模型表但未命中（旧别名）时安全回退默认模型，与 setModel / resolveRequestedModelForTurn 保持一致
				modelForRequest =
					resolveModelOrAliasId(this.selectedModelOrAlias ?? this.defaultModelOrAlias ?? undefined) || undefined;
			}
		} else {
			modelForRequest =
				resolveModelOrAliasId(this.selectedModelOrAlias ?? this.defaultModelOrAlias ?? undefined) || undefined;
		}
		const level = (params.thinkingLevel ?? this.thinkingLevel ?? "").trim().toLowerCase();
		const thinkingLevel = level && level !== "off" ? AGY_THINKING_LEVEL_TO_INT[level] : undefined;
		const messages = Array.isArray(params.messages) ? params.messages : [];
		let lastUserIndex = -1;
		for (let i = messages.length - 1; i >= 0; i--) {
			if (messages[i]?.role === "user") {
				lastUserIndex = i;
				break;
			}
		}
		const prompt = lastUserIndex >= 0 ? messages[lastUserIndex].content : "";
		const history = messages.filter((_, idx) => idx !== lastUserIndex);
		const res = await this.client.getModelResponse(
			{
				...(prompt ? { prompt } : {}),
				...(modelForRequest ? { model: modelForRequest } : {}),
				...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
				...(history.length > 0 ? { messages: history } : {}),
				...(typeof thinkingLevel === "number" ? { thinkingLevel } : {}),
			},
			{ signal: params.signal },
		);
		this.connected = true;
		return {
			text: typeof res?.text === "string" ? res.text : "",
			model: res?.model || modelForRequest || DEFAULT_MODEL_ID,
		};
	}

	/** 将 Magpie 网关模型合并到原生模型列表末尾（官方模型优先，按命名空间 ID 去重） */
	private appendMagpieModels(
		baseModels: DriverModelInfo[],
		magpieModels: ReadonlyArray<{ id: string; name: string }>,
	): DriverModelInfo[] {
		if (!magpieModels.length) return baseModels;
		const seen = new Set(baseModels.map((m) => m.id));
		const merged = [...baseModels];
		for (const item of magpieModels) {
			const id = namespacedAgyModelId(this.id, item.id);
			if (!id || seen.has(id)) continue;
			seen.add(id);
			merged.push({
				id,
				name: item.name || item.id,
				discoverySource: "discovered",
			});
		}
		return merged;
	}

	override async listModels(forceRefresh?: boolean): Promise<DriverModelInfo[]> {
		const magpiePromise = getAgyMagpieDualRoute() ? fetchAgyMagpieModels().catch(() => []) : Promise.resolve([]);
		try {
			const data = await this.client.getModelConfigData({ forceRefresh, autoStart: false });
			const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
			if (configs.length > 0) {
				this.connected = true;
				this.cacheModelConfigs(data, configs);
				const models: DriverModelInfo[] = [
					{ id: DEFAULT_MODEL_ID, name: DEFAULT_MODEL_LABEL, discoverySource: "discovered" },
				];
				const seen = new Set<string>([DEFAULT_MODEL_ID]);
				for (const cfg of configs) {
					const rawId = resolveModelOrAliasId(cfg?.modelOrAlias);
					if (!rawId) continue;
					const label = typeof cfg.label === "string" && cfg.label.trim() ? cfg.label.trim() : rawId;
					const slug = isAgyModelEnumId(rawId) ? slugifyAgyModelLabel(label) : "";
					const preferredRawId = slug && !seen.has(namespacedAgyModelId(this.id, slug)) ? slug : rawId;
					const id = namespacedAgyModelId(this.id, preferredRawId);
					if (seen.has(id)) continue;
					seen.add(id);
					models.push({
						id,
						name: label,
						...(typeof cfg.supportsImages === "boolean" ? { vision: cfg.supportsImages } : {}),
						discoverySource: "discovered",
					});
				}
				return this.appendMagpieModels(models, await magpiePromise);
			}
		} catch {
			// 共享 agy server 未运行或网络失败：静默回退内置模型列表
			this.connected = false;
		}
		return this.appendMagpieModels(this.buildFallbackModels(), await magpiePromise);
	}

	/** 缓存模型配置到解析表：label / 动态 slug / 原始 id / 命名空间 id 都能回查到 ModelOrAlias */
	private cacheModelConfigs(
		data: AgyModelConfigData,
		configs: NonNullable<AgyModelConfigData["clientModelConfigs"]>,
	): void {
		this.modelAliasMap.clear();
		this.modelDisplayIdMap.clear();
		this.modelCapsByRawId.clear();
		this.cachedModelConfigs = [];
		this.defaultModelOrAlias = data.defaultOverrideModelConfig?.modelOrAlias
			? { ...data.defaultOverrideModelConfig.modelOrAlias }
			: null;
		if (this.defaultModelOrAlias) {
			this.modelAliasMap.set(DEFAULT_MODEL_ID, { ...this.defaultModelOrAlias });
		}
		const usedDisplaySlugs = new Set<string>();
		for (const cfg of configs) {
			const modelOrAlias = cfg?.modelOrAlias;
			const rawId = resolveModelOrAliasId(modelOrAlias);
			if (!modelOrAlias || !rawId) continue;
			const entry: AgyModelOrAlias = { ...modelOrAlias };
			const label = typeof cfg.label === "string" ? cfg.label.trim() : "";
			const slug = label ? slugifyAgyModelLabel(label) : "";
			const dotSlug = label ? dotSlugifyAgyModelLabel(label) : "";

			// 缓存模型能力元信息（缺失字段保持 undefined，不伪造）
			this.modelCapsByRawId.set(rawId, {
				...(typeof cfg.supportsImages === "boolean" ? { supportsImages: cfg.supportsImages } : {}),
				...(cfg.supportedMimeTypes ? { supportedMimeTypes: cfg.supportedMimeTypes } : {}),
				...(typeof cfg.contextWindow === "number" && cfg.contextWindow > 0 ? { contextWindow: cfg.contextWindow } : {}),
				...(label ? { label } : {}),
			});
			this.cachedModelConfigs.push({ label, modelOrAlias: { ...modelOrAlias } });

			if (isAgyModelEnumId(rawId) && slug && !usedDisplaySlugs.has(slug)) {
				usedDisplaySlugs.add(slug);
				this.modelDisplayIdMap.set(rawId, slug);
			} else {
				this.modelDisplayIdMap.set(rawId, rawId);
			}

			const keys = [
				rawId,
				namespacedAgyModelId(this.id, rawId),
				stripAgyEnginePrefix(rawId),
				label,
				slug,
				slug ? namespacedAgyModelId(this.id, slug) : "",
				slug ? `${this.id}/${slug}` : "",
				dotSlug,
				dotSlug ? namespacedAgyModelId(this.id, dotSlug) : "",
				dotSlug ? `${this.id}/${dotSlug}` : "",
			];
			for (const key of keys) {
				if (key && !this.modelAliasMap.has(key)) {
					this.modelAliasMap.set(key, entry);
				}
			}
		}
	}

	/** 将回合实际使用的模型转为前端气泡可读展示 ID（含 `/` 的网关模型自动补引擎命名空间，避免模型执行偏移） */
	private resolveDisplayModelId(usedModel: AgyModelOrAlias | null): string {
		const format = (id: string): string => {
			if (!id) return DEFAULT_MODEL_ID;
			return namespacedAgyModelId(this.id, id);
		};
		const usedRawId = resolveModelOrAliasId(usedModel ?? undefined);
		if (usedRawId) {
			const mapped = this.modelDisplayIdMap.get(usedRawId);
			if (mapped) return format(mapped);
			const fromClient = this.client.resolveModelDisplayId?.(usedRawId);
			if (fromClient && fromClient !== usedRawId) return format(fromClient);
		}
		const cur = (this.currentModelId ?? "").trim();
		const bare = stripAgyEnginePrefix(cur);
		if (bare && bare !== DEFAULT_MODEL_ID && !isAgyModelEnumId(bare)) {
			return format(bare);
		}
		return format(usedRawId || bare || DEFAULT_MODEL_ID);
	}

	private buildFallbackModels(): DriverModelInfo[] {
		return mergeAgyModels([], []).map((model) => ({
			id: namespacedAgyModelId(this.id, model.id),
			name: model.name,
			discoverySource: "builtin" as const,
		}));
	}

	override async setModel(modelId: string): Promise<void> {
		const raw = (modelId ?? "").trim();
		const bare = stripAgyEnginePrefix(raw);
		this.currentModelId = raw || DEFAULT_MODEL_ID;

		if (this.isMagpieRoute(raw)) {
			this.selectedModelOrAlias = null;
			await this.ensureMagpieDelegate().setModel(raw);
			return;
		}

		if (!bare || bare === DEFAULT_MODEL_ID) {
			this.selectedModelOrAlias = this.defaultModelOrAlias ? { ...this.defaultModelOrAlias } : null;
			return;
		}

		let mapped = this.modelAliasMap.get(bare) ?? this.modelAliasMap.get(raw);
		if (!mapped && this.modelAliasMap.size === 0) {
			// 解析表尚未预热：尝试拉取一次在线模型配置再回查
			await this.listModels(false).catch(() => {});
			mapped = this.modelAliasMap.get(bare) ?? this.modelAliasMap.get(raw);
		}
		if (mapped) {
			this.selectedModelOrAlias = { ...mapped };
			return;
		}
		// 仅当符合 ConnectRPC Model 枚举格式（MODEL_*）时才允许直接透传；
		// 旧版 CLI 别名（如 claude-sonnet-5-5-low）不透传，留到发消息前刷新在线配置或安全回退默认模型。
		if (isAgyModelEnumId(bare)) {
			this.selectedModelOrAlias = { model: bare };
			return;
		}
		this.selectedModelOrAlias = this.defaultModelOrAlias ? { ...this.defaultModelOrAlias } : null;
	}

	/**
	 * 发消息前解析本次请求应携带的 `plannerConfig.requestedModel`：
	 * - 已有合法映射直接返回；
	 * - 若解析表尚未预热（如发消息前共享 server 才刚启动），用 `autoStart: true` 拉取在线配置再按 `currentModelId` 匹配；
	 * - 仍未命中旧别名时安全回退服务端默认模型（或首个有效模型），杜绝发送非法枚举名。
	 */
	private async resolveRequestedModelForTurn(): Promise<AgyModelOrAlias | null> {
		if (this.selectedModelOrAlias) {
			return { ...this.selectedModelOrAlias };
		}
		if (this.modelAliasMap.size === 0) {
			try {
				const data = await this.client.getModelConfigData({ autoStart: true });
				const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
				if (configs.length > 0 || data?.defaultOverrideModelConfig?.modelOrAlias) {
					this.cacheModelConfigs(data, configs);
				}
			} catch {
				// 交由下方 sendCascadeUserMessage 统一走默认兜底与错误处理
			}
		}
		const raw = (this.currentModelId ?? "").trim();
		const bare = stripAgyEnginePrefix(raw);
		if (bare && bare !== DEFAULT_MODEL_ID) {
			const mapped = this.modelAliasMap.get(bare) ?? this.modelAliasMap.get(raw);
			if (mapped) {
				this.selectedModelOrAlias = { ...mapped };
				return { ...mapped };
			}
		}
		if (this.defaultModelOrAlias) {
			return { ...this.defaultModelOrAlias };
		}
		for (const entry of this.modelAliasMap.values()) {
			return { ...entry };
		}
		return null;
	}

	/** 当前生效的模型标识（供发送消息时构造 plannerConfig.requestedModel） */
	getSelectedModelOrAlias(): AgyModelOrAlias | null {
		return this.selectedModelOrAlias ? { ...this.selectedModelOrAlias } : null;
	}

	onSessionTitleUpdate(listener: (sessionId: string, title: string) => void): void {
		this.sessionTitleListener = listener;
		this.magpieDelegate?.onSessionTitleUpdate(listener);
	}

	// ───────────────────────────── 释放 ─────────────────────────────

	/**
	 * 仅释放本 driver 持有的流订阅与本地缓存。
	 * 严禁调用 `deleteTrajectory`，也绝不关闭或杀掉全局共享的 `agy server`。
	 */
	dispose(): void {
		this.disposed = true;
		this.aborted = true;
		this.unsubscribeMagpieRoute?.();
		this.unsubscribeMagpieRoute = null;
		this.magpieDelegate?.dispose();
		this.magpieDelegate = null;
		const turn = this.activeTurn;
		if (turn) {
			turn.aborted = true;
			turn.finish();
		}
		this.activeTurn = null;
		for (const cid of [...this.sessionStreams.keys()]) {
			this.closeSessionStream(cid);
		}
		for (const cid of [...this.streamReconnectTimers.keys()]) {
			this.clearReconnectTimer(cid);
		}
		this.streamReconnectAttempts.clear();
		this.brandNewSessions.clear();
		this.externalWatchedSessions.clear();
		this.externalStateListener = null;
		this.projections.clear();
		this.waitingKeysBySession.clear();
		this.pendingInteractions.clear();
		this.lastTitleBySession.clear();
		this.lastContextUsageBySession.clear();
		this.modelAliasMap.clear();
		this.modelDisplayIdMap.clear();
		this.modelCapsByRawId.clear();
		this.cachedModelConfigs = [];
		this.slashCommandsCache = null;
		this.slashCommandsLoaded = false;
		this.nativeSlashCommandNames = new Set();
		this.internalMcp = null;
		this.sessionTitleListener = null;
		this.connected = false;
	}
}
