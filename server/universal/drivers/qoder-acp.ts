import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, sep } from "node:path";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import { isInsideRoots, realPathOrNearest } from "../../path-boundary.js";
import type { AgentCapabilities, DriverModelInfo } from "../driver-base.js";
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

const AUTOPICK_MODE = "autoPick";
const QODER_DEFAULT_PERMISSION_MODES = ["default", "bypassPermissions"] as const;
const QODER_THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;
const QODER_DEFAULT_THINKING_LEVEL = "medium";
const MAX_CLIENT_FS_BYTES = 10 * 1024 * 1024;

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
 * - 模型与 thought_level 经 session/set_config_option / session/set_model 下发；
 * - 退出前 best-effort 发送 session/close。
 */
export class QoderAcpDriver extends AcpAgentDriver {
	readonly id = "qoder-acp";
	readonly name = "Qoder (ACP)";
	readonly capabilities: AgentCapabilities = {
		// 保守默认：待实测 sessionCapabilities.fork 后再放开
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
	};

	private readonly executablePath?: string;
	private readonly extraArgs: ReadonlyArray<string>;
	private model = "default";
	private thinkingLevel = QODER_DEFAULT_THINKING_LEVEL;
	private thinkingLevelExplicit = false;
	/** 实例级权限模式，避免并发会话互相串号。 */
	private permissionMode: string = AUTOPICK_MODE;
	/** 引擎声明的真实模式；null 表示尚未收到声明，使用默认兜底列表。 */
	private declaredModes: string[] | null = null;
	private cachedModels: DriverModelInfo[] = [];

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
			if (!item || typeof item !== "object") continue;
			const obj = item as Record<string, any>;
			const id =
				typeof obj.modelId === "string"
					? obj.modelId
					: typeof obj.id === "string"
						? obj.id
						: typeof obj.value === "string"
							? obj.value
							: "";
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const name = typeof obj.name === "string" && obj.name.trim() ? obj.name : id;
			models.push({ id, name, provider: "qoder-acp" });
		}
		if (models.length > 0) this.cachedModels = models;
	}

	/** 动态合并引擎声明的真实模式（兼容字符串、{ id } 及 configOptions 的 { value }），保留 autoPick 为虚拟首项。 */
	private mergeDeclaredModes(raw: unknown): void {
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
		const merged = [...(this.declaredModes ?? [])];
		for (const id of ids) {
			if (!merged.includes(id)) merged.push(id);
		}
		this.declaredModes = merged;
	}

	/** 从 configOptions 数组提取 model / mode 选项并同步本地缓存。 */
	private applyConfigOptions(configOptions: unknown): void {
		if (!Array.isArray(configOptions)) return;
		for (const entry of configOptions) {
			if (!entry || typeof entry !== "object") continue;
			const opt = entry as Record<string, any>;
			const key = String(opt.id ?? opt.category ?? "");
			if (key === "model" && Array.isArray(opt.options)) {
				this.applyAvailableModels(opt.options);
			} else if (key === "mode" && Array.isArray(opt.options)) {
				this.mergeDeclaredModes(opt.options);
			}
		}
	}

	protected override onSessionInitialized(_initResult: AcpInitializeResult, sessionResult: Record<string, any>): void {
		if (Array.isArray(sessionResult?.configOptions)) {
			this.applyConfigOptions(sessionResult.configOptions);
		}
		this.applyAvailableModels(sessionResult?.models?.availableModels);
		this.mergeDeclaredModes(sessionResult?.modes?.availableModes);
	}

	protected override onCustomUpdate(update: Record<string, any>, _ctx: AcpUpdateContext): void {
		// 元数据更新在回放阶段同样同步，避免 session/load 丢失引擎声明的模型与模式
		if (update.sessionUpdate === "config_option_update") {
			this.applyConfigOptions(update.configOptions);
			if (Array.isArray(update.modes)) this.mergeDeclaredModes(update.modes);
		} else if (update.sessionUpdate === "current_mode_update") {
			const mode = update.mode ?? update.currentModeId ?? update.modeId;
			if (typeof mode === "string" && mode) this.mergeDeclaredModes([mode]);
		}
	}

	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {
		const model = this.model.replace(/^qoder-acp\//, "");
		if (model && model !== "default") {
			await this.trySetConfigOption(connection, sessionId, "model", model);
			await this.trySetSessionModel(connection, sessionId, model);
		}

		const engineMode = engineModeFor(this.currentPermissionMode());
		if (engineMode) {
			await this.trySetSessionMode(connection, sessionId, engineMode);
		}

		// 仅在显式设置过思考档位时下发，避免覆盖引擎默认策略
		if (this.thinkingLevelExplicit && this.thinkingLevel) {
			await this.trySetConfigOption(connection, sessionId, "thought_level", this.thinkingLevel);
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
		// 若已有保活连接，尽量即时下发 session/set_mode（失败忽略，下一轮 configureSession 仍会同步）
		const run = this.getActiveAcpRun();
		if (run && run.sessionId && run.connection.isAlive()) {
			void this.trySetSessionMode(run.connection, run.sessionId, engineModeFor(mode)).catch(() => undefined);
		}
	}

	override async listModels(): Promise<DriverModelInfo[]> {
		return [
			{ id: "default", name: "Qoder default", provider: "qoder-acp" },
			...this.cachedModels.filter((model) => model.id !== "default"),
		];
	}

	override async setModel(modelId: string): Promise<void> {
		const next = (modelId || "default").replace(/^qoder-acp\//, "");
		this.model = next || "default";
	}

	override setThinkingLevel(level: string): void {
		if (!level || !(QODER_THINKING_LEVELS as readonly string[]).includes(level)) return;
		this.thinkingLevel = level;
		this.thinkingLevelExplicit = true;
	}

	getDefaultThinkingLevel(): string {
		return QODER_DEFAULT_THINKING_LEVEL;
	}

	override getSupportedThinkingLevels(): string[] {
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
		return realTarget;
	}

	private async readTextFile(params: Record<string, any>, ctx: AcpRequestContext): Promise<{ content: string }> {
		if (typeof params.sessionId === "string" && params.sessionId && params.sessionId !== ctx.sessionId) {
			throw new AcpRpcError("fs/read_text_file sessionId mismatch", -32602);
		}
		const target = this.resolveInsideWorkspace(params.path);
		const info = await stat(target);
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
		await mkdir(parentDir, { recursive: true });
		// 写入前再次校验真实父目录与目标，收窄 TOCTOU 窗口
		if (!isInsideRoots(parentDir, [this.cwd], this.cwd) || !isInsideRoots(target, [this.cwd], this.cwd)) {
			throw new AcpRpcError(`Target path escaped session workspace: ${params.path}`, -32602);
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

	override async dispose(): Promise<void> {
		// best-effort 通知引擎关闭会话（短超时等待发出，避免立刻杀进程导致报文丢失）
		const run = this.getActiveAcpRun();
		if (run && run.sessionId && !run.connection.isClosed) {
			await run.connection.request("session/close", { sessionId: run.sessionId }, 300).catch(() => undefined);
		}
		await super.dispose();
	}
}
