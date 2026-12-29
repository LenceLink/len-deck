import { createRequire } from "node:module";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bilingual } from "../i18n.js";
import {
	resolveProviderCredential,
	listCustomModelsFromConfig,
	isModelProtocolSupportedByEngine,
} from "../model-resolver.js";
import { assertModelProviderEnabled } from "../model-provider-guard.js";
import { sleep } from "../async-utils.js";
import { spawnChildPiped, type SpawnedChild } from "../spawn-child.js";
import { createLogger } from "../logger.js";

const log = createLogger("dsh-client");

const require = createRequire(import.meta.url);

/**
 * stdout 行缓冲上限（字符数）：单条 JSON-RPC 消息正常远小于此值，
 * 超过只可能是异常子进程在刷非换行输出（会把字符串无限拼接直到 OOM）。
 */
const MAX_STDOUT_BUFFER_CHARS = 32 * 1024 * 1024;

export class DshRpcError extends Error {
	readonly code?: number;
	readonly data?: unknown;
	constructor(message: string, code?: number, data?: unknown) {
		super(message);
		this.name = "DshRpcError";
		this.code = code;
		this.data = data;
	}
}

export class DshTransportError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DshTransportError";
	}
}

export function loadDeepSeekKey(agentDir?: string): string | undefined {
	try {
		const auth = JSON.parse(
			readFileSync(join(agentDir ?? join(homedir(), ".pi", "agent"), "auth.json"), "utf8"),
		) as Record<string, unknown>;
		const ds = auth.deepseek as Record<string, unknown> | undefined;
		const key = ds?.key ?? auth.deepseek;
		return typeof key === "string" && key ? key : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 读取 models.json 中 DSH 支持的自定义模型，生成带 inputModalities 的 DSH catalog JSON，
 * 避免自定义网关/中转模型因未命中内置 deepseek-flash 而被 dsh-llm 默认降级为纯文本。
 */
export function buildDshCatalogModelsEnv(agentDir?: string): string | undefined {
	let custom: ReturnType<typeof listCustomModelsFromConfig> = [];
	try {
		custom = listCustomModelsFromConfig(agentDir, (entry) => isModelProtocolSupportedByEngine("dsh", entry));
	} catch {
		return undefined;
	}
	if (custom.length === 0) return undefined;

	// 保留 DSH 内置默认模型条目，避免覆盖后丢失官方默认能力定义
	const catalogMap = new Map<string, Record<string, unknown>>([
		[
			"deepseek-flash",
			{
				id: "deepseek-flash",
				name: "DeepSeek-V4.1-Flash",
				contextWindow: 1_000_000,
				inputModalities: ["text", "image"],
				systemPromptUpdate: "in-history",
				toolUpdate: "addition-only",
			},
		],
		[
			"deepseek-v4-pro",
			{
				id: "deepseek-v4-pro",
				name: "DeepSeek-V4-Pro",
				contextWindow: 1_000_000,
			},
		],
	]);

	for (const c of custom) {
		const id = c.modelId.trim();
		if (!id) continue;
		const existing = catalogMap.get(id);
		const modalities = c.vision ? ["text", "image"] : ["text"];
		if (existing) {
			catalogMap.set(id, {
				...existing,
				...(c.name ? { name: c.name } : {}),
				inputModalities: modalities,
			});
		} else {
			catalogMap.set(id, {
				id,
				...(c.name ? { name: c.name } : {}),
				inputModalities: modalities,
			});
		}
	}

	return JSON.stringify([...catalogMap.values()]);
}

export interface DshRuntimeOptions {
	beforeStart?: (cwd: string) => void;
	onStopping?: () => void;
	cwd: string;
	provider?: string;
	model?: string;
	modelProvider?: string;
	maxTokens?: number;
	sessionRoot?: string;
	dataDir?: string;
	agentDir?: string;
	launcher?: string;
	env?: Record<string, string | undefined>;
	jsonrpcEntry?: string;
}

interface PendingRequest {
	resolve: (v: unknown) => void;
	reject: (e: Error) => void;
}

export interface DshAgentPreset {
	id: string;
	trust: "system" | "user";
	isDefault: boolean;
	name?: string;
	description?: string;
	order?: number;
	broken?: string;
}

export class DshRuntime {
	cwd: string;
	provider: string;
	model: string;
	modelProvider?: string;
	maxTokens?: number;
	private sessionRoot?: string;
	private dataDir?: string;
	private agentDir?: string;
	private launcher: string;
	env: Record<string, string | undefined>;
	private jsonrpcEntry: string;

	private proc: ChildProcessWithoutNullStreams | null = null;
	private stopProc: SpawnedChild["stop"] | null = null;
	private readonly beforeStart?: (cwd: string) => void;
	private readonly onStopping?: () => void;
	private startPromise: Promise<void> | null = null;
	/** 重启串行链：并发的 restart() 排队执行，避免重复 kill/spawn 竞态。 */
	private restartSerial: Promise<void> | null = null;
	private buffer = "";
	private nextId = 1;
	private writeChain: Promise<void> = Promise.resolve();
	private pending = new Map<number, PendingRequest>();
	private notificationHandler: ((method: string, params: unknown) => void) | null = null;
	private stderrTail = "";
	private closed = false;
	private disposed = false;
	private initialized = false;
	private inRestart = false;

	private readonly debugEnabled = process.env.PI_WEB_DSH_DEBUG === "1";
	private debug(...args: unknown[]): void {
		if (this.debugEnabled) console.error("[dsh:client]", ...args);
	}

	onExit: ((code: number | null, signal: string | null, intentional: boolean) => void) | null = null;

	onStarted: (() => void) | null = null;

	constructor(opts: DshRuntimeOptions) {
		this.beforeStart = opts.beforeStart;
		this.onStopping = opts.onStopping;
		this.cwd = resolve(opts.cwd);
		this.provider = opts.provider ?? "deepseek-official";
		this.model = opts.model ?? "deepseek-v4-flash";
		this.modelProvider =
			opts.modelProvider ??
			(opts.model && opts.model.includes("/") ? opts.model.slice(0, opts.model.indexOf("/")) : undefined);
		this.maxTokens = opts.maxTokens;
		this.sessionRoot = opts.sessionRoot;
		this.dataDir = opts.dataDir;
		this.agentDir = opts.agentDir;
		this.launcher = opts.launcher ?? join(dirname(fileURLToPath(import.meta.url)), "runtime", "launcher.mjs");
		this.jsonrpcEntry =
			opts.jsonrpcEntry ??
			(() => {
				try {
					return require.resolve("@deepseek-ai/dsh-sdk-jsonrpc-server");
				} catch {
					return join(
						resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
						"node_modules",
						"@deepseek-ai",
						"dsh-sdk-jsonrpc-server",
						"lib",
						"index.js",
					);
				}
			})();
		this.env = opts.env ?? {};
	}

	get alive(): boolean {
		return !!this.proc && this.proc.exitCode === null;
	}

	get running(): boolean {
		return this.alive;
	}

	resolveRuntimeConfig(): {
		env: NodeJS.ProcessEnv;
		activeProvider: string;
		bareModelId: string;
	} {
		let activeProvider = this.modelProvider;
		let bareModelId = this.model;
		if (this.model.includes("/")) {
			const slashIdx = this.model.indexOf("/");
			if (!activeProvider) {
				activeProvider = this.model.slice(0, slashIdx);
			}
			bareModelId = this.model.slice(slashIdx + 1);
		}
		if (!activeProvider) {
			activeProvider = "deepseek";
		}

		// 已关闭服务商的模型一律不许连出去：DSH 运行时靠这里的凭据启动。
		assertModelProviderEnabled(activeProvider, this.agentDir);

		const cred = resolveProviderCredential(this.agentDir, activeProvider);
		const deepseekKey = loadDeepSeekKey(this.agentDir);
		const resolvedKey = cred.apiKey || (activeProvider === "deepseek" ? deepseekKey : undefined);
		const resolvedBaseUrl = cred.baseUrl;

		const env: NodeJS.ProcessEnv = {
			...process.env,
			DSH_CWD: this.cwd,
			...this.env,
		};
		if (this.sessionRoot) env.DSH_SESSION_ROOT = this.sessionRoot;
		if (this.dataDir) env.PI_WEB_DSH_DATA_DIR = this.dataDir;
		if (resolvedKey && !this.env.DEEPSEEK_API_KEY && !env.DEEPSEEK_API_KEY) {
			env.DEEPSEEK_API_KEY = resolvedKey;
		}
		if (resolvedBaseUrl && !this.env.DEEPSEEK_BASE_URL && !env.DEEPSEEK_BASE_URL) {
			env.DEEPSEEK_BASE_URL = resolvedBaseUrl;
		}
		if (!this.env.PI_WEB_DSH_MODELS_JSON && !env.PI_WEB_DSH_MODELS_JSON) {
			const modelsJson = buildDshCatalogModelsEnv(this.agentDir);
			if (modelsJson) env.PI_WEB_DSH_MODELS_JSON = modelsJson;
		}
		env.PI_WEB_DSH_JSONRPC_ENTRY = this.jsonrpcEntry;

		return { env, activeProvider, bareModelId };
	}

	getStderrTail(): string {
		return this.stderrTail;
	}

	start(): Promise<void> {
		// 重启串行链未完成时等待它收口后再按最新配置启动，避免与 restart() 并发重复 spawn；
		// 仅由 doRestart 内部调用自身 start() 时绕过等待，保留可 spy/覆写的公开入口。
		if (this.restartSerial && !this.inRestart) {
			const pending = this.restartSerial;
			return pending.catch(() => {}).then(() => this.start());
		}
		return this.startInternal();
	}

	/** 内部启动（不等待 restartSerial，供 restart 自身调用）。 */
	private startInternal(): Promise<void> {
		this.beforeStart?.(this.cwd);
		if (this.disposed) {
			return Promise.reject(new DshTransportError(bilingual("client has been disposed", "客户端已销毁")));
		}
		if (this.alive && this.initialized) return Promise.resolve();
		if (!this.startPromise) {
			this.startPromise = this.doStart().finally(() => {
				this.startPromise = null;
			});
		}
		return this.startPromise;
	}

	private async doStart(): Promise<void> {
		if (!existsSync(this.launcher)) {
			throw new DshTransportError(bilingual(`launcher missing: ${this.launcher}`, `launcher 不存在: ${this.launcher}`));
		}
		if (!existsSync(this.jsonrpcEntry)) {
			throw new DshTransportError(
				bilingual(
					`dsh-sdk-jsonrpc-server is not installed (missing ${this.jsonrpcEntry}). Run npm i (see docs/dsh-engine.md for the pinned version family) first`,
					`dsh-sdk-jsonrpc-server 未安装（缺 ${this.jsonrpcEntry}）。请先 npm i（版本族见 docs/dsh-engine.md）`,
				),
			);
		}
		const { env, bareModelId } = this.resolveRuntimeConfig();

		this.closed = false;
		this.buffer = "";
		this.pending.clear();
		this.stderrTail = "";

		const child = spawnChildPiped({
			cmd: process.execPath,
			args: [this.launcher],
			env,
		});
		this.proc = child.child;
		this.stopProc = child.stop;
		const spawned = child.child;

		spawned.stdout.setEncoding("utf8");
		spawned.stdout.on("data", (chunk: string) => this._onData(chunk));
		spawned.stderr.setEncoding("utf8");
		spawned.stderr.on("data", (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-4000);
		});
		spawned.on("error", (err) => {
			if (this.proc !== spawned) return;
			log.error("dsh.runtime_spawn_error", { cwd: this.cwd, model: this.model, error: err.message });
			this.failPending(
				new DshTransportError(bilingual(`runtime failed to start: ${err.message}`, `runtime 启动失败: ${err.message}`)),
			);
		});
		spawned.on("exit", (code, signal) => {
			if (this.proc !== spawned) return;
			const intentional = this.closed;
			this.debug("exit", { code, signal, intentional });
			const stderrSnippet = this.stderrTail.trim().slice(-2000);
			if (!intentional) {
				log.error("dsh.runtime_unexpected_exit", {
					cwd: this.cwd,
					model: this.model,
					code,
					signal,
					stderr: stderrSnippet.slice(-500),
				});
			}
			const err = new DshTransportError(
				bilingual(
					`DSH runtime exited (code=${code} signal=${signal}) stderr: ${stderrSnippet}`,
					`DSH runtime 已退出 (code=${code} signal=${signal}) stderr: ${stderrSnippet}`,
				),
			);
			this.failPending(err);
			this.initialized = false;
			this.onExit?.(code, signal, intentional);
		});

		try {
			await this._request("initialize", {
				cwd: this.cwd,
				provider: this.provider,
				model: bareModelId,
				...(this.maxTokens ? { maxTokens: this.maxTokens } : {}),
			});
		} catch (err) {
			console.error(
				`[dsh] initialize 失败 (model=${bareModelId} cwd=${this.cwd}): ${(err as Error).message}` +
					(this.stderrTail ? `\n  launcher stderr: ${this.stderrTail.slice(-600)}` : ""),
			);
			log.error("dsh.initialize_failed", {
				cwd: this.cwd,
				model: bareModelId,
				error: (err as Error).message,
				stderr: this.stderrTail.trim().slice(-500),
			});
			void this.kill();
			throw err;
		}
		this.initialized = true;
		this.onStarted?.();
	}

	private failPending(err: Error): void {
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
	}

	private _onData(chunk: string): void {
		this.buffer += chunk;
		if (this.buffer.length > MAX_STDOUT_BUFFER_CHARS) {
			// 超限：清空缓冲、拒绝所有在途请求并断开，避免异常子进程把进程内存吃满
			console.warn(
				`[dsh:client] stdout buffer exceeded ${MAX_STDOUT_BUFFER_CHARS} chars without a complete line; dropping runtime`,
			);
			log.error("dsh.stdout_overflow", { cwd: this.cwd, model: this.model, limit: MAX_STDOUT_BUFFER_CHARS });
			this.buffer = "";
			this.failPending(
				new DshTransportError(
					bilingual(
						`DSH runtime stdout exceeded ${MAX_STDOUT_BUFFER_CHARS} chars without a complete line`,
						`DSH 运行时 stdout 超过 ${MAX_STDOUT_BUFFER_CHARS} 字符仍未输出完整行`,
					),
				),
			);
			void this.kill();
			return;
		}
		let idx: number;
		while ((idx = this.buffer.indexOf("\n")) !== -1) {
			const line = this.buffer.slice(0, idx).trim();
			this.buffer = this.buffer.slice(idx + 1);
			if (!line) continue;
			let msg: {
				id?: unknown;
				method?: string;
				params?: unknown;
				result?: unknown;
				error?: { message?: string; code?: number; data?: unknown };
			};
			try {
				msg = JSON.parse(line);
			} catch (err) {
				log.debug("dsh.decode_error", { cwd: this.cwd, preview: line.slice(0, 200), error: (err as Error).message });
				continue;
			}
			if (msg.id !== undefined && msg.id !== null) {
				const p = this.pending.get(msg.id as number);
				if (!p) continue;
				this.pending.delete(msg.id as number);
				if (msg.error) {
					p.reject(new DshRpcError(msg.error.message ?? "rpc error", msg.error.code, msg.error.data));
				} else {
					p.resolve(msg.result ?? {});
				}
				continue;
			}
			if (msg.method && this.notificationHandler) {
				this.debug("<-", msg.method);
				this.notificationHandler(msg.method, msg.params ?? {});
			}
		}
	}

	private _request(method: string, params: unknown, timeoutMs = 120_000): Promise<unknown> {
		const id = this.nextId++;
		this.debug("->", method, JSON.stringify(params)?.slice(0, 200));
		return new Promise((resolve2, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				log.warn("dsh.request_timeout", { method, timeoutMs, cwd: this.cwd, model: this.model });
				reject(new DshTransportError(bilingual(`Request ${method} timed out`, `请求 ${method} 超时`)));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve2(v);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			void this._write({ jsonrpc: "2.0", id, method, params }).catch((err) => {
				const pending = this.pending.get(id);
				if (!pending) return;
				this.pending.delete(id);
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	/**
	 * 写侧背压控制（E-04）：串行写入 stdin，当 write() 返回 false 时等待 drain（或 close/error 退出），
	 * 防止子进程消费慢时 Node 内存写缓冲无界膨胀。
	 */
	private _write(msg: unknown): Promise<void> {
		const payload = JSON.stringify(msg) + "\n";
		const task = this.writeChain.then(async () => {
			const proc = this.proc;
			if (!proc || proc.stdin.destroyed || !proc.stdin.writable) {
				throw new DshTransportError(bilingual("runtime not started", "runtime 未启动"));
			}
			const ok = proc.stdin.write(payload);
			if (ok) return;
			this.debug("stdin buffer full, awaiting drain");
			await new Promise<void>((resolveDrain, rejectDrain) => {
				const stdin = proc.stdin;
				const cleanup = () => {
					stdin.off("drain", onDrain);
					stdin.off("close", onClose);
					stdin.off("error", onError);
				};
				const onDrain = () => {
					cleanup();
					resolveDrain();
				};
				const onClose = () => {
					cleanup();
					rejectDrain(new DshTransportError(bilingual("runtime stdin closed", "runtime 标准输入已关闭")));
				};
				const onError = (err: Error) => {
					cleanup();
					rejectDrain(err);
				};
				stdin.once("drain", onDrain);
				stdin.once("close", onClose);
				stdin.once("error", onError);
			});
		});
		this.writeChain = task.catch(() => {});
		return task;
	}

	async prompt(sessionId: string, contentBlocks: unknown[]): Promise<string> {
		await this.start();
		const res = (await this._request("session/prompt", {
			sessionId,
			contentBlocks,
		})) as { messageId?: unknown };
		if (typeof res.messageId !== "string") {
			throw new DshTransportError(
				bilingual("session/prompt did not return a messageId", "session/prompt 未返回 messageId"),
			);
		}
		return res.messageId;
	}

	onNotification(handler: (method: string, params: unknown) => void): void {
		this.notificationHandler = handler;
	}

	async goalSet(sessionId: string, objective: string, maxGoalRounds?: number): Promise<unknown> {
		await this.start();
		return this._request("goal/set", {
			sessionId,
			objective,
			...(maxGoalRounds && maxGoalRounds > 0 ? { maxGoalRounds } : {}),
		});
	}

	async goalGet(sessionId: string): Promise<unknown> {
		await this.start();
		return this._request("goal/get", { sessionId });
	}

	async goalClear(sessionId: string): Promise<unknown> {
		await this.start();
		return this._request("goal/clear", { sessionId });
	}

	async goalResume(sessionId: string): Promise<unknown> {
		await this.start();
		return this._request("goal/resume", { sessionId });
	}

	async listModels(
		provider = "deepseek-official",
	): Promise<{ models: { id: string; name?: string; inputModalities?: string[] }[]; error?: string }> {
		await this.start();
		return this._request("model/list", { provider }) as Promise<{
			models: { id: string; name?: string; inputModalities?: string[] }[];
			error?: string;
		}>;
	}

	async attachmentSave(
		mediaType: string,
		data: string,
		name?: string,
	): Promise<{ ref?: { attachmentId: string; mediaType: string } }> {
		await this.start();
		return this._request("attachment/save", {
			mediaType,
			data,
			...(name ? { name } : {}),
		}) as Promise<{ ref?: { attachmentId: string; mediaType: string } }>;
	}

	async attachmentRead(ref: { attachmentId: string; mediaType: string }): Promise<{ mediaType: string; data: string }> {
		await this.start();
		return this._request("attachment/read", { ref }) as Promise<{ mediaType: string; data: string }>;
	}

	async answerQuestion(
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
	): Promise<unknown> {
		await this.start();
		return this._request("question/answer", { id, answers, ...(cancelled ? { cancelled: true } : {}) });
	}

	async syncTools(
		tools: { name: string; description: string; parameters?: Record<string, unknown> }[],
	): Promise<{ registered: string[]; count: number }> {
		await this.start();
		return this._request("tools/sync", { tools }) as Promise<{ registered: string[]; count: number }>;
	}

	async listTools(): Promise<{ tools: { name: string; description: string; parameters?: unknown }[] }> {
		await this.start();
		return this._request("tools/list", {}) as Promise<{
			tools: { name: string; description: string; parameters?: unknown }[];
		}>;
	}

	async inspectPrompt(sessionId?: string): Promise<{
		prompt: string;
		sections: { name: string; text: string; chars: number }[];
		contexts: { name: string; text: string; chars: number }[];
		tools: { name: string; description?: string; parameters?: unknown }[];
		error?: string;
	}> {
		await this.start();
		return this._request("prompt/inspect", sessionId ? { sessionId } : {}) as Promise<{
			prompt: string;
			sections: { name: string; text: string; chars: number }[];
			contexts: { name: string; text: string; chars: number }[];
			tools: { name: string; description?: string; parameters?: unknown }[];
			error?: string;
		}>;
	}

	async toolsCallResult(id: string, result: string, isError?: boolean): Promise<unknown> {
		await this.start();
		return this._request("tools/call-result", { id, result, ...(isError ? { isError: true } : {}) });
	}

	async invokeTool(
		name: string,
		args?: Record<string, unknown>,
	): Promise<{ ok: boolean; value?: unknown; error?: string }> {
		await this.start();
		return this._request("tools/invoke", { name, args }) as Promise<{ ok: boolean; value?: unknown; error?: string }>;
	}

	async listSkills(): Promise<{
		skills: { name: string; description: string; invocation?: string }[];
		error?: string;
	}> {
		await this.start();
		return this._request("skills/list", {}) as Promise<{
			skills: { name: string; description: string; invocation?: string }[];
			error?: string;
		}>;
	}

	async setDisabledSkills(skills: string[]): Promise<{ disabled: string[] }> {
		await this.start();
		return this._request("skills/set-disabled", { skills }) as Promise<{ disabled: string[] }>;
	}

	async listPresets(): Promise<{
		presets: DshAgentPreset[];
		defaultPreset: string;
		authorable: boolean;
		unavailable?: boolean;
		error?: string;
	}> {
		await this.start();
		return this._request("preset/list", {}) as Promise<{
			presets: DshAgentPreset[];
			defaultPreset: string;
			authorable: boolean;
			unavailable?: boolean;
			error?: string;
		}>;
	}

	async assignPreset(sessionId: string, preset: string): Promise<{ ok: boolean }> {
		await this.start();
		return this._request("preset/assign", { sessionId, preset }) as Promise<{ ok: boolean }>;
	}

	async selectPreset(
		sessionId: string,
		preset: string,
	): Promise<{ ok: boolean; preset?: string; code?: string; message?: string }> {
		await this.start();
		return this._request("preset/select", { sessionId, preset }) as Promise<{
			ok: boolean;
			preset?: string;
			code?: string;
			message?: string;
		}>;
	}

	async getPermission(sessionId: string): Promise<{
		options: { value: string; name: string; description?: string }[];
		currentValue: string;
	}> {
		await this.start();
		return this._request("permission/get", { sessionId }) as Promise<{
			options: { value: string; name: string; description?: string }[];
			currentValue: string;
		}>;
	}

	async setPermission(
		sessionId: string,
		preset: string,
	): Promise<{
		ok: boolean;
		preset?: string;
		code?: string;
		message?: string;
		options?: { value: string; name: string; description?: string }[];
		currentValue?: string;
	}> {
		await this.start();
		return this._request("permission/set", { sessionId, preset }) as Promise<{
			ok: boolean;
			preset?: string;
			code?: string;
			message?: string;
			options?: { value: string; name: string; description?: string }[];
			currentValue?: string;
		}>;
	}

	/** 退役保护入口：由 `guardDisposable(runtime)` 包裹，调用后该 runtime 记入退役集合。 */
	async dispose(): Promise<void> {
		await this.close();
	}

	async close(): Promise<void> {
		if (this.disposed) return;
		this.onStopping?.();
		this.disposed = true;
		this.closed = true;
		const proc = this.proc;
		const stopProc = this.stopProc;
		if (!proc || proc.exitCode !== null) {
			this.proc = null;
			this.stopProc = null;
			return;
		}
		try {
			await this._request("shutdown", {}, 2000);
		} catch {}
		try {
			proc.stdin.end();
		} catch {}
		await this._waitExit(proc, 1500);
		if (proc.exitCode === null) {
			if (stopProc) {
				// 优先通过 stopProc 终止整棵进程树（SIGTERM -> SIGKILL），避免孤儿孙进程残留
				await stopProc().catch(() => {});
			} else {
				try {
					proc.kill("SIGTERM");
				} catch {}
				await this._waitExit(proc, 1500);
				if (proc.exitCode === null) {
					try {
						proc.kill("SIGKILL");
					} catch {}
				}
			}
		}
		this.proc = null;
		this.stopProc = null;
	}

	private _waitExit(proc: ChildProcess, ms: number): Promise<void> {
		return new Promise((r) => {
			const t = setTimeout(r, ms);
			proc.once("exit", () => {
				clearTimeout(t);
				r();
			});
		});
	}

	async kill(): Promise<void> {
		this.onStopping?.();
		const proc = this.proc;
		this.debug("kill", { pid: proc?.pid });
		this.closed = true;
		if (!proc || proc.exitCode !== null) {
			this.proc = null;
			return;
		}
		const pid = proc.pid;
		if (pid === undefined) {
			this.proc = null;
			this.stopProc = null;
			return;
		}
		this.proc = null;
		const stop = this.stopProc;
		this.stopProc = null;
		this.failPending(new DshTransportError(bilingual("runtime killed (interrupt)", "运行时已被终止（中断）")));
		try {
			// 整棵树收口到单源 stop()（Windows taskkill /T /F、POSIX 进程组）；仍保留 1.5s 上限。
			const stopTree = async () => {
				if (stop) await stop({ timeoutMs: 2000 });
			};
			if (process.platform === "win32") {
				await new Promise<void>((resolve) => {
					let settled = false;
					const done = () => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						resolve();
					};
					const timer = setTimeout(done, 1500);
					void stopTree().then(done, done);
				});
			} else {
				await stopTree();
			}
		} catch {
			// stop() 自己吞掉杀进程的失败；这里只保留「不抛」语义。
		}
	}

	async restart(newModel?: string, newProvider?: string, cwd?: string): Promise<void> {
		// 提前更新目标 model/provider/cwd：并发 start()/restart() 立刻看到新配置，不再以旧参数启动。
		this.beforeStart?.(cwd ? resolve(cwd) : this.cwd);
		if (newModel) {
			this.model = newModel;
			if (newModel.includes("/")) {
				this.modelProvider = newModel.slice(0, newModel.indexOf("/"));
			}
		}
		if (cwd) this.cwd = resolve(cwd);
		if (newProvider) {
			if (newProvider === "deepseek-official") {
				this.provider = newProvider;
			} else {
				this.modelProvider = newProvider;
			}
		}
		const forceStart = cwd !== undefined;
		const prev = this.restartSerial;
		const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() => this.doRestart(forceStart));
		this.restartSerial = run;
		void run
			.finally(() => {
				if (this.restartSerial === run) this.restartSerial = null;
			})
			.catch(() => {});
		return run;
	}

	private async doRestart(forceStart: boolean): Promise<void> {
		// 先等在途 start 收口，再 kill 旧进程，避免与 doStart 竞态留下重复子进程。
		const pendingStart = this.startPromise;
		if (pendingStart) await pendingStart.catch(() => {});
		const wasAlive = this.alive;
		this.debug("restart", { model: this.model, provider: this.modelProvider, wasAlive });
		if (wasAlive) {
			await this.kill();
			await sleep(150);
		}
		this.initialized = false;
		if (wasAlive || forceStart) {
			this.inRestart = true;
			try {
				await this.start();
			} finally {
				this.inRestart = false;
			}
		}
	}

	get stderr(): string {
		return this.stderrTail;
	}
}
