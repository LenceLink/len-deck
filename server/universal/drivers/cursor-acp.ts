import { getEngineIdleTimeoutMs } from "../../domains/engine-idle-timeout.js";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import { runProcess } from "../../run-process.js";
import { createLogger } from "../../logger.js";
import { discoverDiskSkills } from "../../skill-discovery.js";
import { THINKING_LEVELS } from "../../subagent-templates.js";
import type { AgentCapabilities, AgentEventSink, DriverModelInfo } from "../driver-base.js";
import {
	AcpAgentDriver,
	type AcpAdapterFlavor,
	type AcpConnection,
	type AcpInitializeOptions,
	type AcpInitializeResult,
	type AcpLaunchSpec,
	type AcpUpdateContext,
} from "../acp/index.js";

const cursorLog = createLogger("driver-cursor-acp");

const AUTOPICK_MODE = "autoPick";
/** Cursor ACP 常见权限模式兜底清单（初始化后会按引擎实际声明动态收敛）。 */
const CURSOR_DEFAULT_PERMISSION_MODES = ["agent", "plan", "ask"] as const;
const CURSOR_THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh"] as const;
const CURSOR_DEFAULT_THINKING_LEVEL = "medium";
const CURSOR_DEFAULT_MODEL = "auto";
/** listModels 失败负缓存 TTL：期间非强制刷新直接返回已缓存列表。 */
const MODEL_REFRESH_FAIL_TTL_MS = 30_000;

export interface CursorAcpDriverOptions {
	executablePath?: string;
	extraArgs?: ReadonlyArray<string>;
	agentDir?: string;
	dataDir?: string;
}

/**
 * 解析 `agent models` / `cursor-agent models` 的纯文本输出：
 * - 去除 ANSI 转义序列与行尾 `(current)` / `(default)` 标记；
 * - 跳过空行、表头、分隔线、提示文案与未登录/错误行；
 * - 支持 `id - Name`、`Name (id)` 及裸 `id` 三种行格式。
 */
export function parseCursorCliModelsOutput(stdout: string): DriverModelInfo[] {
	const models: DriverModelInfo[] = [];
	const seen = new Set<string>();
	// 去除 ANSI CSI 与 OSC 转义序列，避免终端控制符污染模型 ID 或名称
	const cleaned = stdout
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
	for (const rawLine of cleaned.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		// 跳过表头、分隔线、提示语与错误提示行（表头需词边界/分隔符，避免误杀 model-* 或 models/*）
		if (
			/^(?:model(?:\s+id|\s+name)?(?:\s*[:|]|\s+description\b|\s*$)|available\s+models\b|loading\s+models\b)/i.test(
				line,
			)
		)
			continue;
		if (/^(tip\s*:|use\s+|run\s+|select\s+)/i.test(line)) continue;
		if (/^[─═\-_*]+$/.test(line)) continue;
		if (/not logged in|authentication required|please log in|^error\s*:/i.test(line)) continue;

		// 去掉常见前缀列表符号（如 `* `、`- `、`• `、`1. `、`1) `）与尾部 `(current)` / `(default)` 标签
		const stripped = line
			.replace(/^(?:[*•\-]\s+|\d+[.)]\s+)/, "")
			.replace(/\s+\((?:current|default|active)\)\s*$/i, "")
			.trim();
		if (!stripped) continue;

		let id = "";
		let name = "";
		const dashMatch = /^([^\s]+)\s+[-–—]\s+(.+)$/.exec(stripped);
		if (dashMatch) {
			id = dashMatch[1].trim();
			name = dashMatch[2].trim();
		} else {
			const parenMatch = /^(.+?)\s+\(([^()\s]+)\)$/.exec(stripped);
			if (parenMatch) {
				name = parenMatch[1].trim();
				id = parenMatch[2].trim();
			} else if (!/\s/.test(stripped)) {
				id = stripped;
				name = stripped;
			}
		}

		if (!id || seen.has(id)) continue;
		seen.add(id);
		models.push({ id, name: name || id, provider: "cursor-acp" });
	}
	return models;
}

/** 探测 Cursor CLI 是否安装（复用统一的 CLI 版本探测，支持 refresh 刷新缓存）。 */
export async function probeCursorAcp(
	executablePath?: string,
	refresh?: boolean,
): Promise<{ available: boolean; version?: string; error?: string }> {
	return probeEngineCliVersion("cursor-acp", executablePath, refresh);
}

/**
 * Cursor (ACP) 驱动：通过 `agent acp`（或回退的 `cursor-agent acp`）stdio JSON-RPC 2.0 通信。
 *
 * 复用 ACP 基类协议骨架（initialize / authenticate / session/new / session/load / session/prompt /
 * session/update / session/cancel / session/request_permission / elicitation/create），
 * 并补充 Cursor 专有行为：
 * - 客户端文件 RPC（fs/read_text_file、fs/write_text_file）严格限制在会话 cwd 内；
 * - 虚拟 autoPick 权限模式自动选择首个 allow* 选项，真实模式动态合并引擎声明；
 * - 模型与 reasoning_effort 经 session/set_config_option / session/set_model 下发；
 * - 退出前 best-effort 发送 session/close。
 */
export class CursorAcpDriver extends AcpAgentDriver {
	readonly id = "cursor-acp";
	readonly name = "Cursor (ACP)";
	readonly capabilities: AgentCapabilities = {
		// Cursor ACP 暂未确认稳定支持 session/fork，保守关闭避免运行时失败
		supportsTreeFork: false,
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
	private model = CURSOR_DEFAULT_MODEL;
	private modelExplicit = false;
	private thinkingLevel = CURSOR_DEFAULT_THINKING_LEVEL;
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

	constructor(cwd: string, options: CursorAcpDriverOptions = {}) {
		super(cwd, options);
		this.executablePath = options.executablePath;
		this.extraArgs = options.extraArgs ?? [];
	}

	protected override get acpLabel(): string {
		return "Cursor ACP";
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

	/** 工作区文件 RPC（fs/read_text_file、fs/write_text_file）由通用边界处理器接管。 */
	protected override get adapterFlavor(): AcpAdapterFlavor {
		return { enableWorkspaceFsRpc: true };
	}

	protected override getCurrentModel(): string {
		return this.model;
	}

	/** 将 UI 权限模式映射为下发给引擎的模式：autoPick 优先映射为 agent/default 或引擎声明的首项。 */
	private engineModeFor(uiMode: string): string {
		if (uiMode !== AUTOPICK_MODE) return uiMode;
		const declared = this.declaredModes;
		if (declared && declared.length > 0) {
			if (declared.includes("agent")) return "agent";
			if (declared.includes("default")) return "default";
			return declared[0];
		}
		return "agent";
	}

	protected override resolveLaunch(cwd: string): AcpLaunchSpec {
		const launch = resolveEngineCliLaunch("cursor-acp", {
			executablePath: this.executablePath,
			cwd,
		});
		return {
			file: launch.file,
			args: [...launch.args, "acp", ...this.extraArgs],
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
				id = (
					typeof obj.modelId === "string"
						? obj.modelId
						: typeof obj.id === "string"
							? obj.id
							: typeof obj.value === "string"
								? obj.value
								: ""
				).trim();
				name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : "";
			}
			if (!id || seen.has(id)) continue;
			seen.add(id);
			models.push({ id, name: name || id, provider: "cursor-acp" });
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

	/** 归一化模型 ID（去掉 cursor-acp/ 前缀）作为动态思考档位缓存键。 */
	private normalizeModelKey(modelId?: string): string {
		const raw = (modelId ?? this.model ?? "").replace(/^cursor-acp\//, "").trim();
		return raw || CURSOR_DEFAULT_MODEL;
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
		let modelKey = modelKeyHint;
		for (const entry of configOptions) {
			if (!entry || typeof entry !== "object") continue;
			const opt = entry as Record<string, any>;
			const key = String(opt.id ?? opt.category ?? "");
			if (key === "model") {
				const currentValue = typeof opt.currentValue === "string" ? opt.currentValue.trim() : "";
				if (currentValue) {
					modelKey = currentValue;
					// 同步引擎当前模型，确保后续 getSupportedThinkingLevels() / engineThinkingValueFor() 查询键一致
					const normalizedCurrent = this.normalizeModelKey(currentValue);
					if (normalizedCurrent) this.model = normalizedCurrent;
				}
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
		if (Array.isArray(sessionResult?.configOptions)) {
			this.applyConfigOptions(sessionResult.configOptions, sink, undefined, true);
		}
		this.applyAvailableModels(sessionResult?.models?.availableModels);
		if (Array.isArray(sessionResult?.modes?.availableModes) && sessionResult.modes.availableModes.length > 0) {
			this.mergeDeclaredModes(sessionResult.modes.availableModes, true);
		}
	}

	protected override onCustomUpdate(update: Record<string, any>, ctx: AcpUpdateContext): void {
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
			if (model && (model !== CURSOR_DEFAULT_MODEL || this.modelExplicit)) {
				let configModelRes: Record<string, any> | undefined;
				try {
					configModelRes = await this.trySetConfigOption(connection, sessionId, "model", model);
				} catch (error) {
					cursorLog.warn("cursor.configure_session.model_config_failed", {
						sessionId,
						model,
						error: error instanceof Error ? error.message : String(error),
					});
				}
				if (Array.isArray(configModelRes?.configOptions)) {
					this.applyConfigOptions(configModelRes.configOptions, sink, model);
				}
				if (!configModelRes && model !== CURSOR_DEFAULT_MODEL) {
					try {
						const setModelRes = await this.trySetSessionModel(connection, sessionId, model);
						if (Array.isArray(setModelRes?.configOptions)) {
							this.applyConfigOptions(setModelRes.configOptions, sink, model);
						}
					} catch (error) {
						cursorLog.warn("cursor.configure_session.set_model_failed", {
							sessionId,
							model,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
			}

			const engineMode = this.engineModeFor(this.currentPermissionMode());
			if (engineMode) {
				try {
					await this.trySetSessionMode(connection, sessionId, engineMode);
				} catch (error) {
					cursorLog.warn("cursor.configure_session.set_mode_failed", {
						sessionId,
						mode: engineMode,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}

			if (this.thinkingLevelExplicit && this.thinkingLevel) {
				const effortValue = this.engineThinkingValueFor(this.thinkingLevel);
				try {
					const effortRes = await this.trySetConfigOption(connection, sessionId, "reasoning_effort", effortValue);
					if (Array.isArray(effortRes?.configOptions)) {
						this.applyConfigOptions(effortRes.configOptions, sink, model);
					}
				} catch (error) {
					cursorLog.warn("cursor.configure_session.thinking_failed", {
						sessionId,
						thinkingLevel: this.thinkingLevel,
						error: error instanceof Error ? error.message : String(error),
					});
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
			this.declaredModes && this.declaredModes.length > 0 ? this.declaredModes : [...CURSOR_DEFAULT_PERMISSION_MODES];
		return [AUTOPICK_MODE, ...engineModes.filter((mode) => mode !== AUTOPICK_MODE)];
	}

	currentPermissionMode(): string {
		return this.permissionMode;
	}

	setPermissionMode(mode: string): void {
		if (!mode) return;
		if (mode !== AUTOPICK_MODE && this.declaredModes !== null && !this.permissionModeOptions().includes(mode)) return;
		this.permissionMode = mode;
		const target = this.getActiveAcpRun() ?? this.getPersistentAcpConnection();
		if (target && target.sessionId && target.connection.isAlive()) {
			void this.trySetSessionMode(target.connection, target.sessionId, this.engineModeFor(mode)).catch((err) => {
				cursorLog.warn("cursor.set_permission_mode_failed", {
					sessionId: target.sessionId,
					mode,
					error: err instanceof Error ? err.message : String(err),
				});
			});
		}
	}

	/** 刷新模型列表：`agent models` 失败/未登录/超时一律静默降级，不抛错。 */
	private async refreshModels(): Promise<DriverModelInfo[]> {
		try {
			const launch = resolveEngineCliLaunch("cursor-acp", {
				executablePath: this.executablePath,
				cwd: this.cwd,
			});
			const result = await runProcess({
				cmd: launch.file,
				args: [...launch.args, "models"],
				cwd: this.cwd,
				timeoutMs: 5000,
			});
			if (result.code === 0 && !result.timedOut && !result.spawnError) {
				const parsed = parseCursorCliModelsOutput(result.stdout);
				if (parsed.length > 0) {
					this.cliModels = parsed;
					this.lastRefreshFailedAt = 0;
					return this.cliModels;
				}
			}
			cursorLog.warn("cursor.list_models.cli_failed", {
				code: result.code,
				timedOut: result.timedOut,
				spawnError: result.spawnError ? String(result.spawnError) : undefined,
			});
			this.lastRefreshFailedAt = Date.now();
		} catch (error) {
			cursorLog.warn("cursor.list_models.failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			this.lastRefreshFailedAt = Date.now();
		}
		return this.cliModels;
	}

	private buildModelList(): DriverModelInfo[] {
		const models: DriverModelInfo[] = [{ id: CURSOR_DEFAULT_MODEL, name: "Cursor Auto", provider: "cursor-acp" }];
		const seen = new Set<string>([CURSOR_DEFAULT_MODEL]);
		for (const model of [...this.cliModels, ...this.sessionModels]) {
			if (!model.id || seen.has(model.id)) continue;
			seen.add(model.id);
			models.push(model);
		}
		return models;
	}

	override async listModels(forceRefresh?: boolean): Promise<DriverModelInfo[]> {
		if (
			!forceRefresh &&
			this.lastRefreshFailedAt > 0 &&
			Date.now() - this.lastRefreshFailedAt < MODEL_REFRESH_FAIL_TTL_MS
		) {
			return this.buildModelList();
		}
		if (!forceRefresh && this.cliModels.length > 0) return this.buildModelList();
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
		const next = (modelId || CURSOR_DEFAULT_MODEL)
			.trim()
			.replace(/^cursor-acp\//, "")
			.trim();
		this.model = next || CURSOR_DEFAULT_MODEL;
		this.modelExplicit = true;
		if (this.getActiveAcpRun()) return;
		const persistent = this.getPersistentAcpConnection();
		if (!persistent || !persistent.sessionId || !persistent.connection.isAlive()) return;
		let res: Record<string, any> | undefined;
		try {
			res = await this.trySetConfigOption(persistent.connection, persistent.sessionId, "model", this.model);
		} catch (error) {
			cursorLog.warn("cursor.set_model.config_option_failed", {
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
		const fallback = await this.trySetSessionModel(persistent.connection, persistent.sessionId, this.model).catch(
			(error) => {
				cursorLog.warn("cursor.set_model.fallback_failed", {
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
		if (this.getActiveAcpRun()) return;
		const persistent = this.getPersistentAcpConnection();
		if (!persistent || !persistent.sessionId || !persistent.connection.isAlive()) return;
		void this.trySetConfigOption(
			persistent.connection,
			persistent.sessionId,
			"reasoning_effort",
			this.engineThinkingValueFor(level),
		).catch((err) => {
			cursorLog.warn("cursor.set_thinking_level_failed", {
				sessionId: persistent.sessionId,
				level,
				error: err instanceof Error ? err.message : String(err),
			});
		});
	}

	getDefaultThinkingLevel(): string {
		return CURSOR_DEFAULT_THINKING_LEVEL;
	}

	override getSupportedThinkingLevels(modelId?: string): string[] {
		const dynamic = this.thinkingLevelsByModel.get(this.normalizeModelKey(modelId ?? this.model));
		if (dynamic && dynamic.length > 0) return [...dynamic];
		return [...CURSOR_THINKING_LEVELS];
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
		this.markDisposing();
		const target = this.getActiveAcpRun() ?? this.getPersistentAcpConnection();
		if (target && target.sessionId && !target.connection.isClosed) {
			await target.connection.request("session/close", { sessionId: target.sessionId }, 300).catch((err) => {
				cursorLog.debug("cursor.dispose.session_close_failed", {
					sessionId: target.sessionId,
					error: err instanceof Error ? err.message : String(err),
				});
			});
		}
		await super.dispose();
	}
}
