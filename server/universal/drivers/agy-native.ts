/**
 * Antigravity (agy) 原生内核驱动（ConnectRPC）：
 * - 复用本机共享 `agy server`（跨目录单实例），不再为每个 cwd 拉起短命 CLI 子进程；
 * - 通过 `StreamAgentStateUpdates` 实时消费状态流，经 `AgyCascadeProjection` 转成 `AgentEventSink` 事件；
 * - 支持原生插队（steer）、中断（abort）、步级回滚（revertToTurn）与审批/提问交互应答；
 * - 预留 `agentPath` / `customAgentSpec`，供后续 `agy-quick` 复用同一驱动；
 * - `dispose()` 仅释放本驱动持有的流订阅与本地缓存，绝不关闭或杀掉共享 `agy server`。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PromptAttachment, QuestionAnswer, SlashCommandInfo, UiQuestion } from "../../protocol.js";
import {
	fetchAgyMagpieModels,
	getAgyMagpieDualRoute,
	onAgyMagpieRouteChange,
	resolveAgyGeminiRoute,
} from "../../domains/agy-magpie-route.js";
import {
	AgyConnectError,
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
import { rebuildAgyConversationFromTranscript } from "../agy-session-sync.js";
import { createLogger } from "../../logger.js";

const agyNativeLog = createLogger("agy-native");
import {
	AgyCascadeProjection,
	type AgyBackgroundTaskItem,
	type AgyProjectionDelta,
	type AgyProjectedSnapshot,
	type AgyTurnLiveUsage,
} from "../agy-state-mapper.js";
import {
	type AgyPendingInteractionMeta,
	buildAgyApprovalInteractionPayload,
	buildAgyQuestionInteractionPayload,
} from "../agy-interaction.js";
import { dispatchAgySideEffects } from "../agy-side-effects.js";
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
import {
	MAX_INLINE_IMAGE_BYTES,
	type AgyAttachmentModelCaps,
	preparePromptAndMedia as assemblePromptAndMedia,
} from "./agy-native-media.js";
import {
	AGY_NATIVE_THINKING_LEVELS,
	buildCascadeConfig as buildNativeCascadeConfig,
	canonicalAgyModelAliasKey,
	extractAgyUsageData,
	formatQuotaFallbackText,
	lookupAgyModelAlias,
	readRecord,
	resolveExplicitThinkingVariant as matchExplicitThinkingVariant,
	resolveModelOrAliasId,
	resolveThinkingLevelInt as mapThinkingLevelToInt,
} from "./agy-native-models.js";
import { AgyAcpDriver } from "./agy-acp.js";
import {
	AGY_QUICK_ASK_AGENT_NAME,
	buildAgyQuickAskPromptParts,
	ensureAgyQuickAskDir,
} from "../agy-quick-ask-prompt.js";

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
	/** 可选驱动接管回调（用于通知宿主当前会话流已被本端驱动接管） */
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

/** 原生单流外部旁观 / 后台唤醒副作用回调（由 UniversalSession 绑定） */
export interface AgyExternalSideEffectsListener {
	onBackgroundTasks?: (cascadeId: string, tasks: AgyBackgroundTaskItem[]) => void;
	onPlanSteps?: (cascadeId: string, rawSteps: unknown) => void;
	onApprovalRequest?: (
		cascadeId: string,
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
	) => boolean | void;
	onQuestionRequest?: (cascadeId: string, requestId: string, questions: UiQuestion[]) => boolean | void;
	onInteractionResolved?: (cascadeId: string, requestId: string, kind: "approval" | "question") => void;
	/** 单流外部旁观重连耗尽时回调，由宿主降级回 transcript.jsonl 兜底监听 */
	onStreamFallback?: (cascadeId: string) => void;
}

const DEFAULT_MODEL_ID = "default";
const DEFAULT_MODEL_LABEL = AGY_DEFAULT_MODELS[0]?.name ?? "Default (Antigravity CLI config)";

/** 权限模式选项与默认值：与 agy-acp 完全一致（UI 复用同一套通道） */
const AGY_PERMISSION_MODES = ["default", "acceptEdits", "plan", "bypassPermissions", "autoPick"] as const;
const AGY_DEFAULT_PERMISSION_MODE = "bypassPermissions";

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

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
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
	/** 非活跃会话流空闲超时自动退订定时器 */
	idleTimer: NodeJS.Timeout | null;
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
	lastUsageKey?: string;
	lastCostKey?: string;
	dispatched: boolean;
	sawRunning: boolean;
	sawActivity: boolean;
	sawOutputDelta: boolean;
	/** 本轮是否出现过非 daemon 后台任务（用于任务刚清零、等待服务端唤醒模型收尾的间隙防提前结束回合） */
	sawForegroundBgTask: boolean;
	/** 后台任务刚清零但尚未收到 fullyIdle=true 时的短暂宽限定时器（防不发 fullyIdle 的旧版本卡死） */
	bgWakeupGraceTimer: NodeJS.Timeout | null;
	/** RPC 已成功发出、等待服务端 USER_INPUT 回执的本端插话 clientMessageId（按发出顺序） */
	dispatchedSteerIds: Set<string>;
	reachedTerminal: boolean;
	aborted: boolean;
	stepError: string | null;
	streamError: string | null;
	finished: boolean;
	finish: () => void;
}

/** 单驱动实例最多同时维持的长驻会话流数量（避免长周期切会话累积空闲连接） */
const MAX_SESSION_STREAMS = 8;
/** 非活跃长驻流（含外部旁观流）空闲超时阈值（毫秒）：超时无新帧自动退订并回收投影，避免长周期累积连接与内存 */
const IDLE_SESSION_STREAM_TTL_MS = 30 * 60 * 1000;
/** 长驻流异常断开后的重连退避参数（最大约 2 分钟窗口覆盖共享 cli-server 重启） */
const STREAM_RECONNECT_BASE_MS = 500;
const STREAM_RECONNECT_MAX_MS = 15_000;
const STREAM_RECONNECT_MAX_ATTEMPTS = 10;
/** 外部旁观流快速退避耗尽后的低频保活探测间隔（覆盖 agy 1.6+ 无 transcript.jsonl 场景，避免永久失联） */
const STREAM_RECONNECT_DORMANT_MS = 30_000;
/** 可恢复的底层传输断流特征（如 Node fetch/undici 抛出的 TypeError: terminated） */
const RECOVERABLE_STREAM_ERROR_RE =
	/\b(terminated|econnreset|socket hang up|fetch failed|epipe|etimedout|econnrefused|premature close|err_stream_premature_close|network error|connection reset|broken pipe)\b/i;
/** 外部原生 TUI 旁观状态推送节流间隔（ms） */
const EXTERNAL_SNAPSHOT_DEBOUNCE_MS = 120;

/** 判断状态流中断错误是否属于可自动重连的传输抖动（排除无错误 EOF 与业务/协议终态错误） */
function isRecoverableStreamError(err: unknown): boolean {
	if (!err) return false;
	if (err instanceof AgyConnectError) {
		if (!err.code) return false;
		const code = err.code.toLowerCase();
		return code === "unavailable" || code === "internal" || code === "unknown";
	}
	if (RECOVERABLE_STREAM_ERROR_RE.test(messageOf(err))) return true;
	const cause = (err as { cause?: unknown })?.cause;
	return Boolean(cause && RECOVERABLE_STREAM_ERROR_RE.test(messageOf(cause)));
}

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
	/** 外部原生 TUI 状态回调（由 UniversalSession 绑定，取代 transcript.jsonl 轮询） */
	private externalStateListener: ((cascadeId: string, snapshot: AgyProjectedSnapshot) => void) | null = null;
	/** 外部原生 TUI / 后台唤醒副作用回调（PlanBoard / 后台任务 / 弹窗与多端消框） */
	private externalSideEffectsListener: AgyExternalSideEffectsListener | null = null;
	/** 每个会话最近一次 waitingSteps 的去重键集合（用于审批/提问增量派发与消框） */
	private readonly waitingKeysBySession = new Map<string, Set<string>>();
	/** 每个会话最近一次上报的上下文用量（去重键 + 真实数值，供 getContextWindow 使用） */
	private readonly lastContextUsageBySession = new Map<
		string,
		{ key: string; tokens: number; contextWindow?: number }
	>();
	/** 挂起中的原生交互（requestId → 登记项） */
	private readonly pendingInteractions = new Map<string, AgyPendingInteractionMeta>();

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

	/** 解析极简模式或显式配置对应的 agent.md 路径及其所在工作区目录（支持切换 cwd 后动态生效） */
	private resolveAgentSource(): { agentPath: string; workspaceDir?: string } | undefined {
		if (this.options.agentPath) {
			const explicitPath = this.options.agentPath;
			// 若显式路径形如 <root>/.agents/agents/<name>/agent.md，顺带提取 <root> 供 GetAgentScripts 发现
			const match = /^(.*)[\\/]\.agents[\\/]agents[\\/][^\\/]+[\\/]agent\.md$/i.exec(explicitPath);
			return {
				agentPath: explicitPath,
				workspaceDir: match?.[1] || undefined,
			};
		}
		if (!this.options.quickAskMode) return undefined;
		const localAgentMd = join(this.cwd, ".agents", "agents", "quick-ask", "agent.md");
		if (existsSync(localAgentMd)) return { agentPath: localAgentMd, workspaceDir: this.cwd };
		if (this.options.quickAskFallbackDir) {
			const fallbackAgentMd = join(this.options.quickAskFallbackDir, ".agents", "agents", "quick-ask", "agent.md");
			if (existsSync(fallbackAgentMd)) {
				return { agentPath: fallbackAgentMd, workspaceDir: this.options.quickAskFallbackDir };
			}
		}
		const fallbackDir = ensureAgyQuickAskDir();
		return {
			agentPath: join(fallbackDir, ".agents", "agents", "quick-ask", "agent.md"),
			workspaceDir: fallbackDir,
		};
	}

	/**
	 * 通过 GetAgentScripts 将 agent.md 解析为服务端可直接激活的 agentConfig：
	 * StartCascadeRequest.agentPath 仅写入 customizationConfig.agentPath，不会加载 agent.md 的工具白名单与
	 * excludeDefaultComponents；必须把解析后的 agentConfig 写入 customAgentSpec.agentConfig 才会生效。
	 */
	private async resolveCustomAgentConfig(
		agentSource: { agentPath: string; workspaceDir?: string } | undefined,
		baseCustomAgentSpec: AgyCustomAgentSpec | undefined,
	): Promise<Record<string, unknown> | undefined> {
		if (!agentSource) return undefined;
		if (baseCustomAgentSpec?.agentConfig && typeof baseCustomAgentSpec.agentConfig === "object") {
			return undefined;
		}
		if (typeof this.client.getAgentScripts !== "function") return undefined;

		const discoveryUris = new Set<string>([pathToFileURL(this.cwd).href]);
		if (agentSource.workspaceDir) {
			try {
				discoveryUris.add(pathToFileURL(agentSource.workspaceDir).href);
			} catch {}
		}

		let targetAgentUri = "";
		try {
			targetAgentUri = agentSource.agentPath.startsWith("file://")
				? agentSource.agentPath
				: pathToFileURL(agentSource.agentPath).href;
		} catch {
			targetAgentUri = agentSource.agentPath;
		}
		const normalizeUri = (raw: string | undefined): string => (raw ?? "").trim().replace(/\/+$/, "").toLowerCase();
		const targetNorm = normalizeUri(targetAgentUri);

		try {
			const resp = await this.client.getAgentScripts(Array.from(discoveryUris));
			// 1. 优先按 agentCustomizations.path 精确匹配目标 agent.md，避免同名 agent 串配
			for (const item of resp.agentCustomizations ?? []) {
				const itemPath = normalizeUri(item?.path);
				const cfg = item?.agent?.config?.agentConfig;
				if (itemPath && itemPath === targetNorm && cfg && typeof cfg === "object") {
					return cfg;
				}
			}
			// 2. 次选按 agentScripts 内 customizationDiscovery.agentPath 精确匹配
			for (const script of resp.agentScripts ?? []) {
				const cfg = script?.config?.agentConfig;
				if (!cfg || typeof cfg !== "object") continue;
				const discovery = readRecord(cfg.customizationDiscovery);
				const scriptAgentPath = typeof discovery?.agentPath === "string" ? normalizeUri(discovery.agentPath) : "";
				if (scriptAgentPath && scriptAgentPath === targetNorm) {
					return cfg;
				}
			}
			// 3. quickAskMode 兜底按名称 quick-ask 匹配（兼容路径符号链接或大小写差异）
			if (this.options.quickAskMode) {
				for (const script of resp.agentScripts ?? []) {
					const cfg = script?.config?.agentConfig;
					if (script?.name === AGY_QUICK_ASK_AGENT_NAME && cfg && typeof cfg === "object") {
						return cfg;
					}
				}
			}
		} catch (err) {
			console.warn(
				`[agy-native] GetAgentScripts 解析自定义 Agent 失败（agentPath=${agentSource.agentPath}），回退默认配置: ${messageOf(err)}`,
			);
			agyNativeLog.warn("agy_native.agent_scripts.failed", {
				agentPath: agentSource.agentPath,
				error: messageOf(err),
			});
		}
		return undefined;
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

	/**
	 * 原生 agy CLI 默认下发的 builtinAgent 规格：
	 * 指定 surface = AGENT_SURFACE_CLI 后，cli-server 会对齐原生 CLI 的提示词与工具集
	 * （注入 <cli_overrides>、关闭桌面端 <featured_plugins> 与 search_marketplace 工具），
	 * 避免在原生 agy CLI 与 len-deck（agy native）之间切换同一会话时前缀缓存失效。
	 */
	private static readonly CLI_BUILTIN_AGENT_SPEC: NonNullable<AgyCustomAgentSpec["builtinAgent"]> = {
		defaultAgent: { surface: "AGENT_SURFACE_CLI" },
	};

	/** 判断当前会话是否应挂载 CLI 内置 Agent 标识（排除 quick-ask / 自定义 agentPath 或已指定互斥 config oneof） */
	private shouldUseCliBuiltinAgent(spec?: AgyCustomAgentSpec): boolean {
		if (this.options.quickAskMode || this.options.agentPath) return false;
		const rec = spec as Record<string, unknown> | undefined;
		if (rec?.agentConfig || rec?.customAgent || rec?.codingAgent) return false;
		return true;
	}

	/**
	 * 构造发往 SendUserCascadeMessage 顶层的 customAgentSpec：
	 * 非 SDK 模式的 cli-server 仅允许顶层 customAgentSpec 指定 builtinAgent（promptSectionCustomization / mcpServers
	 * 须改走 cascadeConfig.plannerConfig），此处只透传 builtinAgent 以保持与原生 CLI 一致的提示词前缀与工具表。
	 */
	private buildSendCustomAgentSpec(spec?: AgyCustomAgentSpec): AgyCustomAgentSpec | undefined {
		if (spec?.builtinAgent) return { builtinAgent: spec.builtinAgent };
		if (this.shouldUseCliBuiltinAgent(spec)) {
			return { builtinAgent: AgyNativeDriver.CLI_BUILTIN_AGENT_SPEC };
		}
		return undefined;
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
		// 极简模式（quick-ask）会通过 excludeDefaultComponents 剔除默认环境信息、项目 AGENTS.md 与 <mcp_servers>，
		// 与 agy-quick（ACP）共用同一份补注片段，再拼接自定义指令。
		const quickParts = this.options.quickAskMode ? buildAgyQuickAskPromptParts(this.cwd) : [];
		const content = [...quickParts, appendix].filter(Boolean).join("\n\n");
		if (content) {
			const existingPrompt = readRecord(base.promptSectionCustomization);
			const existingAppend = Array.isArray(existingPrompt?.appendPromptSections)
				? (existingPrompt?.appendPromptSections as unknown[])
				: [];
			base.promptSectionCustomization = {
				...(existingPrompt ?? {}),
				appendPromptSections: [...existingAppend, { title: "LenDeck Custom Instructions", content }],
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
		const agentSource = this.resolveAgentSource();
		const baseCustomAgentSpec = this.buildCustomAgentSpec();
		const resolvedAgentConfig = await this.resolveCustomAgentConfig(agentSource, baseCustomAgentSpec);
		const customAgentSpec = resolvedAgentConfig
			? { ...(baseCustomAgentSpec ?? {}), agentConfig: resolvedAgentConfig }
			: !agentSource?.agentPath &&
				  !baseCustomAgentSpec?.builtinAgent &&
				  this.shouldUseCliBuiltinAgent(baseCustomAgentSpec)
				? { ...(baseCustomAgentSpec ?? {}), builtinAgent: AgyNativeDriver.CLI_BUILTIN_AGENT_SPEC }
				: baseCustomAgentSpec;
		const cascadeId = await this.client.startCascade([workspaceUri], {
			agentPath: agentSource?.agentPath,
			customAgentSpec,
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
		this.lastContextUsageBySession.delete(sessionId);
		this.lastTitleBySession.delete(sessionId);
		this.clearPendingInteractionsForSession(sessionId, true);
	}

	/** 绑定外部原生 TUI 状态监听（由 UniversalSession 注入，共享同一条长驻流与投影） */
	setExternalStateListener(listener: ((cascadeId: string, snapshot: AgyProjectedSnapshot) => void) | null): void {
		this.externalStateListener = listener;
	}

	/** 绑定外部旁观 / 后台唤醒副作用监听（PlanBoard、后台任务、审批/提问弹窗及多端消框） */
	setExternalSideEffectsListener(listener: AgyExternalSideEffectsListener | null): void {
		this.externalSideEffectsListener = listener;
	}

	/** 获取或惰性创建指定会话的 waitingSteps 去重键集合 */
	private getOrCreateWaitingKeys(cascadeId: string): Set<string> {
		let keys = this.waitingKeysBySession.get(cascadeId);
		if (!keys) {
			keys = new Set<string>();
			this.waitingKeysBySession.set(cascadeId, keys);
		}
		return keys;
	}

	/** 清理指定会话挂起的交互登记，先删表再按需通知宿主消框（避免消框回调误向服务端发 deny） */
	private clearPendingInteractionsForSession(
		cascadeId: string,
		notifyResolved: boolean,
		options?: { preserveWaitingKeys?: boolean },
	): void {
		if (!options?.preserveWaitingKeys) {
			this.waitingKeysBySession.delete(cascadeId);
		}
		const removed: Array<{ reqId: string; kind: "approval" | "question" }> = [];
		for (const [reqId, entry] of [...this.pendingInteractions.entries()]) {
			if (entry.cascadeId !== cascadeId) continue;
			this.pendingInteractions.delete(reqId);
			removed.push({ reqId, kind: entry.kind });
		}
		if (notifyResolved && !this.disposed) {
			for (const item of removed) {
				this.externalSideEffectsListener?.onInteractionResolved?.(cascadeId, item.reqId, item.kind);
			}
		}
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
			this.armIdleStreamTimer(existing);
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
			this.deleteProjectionIfInactive(cascadeId);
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
		return mapThinkingLevelToInt(this.thinkingLevel);
	}

	/** 思考档位变体匹配上下文（模型配置快照 + 展示 ID 解析器） */
	private thinkingVariantContext() {
		return {
			cachedModelConfigs: this.cachedModelConfigs,
			resolveDisplayModelId: (model: AgyModelOrAlias | null | undefined) => this.resolveDisplayModelId(model ?? null),
		};
	}

	/**
	 * 从模型标识、展示名或 AgyModelOrAlias 中提取内置思考档位后缀（唯一判定单源）。
	 * 例如 "agy/gemini-4-hydrogen-low" / "Gemini 4 Hydrogen (Low)" / 对应枚举 → "low"；
	 * 无内置档位后缀则返回 undefined。
	 */
	private resolveExplicitThinkingVariant(target: string | AgyModelOrAlias | null | undefined): string | undefined {
		return matchExplicitThinkingVariant(target, this.thinkingVariantContext());
	}

	/** 判断当前模型是否已显式自带思考档位后缀 */
	private hasExplicitThinkingVariant(base: AgyModelOrAlias | null): boolean {
		return Boolean(this.resolveExplicitThinkingVariant(base));
	}

	/**
	 * 构建单会话 cascadeConfig：严格尊重用户所选模型，绝不暗中替换为其他变体；仅无内置档位后缀的模型透传 thinkingLevel；
	 * 同时将追加系统提示词与会话级 MCP 映射到 plannerConfig（非 SDK 模式的 agy server 在 SendUserCascadeMessage 中
	 * 仅允许顶层 customAgentSpec 指定 builtin_agent，直接传 promptSectionCustomization / mcpServers 会被拒绝）。
	 */
	private buildCascadeConfig(
		requestedModel: AgyModelOrAlias | null,
		customAgentSpec?: AgyCustomAgentSpec,
	): Record<string, unknown> {
		const config = buildNativeCascadeConfig({
			requestedModel,
			thinkingLevel: this.thinkingLevel,
			permissionMode: this.permissionMode,
			variantContext: this.thinkingVariantContext(),
		});
		const hasPromptCustom = Boolean(customAgentSpec?.promptSectionCustomization);
		const hasMcpServers = Boolean(customAgentSpec?.mcpServers && customAgentSpec.mcpServers.length > 0);
		if (hasPromptCustom || hasMcpServers) {
			const plannerConfig: Record<string, unknown> =
				config.plannerConfig && typeof config.plannerConfig === "object"
					? { ...(config.plannerConfig as Record<string, unknown>) }
					: {};
			if (hasPromptCustom && customAgentSpec?.promptSectionCustomization) {
				plannerConfig.promptSectionCustomizationConfig = customAgentSpec.promptSectionCustomization;
			}
			if (hasMcpServers && customAgentSpec?.mcpServers) {
				const existingCustomization =
					plannerConfig.customizationConfig && typeof plannerConfig.customizationConfig === "object"
						? (plannerConfig.customizationConfig as Record<string, unknown>)
						: {};
				plannerConfig.customizationConfig = {
					...existingCustomization,
					mcpServers: customAgentSpec.mcpServers,
				};
			}
			config.plannerConfig = plannerConfig;
		}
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
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		if (this.activeTurn?.cascadeId !== cascadeId) {
			this.clearPendingInteractionsForSession(cascadeId, true);
		}
		this.markStreamBaselineReady(entry);
		try {
			entry.abortController.abort();
		} catch (error) {
			// 已中止时重复 abort 无副作用
			agyNativeLog.debug("agy_native.stream.abort_failed", {
				cascadeId,
				error: messageOf(error),
			});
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
			this.deleteProjectionIfInactive(candidate);
		}
	}

	/** 仅在会话既非当前活跃会话也无进行中回合时回收投影缓存（保护 resolveRevertStepIndex / settlePendingLocalSteers） */
	private deleteProjectionIfInactive(cascadeId: string): void {
		if (cascadeId === this.activeSessionId || this.activeTurn?.cascadeId === cascadeId) return;
		this.projections.delete(cascadeId);
	}

	/** 为长驻流刷新空闲超时定时器；非活跃会话超过 TTL 无新帧时主动退订并释放投影 */
	private armIdleStreamTimer(entry: SessionStreamEntry): void {
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		if (entry.closed || this.disposed) return;
		const timer = setTimeout(() => {
			entry.idleTimer = null;
			if (entry.closed || this.disposed || this.sessionStreams.get(entry.cascadeId) !== entry) return;
			if (entry.cascadeId === this.activeSessionId || this.activeTurn?.cascadeId === entry.cascadeId) {
				this.armIdleStreamTimer(entry);
				return;
			}
			agyNativeLog.info("agy_native.stream.idle_closed", {
				cascadeId: entry.cascadeId,
				idleMs: Date.now() - entry.lastActiveAt,
			});
			this.externalWatchedSessions.delete(entry.cascadeId);
			this.closeSessionStream(entry.cascadeId);
			this.deleteProjectionIfInactive(entry.cascadeId);
		}, IDLE_SESSION_STREAM_TTL_MS);
		timer.unref?.();
		entry.idleTimer = timer;
	}

	/** 建立指定会话的唯一长驻 StreamAgentStateUpdates 连接 */
	private openSessionStream(
		cascadeId: string,
		options: { autoStart: boolean; expectBaseline: boolean },
	): SessionStreamEntry {
		const existing = this.sessionStreams.get(cascadeId);
		if (existing && !existing.closed && !existing.abortController.signal.aborted) {
			existing.lastActiveAt = Date.now();
			this.armIdleStreamTimer(existing);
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
			idleTimer: null,
			manualStop: false,
			closed: false,
			lastActiveAt: Date.now(),
		};
		this.sessionStreams.set(cascadeId, entry);
		this.armIdleStreamTimer(entry);

		void this.client
			.streamAgentState(
				cascadeId,
				(envelope) => {
					if (entry.closed || entry.abortController.signal.aborted || this.disposed) return;
					entry.lastActiveAt = Date.now();
					this.armIdleStreamTimer(entry);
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
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		this.markStreamBaselineReady(entry);
		if (isCurrentStream) {
			this.sessionStreams.delete(cascadeId);
		}
		if (err && !entry.manualStop && !entry.abortController.signal.aborted && this.sessionStreams.size === 0) {
			this.connected = false;
		}

		// 仅当前活跃流非主动关闭时，才允许续接重连或向活跃轮次报告断流错误（防止旧流关闭延迟误杀同 cascadeId 的新回合）
		const turn = this.activeTurn;
		if (isCurrentStream && !entry.manualStop && turn && turn.cascadeId === cascadeId && !turn.finished) {
			const canReconnectTurn =
				!turn.reachedTerminal && !turn.aborted && !this.disposed && !this.aborted && isRecoverableStreamError(err);
			if (canReconnectTurn) {
				const attempt = this.streamReconnectAttempts.get(cascadeId) ?? 0;
				if (attempt < STREAM_RECONNECT_MAX_ATTEMPTS) {
					this.streamReconnectAttempts.set(cascadeId, attempt + 1);
					const delayMs = Math.min(STREAM_RECONNECT_MAX_MS, STREAM_RECONNECT_BASE_MS * Math.pow(2, attempt));
					this.clearReconnectTimer(cascadeId);
					console.warn(
						`[agy-native] 活跃轮次状态流中断，准备第 ${attempt + 1}/${STREAM_RECONNECT_MAX_ATTEMPTS} 次重连（cascadeId=${cascadeId} delayMs=${delayMs}）：${messageOf(err)}`,
					);
					const timer = setTimeout(() => {
						this.streamReconnectTimers.delete(cascadeId);
						if (this.disposed || this.aborted || turn.finished || turn.aborted || this.activeTurn !== turn) return;
						this.openSessionStream(cascadeId, { autoStart: false, expectBaseline: true });
					}, delayMs);
					timer.unref?.();
					this.streamReconnectTimers.set(cascadeId, timer);
					return;
				}
				this.streamReconnectAttempts.delete(cascadeId);
			}
			if (!turn.reachedTerminal && !turn.aborted && !this.disposed && !this.aborted) {
				turn.streamError = turn.streamError ?? (err ? messageOf(err) : "Antigravity 状态流意外中断");
			}
			turn.finish();
		}

		// 外部旁观断流时清理挂起弹窗，若投影仍停留在运行态则复位并推送一次非工作态快照，避免前端 Working 粘滞
		if (isCurrentStream && !this.disposed && this.activeTurn?.cascadeId !== cascadeId) {
			this.clearPendingInteractionsForSession(cascadeId, true);
			if (this.externalStateListener) {
				const projection = this.projections.get(cascadeId);
				if (projection && projection.isWorking()) {
					projection.status = "CASCADE_RUN_STATUS_IDLE";
					projection.fullyIdle = true;
					const snapshot = projection.buildSnapshot({
						resolveModelId: (rawId) => this.resolveDisplayModelId({ model: rawId }),
					});
					this.externalStateListener(cascadeId, snapshot);
				}
			}
		}

		// 非主动关闭且仍需外部旁观时，按指数退避自动重连（重连后首帧静默快进基线）；
		// 快速退避耗尽后仍保留外部旁观标记，切入低频保活探测（30s），避免 agy 1.6+ 无 transcript.jsonl 时永久失联。
		if (!isCurrentStream || entry.manualStop || this.disposed || !this.externalWatchedSessions.has(cascadeId)) return;
		const attempt = this.streamReconnectAttempts.get(cascadeId) ?? 0;
		const errMsg = err ? messageOf(err) : "stream ended";
		let delayMs: number;
		if (attempt >= STREAM_RECONNECT_MAX_ATTEMPTS) {
			delayMs = STREAM_RECONNECT_DORMANT_MS;
			if (attempt === STREAM_RECONNECT_MAX_ATTEMPTS) {
				// 仅首次触达上限时触发一次 transcript 降级回调并记 warn，之后保持低频保活探测直至 cli-server 恢复
				this.streamReconnectAttempts.set(cascadeId, STREAM_RECONNECT_MAX_ATTEMPTS + 1);
				agyNativeLog.warn("external_stream_dormant_probe", {
					sid: cascadeId,
					attempt,
					probeIntervalMs: STREAM_RECONNECT_DORMANT_MS,
					error: errMsg,
				});
				this.externalSideEffectsListener?.onStreamFallback?.(cascadeId);
			}
		} else {
			this.streamReconnectAttempts.set(cascadeId, attempt + 1);
			delayMs = Math.min(STREAM_RECONNECT_MAX_MS, STREAM_RECONNECT_BASE_MS * Math.pow(2, attempt));
			const isColdStartNotRunning = attempt < 2 && /shared agy server is not running/i.test(errMsg);
			const logFields = {
				sid: cascadeId,
				attempt: attempt + 1,
				maxAttempts: STREAM_RECONNECT_MAX_ATTEMPTS,
				delayMs,
				error: errMsg,
			};
			// 冷启动瞬间 shared agy server 尚未就绪时的前两次退避属预期状态，降级为 info 避免刷屏 WARN
			if (isColdStartNotRunning) {
				agyNativeLog.info("external_stream_reconnect", logFields);
			} else {
				agyNativeLog.warn("external_stream_reconnect", logFields);
			}
		}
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
			if (!projection || (projection.getMaxStepIndex() < 0 && !projection.isWorking())) return;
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
					} else if ((isRunningFrame || turn.sawRunning) && turn.baselineStepWaterline >= 0) {
						suppressUpToStepIndex = turn.baselineStepWaterline;
					} else if ((isRunningFrame || turn.sawRunning) && lastUserStep >= 0) {
						// waterline < 0 且服务端未回传 clientMessageId 的本轮帧：抑制最后一个 USER_INPUT 及之前的旧历史，仅放行本轮回复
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

		// 无活跃轮次（外部原生 TUI 旁观 / uconv-* 后台唤醒）：
		// - 首帧基线快进抑制历史步骤与历史 PlanBoard，但同步当前存活的后台任务与当前待交互弹窗；
		// - 后续增量帧统一走共享副作用分发器同步 PlanBoard / agyBgTasks / 弹窗与消框，再经 externalStateListener 同步消息快照。
		if (!turn) {
			let externalDeltas: AgyProjectionDelta[];
			if (pureBaselineFastForward) {
				projection.applyEnvelope(envelope, { suppressInitialDeltas: true });
				externalDeltas = envelope.update?.backgroundTasksUpdate
					? [{ type: "background_tasks", tasks: projection.getActiveBackgroundTasks() }]
					: [];
			} else {
				externalDeltas = projection.applyEnvelope(envelope);
			}
			const sideEffects = this.externalSideEffectsListener;
			if (sideEffects) {
				dispatchAgySideEffects({
					cascadeId,
					update: envelope.update,
					projection,
					deltas: externalDeltas,
					waitingState: {
						waitingKeys: this.getOrCreateWaitingKeys(cascadeId),
						pendingInteractions: this.pendingInteractions,
						nextRequestId: (kind) => `agy-native-${kind}-${++this.interactionSeq}`,
					},
					options: {
						suppressPlanSteps: pureBaselineFastForward,
						suppressTurnStatus: true,
					},
					target: {
						onBackgroundTasks: (tasks) => sideEffects.onBackgroundTasks?.(cascadeId, tasks),
						onPlanSteps: (rawSteps) => sideEffects.onPlanSteps?.(cascadeId, rawSteps),
						onApprovalRequest: (requestId, toolName, params) => {
							if (!sideEffects.onApprovalRequest) return false;
							return sideEffects.onApprovalRequest(cascadeId, requestId, toolName, params) !== false;
						},
						onQuestionRequest: (requestId, questions) => {
							if (!sideEffects.onQuestionRequest) return false;
							return sideEffects.onQuestionRequest(cascadeId, requestId, questions) !== false;
						},
						onInteractionResolved: (requestId, kind) => {
							sideEffects.onInteractionResolved?.(cascadeId, requestId, kind);
						},
					},
				});
			}
			if (this.externalStateListener) {
				const isIdle = !projection.isWorking() && (this.isTerminalRunStatus(projection.status) || projection.fullyIdle);
				this.scheduleExternalSnapshot(entry, isIdle);
			}
			return;
		}

		// 发消息前尚未 dispatched 或主动流纯基线快进：静默同步投影，不派发历史消息也不污染 waitingKeys；
		// 若帧内携带当前活跃 backgroundTasksUpdate，则同步给 turn.sink 防丢失基线后台任务
		if (!turn.dispatched || pureBaselineFastForward) {
			projection.applyEnvelope(envelope, { suppressInitialDeltas: true });
			if (envelope.update?.backgroundTasksUpdate) {
				turn.sink.onBackgroundTasksUpdate?.(projection.getActiveBackgroundTasks());
			}
			return;
		}

		// 活跃轮次已发消息：先更新投影再派发消息流与统一副作用
		const deltas = projection.applyEnvelope(envelope, {
			suppressInitialDeltas,
			...(!suppressInitialDeltas && suppressUpToStepIndex !== undefined ? { suppressUpToStepIndex } : {}),
		});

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
			} else if (delta.type === "local_steer_ack") {
				// 服务端已按真实 stepIndex 落盘本端插话：此刻再切分输出段并落气泡
				turn.sawActivity = true;
				if (delta.clientMessageId) {
					turn.dispatchedSteerIds.delete(delta.clientMessageId);
				}
				turn.sink.onUserMessageChunk?.(delta.text);
				continue;
			}
			this.dispatchDelta(cascadeId, delta, turn.sink);
		}

		dispatchAgySideEffects({
			cascadeId,
			update: envelope.update,
			projection,
			deltas,
			waitingState: {
				waitingKeys: this.getOrCreateWaitingKeys(cascadeId),
				pendingInteractions: this.pendingInteractions,
				nextRequestId: (kind) => `agy-native-${kind}-${++this.interactionSeq}`,
				turnSeq: turn.seq,
			},
			options: {
				// 主动流的 update_steps 已通过 tool_start -> turn.sink.onToolStart 同步并置位 turn.planTouched
				suppressPlanSteps: true,
				suppressWaitingSteps: suppressInitialDeltas,
			},
			target: {
				onBackgroundTasks: (tasks) => turn.sink.onBackgroundTasksUpdate?.(tasks),
				onTurnStatus: (level, text) => turn.sink.onTurnStatus?.(level, text),
				onApprovalRequest: (requestId, toolName, params) => {
					// Proxy 安全判定：只认显式 supportsApproval === true，严禁用 typeof 判断
					if (turn.sink.supportsApproval !== true || typeof turn.sink.onApprovalRequest !== "function") {
						return false;
					}
					turn.sink.onApprovalRequest(requestId, toolName, params);
					return true;
				},
				onQuestionRequest: (requestId, questions) => {
					if (turn.sink.supportsQuestion !== true || typeof turn.sink.onQuestionRequest !== "function") {
						return false;
					}
					turn.sink.onQuestionRequest(requestId, questions);
					return true;
				},
				onInteractionResolved: (requestId, kind) => {
					this.externalSideEffectsListener?.onInteractionResolved?.(cascadeId, requestId, kind);
				},
			},
		});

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

		// 流式逐 step 真实 token 用量（generatorMetadatasUpdate / 步骤 metadata）
		const liveUsage = projection.getTurnLiveUsage(afterStepIndex);
		let liveUsagePayload: {
			lastRequestUsage: AgyTurnLiveUsage["latest"];
			turnUsage: AgyTurnLiveUsage["turnUsage"];
			stepUsages: AgyTurnLiveUsage["stepUsages"];
		} | null = null;
		if (liveUsage) {
			const nextUsageKey = JSON.stringify(liveUsage);
			if (turn.lastUsageKey !== nextUsageKey) {
				turn.lastUsageKey = nextUsageKey;
				liveUsagePayload = {
					lastRequestUsage: liveUsage.latest,
					turnUsage: liveUsage.turnUsage,
					stepUsages: liveUsage.stepUsages,
				};
				// 若服务端未下发 contextWindowUsage，则用最新单步输入 token 更新当前上下文占用（严禁误用多步累加 turnUsage）
				if (!contextPayload && !(usage && typeof usage.tokens === "number" && usage.tokens > 0)) {
					const latestStepTokens =
						liveUsage.latest.inputTokens + liveUsage.latest.cacheReadTokens + liveUsage.latest.cacheWriteTokens;
					if (latestStepTokens > 0) {
						const prevUsage = this.lastContextUsageBySession.get(cascadeId);
						const nextKey = `${latestStepTokens}|${prevUsage?.contextWindow ?? ""}`;
						if (prevUsage?.key !== nextKey) {
							this.lastContextUsageBySession.set(cascadeId, {
								key: nextKey,
								tokens: latestStepTokens,
								...(typeof prevUsage?.contextWindow === "number" ? { contextWindow: prevUsage.contextWindow } : {}),
							});
							contextPayload = {
								contextTokens: latestStepTokens,
								...(typeof prevUsage?.contextWindow === "number" ? { contextWindow: prevUsage.contextWindow } : {}),
							};
						}
					}
				}
			}
		}

		// 流式真实费用（costSummary）
		const turnCostUsd = projection.getTurnCostUsd();
		let costPayload: { costUSD: number } | null = null;
		if (typeof turnCostUsd === "number") {
			const nextCostKey = String(turnCostUsd);
			if (turn.lastCostKey !== nextCostKey) {
				turn.lastCostKey = nextCostKey;
				costPayload = { costUSD: turnCostUsd };
			}
		}

		if (contextPayload || timingPayload || liveUsagePayload || costPayload) {
			turn.sink.onContextUsageUpdate?.({
				...(contextPayload ?? {}),
				...(timingPayload ?? {}),
				...(liveUsagePayload ?? {}),
				...(costPayload ?? {}),
			});
		}

		if (projection.isRunning()) {
			turn.sawRunning = true;
			if (turn.bgWakeupGraceTimer) {
				clearTimeout(turn.bgWakeupGraceTimer);
				turn.bgWakeupGraceTimer = null;
			}
		}

		// 与 agy-acp 对齐：当存在非 daemon 后台任务且未 fullyIdle 时，正常 IDLE 仅表示等待后台唤醒，
		// 保持活跃回合与前端停止按钮，直到后台任务结束并完成收尾回复（或异常/取消/手动中止）再结束回合。
		const isErrorOrCancelStatus = /CANCEL|FAIL|ERROR/.test(projection.status.toUpperCase());
		const hasActiveForegroundBgTasks = projection.hasActiveForegroundBackgroundTasks();
		if (hasActiveForegroundBgTasks) {
			turn.sawForegroundBgTask = true;
			if (turn.bgWakeupGraceTimer) {
				clearTimeout(turn.bgWakeupGraceTimer);
				turn.bgWakeupGraceTimer = null;
			}
		}

		if (
			(turn.sawRunning || turn.sawActivity || Boolean(turn.stepError)) &&
			!projection.isRunning() &&
			!hasActiveForegroundBgTasks &&
			(this.isTerminalRunStatus(projection.status) || projection.fullyIdle === true)
		) {
			// 刚跑完非 daemon 后台任务的几十毫秒间隙里，服务端先清空 backgroundTasksUpdate 再唤醒模型做收尾回复；
			// 此时 fullyIdle 仍为 false，短暂宽限等待唤醒进入 RUNNING，避免提前结束回合导致后续回复掉进外部旁观。
			if (turn.sawForegroundBgTask && !isErrorOrCancelStatus && projection.fullyIdle !== true) {
				if (!turn.bgWakeupGraceTimer) {
					turn.bgWakeupGraceTimer = setTimeout(() => {
						turn.bgWakeupGraceTimer = null;
						if (this.activeTurn?.seq !== turn.seq || turn.finished || this.disposed) return;
						if (projection.isRunning()) return;
						if (projection.getActiveBackgroundTasks().some((t) => t.isDaemon !== true)) return;
						turn.reachedTerminal = true;
						turn.finish();
					}, 2000);
					turn.bgWakeupGraceTimer.unref?.();
				}
				return;
			}
			if (turn.bgWakeupGraceTimer) {
				clearTimeout(turn.bgWakeupGraceTimer);
				turn.bgWakeupGraceTimer = null;
			}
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
		// 新回合启动前清零上一轮残留的 fullyIdle=true，避免 proto3 省略 fullyIdle:false 时误判已终态
		projection.fullyIdle = false;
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
			sawForegroundBgTask: false,
			bgWakeupGraceTimer: null,
			dispatchedSteerIds: new Set<string>(),
			reachedTerminal: false,
			aborted: false,
			stepError: null,
			streamError: null,
			finished: false,
			finish: () => {
				if (turnState.bgWakeupGraceTimer) {
					clearTimeout(turnState.bgWakeupGraceTimer);
					turnState.bgWakeupGraceTimer = null;
				}
				if (turnState.finished) return;
				// 回合收尾前处理已发出但尚未收到 USER_INPUT 回执的插话：
				// 正常结束时 flush 落气泡，避免上层将已发出条目误转 followUp 自动重发；
				// 停止/异常结束时由上层 orphanCommittedSteers 兜底，仅移入屏蔽集防后续重连误报。
				this.settlePendingLocalSteers(cascadeId, turnState);
				turnState.finished = true;
				resolveDone();
			},
		};
		this.activeTurn = turnState;
		this.connected = true;
		this.options.onDriverOwnershipChange?.(cascadeId, true);

		// 切入主动发送前清理外部旁观遗留的挂起交互并消框，保留既有 waitingKeys 防旧 waitingStep 重派给新 turn
		this.clearPendingInteractionsForSession(cascadeId, true, { preserveWaitingKeys: true });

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
						turnState.baselineStepWaterline = projection.getMaxStepIndex();
						turnState.dispatched = true;
						const sendCustomAgentSpec = this.buildSendCustomAgentSpec(customAgentSpec);
						await this.client.sendCascadeUserMessage({
							cascadeId,
							clientMessageId,
							items: [{ text: effectiveText }],
							...(media.length > 0 ? { media } : {}),
							...(sendCustomAgentSpec ? { customAgentSpec: sendCustomAgentSpec } : {}),
							cascadeConfig: this.buildCascadeConfig(requestedModel, customAgentSpec),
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
			const finalAfterStepIndex = turnState.userStepIndex ?? turnState.baselineStepWaterline;
			const finalLiveUsage = projection.getTurnLiveUsage(finalAfterStepIndex);
			const finalCostUsd = projection.getTurnCostUsd();
			// 回合收尾显式上报单步上下文占用（优先服务端 contextWindowUsage，否则取最新一步输入 token），
			// 避免上层在 contextTokens 缺失时退回用多步累加的 turnUsage 覆盖底栏上下文大小。
			const latestStepContextTokens = finalLiveUsage
				? finalLiveUsage.latest.inputTokens +
					finalLiveUsage.latest.cacheReadTokens +
					finalLiveUsage.latest.cacheWriteTokens
				: 0;
			const finalContextTokens =
				typeof projection.contextUsage?.tokens === "number" && projection.contextUsage.tokens > 0
					? projection.contextUsage.tokens
					: latestStepContextTokens > 0
						? latestStepContextTokens
						: undefined;
			const finalUsage =
				finalLiveUsage || finalCostUsd !== undefined
					? {
							...(finalLiveUsage?.turnUsage ?? {
								inputTokens: 0,
								outputTokens: 0,
								cacheReadTokens: 0,
								cacheWriteTokens: 0,
							}),
							...(finalCostUsd !== undefined ? { costUSD: finalCostUsd } : {}),
						}
					: undefined;
			sink.onTurnComplete({
				model: this.resolveDisplayModelId(turnRequestedModel),
				sessionId: cascadeId,
				...(finalUsage ? { usage: finalUsage } : {}),
				...(finalContextTokens !== undefined ? { contextTokens: finalContextTokens } : {}),
				...(finalCostUsd !== undefined ? { costUSD: finalCostUsd } : {}),
				...(turnState.stepError ? { stopReason: "error" } : {}),
			});
		} finally {
			const isCurrentTurn = this.activeTurn?.seq === turnSeq;
			const isReplacedByNewerTurn = this.activeTurn !== null && !isCurrentTurn;
			if (isCurrentTurn) {
				this.activeTurn = null;
				this.waitingKeysBySession.delete(cascadeId);
			}
			const removedPending: Array<{ reqId: string; kind: "approval" | "question" }> = [];
			for (const [reqId, entry] of [...this.pendingInteractions.entries()]) {
				if (entry.cascadeId === cascadeId && (entry.turnSeq === turnSeq || entry.turnSeq === undefined)) {
					this.pendingInteractions.delete(reqId);
					removedPending.push({ reqId, kind: entry.kind });
				}
			}
			if (!this.disposed) {
				for (const item of removedPending) {
					this.externalSideEffectsListener?.onInteractionResolved?.(cascadeId, item.reqId, item.kind);
				}
			}
			if (!isReplacedByNewerTurn) {
				this.options.onDriverOwnershipChange?.(cascadeId, false);
			}
		}
	}

	/**
	 * 无状态单次查询共享 cli-server 的 GetAllCascadeTrajectories.trajectorySummaries[sessionId].summary。
	 * 不检查 this.disposed（共享 client 独立于 driver 生命周期），由会话层统一控制首轮触发、重试与落盘。
	 */
	async fetchSessionTitle(sessionId: string): Promise<string | null> {
		const cascadeId = sessionId.trim();
		if (!cascadeId || this.isMagpieRoute() || typeof this.client.unary !== "function") return null;
		try {
			const resp = await this.client.unary<{ trajectorySummaries?: Record<string, { summary?: string }> }>(
				"GetAllCascadeTrajectories",
				{},
				{ autoStart: false },
			);
			const rawSummary = resp?.trajectorySummaries?.[cascadeId]?.summary;
			const title = typeof rawSummary === "string" ? rawSummary.trim() : "";
			return title || null;
		} catch (err) {
			agyNativeLog.warn("title_fetch_failed", { sid: cascadeId, err: messageOf(err) });
			return null;
		}
	}

	/**
	 * 通过共享 client 的 JetboxSubscribeToSummaries 按需一次性订阅新开会话的自动标题推送。
	 * 不检查 this.disposed（共享 client 独立于 driver 生命周期），且严格只接收调用方登记的 cascadeId。
	 */
	watchSessionTitle(sessionId: string, onTitle: (title: string) => void): () => void {
		const cascadeId = sessionId.trim();
		if (!cascadeId || this.isMagpieRoute() || typeof this.client.watchSessionTitle !== "function") {
			return () => {};
		}
		return this.client.watchSessionTitle(cascadeId, onTitle);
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

	/** 将投影消息类差分事件转发到 AgentEventSink（后台任务/状态提示/待交互已统一收拢至 dispatchAgySideEffects） */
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
			case "compaction":
			case "subtrajectory_status":
			case "external_user_message":
			case "local_steer_ack":
			case "status":
				// 副作用由 dispatchAgySideEffects 统一派发；用户消息/插话回执与状态事件在 handleStreamEnvelope 内处理
				return;
			default:
				return;
		}
	}

	/** 读取当前模型能力元信息（必要时静默拉取一次在线模型配置；未知时保持保守默认） */
	private async resolveActiveModelCapabilities(): Promise<AgyAttachmentModelCaps> {
		const findCaps = (): { rawId: string; cap?: AgyModelCapabilityInfo } => {
			let rawId = resolveModelOrAliasId(this.selectedModelOrAlias ?? undefined);
			if (!rawId) {
				const raw = (this.currentModelId ?? "").trim();
				const bare = stripAgyEnginePrefix(raw);
				const mapped =
					bare && bare !== DEFAULT_MODEL_ID ? lookupAgyModelAlias(this.modelAliasMap, raw, bare) : undefined;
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
			} catch (error) {
				// 静默降级：能力未知时仅保守允许常见图片内联
				agyNativeLog.warn("agy_native.model_config.fallback_failed", {
					sessionId: this.activeSessionId,
					error: messageOf(error),
				});
			}
		}
		if (!cap) return { known: false };
		return {
			known: true,
			...(typeof cap.supportsImages === "boolean" ? { supportsImages: cap.supportsImages } : {}),
			...(cap.supportedMimeTypes ? { supportedMimeTypes: cap.supportedMimeTypes } : {}),
		};
	}

	/** 组装本轮文本与原生 media（图片走 inlineData，其余附件统一走文本路径引用；已内联图片不重复拼接文本引用） */
	private async preparePromptAndMedia(
		prompt: string,
		attachments?: PromptAttachment[],
	): Promise<{ text: string; media: AgyMediaPayload[] }> {
		return assemblePromptAndMedia({
			cwd: this.cwd,
			prompt,
			attachments,
			resolveCaps: () => this.resolveActiveModelCapabilities(),
		});
	}

	private ensureProjection(cascadeId: string): AgyCascadeProjection {
		let projection = this.projections.get(cascadeId);
		if (!projection) {
			projection = new AgyCascadeProjection(cascadeId);
			this.projections.set(cascadeId, projection);
		}
		return projection;
	}

	/** 回合收尾时清算已发出但未收到 USER_INPUT 回执的本端插话 */
	private settlePendingLocalSteers(cascadeId: string, turn: ActiveTurnState): void {
		if (turn.dispatchedSteerIds.size === 0) return;
		const projection = this.projections.get(cascadeId);
		const shouldFlush = !turn.aborted && !turn.stepError && !turn.streamError;
		for (const clientMessageId of turn.dispatchedSteerIds) {
			const syntheticText = projection?.consumePendingLocalSteer(clientMessageId);
			if (shouldFlush && syntheticText) {
				turn.sink.onUserMessageChunk?.(syntheticText);
			}
		}
		turn.dispatchedSteerIds.clear();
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
		const projection = this.ensureProjection(target);
		try {
			const requestedModel = await this.resolveRequestedModelForTurn();
			const { text: effectiveText, media } = await this.preparePromptAndMedia(text, attachments);
			const customAgentSpec = this.buildCustomAgentSpec();
			if (this.activeTurn?.seq !== turn.seq || turn.aborted || turn.finished) {
				return { ok: false, reason: "当前会话轮次已结束" };
			}
			const hasAttachments = (attachments?.length ?? 0) > 0;
			const hasImage = Boolean(
				attachments?.some((att) => Boolean(att.imageData || att.mimeType?.startsWith("image/"))),
			);
			const syntheticText = text.trim() ? text : hasImage ? "[图片]" : hasAttachments ? "[附件]" : effectiveText;
			// 先登记待回执插话再发 RPC，确保服务端 USER_INPUT 帧即便早于 RPC 响应到达也能精准落位
			projection.registerPendingLocalSteer(clientMessageId, syntheticText);
			const sendCustomAgentSpec = this.buildSendCustomAgentSpec(customAgentSpec);
			await this.client.sendCascadeUserMessage({
				cascadeId: target,
				clientMessageId,
				items: [{ text: effectiveText }],
				...(media.length > 0 ? { media } : {}),
				...(sendCustomAgentSpec ? { customAgentSpec: sendCustomAgentSpec } : {}),
				cascadeConfig: this.buildCascadeConfig(requestedModel, customAgentSpec),
			});
			this.connected = true;
			// 若服务端回执帧早于 RPC 响应到达，该 ID 已被 consumePendingLocalSteer 移出 pending 集合；
			// 仅对尚未回执且轮次仍存活的条目登记到 dispatchedSteerIds，供正常收尾时兜底 flush
			if (projection.hasPendingLocalSteer(clientMessageId)) {
				if (this.activeTurn?.seq === turn.seq && !turn.aborted && !turn.finished) {
					turn.dispatchedSteerIds.add(clientMessageId);
				} else {
					projection.unregisterPendingLocalSteer(clientMessageId);
				}
			}
			return { ok: true };
		} catch (err) {
			projection.unregisterPendingLocalSteer(clientMessageId);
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
			this.lastContextUsageBySession.delete(sessionId);
			this.clearPendingInteractionsForSession(sessionId, true);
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
			} catch (error) {
				// 读盘失败时保持 fail-closed
				agyNativeLog.warn("agy_native.revert.transcript_rebuild_failed", {
					sessionId,
					error: messageOf(error),
				});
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

	private async resolveInteractionTrajectoryId(entry: AgyPendingInteractionMeta): Promise<string> {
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
		} catch (error) {
			// 回退使用 cascadeId
			agyNativeLog.warn("agy_native.interaction.trajectory_id_failed", {
				cascadeId: entry.cascadeId,
				error: messageOf(error),
			});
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
			const payload = buildAgyApprovalInteractionPayload(entry, trajectoryId, decision, editedParams);
			await this.client.handleUserInteraction(entry.cascadeId, payload);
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
			const payload = buildAgyQuestionInteractionPayload(entry, trajectoryId, answers, cancelled);
			await this.client.handleUserInteraction(entry.cascadeId, payload);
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
		const raw = (this.currentModelId ?? "").trim();
		const bare = stripAgyEnginePrefix(raw);
		const mapped = bare && bare !== DEFAULT_MODEL_ID ? lookupAgyModelAlias(this.modelAliasMap, raw, bare) : undefined;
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
			const mapped = lookupAgyModelAlias(this.modelAliasMap, askedRaw, asked);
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
		const thinkingLevel = mapThinkingLevelToInt(level);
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
		// 仅当规范别名键在本次在线配置中唯一对应 1 个模型时才写入解析表，防止多版本并存时产生歧义覆盖
		const canonicalAliasCandidates = new Map<string, AgyModelOrAlias | null>();
		for (const cfg of configs) {
			const modelOrAlias = cfg?.modelOrAlias;
			const rawId = resolveModelOrAliasId(modelOrAlias);
			if (!modelOrAlias || !rawId) continue;
			const entry: AgyModelOrAlias = { ...modelOrAlias };
			const label = typeof cfg.label === "string" ? cfg.label.trim() : "";
			const slug = label ? slugifyAgyModelLabel(label) : "";
			const dotSlug = label ? dotSlugifyAgyModelLabel(label) : "";
			const canonicalKey = slug ? canonicalAgyModelAliasKey(slug) : null;
			if (canonicalKey && canonicalKey !== slug) {
				const prev = canonicalAliasCandidates.get(canonicalKey);
				if (prev === undefined) {
					canonicalAliasCandidates.set(canonicalKey, entry);
				} else if (prev !== null && resolveModelOrAliasId(prev) !== rawId) {
					canonicalAliasCandidates.set(canonicalKey, null);
				}
			}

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
		for (const [aliasKey, entry] of canonicalAliasCandidates) {
			if (!entry) continue;
			for (const key of [aliasKey, namespacedAgyModelId(this.id, aliasKey), `${this.id}/${aliasKey}`]) {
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
			// 切入 Magpie 双路委托时解绑当前会话可能残留的原生 cli-server 外部长驻流，防止跨路状态回写
			if (this.activeSessionId) {
				this.detachExternalSession(this.activeSessionId);
			}
			await this.ensureMagpieDelegate().setModel(raw);
			return;
		}

		if (!bare || bare === DEFAULT_MODEL_ID) {
			this.selectedModelOrAlias = this.defaultModelOrAlias ? { ...this.defaultModelOrAlias } : null;
			return;
		}

		let mapped = lookupAgyModelAlias(this.modelAliasMap, raw, bare);
		if (!mapped && this.modelAliasMap.size === 0) {
			// 解析表尚未预热：尝试拉取一次在线模型配置再回查
			await this.listModels(false).catch(() => {});
			mapped = lookupAgyModelAlias(this.modelAliasMap, raw, bare);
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
		if (this.modelAliasMap.size > 0) {
			agyNativeLog.warn("model_alias_fallback", {
				stage: "set_model",
				requested: raw,
				bare,
				fallback: resolveModelOrAliasId(this.defaultModelOrAlias ?? undefined) || undefined,
			});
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
			const mapped = lookupAgyModelAlias(this.modelAliasMap, raw, bare);
			if (mapped) {
				this.selectedModelOrAlias = { ...mapped };
				return { ...mapped };
			}
			if (this.modelAliasMap.size > 0) {
				agyNativeLog.warn("model_alias_fallback", {
					stage: "resolve_turn",
					requested: raw,
					bare,
					fallback: resolveModelOrAliasId(this.defaultModelOrAlias ?? undefined) || undefined,
				});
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
		agyNativeLog.info("driver_dispose", {
			sid: this.activeSessionId || undefined,
			hadActiveTurn: Boolean(this.activeTurn),
			streamCount: this.sessionStreams.size,
		});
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
		this.externalSideEffectsListener = null;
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
