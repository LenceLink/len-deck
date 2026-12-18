/**
 * Antigravity (agy) 原生内核驱动（ConnectRPC）：
 * - 复用本机共享 `agy server`（跨目录单实例），不再为每个 cwd 拉起短命 CLI 子进程；
 * - 通过 `StreamAgentStateUpdates` 实时消费状态流，经 `AgyCascadeProjection` 转成 `AgentEventSink` 事件；
 * - 支持原生插队（steer）、中断（abort）、步级回滚（revertToTurn）与审批/提问交互应答；
 * - 预留 `agentPath` / `customAgentSpec`，供后续 `agy-quick` 复用同一驱动；
 * - `dispose()` 仅释放本驱动持有的流订阅与本地缓存，绝不关闭或杀掉共享 `agy server`。
 */
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath } from "node:path";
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
import { AgyCascadeProjection, type AgyProjectionDelta } from "../agy-state-mapper.js";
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
	formatAgyUsageText,
	mergeAgyModels,
	namespacedAgyModelId,
	stripAgyEnginePrefix,
	type AgyUsageData,
} from "./agy.js";

export interface AgyNativeDriverOptions {
	/** 预留给后续 agy-quick 接入的自定义 agent.md 路径 */
	agentPath?: string;
	/** 预留给后续 agy-quick 接入的结构化 customAgentSpec */
	customAgentSpec?: Record<string, unknown>;
	/** 路由键（默认 "official"，预留给 Magpie 双路） */
	routeKey?: string;
	/** 测试注入自定义 AgyConnectClient */
	client?: AgyConnectClient;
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
	stepKey: string;
	kind: "approval" | "question";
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

/** 判定 waitingStep 属于交互式提问还是工具审批 */
function classifyWaitingStep(step: Record<string, unknown>): "question" | "approval" {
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

/** 从 waitingStep 中尽力还原审批所需的工具名与参数 */
function extractWaitingApproval(step: Record<string, unknown>): {
	toolName: string;
	params: Record<string, unknown>;
} {
	const meta = readRecord(step.metadata);
	const toolCall = readRecord(meta?.toolCall);
	const toolName =
		(typeof toolCall?.name === "string" && toolCall.name.trim()) ||
		(typeof meta?.toolName === "string" && meta.toolName.trim()) ||
		(typeof step.toolName === "string" && step.toolName.trim()) ||
		(typeof step.type === "string" && step.type.trim()) ||
		"tool";
	const rawArgs = toolCall?.arguments ?? toolCall?.argumentsJson ?? meta?.arguments ?? step.arguments ?? step.params;
	const direct = readRecord(rawArgs);
	if (direct) return { toolName, params: direct };
	if (typeof rawArgs === "string" && rawArgs.trim()) {
		try {
			const parsed = JSON.parse(rawArgs) as unknown;
			const parsedRecord = readRecord(parsed);
			if (parsedRecord) return { toolName, params: parsedRecord };
		} catch {
			return { toolName, params: { raw: rawArgs } };
		}
	}
	return { toolName, params: {} };
}

/** 从 waitingStep 中尽力还原交互式提问的 UiQuestion[] */
function extractWaitingQuestions(step: Record<string, unknown>): UiQuestion[] {
	const container = readRecord(step.userQuestion) ?? readRecord(step.askUser) ?? readRecord(step.question);
	const rawList: unknown[] = Array.isArray(step.questions)
		? step.questions
		: Array.isArray(container?.questions)
			? (container?.questions as unknown[])
			: container
				? [container]
				: [];
	const questions: UiQuestion[] = [];
	rawList.forEach((raw, index) => {
		const item = readRecord(raw);
		if (!item) return;
		const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `q${index + 1}`;
		const question =
			(typeof item.question === "string" && item.question.trim()) ||
			(typeof item.prompt === "string" && item.prompt.trim()) ||
			(typeof item.title === "string" && item.title.trim()) ||
			id;
		const rawOptions = Array.isArray(item.options) ? item.options : Array.isArray(item.choices) ? item.choices : [];
		const options: UiQuestionOption[] = [];
		for (const rawOption of rawOptions) {
			const option = readRecord(rawOption);
			if (!option) continue;
			const label =
				(typeof option.label === "string" && option.label.trim()) ||
				(typeof option.title === "string" && option.title.trim()) ||
				(typeof option.id === "string" && option.id.trim()) ||
				"";
			if (!label) continue;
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
		questions.push({
			id,
			question,
			...(detail ? { detail } : {}),
			...(options.length > 0 ? { options } : {}),
			...(item.multiSelect === true || item.multi_select === true ? { multiSelect: true } : {}),
		});
	});
	return questions;
}

export class AgyNativeDriver extends BaseAgentDriver {
	readonly id = "agy";
	readonly name = "Antigravity";
	/** 10 MiB 以内图片可内联走原生 media.inlineData（与原生 TUI maxSizeForMIME 上限 0xa00000 一致） */
	readonly maxInlineImageBytes = MAX_INLINE_IMAGE_BYTES;
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: false,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		supportsSubagents: true,
		steerAsQueue: false,
	};

	private readonly options: AgyNativeDriverOptions;
	private readonly client: AgyConnectClient;
	private readonly agentDir?: string;
	private readonly dataDir?: string;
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
	/** 每个 cascadeId 对应的状态流投影器（跨回合复用，保证增量游标连续） */
	private readonly projections = new Map<string, AgyCascadeProjection>();
	/** 已有旧会话续聊 / 回滚后需要首帧快进游标的会话集合（避免重放旧步骤） */
	private readonly sessionsNeedingFastForward = new Set<string>();
	/** 每个会话最近一次 waitingSteps 的去重键集合（用于审批/提问增量派发与消框） */
	private readonly waitingKeysBySession = new Map<string, Set<string>>();
	/** 每个会话最近一次上报的上下文用量（去重键 + 真实数值，供 getContextWindow 使用） */
	private readonly lastContextUsageBySession = new Map<
		string,
		{ key: string; tokens: number; contextWindow?: number }
	>();
	/** 挂起中的原生交互（requestId → 登记项） */
	private readonly pendingInteractions = new Map<string, PendingAgyInteraction>();

	private activeTurn: {
		seq: number;
		cascadeId: string;
		abortController: AbortController;
		sink: AgentEventSink;
		dispatched: boolean;
	} | null = null;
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
	}

	/** 更新当前工作目录：斜杠命令（项目级技能/命令）与 cwd 相关，需清空缓存 */
	override setCwd(cwd: string): void {
		super.setCwd(cwd);
		this.slashCommandsCache = null;
		this.slashCommandsLoaded = false;
		this.nativeSlashCommandNames = new Set();
	}

	/** 保存宿主注入的内部 MCP 端点（经 customAgentSpec.mcpServers 透传，不污染全局 MCP） */
	override setInternalMcp(endpoint: InternalMcpEndpoint | null): void {
		this.internalMcp = endpoint;
	}

	/** 设置追加到原生系统提示词末尾的自定义指令 */
	override setSystemPromptAppendix(appendix: string): void {
		this.systemPromptAppendix = (appendix || "").trim();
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
	}

	// ───────────────────────────── 会话生命周期 ─────────────────────────────

	async createSession(): Promise<string> {
		const workspaceUri = pathToFileURL(this.cwd).href;
		const cascadeId = await this.client.startCascade([workspaceUri], {
			agentPath: this.options.agentPath,
			customAgentSpec: this.buildCustomAgentSpec(),
		});
		this.activeSessionId = cascadeId;
		this.projections.set(cascadeId, new AgyCascadeProjection(cascadeId));
		this.sessionsNeedingFastForward.delete(cascadeId);
		this.waitingKeysBySession.delete(cascadeId);
		this.connected = true;
		return cascadeId;
	}

	async resumeSession(sessionId: string): Promise<void> {
		if (!sessionId) {
			this.activeSessionId = null;
			return;
		}
		this.activeSessionId = sessionId;
		let projection = this.projections.get(sessionId);
		if (!projection) {
			projection = new AgyCascadeProjection(sessionId);
			this.projections.set(sessionId, projection);
		}
		// 仅在投影为空（冷恢复/回滚/失效后）才需要首帧整帧快进，连续聊天已有水位线无需阻塞等待 1.5s
		if (projection.getMaxStepIndex() < 0) {
			this.sessionsNeedingFastForward.add(sessionId);
		}
	}

	invalidateSession(sessionId: string): void {
		if (!sessionId) return;
		this.projections.delete(sessionId);
		// 投影被清空后标记需首帧快进，防止绕过 resumeSession 直接发消息时重放历史
		this.sessionsNeedingFastForward.add(sessionId);
		this.waitingKeysBySession.delete(sessionId);
		this.lastContextUsageBySession.delete(sessionId);
		this.lastTitleBySession.delete(sessionId);
		for (const [requestId, entry] of this.pendingInteractions) {
			if (entry.cascadeId === sessionId) this.pendingInteractions.delete(requestId);
		}
	}

	getSessionId(): string | null {
		return this.activeSessionId;
	}

	getActiveSessionId(): string | null {
		return this.activeSessionId;
	}

	/** 同步返回最近一次连接状态（绝不调用同步子进程或阻塞 I/O） */
	hasLiveProcess(): boolean {
		return this.connected;
	}

	override setThinkingLevel(level: string): void {
		const normalized = (level || "off").trim().toLowerCase();
		this.thinkingLevel = normalized || "off";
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

	// ───────────────────────────── 回合执行 ─────────────────────────────

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) return;
		this.aborted = false;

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

		const projection = this.ensureProjection(cascadeId);
		const abortController = new AbortController();
		const turnSeq = ++this.turnSeq;
		const turnState = { seq: turnSeq, cascadeId, abortController, sink, dispatched: false };
		this.activeTurn = turnState;
		this.connected = true;
		claimAgyDriverStream(cascadeId);
		this.options.onDriverOwnershipChange?.(cascadeId, true);

		// 登记本端 clientMessageId，过滤 USER_INPUT 回推防重复插入用户气泡
		const clientMessageId = `lendeck-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		projection.registerLocalClientMessageId(clientMessageId);

		// 任何已有历史步骤的热续聊（外部原生 agy TUI 可能在两轮之间推进了新 step）
		// 在新建 StreamAgentStateUpdates 订阅时都必须快进首帧基线，防止外部旧步骤被误当成本轮回复发射并提前触发 IDLE。
		const wasColdFastForward = this.sessionsNeedingFastForward.has(cascadeId);
		if (!wasColdFastForward && projection.getMaxStepIndex() >= 0) {
			this.sessionsNeedingFastForward.add(cascadeId);
		}
		const needsFastForward = this.sessionsNeedingFastForward.has(cascadeId);
		const baselineStepWaterline = projection.getMaxStepIndex();
		let fastForwardTimedOut = false;
		let resolveFirstFrame!: () => void;
		const firstFramePromise = needsFastForward
			? new Promise<void>((resolve) => {
					resolveFirstFrame = resolve;
				})
			: Promise.resolve();
		let firstFrameSettled = !needsFastForward;
		const markFirstFrameReady = (): void => {
			if (firstFrameSettled) return;
			firstFrameSettled = true;
			resolveFirstFrame();
		};
		const firstFrameWaitMs = wasColdFastForward ? 1500 : 150;
		const firstFrameTimer = needsFastForward
			? setTimeout(() => {
					fastForwardTimedOut = true;
					markFirstFrameReady();
				}, firstFrameWaitMs)
			: null;

		let messageDispatched = false;
		let sawRunning = false;
		let sawActivity = false;
		let sawOutputDelta = false;
		let reachedTerminal = false;
		let stepError: string | null = null;
		let finished = false;
		let streamError: string | null = null;
		let resolveDone!: () => void;
		const donePromise = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		const finish = (): void => {
			markFirstFrameReady();
			if (finished) return;
			finished = true;
			resolveDone();
		};

		// 先建立订阅再发消息，避免漏掉最早的 RUNNING 帧（autoStart: true 保障续聊时共享 server 可自动拉起）
		const streamPromise = this.client
			.streamAgentState(
				cascadeId,
				(envelope) => {
					if (abortController.signal.aborted || this.disposed) return;
					this.connected = true;
					const { deltas, baselineConsumed, pureBaselineFastForward, errorMessage } = this.handleEnvelope(
						cascadeId,
						envelope,
						projection,
						sink,
						baselineStepWaterline,
						fastForwardTimedOut || messageDispatched ? clientMessageId : undefined,
					);
					if (baselineConsumed) markFirstFrameReady();
					if (pureBaselineFastForward) {
						// 纯历史基线快进帧仅用于同步历史游标，绝不计入本轮状态或提前结束回合；
						// 注意：1500ms 超时后到达的迟到基线帧若已包含本轮新步骤（pureBaselineFastForward=false），必须继续走下方状态与终态判定
						return;
					}
					if (!messageDispatched) {
						// 发消息前到达的旧状态快照帧（如续聊重订阅推送的上一轮 IDLE / usage_update）不得触发本轮终态
						return;
					}
					if (errorMessage) stepError = errorMessage;
					if (
						deltas.some(
							(delta) =>
								delta.type === "text_delta" ||
								delta.type === "thinking_delta" ||
								delta.type === "tool_start" ||
								delta.type === "tool_end" ||
								delta.type === "hook_event" ||
								delta.type === "error",
						)
					) {
						sawActivity = true;
					}
					if (
						deltas.some(
							(delta) =>
								delta.type === "text_delta" ||
								delta.type === "thinking_delta" ||
								delta.type === "tool_start" ||
								delta.type === "tool_end",
						)
					) {
						sawOutputDelta = true;
					}
					const status = projection.status.toUpperCase();
					if (projection.isRunning()) sawRunning = true;
					const isTerminalStatus =
						status === "CASCADE_RUN_STATUS_IDLE" ||
						status === "IDLE" ||
						status === "CASCADE_RUN_STATUS_DONE" ||
						status === "DONE" ||
						status === "CASCADE_RUN_STATUS_COMPLETED" ||
						status === "COMPLETED" ||
						status === "CASCADE_RUN_STATUS_CANCELLED" ||
						status === "CANCELLED" ||
						status === "CASCADE_RUN_STATUS_FAILED" ||
						status === "FAILED" ||
						status === "CASCADE_RUN_STATUS_ERROR" ||
						status === "ERROR";
					if (
						(sawRunning || sawActivity || Boolean(stepError)) &&
						!projection.isRunning() &&
						(isTerminalStatus || projection.fullyIdle === true)
					) {
						reachedTerminal = true;
						finish();
					}
				},
				{ signal: abortController.signal, autoStart: true },
			)
			.then(
				() => {
					// 流在未观察到终态时意外闭合，不得静默当作本轮正常完成
					if (!reachedTerminal && !abortController.signal.aborted && !this.disposed && !this.aborted) {
						streamError = streamError ?? "Antigravity 状态流意外中断";
					}
					finish();
				},
				(err) => {
					streamError = messageOf(err);
					if (!abortController.signal.aborted) this.connected = false;
					finish();
				},
			);

		let turnRequestedModel: AgyModelOrAlias | null = null;
		try {
			if (needsFastForward) {
				await firstFramePromise;
			}
			if (!finished && !this.aborted && !this.disposed && !abortController.signal.aborted) {
				try {
					const requestedModel = await this.resolveRequestedModelForTurn();
					turnRequestedModel = requestedModel;
					const { text: effectiveText, media } = await this.preparePromptAndMedia(prompt, attachments);
					const customAgentSpec = this.buildCustomAgentSpec();
					messageDispatched = true;
					turnState.dispatched = true;
					await this.client.sendCascadeUserMessage({
						cascadeId,
						clientMessageId,
						items: [{ text: effectiveText }],
						...(media.length > 0 ? { media } : {}),
						...(customAgentSpec ? { customAgentSpec } : {}),
						cascadeConfig: this.buildCascadeConfig(requestedModel),
					});
				} catch (err) {
					if (!this.aborted && !this.disposed && !abortController.signal.aborted) {
						this.connected = false;
						streamError = `发送消息失败: ${messageOf(err)}`;
					}
					finish();
				}
			}

			await donePromise;

			// 先固化用户中断标记：下方关闭长驻订阅会自行 abort，不能再用 signal.aborted 判定用户中断
			const userAborted = this.aborted || this.disposed || abortController.signal.aborted;
			// 回合已结束：中止长驻订阅并等待其收尾（streamAgentState 对 abort 做静默返回）
			abortController.abort();
			await streamPromise.catch(() => {});

			if (userAborted) {
				// 用户主动中断：与旧驱动保持一致，不再补发 onTurnComplete / onError
				return;
			}
			// 遵守 sink 终态互斥契约：streamError 或「仅报错无有效输出」走 onError，否则走 onTurnComplete
			const finalError = streamError ?? (!sawOutputDelta && stepError ? stepError : null);
			if (finalError) {
				sink.onError(finalError);
				return;
			}
			// 有部分输出后再出现步骤错误时，不静默吞掉错误，透出状态提示并标记 stopReason=error
			if (stepError) {
				sink.onTurnStatus?.("warning", stepError);
			}
			sink.onTurnComplete({
				model: this.resolveDisplayModelId(turnRequestedModel),
				sessionId: cascadeId,
				...(stepError ? { stopReason: "error" } : {}),
			});
		} finally {
			if (firstFrameTimer) clearTimeout(firstFrameTimer);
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

	/** 处理单帧状态更新：标题、基线快进、交互、投影差分与上下文用量 */
	private handleEnvelope(
		cascadeId: string,
		envelope: AgyStateUpdateEnvelope,
		projection: AgyCascadeProjection,
		sink: AgentEventSink,
		_baselineStepWaterline: number,
		timedOutClientMessageId?: string,
	): {
		deltas: AgyProjectionDelta[];
		baselineConsumed: boolean;
		pureBaselineFastForward: boolean;
		errorMessage: string | null;
	} {
		this.handleEnvelopeTitle(cascadeId, envelope);

		const stepsUpdate = envelope.update?.mainTrajectoryUpdate?.stepsUpdate;
		const indices = Array.isArray(stepsUpdate?.indices) ? stepsUpdate.indices : [];
		const totalLength = typeof stepsUpdate?.totalLength === "number" ? stepsUpdate.totalLength : undefined;
		// 仅在收到完整基线（空历史 totalLength=0，或覆盖起始步 0 / 含本轮超时消息的基线帧）时才消耗快进标记，防稀疏局部帧提前清标记
		const hasBaselineSteps = Boolean(
			stepsUpdate &&
			(totalLength === 0 ||
				(indices.length > 0 &&
					(indices.includes(0) ||
						(totalLength !== undefined && indices.length >= totalLength) ||
						Boolean(timedOutClientMessageId)))),
		);

		// 仅在快进分支使用抑制逻辑；正常续聊依赖投影内已发射游标去重，避免外部回滚复用 stepIndex 时吞掉本轮新步骤
		let suppressInitialDeltas = false;
		let suppressUpToStepIndex: number | undefined = undefined;
		let baselineConsumed = false;
		let pureBaselineFastForward = false;
		if (this.sessionsNeedingFastForward.has(cascadeId)) {
			if (hasBaselineSteps) {
				baselineConsumed = true;
				this.sessionsNeedingFastForward.delete(cascadeId);
				if (timedOutClientMessageId && indices.length > 0 && Array.isArray(stepsUpdate?.steps)) {
					// 超时/发消息后才到达的基线帧可能同时包含旧历史与本轮新回复：
					// 1. 若含本轮 clientMessageId → 仅抑制其及之前的旧步骤；
					// 2. 若不含 clientMessageId 且当前状态为 RUNNING → 本轮已启动（或未回传 clientMessageId），仅抑制旧水位线之前步骤，绝不误吞导致挂起；
					// 3. 若不含 clientMessageId 且状态非 RUNNING（如迟到的发送前 IDLE 基线）→ 整帧作为纯基线快进，绝不重放外部旧回复。
					let localUserStep = -1;
					const count = Math.min(indices.length, stepsUpdate.steps.length);
					for (let i = 0; i < count; i++) {
						const st = stepsUpdate.steps[i] as Record<string, unknown> | undefined;
						const ui = st?.userInput as Record<string, unknown> | undefined;
						if (ui?.clientMessageId === timedOutClientMessageId) {
							const idx = Number(indices[i]);
							if (Number.isInteger(idx) && idx >= 0) localUserStep = idx;
						}
					}
					const frameStatus = typeof envelope.update?.status === "string" ? envelope.update.status.toUpperCase() : "";
					const isRunningFrame = frameStatus.includes("RUNNING") || frameStatus.includes("GENERATING");
					if (localUserStep >= 0) {
						suppressUpToStepIndex = localUserStep;
					} else if (isRunningFrame) {
						if (_baselineStepWaterline >= 0) {
							suppressUpToStepIndex = _baselineStepWaterline;
						}
					} else {
						suppressInitialDeltas = true;
						pureBaselineFastForward = true;
					}
				} else {
					suppressInitialDeltas = true;
					pureBaselineFastForward = true;
				}
			}
		}

		// 基线快进帧仅同步 waitingKeys 不重弹旧审批/提问框
		this.handleWaitingSteps(cascadeId, envelope.update, sink, suppressInitialDeltas);

		const deltas = projection.applyEnvelope(envelope, {
			suppressInitialDeltas,
			...(!suppressInitialDeltas && suppressUpToStepIndex !== undefined ? { suppressUpToStepIndex } : {}),
		});
		let errorMessage: string | null = null;
		for (const delta of deltas) {
			if (delta.type === "error") {
				errorMessage = delta.message;
				continue;
			}
			this.dispatchDelta(cascadeId, delta, sink);
		}

		// 上下文窗口用量（如帧内携带 contextWindowUsage）
		const usage = projection.contextUsage;
		if (usage && typeof usage.tokens === "number") {
			const prevUsage = this.lastContextUsageBySession.get(cascadeId);
			const nextKey = `${usage.tokens}|${usage.contextWindow ?? ""}`;
			if (prevUsage?.key !== nextKey) {
				this.lastContextUsageBySession.set(cascadeId, {
					key: nextKey,
					tokens: usage.tokens,
					...(typeof usage.contextWindow === "number" ? { contextWindow: usage.contextWindow } : {}),
				});
				sink.onContextUsageUpdate?.({
					contextTokens: usage.tokens,
					...(typeof usage.contextWindow === "number" ? { contextWindow: usage.contextWindow } : {}),
				});
			}
		}
		return { deltas, baselineConsumed, pureBaselineFastForward, errorMessage };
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

	/** 处理 `mainTrajectoryUpdate.waitingSteps`：按 Proxy 安全标记派发审批 / 提问请求 */
	private handleWaitingSteps(
		cascadeId: string,
		update: AgyStateUpdateEnvelope["update"],
		sink: AgentEventSink,
		suppressDispatch = false,
	): void {
		const rawWaiting = update?.mainTrajectoryUpdate?.waitingSteps;
		const waiting = Array.isArray(rawWaiting) ? rawWaiting : [];
		const prevKeys = this.waitingKeysBySession.get(cascadeId) ?? new Set<string>();
		const nextKeys = new Set<string>();

		waiting.forEach((rawStep, index) => {
			const step = readRecord(rawStep);
			if (!step) return;
			const stepKey = resolveWaitingStepKey(step, index);
			nextKeys.add(stepKey);
			if (suppressDispatch || prevKeys.has(stepKey)) return;

			const kind = classifyWaitingStep(step);
			const requestId = `agy-native-${kind}-${++this.interactionSeq}`;
			if (kind === "question") {
				// Proxy 安全判定：只认显式 supportsQuestion === true，严禁用 typeof 判断
				if (sink.supportsQuestion !== true || typeof sink.onQuestionRequest !== "function") return;
				const questions = extractWaitingQuestions(step);
				this.pendingInteractions.set(requestId, { cascadeId, stepKey, kind, turnSeq: this.activeTurn?.seq });
				sink.onQuestionRequest(requestId, questions);
				return;
			}
			if (sink.supportsApproval !== true || typeof sink.onApprovalRequest !== "function") return;
			const { toolName, params } = extractWaitingApproval(step);
			this.pendingInteractions.set(requestId, { cascadeId, stepKey, kind, turnSeq: this.activeTurn?.seq });
			sink.onApprovalRequest(requestId, toolName, params);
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
			case "error":
				sink.onError(delta.message);
				return;
			case "hook_event":
				sink.onHookEvent?.({
					callId: `agy-hook-${delta.stepIndex}`,
					hookEvent: delta.event,
					message: delta.message,
					phase: delta.event.startsWith("Post") ? "after" : "before",
				});
				return;
			case "external_user_message":
			case "status":
				// 外部消息由 live-bridge 负责渲染；状态事件不直接映射到本轮 sink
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
		const target = sessionId || this.activeSessionId || "";
		if (!target) return { ok: false, reason: "缺少 sessionId，无法插队发送" };
		const turn = this.activeTurn;
		if (!turn || turn.cascadeId !== target || turn.abortController.signal.aborted) {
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
			if (this.activeTurn?.seq !== turn.seq || turn.abortController.signal.aborted) {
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
			if (this.activeTurn?.seq !== turn.seq || turn.abortController.signal.aborted) {
				return { ok: false, reason: "当前会话轮次已结束" };
			}
			if (syntheticText) {
				turn.sink.onUserMessageChunk?.(syntheticText);
			}
			return { ok: true };
		} catch (err) {
			return { ok: false, reason: messageOf(err) };
		}
	}

	async abort(): Promise<void> {
		this.aborted = true;
		const turn = this.activeTurn;
		const cascadeId = turn?.cascadeId ?? this.activeSessionId;
		try {
			turn?.abortController.abort();
		} catch {
			// AbortController 重复中止无副作用，忽略即可
		}
		if (!cascadeId) return;
		try {
			await this.client.cancelInvocation(cascadeId);
		} catch (err) {
			// 取消失败不应阻断中断链路，记录后可追
			console.warn(`[agy-native] cancelInvocation 失败（cascadeId=${cascadeId}）：${messageOf(err)}`);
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
		try {
			const res = await this.client.forkConversation({
				sourceCascadeId: sid,
				...(typeof atEntryId === "number" && atEntryId >= 0 ? { forkAtStepIndex: atEntryId } : {}),
				sourceWorkspaceUris: [pathToFileURL(this.cwd).href],
			});
			const newCascadeId = typeof res?.newCascadeId === "string" ? res.newCascadeId.trim() : "";
			if (!newCascadeId) return "";
			this.activeSessionId = newCascadeId;
			this.projections.set(newCascadeId, new AgyCascadeProjection(newCascadeId));
			this.sessionsNeedingFastForward.add(newCascadeId);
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
		const resolved = this.resolveRevertStepIndex(sessionId, options);
		if (resolved === null) {
			return {
				ok: false,
				reason: `无法定位可回滚步骤（messageId=${options.messageId}, userTurnIndex=${options.userTurnIndex}）`,
			};
		}
		const resetLocalState = (): void => {
			// 底层已原地截断：无论本地是否已有投影，均重置并标记快进，避免冷恢复后重放旧步骤或残留旧交互
			const projection = this.projections.get(sessionId);
			if (projection) {
				projection.reset();
			}
			this.sessionsNeedingFastForward.add(sessionId);
			this.waitingKeysBySession.delete(sessionId);
			this.lastContextUsageBySession.delete(sessionId);
			for (const [reqId, entry] of this.pendingInteractions) {
				if (entry.cascadeId === sessionId) this.pendingInteractions.delete(reqId);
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

	override async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
	): Promise<boolean> {
		const entry = this.pendingInteractions.get(requestId);
		if (!entry || entry.kind !== "approval") return false;
		try {
			await this.client.handleUserInteraction(entry.cascadeId, {
				type: "approval",
				requestId,
				toolCallId: entry.stepKey,
				decision,
				...(editedParams ? { editedParams } : {}),
				...(reason ? { reason } : {}),
			});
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
		if (!entry || entry.kind !== "question") return false;
		try {
			await this.client.handleUserInteraction(entry.cascadeId, {
				type: "question",
				requestId,
				toolCallId: entry.stepKey,
				...(cancelled ? { cancelled: true, ...(cancelReason ? { cancelReason } : {}) } : { answers: answers ?? [] }),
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
		_args: string,
		context?: AgyNativeSlashCommandContext,
	): Promise<boolean> {
		if (name !== "usage") return false;
		context?.emitNotice?.("info", "正在查询模型配额，请稍候…", "Fetching model quota...");
		try {
			const resp = await this.client.requestAgentQuota();
			const usageData: AgyUsageData | null =
				extractAgyUsageData(resp) ?? (resp && Object.keys(resp).length > 0 ? (resp as AgyUsageData) : null);
			const text = formatAgyUsageText(usageData) || formatQuotaFallbackText(resp) || "暂无可用配额数据";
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
		if (!name || PI_OWNED_SLASH.has(name)) return false;
		return this.nativeSlashCommandNames.has(name);
	}

	// ───────────────────────────── 模型与标题 ─────────────────────────────

	override getContextWindow(): number | undefined {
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

	override async listModels(forceRefresh?: boolean): Promise<DriverModelInfo[]> {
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
				return models;
			}
		} catch {
			// 共享 agy server 未运行或网络失败：静默回退内置模型列表
			this.connected = false;
		}
		return this.buildFallbackModels();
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
	}

	// ───────────────────────────── 释放 ─────────────────────────────

	/**
	 * 仅释放本 driver 持有的流订阅与本地缓存。
	 * 严禁调用 `deleteTrajectory`，也绝不关闭或杀掉全局共享的 `agy server`。
	 */
	dispose(): void {
		this.disposed = true;
		this.aborted = true;
		try {
			this.activeTurn?.abortController.abort();
		} catch {
			// 已中止时重复 abort 无副作用
		}
		this.activeTurn = null;
		this.projections.clear();
		this.sessionsNeedingFastForward.clear();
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
