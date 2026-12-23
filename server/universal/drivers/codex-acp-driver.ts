import type { AgentCapabilities, DriverModelInfo } from "../driver-base.js";
import {
	AcpAgentDriver,
	ensureAcpAdapterLaunch,
	hasAcpAdapterAvailable,
	resolveAcpAdapterLaunch,
	type AcpAdapterFlavor,
	type AcpConnection,
	type AcpInitializeResult,
	type AcpLaunchSpec,
} from "../acp/index.js";
import {
	isProtocolSupportedByEngine,
	readModelsJson,
	resolveModelProtocol,
	resolveProviderCredential,
} from "../../model-resolver.js";
import { assertModelProviderEnabled } from "../../model-provider-guard.js";
import { startModelRewriteProxy, type ModelRewriteProxy } from "../acp/model-rewrite-proxy.js";
import { CodexDriver, type CodexDriverOptions } from "./codex.js";
import { createLogger } from "../../logger.js";

const codexAcpLog = createLogger("driver-codex-acp");

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

const CODEX_ACP_CANDIDATES = ["codex-acp"] as const;
const CODEX_ACP_INSTALL_PACKAGE = "@agentclientprotocol/codex-acp";
const CODEX_ACP_PACKAGES = [CODEX_ACP_INSTALL_PACKAGE, "@zed-industries/codex-acp"] as const;
const CODEX_ACP_INSTALL_HINT = `npm i -g ${CODEX_ACP_INSTALL_PACKAGE}`;

/**
 * codex-acp 的四档 agent mode（`AgentMode.all()`）。默认档是它自己的 `DEFAULT_AGENT_MODE = agent`
 * （"Auto review"：workspace-write 沙盒 + 无网络 + 仅对可疑动作提问）。
 */
const CODEX_PERMISSION_MODES = ["read-only", "workspace-write", "agent", "agent-full-access"] as const;
const CODEX_DEFAULT_PERMISSION_MODE = "agent";

/** 进程级记住 UI 选择的模式（与 claude-code / codebuddy / agy 驱动一致：单全局设置）。 */
let codexPermissionMode: string | null = null;

/** 当前生效模式：UI 覆盖 > codex-acp 自身的 INITIAL_AGENT_MODE 环境变量 > 默认 agent。 */
export function currentCodexPermissionMode(): string {
	const raw = (codexPermissionMode ?? process.env.INITIAL_AGENT_MODE ?? CODEX_DEFAULT_PERMISSION_MODE).trim();
	return (CODEX_PERMISSION_MODES as readonly string[]).includes(raw) ? raw : CODEX_DEFAULT_PERMISSION_MODE;
}

/**
 * 写入 UI 选择的模式；null 用于重置回落到 env/默认值（单测与跨引擎全局设置共用）。
 * 非法值直接忽略，避免 UI 显示值与实际下发值不一致。
 */
export function setCodexPermissionMode(mode: string | null): void {
	if (mode !== null && !(CODEX_PERMISSION_MODES as readonly string[]).includes(mode)) return;
	codexPermissionMode = mode;
}

export const CODEX_PERMISSION_MODE_OPTIONS = [...CODEX_PERMISSION_MODES];

export interface CodexAcpDriverOptions extends CodexDriverOptions {
	/** Explicit path to the Codex ACP adapter binary (`codex-acp`). */
	acpExecutablePath?: string;
	/** Automatically install `@agentclientprotocol/codex-acp` via `npm i -g` when missing (default: false). */
	autoInstall?: boolean;
}

export function hasCodexAcpAdapter(options: { executablePath?: string; cwd?: string } = {}): boolean {
	return hasAcpAdapterAvailable({
		label: "Codex ACP",
		candidates: CODEX_ACP_CANDIDATES,
		packageNames: CODEX_ACP_PACKAGES,
		executablePath: options.executablePath,
		cwd: options.cwd,
		installHint: CODEX_ACP_INSTALL_HINT,
	});
}

export class CodexAcpDriver extends AcpAgentDriver {
	readonly id = "codex";
	readonly name = "Codex";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		nativeAskUser: true,
		supportsSubagents: true,
		mcpTransport: "http",
		systemPromptChannel: "turn-prefix",
	};

	private readonly catalog: CodexDriver;
	private model = "default";
	private thinkingLevel = "medium";
	private activeProxy: ModelRewriteProxy | null = null;

	constructor(
		cwd: string,
		private readonly options: CodexAcpDriverOptions = {},
	) {
		super(cwd, options);
		this.catalog = new CodexDriver(cwd, options);
	}

	protected override get acpLabel(): string {
		return "Codex ACP";
	}

	/** 适配器异步问卷投递标记由方言识别，基类不再硬编码引擎字段。 */
	protected override get adapterFlavor(): AcpAdapterFlavor {
		return {
			isAsyncElicitation: (params) => params?._meta?.codex?.delivery === "async",
		};
	}

	protected override getCurrentModel(): string {
		return this.model;
	}

	private adapterOptions(cwd: string) {
		return {
			label: this.acpLabel,
			candidates: CODEX_ACP_CANDIDATES,
			packageNames: CODEX_ACP_PACKAGES,
			executablePath: this.options.acpExecutablePath ?? this.options.executablePath,
			cwd,
			installPackage: CODEX_ACP_INSTALL_PACKAGE,
			autoInstall: this.options.autoInstall,
			installHint: CODEX_ACP_INSTALL_HINT,
		};
	}

	private resolveCustomProvider(): {
		providerId: string;
		targetModel: string;
		baseUrl: string;
		headers: Record<string, string>;
		apiKey?: string;
	} | null {
		if (!this.model || this.model === "default" || !this.model.includes("/")) return null;
		const slash = this.model.indexOf("/");
		const providerId = this.model.slice(0, slash);
		const targetModel = this.model.slice(slash + 1);
		if (!providerId || providerId === "codex") return null;
		// 已关闭服务商的模型一律不许连出去：Codex ACP 靠这里的凭据启动。
		assertModelProviderEnabled(providerId, this.options.agentDir);
		const cred = this.options.agentDir ? resolveProviderCredential(this.options.agentDir, providerId) : { providerId };
		const providerRow = this.options.agentDir ? readModelsJson(this.options.agentDir).providers[providerId] : undefined;
		const api = typeof providerRow?.api === "string" ? providerRow.api : undefined;
		const protocol = resolveModelProtocol(api, providerId, targetModel);
		if (!isProtocolSupportedByEngine("codex", api, providerId, targetModel)) {
			throw new Error(
				`Codex ACP only supports openai-responses models (${this.model} uses ${protocol}). Switch to an openai-responses model or "default".`,
			);
		}
		const headers: Record<string, string> = { ...(cred.headers ?? {}) };
		if (cred.apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
			headers.Authorization = `Bearer ${cred.apiKey}`;
		}
		return {
			providerId,
			targetModel,
			baseUrl: cred.baseUrl || DEFAULT_OPENAI_BASE_URL,
			headers,
			...(cred.apiKey ? { apiKey: cred.apiKey } : {}),
		};
	}

	private buildEnv(): Record<string, string | undefined> | undefined {
		const custom = this.resolveCustomProvider();
		if (!custom?.apiKey) return undefined;
		return { OPENAI_API_KEY: custom.apiKey };
	}

	protected override resolveLaunch(cwd: string): AcpLaunchSpec {
		const launch = resolveAcpAdapterLaunch(this.adapterOptions(cwd));
		const env = this.buildEnv();
		return { file: launch.file, args: launch.args, ...(env ? { env } : {}) };
	}

	protected override async resolveLaunchAsync(cwd: string): Promise<AcpLaunchSpec> {
		const launch = await ensureAcpAdapterLaunch(this.adapterOptions(cwd));
		const env = this.buildEnv();
		return { file: launch.file, args: launch.args, ...(env ? { env } : {}) };
	}

	protected override async beforeSessionOpen(
		connection: AcpConnection,
		_initResult: AcpInitializeResult,
	): Promise<void> {
		const custom = this.resolveCustomProvider();
		if (!custom) return;
		if (this.activeProxy) {
			await this.activeProxy.close();
			this.activeProxy = null;
		}
		// codex-acp rejects arbitrary non-OpenAI model IDs in session/set_model.
		// Route through an ephemeral loopback proxy that rewrites `body.model` to the
		// user's real custom model while letting codex-acp keep its accepted model slot.
		const proxy = await startModelRewriteProxy({
			upstreamBaseUrl: custom.baseUrl,
			targetModel: custom.targetModel,
			headers: custom.headers,
		});
		this.activeProxy = proxy;
		await connection.request(
			"authenticate",
			{
				methodId: "gateway",
				_meta: {
					gateway: {
						baseUrl: proxy.baseUrl,
						headers: custom.headers,
						providerName: custom.providerId,
					},
				},
			},
			15_000,
		);
	}

	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {
		const custom = this.resolveCustomProvider();
		// When routed through the model-rewrite proxy, let codex-acp keep its valid
		// built-in model slot; the proxy rewrites `body.model` to `custom.targetModel`.
		if (!custom) {
			const targetModel = this.model.replace(/^codex\//, "");
			if (targetModel && targetModel !== "default") {
				let modelSet = false;
				try {
					await this.trySetSessionModel(connection, sessionId, targetModel);
					modelSet = true;
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					if (/modelId\[effort\]/i.test(msg)) {
						const effort = this.thinkingLevel || "medium";
						codexAcpLog.warn("model_select_fallback", { model: targetModel, effort, err: msg });
						await this.trySetSessionModel(connection, sessionId, `${targetModel}[${effort}]`).catch(() => undefined);
						modelSet = true;
					} else {
						throw err;
					}
				}
				await this.trySetConfigOption(connection, sessionId, "model", targetModel).catch(() => {
					if (!modelSet) throw new Error(`Failed to select model: ${targetModel}`);
				});
			}
		}
		if (this.thinkingLevel) {
			await this.trySetConfigOption(connection, sessionId, "reasoning_effort", this.thinkingLevel);
		}
		// codex-acp 不开常驻连接（复用连接会跳过 beforeSessionOpen，自定义 provider 的改写代理会失效），
		// 所以模式只能在每轮建好会话后下发；运行中切换从下一轮开始生效。
		await this.trySetSessionMode(connection, sessionId, currentCodexPermissionMode());
	}

	override permissionModeOptions(): string[] {
		return CODEX_PERMISSION_MODE_OPTIONS;
	}

	override currentPermissionMode(): string {
		return currentCodexPermissionMode();
	}

	override setPermissionMode(mode: string): void {
		setCodexPermissionMode(mode);
	}

	protected override async afterRunCleanup(): Promise<void> {
		if (this.activeProxy) {
			const proxy = this.activeProxy;
			this.activeProxy = null;
			await proxy.close();
		}
	}

	override async setModel(modelId: string): Promise<void> {
		this.model = modelId.replace(/^codex\//, "");
		await this.catalog.setModel(modelId);
		const supported = this.getSupportedThinkingLevels();
		if (supported.length > 0 && !supported.includes(this.thinkingLevel)) {
			this.thinkingLevel = supported.includes("medium") ? "medium" : supported[0];
		}
	}

	override setThinkingLevel(level: string): void {
		const valid = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
		this.thinkingLevel = valid.includes(level) ? level : "medium";
		this.catalog.setThinkingLevel(this.thinkingLevel);
	}

	override getSupportedThinkingLevels(): string[] {
		return this.catalog.getSupportedThinkingLevels();
	}

	override async listModels(): Promise<DriverModelInfo[]> {
		return this.catalog.listModels();
	}

	override async dispose(): Promise<void> {
		await super.dispose();
		await this.afterRunCleanup();
		await this.catalog.dispose();
	}
}
