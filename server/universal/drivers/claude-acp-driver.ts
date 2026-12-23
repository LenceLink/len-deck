import type { PromptAttachment } from "../../protocol.js";
import type { AgentCapabilities, AgentEventSink, DriverModelInfo } from "../driver-base.js";
import {
	AcpAgentDriver,
	buildAcpPromptContent,
	ensureAcpAdapterLaunch,
	hasAcpAdapterAvailable,
	resolveAcpAdapterLaunch,
	type AcpConnection,
	type AcpInitializeResult,
	type AcpLaunchSpec,
} from "../acp/index.js";
import { ClaudeCodeDriver, normalizeClaudeModelId, type ClaudeCodeDriverOptions } from "./claude-code.js";
import { buildClaudeBillionContextEnv, resolveBiliMcpScript } from "../../domains/billion-context-proxy.js";
import { revertClaudeSessionJsonl } from "./claude-session-jsonl.js";

const CLAUDE_ACP_CANDIDATES = ["claude-agent-acp", "claude-code-acp"] as const;
const CLAUDE_ACP_INSTALL_PACKAGE = "@agentclientprotocol/claude-agent-acp";
const CLAUDE_ACP_PACKAGES = [
	CLAUDE_ACP_INSTALL_PACKAGE,
	"@zed-industries/claude-agent-acp",
	"@zed-industries/claude-code-acp",
] as const;
const CLAUDE_ACP_INSTALL_HINT = `npm i -g ${CLAUDE_ACP_INSTALL_PACKAGE}`;

export interface ClaudeAcpDriverOptions extends ClaudeCodeDriverOptions {
	/** Explicit path to the Claude ACP adapter binary (`claude-agent-acp` / `claude-code-acp`). */
	acpExecutablePath?: string;
	/** Automatically install `@agentclientprotocol/claude-agent-acp` via `npm i -g` when missing (default: false). */
	autoInstall?: boolean;
}

export function hasClaudeAcpAdapter(options: { executablePath?: string; cwd?: string } = {}): boolean {
	return hasAcpAdapterAvailable({
		label: "Claude Code ACP",
		candidates: CLAUDE_ACP_CANDIDATES,
		packageNames: CLAUDE_ACP_PACKAGES,
		executablePath: options.executablePath,
		cwd: options.cwd,
		installHint: CLAUDE_ACP_INSTALL_HINT,
	});
}

import type { AcpUpdateContext } from "../acp/index.js";
import { THINKING_LEVELS } from "../../subagent-templates.js";
import { getEngineIdleTimeoutMs } from "../../domains/engine-idle-timeout.js";

/**
 * 从 ACP `configOptions` 数组中提取 `effort`（或 `category === "thought_level"`）的可选思考档位。
 * - 将 ACP 的 `"default"` 映射为 `"off"`（表示不锁定 effort）。
 * - 仅保留系统识别的标准档位并按标准顺序排列；未下发 effort 项时返回 `undefined` 以保留目录/网关兜底。
 */
export function extractAcpEffortThinkingLevels(configOptions: unknown): string[] | undefined {
	if (!Array.isArray(configOptions)) return undefined;
	const effortOpt = configOptions.find(
		(opt): opt is Record<string, any> =>
			Boolean(opt) && typeof opt === "object" && (opt.id === "effort" || opt.category === "thought_level"),
	);
	if (!effortOpt || !Array.isArray(effortOpt.options)) return undefined;
	const found = new Set<string>();
	for (const entry of effortOpt.options) {
		const rawVal =
			entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).value === "string"
				? String((entry as Record<string, unknown>).value)
						.trim()
						.toLowerCase()
				: "";
		if (!rawVal) continue;
		const mapped = rawVal === "default" ? "off" : rawVal;
		if ((THINKING_LEVELS as readonly string[]).includes(mapped)) {
			found.add(mapped);
		}
	}
	if (found.size === 0) return undefined;
	return THINKING_LEVELS.filter((level) => found.has(level));
}

export class ClaudeAcpDriver extends AcpAgentDriver {
	readonly id = "claude-code";
	readonly name = "Claude Code";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		nativeAskUser: true,
		supportsSubagents: false,
		mcpTransport: "http",
		systemPromptChannel: "turn-prefix",
	};

	private readonly catalog: ClaudeCodeDriver;
	private model: string;
	private thinkingLevel = "medium";
	private activeBiliPort = 0;
	/** 按标准化模型 ID 缓存 ACP 运行时下发的可用思考档位（来自 session/new、set_model 或 config_option_update）。 */
	private acpEffortLevelsByModel = new Map<string, string[]>();

	protected override get inputTokensExcludeCached(): boolean {
		return true;
	}

	protected override get keepAlivePersistent(): boolean {
		return true;
	}

	protected override get keepAliveIdleMs(): number {
		return getEngineIdleTimeoutMs();
	}

	/** 同服务商下切换模型通过 session/set_model 热更新，不因 ANTHROPIC_MODEL 变化重启常驻进程。 */
	protected override getLaunchReuseKey(launch: AcpLaunchSpec): string {
		const env = launch.env ? { ...launch.env } : null;
		if (env) delete env.ANTHROPIC_MODEL;
		return JSON.stringify({ file: launch.file, args: launch.args, env });
	}

	constructor(
		cwd: string,
		private readonly options: ClaudeAcpDriverOptions = {},
	) {
		super(cwd, options);
		this.catalog = new ClaudeCodeDriver(cwd, options);
		this.model = normalizeClaudeModelId(options.defaultModel ?? "default");
	}

	protected override get acpLabel(): string {
		return "Claude ACP";
	}

	protected override getCurrentModel(): string {
		return this.model.replace(/^claude-code\//, "");
	}

	private adapterOptions(cwd: string) {
		return {
			label: this.acpLabel,
			candidates: CLAUDE_ACP_CANDIDATES,
			packageNames: CLAUDE_ACP_PACKAGES,
			executablePath: this.options.acpExecutablePath ?? this.options.executablePath,
			args: this.options.extraArgs ?? [],
			cwd,
			installPackage: CLAUDE_ACP_INSTALL_PACKAGE,
			autoInstall: this.options.autoInstall,
			installHint: CLAUDE_ACP_INSTALL_HINT,
		};
	}

	private resolveTargetModelAndProvider(): { targetModel: string; targetProvider: string | null } {
		if (this.model.includes("/")) {
			const slash = this.model.indexOf("/");
			const provider = this.model.slice(0, slash);
			const model = this.model.slice(slash + 1);
			return {
				targetModel: model,
				targetProvider: provider && provider !== "claude-code" ? provider : null,
			};
		}
		return { targetModel: this.model, targetProvider: null };
	}

	private buildEnv(): Record<string, string | undefined> | undefined {
		const { targetModel, targetProvider } = this.resolveTargetModelAndProvider();
		const env: Record<string, string | undefined> = targetProvider
			? { ...this.catalog.buildSpawnEnv(false, targetProvider) }
			: {};
		if (targetModel && targetModel !== "default") {
			env.ANTHROPIC_MODEL = targetModel;
		}
		return Object.keys(env).length > 0 ? env : undefined;
	}

	protected override resolveLaunch(cwd: string): AcpLaunchSpec {
		const launch = resolveAcpAdapterLaunch(this.adapterOptions(cwd));
		const env = this.buildEnv();
		return { file: launch.file, args: launch.args, ...(env ? { env } : {}) };
	}

	protected override async resolveLaunchAsync(cwd: string): Promise<AcpLaunchSpec> {
		const launch = await ensureAcpAdapterLaunch(this.adapterOptions(cwd));
		const baseEnv = this.buildEnv() ?? {};
		const bili = await buildClaudeBillionContextEnv(baseEnv);
		this.activeBiliPort = bili.port;
		return {
			file: launch.file,
			args: launch.args,
			...(Object.keys(bili.env).length > 0 ? { env: bili.env } : {}),
		};
	}

	protected override getMcpServers(cwd: string) {
		const servers = super.getMcpServers(cwd);
		if (this.activeBiliPort > 0 && !servers.some((s) => s.name === "bili")) {
			const mcpScript = resolveBiliMcpScript();
			if (mcpScript) {
				servers.push({
					name: "bili",
					command: process.execPath,
					args: [mcpScript],
					env: [{ name: "BILI_MCP_PROXY", value: `http://127.0.0.1:${this.activeBiliPort}` }],
				});
			}
		}
		return servers;
	}

	private applyConfigOptions(configOptions: unknown, sink?: AgentEventSink): void {
		const levels = extractAcpEffortThinkingLevels(configOptions);
		if (!levels || levels.length === 0) return;
		const modelKey = normalizeClaudeModelId(this.model);
		const prev = this.acpEffortLevelsByModel.get(modelKey);
		const changed = !prev || prev.length !== levels.length || prev.some((v, i) => v !== levels[i]);
		if (!changed) return;
		this.acpEffortLevelsByModel.set(modelKey, levels);
		if (!levels.includes(this.thinkingLevel)) {
			// 若当前档位不在上游下发列表中，向后对齐到最接近的可用档位，避免向适配器发送无效 effort。
			const fallback = levels.includes("medium") ? "medium" : (levels.find((l) => l !== "off") ?? levels[0]);
			this.setThinkingLevel(fallback);
		}
		sink?.onThinkingLevelsChanged?.(levels);
	}

	protected override onCustomUpdate(update: Record<string, any>, ctx: AcpUpdateContext): void {
		if (ctx.replaying) return;
		if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
			this.applyConfigOptions(update.configOptions, ctx.sink);
		}
	}

	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		sessionResult: Record<string, any>,
	): Promise<void> {
		const sink = this.getActiveAcpRun()?.sink;
		if (Array.isArray(sessionResult?.configOptions)) {
			this.applyConfigOptions(sessionResult.configOptions, sink);
		}
		const { targetModel } = this.resolveTargetModelAndProvider();
		if (targetModel && targetModel !== "default") {
			const setModelRes = await this.trySetSessionModel(connection, sessionId, targetModel);
			if (setModelRes !== undefined) {
				if (Array.isArray(setModelRes?.configOptions)) {
					this.applyConfigOptions(setModelRes.configOptions, sink);
				}
			} else {
				// 仅在 session/set_model 不支持或未识别模型时回退到 config_option，避免重复往返。
				const setOptModelRes = await this.trySetConfigOption(connection, sessionId, "model", targetModel);
				if (Array.isArray(setOptModelRes?.configOptions)) {
					this.applyConfigOptions(setOptModelRes.configOptions, sink);
				}
			}
		}
		const rawMode = this.currentPermissionMode();
		const mode = rawMode === "manual" || rawMode === "autoPick" ? "default" : rawMode;
		if (mode) {
			await this.trySetSessionMode(connection, sessionId, mode);
		}
		if (this.thinkingLevel) {
			// claude-agent-acp 的配置项 ID 为 "effort"（"off" 需映射为 "default" 以清空 effort pin）
			const effortVal = this.thinkingLevel === "off" ? "default" : this.thinkingLevel;
			try {
				const setEffortRes = await this.trySetConfigOption(connection, sessionId, "effort", effortVal);
				if (Array.isArray(setEffortRes?.configOptions)) {
					this.applyConfigOptions(setEffortRes.configOptions, sink);
				}
			} catch (error) {
				// effort 属于非关键思考档位项，超时时告警降级继续本轮，避免偶发慢响应阻断对话。
				if (error instanceof Error && /timed out/i.test(error.message)) {
					console.warn(
						`[claude-acp] setting effort timed out, continuing without update (sessionId=${sessionId}, effort=${effortVal}): ${error.message}`,
					);
				} else {
					throw error;
				}
			}
		}
	}

	override permissionModeOptions(): string[] {
		return this.catalog.permissionModeOptions();
	}

	override currentPermissionMode(): string {
		return this.catalog.currentPermissionMode();
	}

	override setPermissionMode(mode: string): void {
		this.catalog.setPermissionMode(mode);
	}

	override async setModel(modelId: string): Promise<void> {
		this.model = normalizeClaudeModelId(modelId);
		await this.catalog.setModel(modelId);
	}

	override setThinkingLevel(level: string): void {
		const valid = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
		this.thinkingLevel = valid.includes(level) ? level : "medium";
		this.catalog.setThinkingLevel(this.thinkingLevel);
	}

	override getSupportedThinkingLevels(modelId?: string): string[] {
		const targetKey = normalizeClaudeModelId(modelId ?? this.model);
		const acpLevels = this.acpEffortLevelsByModel.get(targetKey);
		if (acpLevels && acpLevels.length > 0) {
			return [...acpLevels];
		}
		return this.catalog.getSupportedThinkingLevels();
	}

	override async listModels(): Promise<DriverModelInfo[]> {
		return this.catalog.listModels();
	}

	override async getSkills(): Promise<Array<{ name: string; description: string; filePath?: string }>> {
		return this.catalog.getSkills();
	}

	/**
	 * 通过 Claude ACP 原生 `_session/steering` 向运行中的会话注入插队消息，失败时由上层降级为排队发送。
	 */
	override async steerTurn(
		sessionId: string,
		text: string,
		attachments?: PromptAttachment[],
	): Promise<{ ok: boolean; reason?: string }> {
		if (!sessionId) {
			return { ok: false, reason: "缺少 sessionId" };
		}
		const run = this.getActiveAcpRun();
		if (!run || !run.connection || run.connection.isClosed || run.cancelled) {
			return { ok: false, reason: "Claude ACP 当前没有运行中的轮次" };
		}
		const initMeta = (run.connection.initializeResult as Record<string, any> | undefined)?._meta;
		if (initMeta?.steering?.supported !== true) {
			return { ok: false, reason: "Claude ACP 适配器未声明支持 _session/steering" };
		}
		try {
			const prompt = buildAcpPromptContent(text, attachments, { driverLabel: this.name });
			const res = await run.connection.request<{ outcome?: string; reason?: string }>(
				"_session/steering",
				{
					sessionId,
					prompt,
					// 显式指定空闲时返回 promptRequired，由上层决定是否走正常排队/发送，避免适配器隐式开新 turn
					_meta: { steering: { idleBehavior: "promptRequired" } },
				},
				5_000,
			);
			if (res?.outcome === "injected" || res?.outcome === "startedNewTurn") {
				// claude-agent-acp 注入 steer 后不会向客户端下发 user_message_chunk，主动回流以消掉插队气泡并插入正式 user 消息
				run.sink.onUserMessageChunk?.(text);
				return { ok: true };
			}
			if (res?.outcome === "promptRequired") {
				return { ok: false, reason: res.reason || "当前会话已空闲" };
			}
			return { ok: false, reason: res?.reason || "_session/steering 未接受插队" };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return { ok: false, reason: msg };
		}
	}

	/**
	 * 通过 Claude ACP 原生 `/compact` 命令压缩当前会话上下文，并提取 token 变化与摘要返回给通用层。
	 */
	override async compactSession(instructions?: string): Promise<{
		ok: boolean;
		summary?: string;
		checkpointSummary?: string;
		tokensBefore?: number;
		tokensAfter?: number;
		error?: string;
	}> {
		if (!this.sessionId) {
			return { ok: false, error: "当前会话尚未初始化，无法压缩上下文" };
		}
		const trimmed = instructions?.trim();
		const command = trimmed ? `/compact ${trimmed}` : "/compact";

		const compactCallIds = new Set<string>();
		let textBuffer = "";
		let compactSummary: string | undefined;
		let tokensBefore: number | undefined;
		let tokensAfter: number | undefined;
		let compactError: string | undefined;

		const compactSink: AgentEventSink = {
			onTextDelta: (delta) => {
				textBuffer += delta;
			},
			onThinkingDelta: () => {},
			onToolStart: (callId, toolName) => {
				const lower = toolName.toLowerCase();
				if (lower === "compact" || lower === "compact conversation") {
					compactCallIds.add(callId);
				}
			},
			onToolEnd: (callId, result) => {
				const isCompactTool = compactCallIds.has(callId);
				if (!isCompactTool && !result.output) return;
				if (result.error) {
					if (isCompactTool) compactError = result.error;
					return;
				}
				if (!result.output) return;
				try {
					const parsed = JSON.parse(result.output) as Record<string, unknown>;
					const hasCompactionFacts =
						typeof parsed.preTokens === "number" ||
						typeof parsed.postTokens === "number" ||
						typeof parsed.summary === "string";
					if (!isCompactTool && !hasCompactionFacts) return;
					if (typeof parsed.preTokens === "number") tokensBefore = parsed.preTokens;
					if (typeof parsed.postTokens === "number") tokensAfter = parsed.postTokens;
					if (typeof parsed.summary === "string" && parsed.summary.trim()) {
						compactSummary = parsed.summary.trim();
					}
					if (typeof parsed.error === "string" && parsed.error.trim()) {
						compactError = parsed.error.trim();
					}
				} catch {
					if (isCompactTool) {
						const plain = result.output.trim();
						if (plain) compactSummary = plain;
					}
				}
			},
			onTurnComplete: (meta) => {
				if (tokensAfter === undefined && typeof meta?.usage?.inputTokens === "number") {
					tokensAfter = meta.usage.inputTokens;
				}
			},
			onError: (err) => {
				compactError = err instanceof Error ? err.message : String(err);
			},
		};

		try {
			await this.sendPrompt(command, undefined, compactSink);
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}

		if (compactError) {
			return { ok: false, error: compactError };
		}
		const finalSummary = compactSummary || textBuffer.trim() || undefined;
		return {
			ok: true,
			...(finalSummary ? { summary: finalSummary, checkpointSummary: finalSummary } : {}),
			...(tokensBefore !== undefined ? { tokensBefore } : {}),
			...(tokensAfter !== undefined ? { tokensAfter } : {}),
		};
	}

	override async revertToTurn(
		sessionId: string,
		options: {
			messageId: string;
			userTurnIndex: number;
			messageTimestamp?: number;
			messageText?: string;
			inclusive?: boolean;
		},
	): Promise<{ ok: boolean; reason?: string; mutated?: boolean }> {
		const res = await revertClaudeSessionJsonl(sessionId, this.cwd, {
			userTurnIndex: options.userTurnIndex,
			messageText: options.messageText,
			inclusive: options.inclusive,
		});
		if (!res.ok) {
			return { ok: false, reason: res.reason };
		}
		// 磁盘 .jsonl 已裁剪，重置常驻 ACP 子进程，避免内存中保留旧上下文
		try {
			await this.resetPersistent();
		} catch (err) {
			// 磁盘历史已裁剪，仅进程重置失败：标记 mutated 让上层继续截断本地并解绑重建上下文
			const msg = err instanceof Error ? err.message : String(err);
			console.warn(`[claude-acp] revertToTurn resetPersistent failed: ${msg}`);
			return { ok: false, reason: `重置常驻进程失败: ${msg}`, mutated: true };
		}
		return { ok: true };
	}

	override async dispose(): Promise<void> {
		await super.dispose();
		await this.catalog.dispose();
	}
}
