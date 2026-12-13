import type { ChildProcess } from "node:child_process";

/**
 * ACP（Agent Client Protocol）stdio JSON-RPC 公共传输底座。
 *
 * 背景：agy-acp 与 codebuddy-acp 两个驱动各自实现了一份「写 stdin + 挂 pending + 超时清理」
 * 的 JSON-RPC 代码，行为一致但重复度高、容易改一处漏一处。本文件把这段纯传输逻辑收敛为单源：
 * - 报文格式（jsonrpc 2.0 信封）只在这里拼装；
 * - pending 表与超时定时器只在这里维护；
 * - 进程停止时的批量 reject 只在这里实现。
 * 驱动只保留会话/回合等业务语义，不再各自维护一份 RPC 表。
 */

/** ACP stdio JSON-RPC 默认请求超时（30 秒） */
export const DEFAULT_ACP_RPC_TIMEOUT_MS = 30 * 1000;

/**
 * 支持传给 ACP thought_level / set_config_option 的推理深度集合。
 * 注意：`max` 只是 UI 侧叫法，驱动发给引擎前会映射成 `xhigh`。
 */
export const ACP_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** 挂起中的 JSON-RPC 请求条目（响应到达 / 超时 / 进程停止时被 resolve 或 reject） */
export interface AcpPendingRpcEntry {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	/** 超时定时器；timeoutMs === 0（不设超时）时为 undefined */
	timer?: ReturnType<typeof setTimeout>;
}

/** 引擎回写的 JSON-RPC 响应报文（无 method，带 id） */
export interface AcpJsonRpcInboundResponse {
	id?: number | string;
	result?: unknown;
	error?: { code?: number; message?: string; data?: unknown };
}

/** AcpStdioRpc 构造选项 */
export interface AcpStdioRpcOptions {
	/** 驱动标识，用于日志与错误文案（如 "agy-acp" / "codebuddy-acp"） */
	label: string;
	/** 默认请求超时；缺省取 DEFAULT_ACP_RPC_TIMEOUT_MS */
	defaultTimeoutMs?: number;
	/** 可选日志出口（默认静默，避免测试与后台场景刷屏） */
	onLog?: (msg: string) => void;
}

/** 取出可写的 stdin；不可写（进程已退出/流已关闭）时返回 null，调用方直接放弃发送 */
function writableStdin(proc: ChildProcess | null): NonNullable<ChildProcess["stdin"]> | null {
	if (!proc?.stdin?.writable) return null;
	return proc.stdin;
}

/**
 * 从 rawOutput 中按「严格」形态提取文本：仅认 agy 的两种已知结构
 * （纯字符串，或带 output / error 字段的对象）。
 * 严格模式不猜测其它字段，避免把引擎的结构化元数据当成工具输出展示。
 */
function extractStrictRawOutput(raw: unknown): string | undefined {
	if (typeof raw === "string") return raw;
	if (raw && typeof raw === "object") {
		const obj = raw as { output?: unknown; error?: unknown };
		if (typeof obj.output === "string") return obj.output;
		if (typeof obj.error === "string") return obj.error;
	}
	return undefined;
}

/**
 * 从 rawOutput 中按「宽松」形态提取文本：递归兼容 codebuddy 的形态
 * （字符串 / 数组 / 对象 output·error·text / 嵌套 content）。
 */
function extractLenientRawOutput(raw: unknown): string | undefined {
	if (typeof raw === "string") return raw;
	if (Array.isArray(raw)) {
		const parts = raw
			.map((item) => extractLenientRawOutput(item))
			.filter((v): v is string => Boolean(v && v.length > 0));
		return parts.length > 0 ? parts.join("\n") : undefined;
	}
	if (raw && typeof raw === "object") {
		const obj = raw as { output?: unknown; error?: unknown; text?: unknown; content?: unknown };
		if (typeof obj.output === "string") return obj.output;
		if (typeof obj.error === "string") return obj.error;
		if (typeof obj.text === "string") return obj.text;
		if (obj.content !== undefined) {
			const nested = extractLenientRawOutput(obj.content);
			if (nested) return nested;
		}
	}
	return undefined;
}

/** 把 content 数组里的文本片段按行拼起来（同时兼容 `content.text` 与直接 `text` 两种摆放） */
function extractContentText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		const node = item as { text?: unknown; content?: { text?: unknown } };
		const text = node.content?.text ?? node.text;
		if (typeof text === "string" && text.length > 0) parts.push(text);
	}
	return parts.join("\n");
}

/**
 * 统一提取 ACP `tool_call` / `tool_call_update` 的文本输出。
 *
 * 通过 `preferRawOutput` 与 `rawOutputMode` 显式声明提取策略：
 * - `preferRawOutput: true, rawOutputMode: "strict"`（默认，agy-acp）：按严格形态优先解析 rawOutput，
 *   取不到再回落到 content 数组，最后兜底 JSON 序列化；
 * - `preferRawOutput: true, rawOutputMode: "lenient"`（codebuddy-acp）：按宽松形态优先解析 rawOutput
 *   （含数组 / text / 嵌套 content），取不到再回落到 content 数组，最后兜底 JSON 序列化；
 * - `preferRawOutput: false`：先取 content 数组，再按指定 rawOutputMode（默认 lenient）解析 rawOutput。
 *
 * 无论哪种模式，content 只从数组形态读取；非数组的 content 不参与提取。
 */
export function extractAcpToolOutputText(
	update: { content?: unknown; rawOutput?: unknown } | null | undefined,
	options: { preferRawOutput?: boolean; rawOutputMode?: "strict" | "lenient" } = {},
): string {
	const preferRawOutput = options.preferRawOutput ?? true;
	const rawOutputMode = options.rawOutputMode ?? (preferRawOutput ? "strict" : "lenient");
	const extractRaw = (raw: unknown) =>
		rawOutputMode === "lenient" ? extractLenientRawOutput(raw) : extractStrictRawOutput(raw);
	const contentText = () => extractContentText(update?.content);

	if (preferRawOutput) {
		const fromRaw = extractRaw(update?.rawOutput);
		if (fromRaw !== undefined) return fromRaw;
		const fromContent = contentText();
		if (fromContent) return fromContent;
	} else {
		const fromContent = contentText();
		if (fromContent) return fromContent;
		const fromRaw = extractRaw(update?.rawOutput);
		if (fromRaw !== undefined) return fromRaw;
	}

	// 兜底：结构化输出无法解包时原样序列化，至少让前端看到内容而非空白
	if (update?.rawOutput !== undefined) {
		try {
			return JSON.stringify(update.rawOutput);
		} catch {}
	}
	return "";
}

/**
 * ACP stdio JSON-RPC 传输底座（agy / codebuddy 共用）。
 *
 * 只负责报文收发与 pending 生命周期，不关心具体 method 的业务含义。
 * 一个驱动实例持有一个本类实例即可（见各驱动的 `private readonly rpc`）。
 */
export class AcpStdioRpc {
	/** 下一个 JSON-RPC 请求 id（单源自增，测试可直接读写） */
	nextRpcId = 1;
	/** 挂起中的请求表（id -> 等待响应/超时的 resolve/reject） */
	pendingRpcs = new Map<number | string, AcpPendingRpcEntry>();

	private readonly label: string;
	private readonly defaultTimeoutMs: number;
	private readonly onLog?: (msg: string) => void;

	constructor(options: AcpStdioRpcOptions) {
		this.label = options.label;
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_ACP_RPC_TIMEOUT_MS;
		this.onLog = options.onLog;
	}

	/** 向引擎发送 JSON-RPC 通知（无须等待响应，失败静默） */
	sendNotification(proc: ChildProcess | null, method: string, params?: Record<string, unknown>): void {
		const stdin = writableStdin(proc);
		if (!stdin) return;
		try {
			stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
		} catch (err) {
			this.log(`sendNotification ${method} failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/**
	 * 向引擎发送 JSON-RPC 请求并等待响应。
	 *
	 * 语义（与两个驱动原有实现完全一致）：
	 * - `timeoutMs === 0` 表示不设超时（长任务如 session/prompt 使用）；
	 * - 未传 timeoutMs 时取构造时的 defaultTimeoutMs；
	 * - stdin 不可写直接 reject，不占用 id 与 pending 表；
	 * - 写入抛异常时清掉定时器与 pending 条目再 reject，避免悬挂。
	 */
	sendRpc<T = unknown>(
		proc: ChildProcess | null,
		method: string,
		params?: Record<string, unknown>,
		timeoutMs: number = this.defaultTimeoutMs,
	): Promise<T> {
		const stdin = writableStdin(proc);
		if (!stdin) {
			return Promise.reject(new Error(`${this.label} stdin 不可写`));
		}
		const id = this.nextRpcId++;
		return new Promise<T>((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							// 只有仍在表内才 reject，避免响应与超时竞态时重复结算
							if (this.pendingRpcs.delete(id)) {
								reject(new Error(`ACP 请求超时 (${method})`));
							}
						}, timeoutMs)
					: undefined;
			timer?.unref?.();
			this.pendingRpcs.set(id, {
				resolve: (val) => resolve(val as T),
				reject,
				timer,
			});
			try {
				stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
			} catch (err) {
				if (timer) clearTimeout(timer);
				this.pendingRpcs.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	/** 回写成功的 JSON-RPC 响应（应答引擎发起的 server->client 请求） */
	sendResponse(proc: ChildProcess | null, id: number | string, result: unknown): void {
		const stdin = writableStdin(proc);
		if (!stdin) return;
		try {
			stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
		} catch (err) {
			this.log(`sendResponse ${String(id)} failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** 回写失败的 JSON-RPC 错误响应（未知方法等，防止引擎永久等待） */
	sendErrorResponse(proc: ChildProcess | null, id: number | string, code: number, message: string): void {
		const stdin = writableStdin(proc);
		if (!stdin) return;
		try {
			stdin.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
		} catch (err) {
			this.log(`sendErrorResponse ${String(id)} failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/**
	 * 处理引擎回写的 JSON-RPC 响应。
	 *
	 * 命中 pending 表时清理定时器、删除条目并结算，返回 true；
	 * 未命中（已被超时/停止清理掉的迟到响应）返回 false，调用方自行决定后续分支。
	 */
	handleResponse(msg: AcpJsonRpcInboundResponse): boolean {
		if (msg?.id === undefined) return false;
		const entry = this.pendingRpcs.get(msg.id);
		if (!entry) return false;
		this.pendingRpcs.delete(msg.id);
		if (entry.timer) clearTimeout(entry.timer);
		if (msg.error) {
			entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
		} else {
			entry.resolve(msg.result);
		}
		return true;
	}

	/** 批量拒绝全部挂起请求（进程停止 / 驱动销毁时调用），并清空 pending 表 */
	rejectAllPending(reason: string): void {
		if (this.pendingRpcs.size === 0) return;
		for (const [, entry] of this.pendingRpcs) {
			if (entry.timer) clearTimeout(entry.timer);
			// 每个条目独立 Error 实例，便于调用方按栈回溯到具体请求
			entry.reject(new Error(reason));
		}
		this.pendingRpcs.clear();
	}

	private log(msg: string): void {
		this.onLog?.(`[${this.label}] ${msg}`);
	}
}
