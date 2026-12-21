import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, sep } from "node:path";
import { getEngineIdleTimeoutMs } from "../../domains/engine-idle-timeout.js";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import { isInsideRoots, realPathOrNearest } from "../../path-boundary.js";
import { runProcess } from "../../run-process.js";
import { createLogger } from "../../logger.js";
import { discoverDiskSkills } from "../../skill-discovery.js";
import { THINKING_LEVELS } from "../../subagent-templates.js";
import type { AgentCapabilities, AgentEventSink, DriverModelInfo } from "../driver-base.js";
import {
	AcpAgentDriver,
	AcpRpcError,
	type AcpConnection,
	type AcpInitializeOptions,
	type AcpInitializeResult,
	type AcpLaunchSpec,
	type AcpRequestContext,
	type AcpServerRequest,
	type AcpUpdateContext,
} from "../acp/index.js";

const qoderLog = createLogger("driver-qoder-acp");

const AUTOPICK_MODE = "autoPick";
const QODER_DEFAULT_PERMISSION_MODES = ["default", "bypassPermissions"] as const;
const QODER_THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh"] as const;
const QODER_DEFAULT_THINKING_LEVEL = "medium";
const MAX_CLIENT_FS_BYTES = 10 * 1024 * 1024;
/** listModels 失败负缓存 TTL：期间非强制刷新直接返回已缓存列表。 */
const MODEL_REFRESH_FAIL_TTL_MS = 30_000;

/** UI 虚拟模式 autoPick 下发给引擎时映射为 default，权限请求由基类安全策略自动选择 allow_once。 */
function engineModeFor(uiMode: string): string {
	return uiMode === AUTOPICK_MODE ? "default" : uiMode;
}

/** 不折叠 `..` 地拼接相对路径，与 `path-boundary.ts` 保持同一 OS 解析顺序。 */
function joinWithoutCollapse(root: string, rawPath: string): string {
	const normalized = sep === "\\" ? rawPath.replace(/\//g, "\\") : rawPath;
	if (isAbsolute(normalized)) return normalized;
	const trimmedRoot = root.length > 1 && root.endsWith(sep) ? root.slice(0, -1) : root;
	return trimmedRoot.endsWith(sep) ? `${trimmedRoot}${normalized}` : `${trimmedRoot}${sep}${normalized}`;
}

export interface QoderAcpDriverOptions {
	executablePath?: string;
	extraArgs?: ReadonlyArray<string>;
	agentDir?: string;
	dataDir?: string;
}

/** 解析 `qodercli --list-models` 的纯文本输出：支持 `Name (id)` 与裸 id 两种行格式，跳过空行、表头、分隔线与错误提示。 */
export function parseQoderCliModelsOutput(stdout: string): DriverModelInfo[] {
	const models: DriverModelInfo[] = [];
	const seen = new Set<string>();
	// 先去除 ANSI 转义序列，避免终端着色污染模型 ID
	const cleaned = stdout.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "");
	for (const rawLine of cleaned.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		// 跳过表头行、分隔线与明显错误提示行
		if (/^(model|model id|available models:)$/i.test(line)) continue;
		if (/^[─═\-_]+$/.test(line)) continue;
		if (/not logged in/i.test(line) || /^error\s*:/i.test(line)) continue;
		let name = line;
		let id = line;
		// 括号内无空白字符时才按 `Name (id)` 拆分，避免误拆带括号的模型名称
		const matched = /^(.+?)\s+\(([^()\s]+)\)$/.exec(line);
		if (matched) {
			name = matched[1].trim();
			id = matched[2].trim();
		}
		if (!id || seen.has(id)) continue;
		seen.add(id);
		models.push({ id, name: name || id, provider: "qoder-acp" });
	}
	return models;
}

/** 探测 Qoder CLI 是否安装（复用统一的 CLI 版本探测，支持 refresh 刷新全局包缓存）。 */
export async function probeQoderAcp(
	executablePath?: string,
	refresh?: boolean,
): Promise<{ available: boolean; version?: string; error?: string }> {
	return probeEngineCliVersion("qoder-acp", executablePath, refresh);
}

/**
 * Qoder (ACP) 驱动：通过 `qodercli --acp`（或回退的 `qoder --acp`）stdio JSON-RPC 2.0 通信。
 *
 * 复用 ACP 基类协议骨架（initialize / session/new / session/load / session/prompt /
 * session/update / session/cancel / session/request_permission / elicitation/create），
 * 并补充 Qoder 专有行为：
 * - 客户端文件 RPC（fs/read_text_file、fs/write_text_file）严格限制在会话 cwd 内；
 * - 虚拟 autoPick 权限模式自动选择首个 allow* 选项，真实模式动态合并引擎声明；
 * - 模型与 reasoning_effort 经 session/set_config_option / session/set_model 下发；
 * - 退出前 best-effort 发送 session/close。
 */
export class QoderAcpDriver extends AcpAgentDriver {
	readonly id = "qoder-acp";
	readonly name = "Qoder (ACP)";
	readonly capabilities: AgentCapabilities = {
		// 实测 Qoder 声明 sessionCapabilities.fork 且完整支持 session/fork
		supportsTreeFork: true,
		// Qoder /rewind 硬编码 scope=both 会还原工作区文件，与 LenDeck 只回退历史语义冲突，故不接入
		supportsHistoryEdit: false,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		nativeAskUser: true,
		supportsSubagents: true,
		mcpTransport: "http",
		systemPromptChannel: "turn-prefix",
		// 流式中发新消息走宿主排队队列，不中途打断当前生成
		steerAsQueue: true,
	};

	private readonly executablePath?: string;
	private readonly extraArgs: ReadonlyArray<string>;
	private model = "default";
	private modelExplicit = false;
	private thinkingLevel = QODER_DEFAULT_THINKING_LEVEL;
	private thinkingLevelExplicit = false;
	/** 实例级权限模式，避免并发会话互相串号。 */
	private permissionMode: string = AUTOPICK_MODE;
	/** 引擎声明的真实模式；null 表示尚未收到声明，使用默认兜底列表。 */
	private declaredModes: string[] | null = null;
	/** CLI 预探测得到的全量模型列表。 */
	private cliModels: DriverModelInfo[] = [];
	/** 会话返回的模型列表（不覆盖 CLI 全量，合并去重展示）。 */
	private sessionModels: DriverModelInfo[] = [];
	private listModelsInFlight: Promise<DriverModelInfo[]> | null = null;
	private listModelsInFlightForce = false;
	/** 最近一次模型列表刷新失败的时间（0 表示无失败），用于负缓存。 */
	private lastRefreshFailedAt = 0;
	/** 正在执行 onSessionInitialized/configureSession 期间抑制思考档位广播，结束后统一通知。 */
	private configuringSession = false;
	/** 配置/回放期间思考档位发生变化，待配置结束后统一广播。 */
	private thinkingNotifyPending = false;
	/** 按归一化模型 ID 缓存的动态思考档位（UI 档位列表）。 */
	private thinkingLevelsByModel = new Map<string, string[]>();
	/** 按归一化模型 ID 缓存 UI 档位 -> 引擎原值映射（如 "off" -> "none"）。 */
	private thinkingEngineValueByModel = new Map<string, Map<string, string>>();

	constructor(cwd: string, options: QoderAcpDriverOptions = {}) {
		super(cwd, options);
		this.executablePath = options.executablePath;
		this.extraArgs = options.extraArgs ?? [];
	}

	protected override get acpLabel(): string {
		return "Qoder ACP";
	}

	protected override get autoAuthenticateOnSessionError(): boolean {
		return true;
	}

	protected override get keepAlivePersistent(): boolean {
		return true;
	}

	protected override get keepAliveIdleMs(): number {
		return getEngineIdleTimeoutMs();
	}

	protected override get preferSessionResume(): boolean {
		return true;
	}

	protected override getCurrentModel(): string {
		return this.model;
	}

	protected override resolveLaunch(cwd: string): AcpLaunchSpec {
		const launch = resolveEngineCliLaunch("qoder-acp", {
			executablePath: this.executablePath,
			cwd,
		});
		return {
			file: launch.file,
			args: [...launch.args, "--acp", ...this.extraArgs],
		};
	}

	protected override getInitializeOptions(): AcpInitializeOptions {
		return {
			clientCapabilities: {
				fs: { readTextFile: true, writeTextFile: true },
				elicitation: { form: {} },
				_meta: { elicitation: { form: {} }, "terminal-auth": true },
			},
		};
	}

	/** 把 ACP 模型列表归一化为宿主模型信息，缺失名称时退回 id，不伪造其他字段。 */
	private applyAvailableModels(raw: unknown): void {
		if (!Array.isArray(raw)) return;
		const models: DriverModelInfo[] = [];
		const seen = new Set<string>();
		for (const item of raw) {
			let id = "";
			let name = "";
			if (typeof item === "string") {
				id = item.trim();
			} else if (item && typeof item === "object") {
				const obj = item as Record<string, any>;
				id =
					typeof obj.modelId === "string"
						? obj.modelId
						: typeof obj.id === "string"
							? obj.id
							: typeof obj.value === "string"
								? obj.value
								: "";
				name = typeof obj.name === "string" && obj.name.trim() ? obj.name : "";
			}
			if (!id || seen.has(id)) continue;
			seen.add(id);
			models.push({ id, name: name || id, provider: "qoder-acp" });
		}
		if (models.length > 0) this.sessionModels = models;
	}

	/** 动态合并引擎声明的真实模式（兼容字符串、{ id } 及 configOptions 的 { value }），保留 autoPick 为虚拟首项。 */
	private mergeDeclaredModes(raw: unknown, replace = false): void {
		if (!Array.isArray(raw)) return;
		const ids: string[] = [];
		for (const item of raw) {
			let id = "";
			if (typeof item === "string") {
				id = item;
			} else if (item && typeof item === "object") {
				const obj = item as Record<string, unknown>;
				if (typeof obj.id === "string") id = obj.id;
				else if (typeof obj.value === "string") id = obj.value;
			}
			if (!id || id === AUTOPICK_MODE || ids.includes(id)) continue;
			ids.push(id);
		}
		if (ids.length === 0) return;
		if (replace) {
			this.declaredModes = ids;
			// 收敛覆盖旧会话声明后，若当前模式不在合法列表则回退 autoPick
			if (this.permissionMode !== AUTOPICK_MODE && !ids.includes(this.permissionMode)) {
				this.permissionMode = AUTOPICK_MODE;
			}
		} else {
			const merged = [...(this.declaredModes ?? [])];
			for (const id of ids) {
				if (!merged.includes(id)) merged.push(id);
			}
			this.declaredModes = merged;
		}
	}

	/** 归一化模型 ID（去掉 qoder-acp/ 前缀）作为动态思考档位缓存键。 */
	private normalizeModelKey(modelId?: string): string {
		const raw = (modelId ?? this.model ?? "").replace(/^qoder-acp\//, "").trim();
		return raw || "default";
	}

	/** 将 UI 思考档位映射为引擎原值（如 "off" -> "none"），未学到映射时仅做 off/none 兜底。 */
	private engineThinkingValueFor(level: string): string {
		const mapped = this.thinkingEngineValueByModel.get(this.normalizeModelKey(this.model))?.get(level);
		if (mapped !== undefined) return mapped;
		return level === "off" ? "none" : level;
	}

	/** 解析 `reasoning_effort` / `category=thought_level` 选项：none 归一化为 off，按标准顺序缓存并广播变化。 */
	private applyThinkingOptions(
		raw: unknown,
		sink?: AgentEventSink,
		modelKeyOverride?: string,
		suppressNotify = false,
	): void {
		if (!Array.isArray(raw)) return;
		const engineValues = new Map<string, string>();
		for (const entry of raw) {
			let rawVal = "";
			if (typeof entry === "string") {
				rawVal = entry;
			} else if (entry && typeof entry === "object") {
				const obj = entry as Record<string, unknown>;
				if (typeof obj.value === "string") rawVal = obj.value;
				else if (typeof obj.id === "string") rawVal = obj.id;
			}
			const trimmed = rawVal.trim();
			if (!trimmed) continue;
			const normalized = trimmed.toLowerCase();
			const uiLevel = normalized === "none" ? "off" : normalized;
			if (!(THINKING_LEVELS as readonly string[]).includes(uiLevel)) continue;
			if (!engineValues.has(uiLevel)) engineValues.set(uiLevel, trimmed);
		}
		if (engineValues.size === 0) return;
		const levels: string[] = THINKING_LEVELS.filter((level) => engineValues.has(level));
		const modelKey = this.normalizeModelKey(modelKeyOverride ?? this.model);
		const prev = this.thinkingLevelsByModel.get(modelKey);
		const levelsChanged = !prev || prev.length !== levels.length || prev.some((lvl, i) => lvl !== levels[i]);
		const prevMap = this.thinkingEngineValueByModel.get(modelKey);
		let mappingChanged = !prevMap || prevMap.size !== engineValues.size;
		if (!mappingChanged && prevMap) {
			for (const [key, value] of engineValues) {
				if (prevMap.get(key) !== value) {
					mappingChanged = true;
					break;
				}
			}
		}
		if (!levelsChanged && !mappingChanged) return;
		this.thinkingLevelsByModel.set(modelKey, levels);
		this.thinkingEngineValueByModel.set(modelKey, engineValues);
		if (!levels.includes(this.thinkingLevel)) {
			// 当前档位不在新列表中时对齐：优先 medium，其次首个非 off 项，再其次首项
			this.thinkingLevel = levels.includes("medium") ? "medium" : (levels.find((lvl) => lvl !== "off") ?? levels[0]);
		}
		if (levelsChanged) {
			if (suppressNotify || this.configuringSession) this.thinkingNotifyPending = true;
			else sink?.onThinkingLevelsChanged?.(levels);
		}
	}

	/** 从 configOptions 数组提取 model / mode / 思考档位选项并同步本地缓存。 */
	private applyConfigOptions(
		configOptions: unknown,
		sink?: AgentEventSink,
		modelKeyHint?: string,
		suppressNotify = false,
	): void {
		if (!Array.isArray(configOptions)) return;
		// 优先从 model 项的 currentValue 读取思考档位缓存键，避免 onSessionInitialized 用尚未切换的目标模型键污染缓存
		let modelKey = modelKeyHint;
		for (const entry of configOptions) {
			if (!entry || typeof entry !== "object") continue;
			const opt = entry as Record<string, any>;
			const key = String(opt.id ?? opt.category ?? "");
			if (key === "model") {
				const currentValue = typeof opt.currentValue === "string" ? opt.currentValue.trim() : "";
				if (currentValue) modelKey = currentValue;
			}
		}
		for (const entry of configOptions) {
			if (!entry || typeof entry !== "object") continue;
			const opt = entry as Record<string, any>;
			const key = String(opt.id ?? opt.category ?? "");
			if (key === "model" && Array.isArray(opt.options)) {
				this.applyAvailableModels(opt.options);
			} else if (key === "mode" && Array.isArray(opt.options)) {
				this.mergeDeclaredModes(opt.options);
			}
			if (opt.id === "reasoning_effort" || opt.category === "thought_level") {
				this.applyThinkingOptions(opt.options, sink, modelKey, suppressNotify);
			}
		}
	}

	protected override onSessionInitialized(_initResult: AcpInitializeResult, sessionResult: Record<string, any>): void {
		const sink = this.getActiveAcpRun()?.sink;
		this.configuringSession = true;
		if (Array.isArray(sessionResult?.configOptions)) {
			this.applyConfigOptions(sessionResult.configOptions, sink);
		}
		this.applyAvailableModels(sessionResult?.models?.availableModels);
		if (Array.isArray(sessionResult?.modes?.availableModes) && sessionResult.modes.availableModes.length > 0) {
			this.mergeDeclaredModes(sessionResult.modes.availableModes, true);
		}
	}

	protected override onCustomUpdate(update: Record<string, any>, ctx: AcpUpdateContext): void {
		// 元数据更新在回放阶段同样同步，避免 session/load 丢失引擎声明的模型与模式
		if (update.sessionUpdate === "config_option_update") {
			this.applyConfigOptions(update.configOptions, ctx.sink, undefined, ctx.replaying);
			if (Array.isArray(update.modes)) this.mergeDeclaredModes(update.modes);
		} else if (update.sessionUpdate === "current_mode_update") {
			const mode = update.mode ?? update.currentModeId ?? update.modeId;
			if (typeof mode === "string" && mode) {
				this.mergeDeclaredModes([mode]);
				if (this.permissionMode !== AUTOPICK_MODE) this.permissionMode = mode;
			}
		}
	}

	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		sessionResult: Record<string, any>,
	): Promise<void> {
		const sink = this.getActiveAcpRun()?.sink;
		this.configuringSession = true;
		try {
			if (Array.isArray(sessionResult?.configOptions)) {
				this.applyConfigOptions(sessionResult.configOptions, sink);
			}
			const model = this.normalizeModelKey(this.model);
			if (model && (model !== "default" || this.modelExplicit)) {
				const configModelRes = await this.trySetConfigOption(connection, sessionId, "model", model);
				if (Array.isArray(configModelRes?.configOptions)) {
					this.applyConfigOptions(configModelRes.configOptions, sink, model);
				}
				if (model !== "default") {
					const setModelRes = await this.trySetSessionModel(connection, sessionId, model);
					if (Array.isArray(setModelRes?.configOptions)) {
						this.applyConfigOptions(setModelRes.configOptions, sink, model);
					}
				}
			}

			const engineMode = engineModeFor(this.currentPermissionMode());
			if (engineMode) {
				await this.trySetSessionMode(connection, sessionId, engineMode);
			}

			// 仅在显式设置过思考档位时下发，避免覆盖引擎默认策略
			if (this.thinkingLevelExplicit && this.thinkingLevel) {
				const effortValue = this.engineThinkingValueFor(this.thinkingLevel);
				const effortRes = await this.trySetConfigOption(connection, sessionId, "reasoning_effort", effortValue);
				if (Array.isArray(effortRes?.configOptions)) {
					this.applyConfigOptions(effortRes.configOptions, sink, model);
				}
			}
		} finally {
			this.configuringSession = false;
			if (this.thinkingNotifyPending) {
				this.thinkingNotifyPending = false;
				sink?.onThinkingLevelsChanged?.(this.getSupportedThinkingLevels());
			}
		}
	}

	permissionModeOptions(): string[] {
		const engineModes =
			this.declaredModes && this.declaredModes.length > 0 ? this.declaredModes : [...QODER_DEFAULT_PERMISSION_MODES];
		return [AUTOPICK_MODE, ...engineModes.filter((mode) => mode !== AUTOPICK_MODE)];
	}

	currentPermissionMode(): string {
		return this.permissionMode;
	}

	setPermissionMode(mode: string): void {
		if (!mode) return;
		// 若已从引擎学到声明列表则严格校验；尚未初始化前允许先记录合法模式，待 session/new 后生效
		if (mode !== AUTOPICK_MODE && this.declaredModes !== null && !this.permissionModeOptions().includes(mode)) return;
		this.permissionMode = mode;
		// 若已有活跃或空闲保活连接，尽量即时下发 session/set_mode（失败忽略，下一轮 configureSession 仍会同步）
		const target = this.getActiveAcpRun() ?? this.getPersistentAcpConnection();
		if (target && target.sessionId && target.connection.isAlive()) {
			void this.trySetSessionMode(target.connection, target.sessionId, engineModeFor(mode)).catch((err) => {
				qoderLog.warn("qoder.set_permission_mode_failed", {
					sessionId: target.sessionId,
					mode,
					error: err instanceof Error ? err.message : String(err),
				});
			});
		}
	}

	/** 刷新模型列表：`qodercli --list-models` 失败/未登录/超时一律静默降级，不抛错。 */
	private async refreshModels(): Promise<DriverModelInfo[]> {
		try {
			const launch = resolveEngineCliLaunch("qoder-acp", {
				executablePath: this.executablePath,
				cwd: this.cwd,
			});
			const result = await runProcess({
				cmd: launch.file,
				args: [...launch.args, "--list-models"],
				cwd: this.cwd,
				timeoutMs: 5000,
			});
			if (result.code === 0 && !result.timedOut && !result.spawnError) {
				const parsed = parseQoderCliModelsOutput(result.stdout);
				if (parsed.length > 0) {
					this.cliModels = parsed;
					this.lastRefreshFailedAt = 0;
					return this.cliModels;
				}
			}
			qoderLog.warn("qoder.list_models.cli_failed", {
				code: result.code,
				timedOut: result.timedOut,
				spawnError: result.spawnError ? String(result.spawnError) : undefined,
			});
			this.lastRefreshFailedAt = Date.now();
		} catch (error) {
			// 未登录、CLI 缺失或进程异常时静默降级为已缓存模型
			qoderLog.warn("qoder.list_models.failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			this.lastRefreshFailedAt = Date.now();
		}
		return this.cliModels;
	}

	private buildModelList(): DriverModelInfo[] {
		const models: DriverModelInfo[] = [{ id: "default", name: "Qoder default", provider: "qoder-acp" }];
		const seen = new Set<string>(["default"]);
		// CLI 全量列表与会话返回列表合并去重，会话列表不覆盖 CLI 全量
		for (const model of [...this.cliModels, ...this.sessionModels]) {
			if (!model.id || seen.has(model.id)) continue;
			seen.add(model.id);
			models.push(model);
		}
		return models;
	}

	override async listModels(forceRefresh?: boolean): Promise<DriverModelInfo[]> {
		// 失败负缓存：TTL 内非强制刷新直接返回当前列表，避免频繁拉起 CLI
		if (
			!forceRefresh &&
			this.lastRefreshFailedAt > 0 &&
			Date.now() - this.lastRefreshFailedAt < MODEL_REFRESH_FAIL_TTL_MS
		) {
			return this.buildModelList();
		}
		if (!forceRefresh && this.cliModels.length > 0) return this.buildModelList();
		// 强制刷新时若已有非 force 的在途刷新，等待其完成后再强制刷新一次
		if (forceRefresh && this.listModelsInFlight) {
			const inFlight = this.listModelsInFlight;
			const wasForce = this.listModelsInFlightForce;
			await inFlight.catch(() => undefined);
			if (wasForce) return this.buildModelList();
		}
		if (!this.listModelsInFlight) {
			this.listModelsInFlightForce = Boolean(forceRefresh);
			this.listModelsInFlight = this.refreshModels().finally(() => {
				this.listModelsInFlight = null;
				this.listModelsInFlightForce = false;
			});
		}
		await this.listModelsInFlight;
		return this.buildModelList();
	}

	override async setModel(modelId: string): Promise<void> {
		const next = (modelId || "default").replace(/^qoder-acp\//, "");
		this.model = next || "default";
		this.modelExplicit = true;
		// 仅在空闲保活态即时下发，避免流式生成中强切模型
		if (this.getActiveAcpRun()) return;
		const persistent = this.getPersistentAcpConnection();
		if (!persistent || !persistent.sessionId || !persistent.connection.isAlive()) return;
		let res: Record<string, any> | undefined;
		try {
			res = await this.trySetConfigOption(persistent.connection, persistent.sessionId, "model", this.model);
		} catch (error) {
			qoderLog.warn("qoder.set_model.config_option_failed", {
				sessionId: persistent.sessionId,
				model: this.model,
				error: error instanceof Error ? error.message : String(error),
			});
			res = undefined;
		}
		if (res) {
			if (Array.isArray(res.configOptions)) {
				this.applyConfigOptions(res.configOptions, undefined, this.model);
			}
			return;
		}
		// trySetConfigOption 未返回时兜底尝试 session/set_model
		const fallback = await this.trySetSessionModel(persistent.connection, persistent.sessionId, this.model).catch(
			(error) => {
				qoderLog.warn("qoder.set_model.fallback_failed", {
					sessionId: persistent.sessionId,
					model: this.model,
					error: error instanceof Error ? error.message : String(error),
				});
				return undefined;
			},
		);
		if (Array.isArray(fallback?.configOptions)) {
			this.applyConfigOptions(fallback.configOptions, undefined, this.model);
		}
	}

	override setThinkingLevel(level: string): void {
		if (!level) return;
		const dynamicLevels = this.thinkingLevelsByModel.get(this.normalizeModelKey(this.model));
		const allowed = dynamicLevels && dynamicLevels.length > 0 ? dynamicLevels : (THINKING_LEVELS as readonly string[]);
		if (!allowed.includes(level)) return;
		this.thinkingLevel = level;
		this.thinkingLevelExplicit = true;
		// 流式中仅记录待下轮生效；仅空闲保活且连接存活时即时下发
		if (this.getActiveAcpRun()) return;
		const persistent = this.getPersistentAcpConnection();
		if (!persistent || !persistent.sessionId || !persistent.connection.isAlive()) return;
		void this.trySetConfigOption(
			persistent.connection,
			persistent.sessionId,
			"reasoning_effort",
			this.engineThinkingValueFor(level),
		).catch((err) => {
			qoderLog.warn("qoder.set_thinking_level_failed", {
				sessionId: persistent.sessionId,
				level,
				error: err instanceof Error ? err.message : String(err),
			});
		});
	}

	getDefaultThinkingLevel(): string {
		return QODER_DEFAULT_THINKING_LEVEL;
	}

	override getSupportedThinkingLevels(modelId?: string): string[] {
		const dynamic = this.thinkingLevelsByModel.get(this.normalizeModelKey(modelId ?? this.model));
		if (dynamic && dynamic.length > 0) return [...dynamic];
		return [...QODER_THINKING_LEVELS];
	}

	/**
	 * 校验并解析目标真实路径（按 OS 解析顺序不折叠 `..`，与 `isInsideRoots` 完全一致），
	 * 防止 symlink + `..` 组合在词法 `resolve()` 下绕过工作区边界。
	 */
	private resolveInsideWorkspace(rawPath: unknown): string {
		if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
			throw new AcpRpcError("fs request requires a valid non-empty path", -32602);
		}
		const root = this.cwd;
		if (!isInsideRoots(rawPath, [root], root)) {
			throw new AcpRpcError(`Path is outside the session workspace: ${rawPath}`, -32602);
		}
		const realTarget = realPathOrNearest(joinWithoutCollapse(root, rawPath));
		if (!isInsideRoots(realTarget, [root], root)) {
			throw new AcpRpcError(`Resolved path is outside the session workspace: ${rawPath}`, -32602);
		}
		// 拒绝目标路径等于工作区根目录本身
		const realRoot = realPathOrNearest(root);
		if (realTarget === realRoot) {
			throw new AcpRpcError(`Path must not be the session workspace root: ${rawPath}`, -32602);
		}
		return realTarget;
	}

	private async readTextFile(params: Record<string, any>, ctx: AcpRequestContext): Promise<{ content: string }> {
		if (typeof params.sessionId === "string" && params.sessionId && params.sessionId !== ctx.sessionId) {
			throw new AcpRpcError("fs/read_text_file sessionId mismatch", -32602);
		}
		const target = this.resolveInsideWorkspace(params.path);
		const info = await stat(target);
		if (!info.isFile()) {
			throw new AcpRpcError(`Path is not a regular file: ${params.path}`, -32602);
		}
		if (info.size > MAX_CLIENT_FS_BYTES) {
			throw new AcpRpcError(`File exceeds ${MAX_CLIENT_FS_BYTES} byte read limit`, -32602);
		}
		let line: number | undefined;
		if (params.line !== undefined) {
			if (typeof params.line !== "number" || !Number.isInteger(params.line) || params.line < 1) {
				throw new AcpRpcError("fs/read_text_file line must be a positive integer", -32602);
			}
			line = params.line;
		}
		let limit: number | undefined;
		if (params.limit !== undefined) {
			if (typeof params.limit !== "number" || !Number.isInteger(params.limit) || params.limit < 0) {
				throw new AcpRpcError("fs/read_text_file limit must be a non-negative integer", -32602);
			}
			limit = params.limit;
		}
		let content = await readFile(target, "utf8");
		if (line !== undefined || limit !== undefined) {
			const lines = content.split(/\r?\n/);
			const start = line !== undefined ? line - 1 : 0;
			content = (limit !== undefined ? lines.slice(start, start + limit) : lines.slice(start)).join("\n");
		}
		return { content };
	}

	private async writeTextFile(params: Record<string, any>, ctx: AcpRequestContext): Promise<Record<string, never>> {
		if (typeof params.sessionId === "string" && params.sessionId && params.sessionId !== ctx.sessionId) {
			throw new AcpRpcError("fs/write_text_file sessionId mismatch", -32602);
		}
		const target = this.resolveInsideWorkspace(params.path);
		if (typeof params.content !== "string") {
			throw new AcpRpcError("fs/write_text_file requires string content", -32602);
		}
		if (Buffer.byteLength(params.content, "utf8") > MAX_CLIENT_FS_BYTES) {
			throw new AcpRpcError(`Content exceeds ${MAX_CLIENT_FS_BYTES} byte write limit`, -32602);
		}
		const parentDir = dirname(target);
		// 先校验父目录仍在工作区内，禁止校验前在区外创建目录
		if (!isInsideRoots(parentDir, [this.cwd], this.cwd)) {
			throw new AcpRpcError(`Target path escaped session workspace: ${params.path}`, -32602);
		}
		await mkdir(parentDir, { recursive: true });
		// 写入前再次校验真实父目录与目标，收窄 TOCTOU 窗口
		if (!isInsideRoots(parentDir, [this.cwd], this.cwd) || !isInsideRoots(target, [this.cwd], this.cwd)) {
			throw new AcpRpcError(`Target path escaped session workspace: ${params.path}`, -32602);
		}
		// 已存在的目标文件拒绝符号链接与非普通文件
		try {
			const st = await lstat(target);
			if (st.isSymbolicLink() || !st.isFile()) {
				throw new AcpRpcError(`Refusing to write non-regular file: ${params.path}`, -32602);
			}
		} catch (error) {
			if (error instanceof AcpRpcError) throw error;
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
		}
		await writeFile(target, params.content, "utf8");
		return {};
	}

	protected override async onCustomRequest(
		request: AcpServerRequest,
		ctx: AcpRequestContext,
	): Promise<{ handled: true; result: unknown } | { handled: false }> {
		if (request.method === "fs/read_text_file") {
			return { handled: true, result: await this.readTextFile(request.params ?? {}, ctx) };
		}
		if (request.method === "fs/write_text_file") {
			return { handled: true, result: await this.writeTextFile(request.params ?? {}, ctx) };
		}
		return { handled: false };
	}

	override async getSkills(): Promise<Array<{ name: string; description: string; filePath?: string }>> {
		const skills = discoverDiskSkills({ cwd: this.cwd, agentDir: this.baseOptions.agentDir });
		return skills.map((skill) => ({
			name: skill.name,
			description: skill.description,
			filePath: skill.filePath,
		}));
	}

	override async dispose(): Promise<void> {
		// 先标记销毁并取消活跃轮次，防止后续流式通知/收尾触发 onError
		this.markDisposing();
		// best-effort 通知引擎关闭会话（短超时等待发出，避免立刻杀进程导致报文丢失）
		const target = this.getActiveAcpRun() ?? this.getPersistentAcpConnection();
		if (target && target.sessionId && !target.connection.isClosed) {
			await target.connection.request("session/close", { sessionId: target.sessionId }, 300).catch((err) => {
				qoderLog.debug("qoder.dispose.session_close_failed", {
					sessionId: target.sessionId,
					error: err instanceof Error ? err.message : String(err),
				});
			});
		}
		await super.dispose();
	}
}
