import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { SpawnedChild } from "../../spawn-child.js";
import { createLogger } from "../../logger.js";

const acpLog = createLogger("acp-connection");
import type {
	AcpCancelMode,
	AcpClientCapabilities,
	AcpClientInfo,
	AcpInitializeOptions,
	AcpInitializeResult,
	AcpNotification,
	AcpRequestId,
	AcpServerRequest,
} from "./types.js";

export type {
	AcpInitializeOptions,
	AcpInitializeResult,
	AcpNotification,
	AcpRequestId,
	AcpServerRequest,
} from "./types.js";

const DEFAULT_PROTOCOL_VERSION = 1;

const DEFAULT_CLIENT_CAPABILITIES: AcpClientCapabilities = {
	elicitation: { form: {} },
	_meta: { elicitation: { form: {} }, "terminal-auth": true },
};

const DEFAULT_CLIENT_INFO: AcpClientInfo = {
	name: "keel",
	title: "Keel",
	version: "1.0.0",
};

const MAX_LINE_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 8_000;

export class AcpRpcError extends Error {
	constructor(
		message: string,
		readonly code: number,
		readonly data?: unknown,
	) {
		super(message);
		this.name = "AcpRpcError";
	}
}

interface PendingRequest {
	resolve: (value: any) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
}

export class AcpConnection {
	private readonly pending = new Map<AcpRequestId, PendingRequest>();
	private readonly controllers = new Set<AbortController>();
	private readonly requests = new Set<Promise<unknown>>();
	private nextId = 1;
	private buffer = "";
	private closed = false;
	private lastError?: Error;
	private stderr = "";
	private initResult?: AcpInitializeResult;
	private readonly decoder = new StringDecoder("utf8");
	readonly closedPromise: Promise<void>;
	private resolveClosed!: () => void;

	constructor(
		readonly child: ChildProcessWithoutNullStreams,
		private readonly spawned: SpawnedChild,
		private readonly label: string,
		private readonly onNotification: (notification: AcpNotification) => void,
		private readonly onRequest: (request: AcpServerRequest) => Promise<unknown>,
	) {
		this.closedPromise = new Promise<void>((resolve) => {
			this.resolveClosed = resolve;
		});
		child.stdin.on("error", (error) => this.close(error));
		child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			if (!this.closed) this.stderr = (this.stderr + chunk.toString()).slice(-MAX_STDERR_CHARS);
		});
		child.on("error", (error) => this.close(error));
		child.on("close", (code) => {
			const detail = this.stderr.trim();
			const hasPending = this.pending.size > 0;
			const fields = {
				label: this.label,
				code,
				stderrTail: detail.slice(-500),
				hasPending,
			};
			if (hasPending) acpLog.error("acp_process_closed", fields);
			else acpLog.warn("acp_process_closed", fields);
			const message = detail
				? `${this.label} exited before completion (${code}): ${detail}`
				: `${this.label} exited before completion (${code})`;
			this.close(new Error(message));
		});
	}

	get isClosed(): boolean {
		return this.closed;
	}

	get closeError(): Error | undefined {
		return this.lastError;
	}

	get stderrOutput(): string {
		return this.stderr;
	}

	get initializeResult(): AcpInitializeResult | undefined {
		return this.initResult;
	}

	/** 子进程 PID（未启动完成时为 undefined），供方言驱动做本地端口探测。 */
	get pid(): number | undefined {
		return this.child.pid;
	}

	/** 当前挂起中的 JSON-RPC 请求数量，供会话槽位判断常驻连接是否干净可复用。 */
	get pendingRequestCount(): number {
		return this.pending.size;
	}

	async initialize(options: AcpInitializeOptions = {}): Promise<AcpInitializeResult> {
		const protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
		const clientCapabilities = options.clientCapabilities ?? DEFAULT_CLIENT_CAPABILITIES;
		const clientInfo = options.clientInfo ?? DEFAULT_CLIENT_INFO;
		const result =
			(await this.request<AcpInitializeResult>(
				"initialize",
				{
					protocolVersion,
					clientCapabilities,
					clientInfo,
				},
				options.timeoutMs ?? 30_000,
			)) ?? {};
		if (typeof result.protocolVersion === "number" && result.protocolVersion !== protocolVersion) {
			throw new Error(`Unsupported ${this.label} protocol version: ${result.protocolVersion}`);
		}
		this.initResult = {
			...result,
			protocolVersion: result.protocolVersion ?? protocolVersion,
		};
		this.send({ method: "initialized" });
		return this.initResult;
	}

	request<T = any>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
		if (this.closed) return Promise.reject(this.closeError ?? new Error(`${this.label} is closed`));
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							this.pending.delete(id);
							reject(new Error(`${this.label} request timed out: ${method}`));
						}, timeoutMs)
					: undefined;
			timer?.unref();
			this.pending.set(id, { resolve, reject, timer });
			if (!this.send({ id, method, params })) {
				this.pending.delete(id);
				if (timer) clearTimeout(timer);
				reject(new Error(`${this.label} stdin is closed`));
			}
		});
	}

	notify(method: string, params?: unknown): boolean {
		return this.send(params === undefined ? { method } : { method, params });
	}

	respond(id: AcpRequestId, result: unknown): boolean {
		return this.send({ id, result });
	}

	respondError(id: AcpRequestId, message: string, code = -32000, data?: unknown): boolean {
		return this.send({
			id,
			error: {
				code,
				message,
				...(data !== undefined ? { data } : {}),
			},
		});
	}

	createQuestionController(): AbortController {
		const controller = new AbortController();
		this.controllers.add(controller);
		controller.signal.addEventListener("abort", () => this.controllers.delete(controller), { once: true });
		return controller;
	}

	finishQuestionController(controller: AbortController): void {
		this.controllers.delete(controller);
	}

	abortQuestions(): void {
		for (const controller of this.controllers) controller.abort();
		this.controllers.clear();
	}

	/**
	 * 等待所有服务端请求 handler 收尾，带超时保护：
	 * 某个 handler 卡死（如阻塞的文件 I/O）时最多等待 `timeoutMs`，避免 abort()/dispose() 永久挂起。
	 */
	async settleRequests(timeoutMs = 2000): Promise<void> {
		this.abortQuestions();
		if (timeoutMs <= 0) {
			await Promise.allSettled(this.requests);
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeoutPromise = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, timeoutMs);
			timer.unref?.();
		});
		try {
			await Promise.race([Promise.allSettled(this.requests), timeoutPromise]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	async cancel(sessionId: string, mode: AcpCancelMode = "request"): Promise<void> {
		if (!sessionId || this.closed) return;
		if (mode === "notification") {
			this.notify("session/cancel", { sessionId });
			return;
		}
		await this.request("session/cancel", { sessionId }, 2000).catch(() => undefined);
	}

	isAlive(): boolean {
		return (
			!this.closed &&
			this.child.exitCode == null &&
			!this.child.killed &&
			!this.child.stdin.destroyed &&
			!this.child.stdin.writableEnded
		);
	}

	async stop(): Promise<void> {
		if (!this.closed) {
			try {
				this.child.stdin.end();
			} catch {}
			try {
				await Promise.race([
					this.spawned.stop({ timeoutMs: 3000 }),
					new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, 3000);
						timer.unref();
					}),
				]);
			} finally {
				this.close(new Error(`${this.label} stopped`));
			}
		}
		await this.closedPromise;
	}

	close(error?: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.buffer = "";
		try {
			this.decoder.end();
		} catch {}
		this.lastError = error ?? new Error(this.stderr.trim() || `${this.label} closed`);
		this.abortQuestions();
		for (const entry of this.pending.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(this.lastError);
		}
		this.pending.clear();
		this.resolveClosed();
	}

	private send(message: Record<string, unknown>): boolean {
		if (this.closed || this.child.stdin.destroyed || this.child.stdin.writableEnded) return false;
		try {
			this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, () => {});
			return true;
		} catch {
			return false;
		}
	}

	private read(chunk: Buffer): void {
		if (this.closed) return;
		try {
			this.buffer += this.decoder.write(chunk);
			if (this.buffer.length > MAX_LINE_BUFFER_BYTES) throw new Error(`${this.label} event exceeds limit`);
			let newline: number;
			while ((newline = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, newline);
				this.buffer = this.buffer.slice(newline + 1);
				this.handle(line);
			}
		} catch (error) {
			this.close(error instanceof Error ? error : new Error(String(error)));
		}
	}

	private handle(line: string): void {
		if (!line.trim()) return;
		let message: Record<string, any>;
		try {
			message = JSON.parse(line);
		} catch {
			throw new Error(`Invalid ${this.label} JSON-RPC message`);
		}
		if (message.id !== undefined && message.method === undefined) {
			const entry = this.pending.get(message.id);
			if (!entry) return;
			this.pending.delete(message.id);
			if (entry.timer) clearTimeout(entry.timer);
			if (message.error) {
				const errObj = typeof message.error === "object" && message.error !== null ? message.error : {};
				const code = typeof errObj.code === "number" ? errObj.code : -32000;
				const baseMsg =
					typeof errObj.message === "string" && errObj.message ? errObj.message : `${this.label} request failed`;
				const detail =
					typeof errObj.data === "string" && errObj.data.trim()
						? errObj.data.trim()
						: errObj.data && typeof errObj.data === "object" && typeof (errObj.data as any).details === "string"
							? String((errObj.data as any).details).trim()
							: "";
				const errMsg = detail && !baseMsg.includes(detail) ? `${baseMsg}: ${detail}` : baseMsg;
				entry.reject(new AcpRpcError(errMsg, code, errObj.data));
			} else {
				entry.resolve(message.result);
			}
			return;
		}
		if (typeof message.method !== "string") return;
		const params = message.params && typeof message.params === "object" ? message.params : {};
		if (message.id !== undefined) {
			const handling = Promise.resolve()
				.then(() => this.onRequest({ id: message.id, method: message.method, params }))
				.then(
					(result) => {
						this.respond(message.id, result);
					},
					(error) => {
						const code = error instanceof AcpRpcError ? error.code : -32000;
						const msg = error instanceof Error ? error.message : `Unsupported ${this.label} request`;
						const data = error instanceof AcpRpcError ? error.data : undefined;
						this.respondError(message.id, msg, code, data);
					},
				);
			this.requests.add(handling);
			void handling.then(() => this.requests.delete(handling));
		} else {
			this.onNotification({ method: message.method, params });
		}
	}
}
