import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ACP_EFFORT_LEVELS,
	AcpStdioRpc,
	DEFAULT_ACP_RPC_TIMEOUT_MS,
	extractAcpToolOutputText,
} from "../../server/universal/acp/stdio-rpc.js";

/**
 * 构造一个最小假进程：只关心 stdin.writable / stdin.write，
 * 并把写入的每一行记进 written，供报文格式断言。
 */
function makeProc(options: { writable?: boolean; writeThrows?: boolean } = {}) {
	const written: string[] = [];
	const proc = {
		stdin: {
			writable: options.writable ?? true,
			write: vi.fn((chunk: string) => {
				if (options.writeThrows) throw new Error("EPIPE");
				written.push(chunk);
				return true;
			}),
		},
	} as unknown as ChildProcess;
	return { proc, written };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("ACP stdio RPC 常量", () => {
	it("默认超时为 30 秒，推理深度集合固定为 5 档", () => {
		expect(DEFAULT_ACP_RPC_TIMEOUT_MS).toBe(30 * 1000);
		expect([...ACP_EFFORT_LEVELS]).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});
});

describe("AcpStdioRpc.sendRpc", () => {
	it("收到成功响应时 resolve 并清理 pending 条目", async () => {
		const rpc = new AcpStdioRpc({ label: "test" });
		const { proc, written } = makeProc();

		const promise = rpc.sendRpc<{ sessionId: string }>(proc, "session/new", { cwd: "/tmp/demo" });
		expect(rpc.pendingRpcs.size).toBe(1);
		expect(JSON.parse(written[0]!.trim())).toEqual({
			jsonrpc: "2.0",
			id: 1,
			method: "session/new",
			params: { cwd: "/tmp/demo" },
		});

		expect(rpc.handleResponse({ id: 1, result: { sessionId: "sid-1" } })).toBe(true);
		await expect(promise).resolves.toEqual({ sessionId: "sid-1" });
		expect(rpc.pendingRpcs.size).toBe(0);
		expect(rpc.nextRpcId).toBe(2);
	});

	it("收到错误响应时 reject 并透出引擎给的 message", async () => {
		const rpc = new AcpStdioRpc({ label: "test" });
		const { proc } = makeProc();

		const promise = rpc.sendRpc(proc, "session/prompt", { sessionId: "sid-1" });
		expect(rpc.handleResponse({ id: 1, error: { code: -32000, message: "model overloaded" } })).toBe(true);
		await expect(promise).rejects.toThrow("model overloaded");
		expect(rpc.pendingRpcs.size).toBe(0);
	});

	it("错误响应缺 message 时用错误对象序列化兜底", async () => {
		const rpc = new AcpStdioRpc({ label: "test" });
		const { proc } = makeProc();

		const promise = rpc.sendRpc(proc, "session/prompt", {});
		expect(rpc.handleResponse({ id: 1, error: { code: -32000 } })).toBe(true);
		await expect(promise).rejects.toThrow('{"code":-32000}');
	});

	it("超时后自动清理 pending 并以超时错误 reject", async () => {
		vi.useFakeTimers();
		const rpc = new AcpStdioRpc({ label: "test", defaultTimeoutMs: 1000 });
		const { proc } = makeProc();

		const promise = rpc.sendRpc(proc, "session/load", {});
		const assertion = expect(promise).rejects.toThrow("ACP 请求超时 (session/load)");
		expect(rpc.pendingRpcs.size).toBe(1);

		vi.advanceTimersByTime(1000);
		await assertion;
		expect(rpc.pendingRpcs.size).toBe(0);
		// 迟到的响应不再命中 pending，交给调用方走后续分支
		expect(rpc.handleResponse({ id: 1, result: {} })).toBe(false);
	});

	it("timeoutMs === 0 表示不设超时，长时间挂起直到响应到达", async () => {
		vi.useFakeTimers();
		const rpc = new AcpStdioRpc({ label: "test", defaultTimeoutMs: 10 });
		const { proc } = makeProc();

		const promise = rpc.sendRpc(proc, "session/prompt", {}, 0);
		vi.advanceTimersByTime(10 * 60 * 1000);
		expect(rpc.pendingRpcs.size).toBe(1);

		expect(rpc.handleResponse({ id: 1, result: { stopReason: "end_turn" } })).toBe(true);
		await expect(promise).resolves.toEqual({ stopReason: "end_turn" });
		expect(rpc.pendingRpcs.size).toBe(0);
	});

	it("stdin 不可写时直接 reject，且不占用 id 与 pending 表", async () => {
		const rpc = new AcpStdioRpc({ label: "agy-acp" });
		const { proc, written } = makeProc({ writable: false });

		await expect(rpc.sendRpc(proc, "initialize", {})).rejects.toThrow("agy-acp stdin 不可写");
		await expect(rpc.sendRpc(null, "initialize", {})).rejects.toThrow("agy-acp stdin 不可写");
		expect(rpc.pendingRpcs.size).toBe(0);
		expect(rpc.nextRpcId).toBe(1);
		expect(written).toHaveLength(0);
	});

	it("写入抛异常时清掉定时器与 pending 并 reject 原始错误", async () => {
		vi.useFakeTimers();
		const rpc = new AcpStdioRpc({ label: "test", defaultTimeoutMs: 5000 });
		const { proc } = makeProc({ writeThrows: true });

		const promise = rpc.sendRpc(proc, "session/new", {});
		const assertion = expect(promise).rejects.toThrow("EPIPE");
		await assertion;
		expect(rpc.pendingRpcs.size).toBe(0);

		// 定时器已清理：即使越过超时点也不会再产生一次 reject
		vi.advanceTimersByTime(10_000);
		expect(rpc.pendingRpcs.size).toBe(0);
	});
});

describe("AcpStdioRpc.rejectAllPending", () => {
	it("批量清理全部挂起请求并清空 pending 表", async () => {
		vi.useFakeTimers();
		const rpc = new AcpStdioRpc({ label: "test", defaultTimeoutMs: 30_000 });
		const { proc } = makeProc();

		const first = rpc.sendRpc(proc, "session/prompt", {});
		const second = rpc.sendRpc(proc, "session/resume", {});
		expect(rpc.pendingRpcs.size).toBe(2);

		const firstAssertion = expect(first).rejects.toThrow("ACP 进程已停止");
		const secondAssertion = expect(second).rejects.toThrow("ACP 进程已停止");
		rpc.rejectAllPending("ACP 进程已停止");

		await firstAssertion;
		await secondAssertion;
		expect(rpc.pendingRpcs.size).toBe(0);

		// 定时器一并清理，越过超时点不会再动 pending 表
		vi.advanceTimersByTime(60_000);
		expect(rpc.pendingRpcs.size).toBe(0);
	});

	it("pending 为空时是安全空操作", () => {
		const rpc = new AcpStdioRpc({ label: "test" });
		expect(() => rpc.rejectAllPending("无挂起请求")).not.toThrow();
		expect(rpc.pendingRpcs.size).toBe(0);
	});
});

describe("AcpStdioRpc 回写报文格式", () => {
	it("sendNotification / sendResponse / sendErrorResponse 生成标准 JSON-RPC 报文", () => {
		const rpc = new AcpStdioRpc({ label: "test" });
		const { proc, written } = makeProc();

		rpc.sendNotification(proc, "session/cancel", { sessionId: "sid-1" });
		rpc.sendResponse(proc, 7, { outcome: { outcome: "selected", optionId: "allow" } });
		rpc.sendErrorResponse(proc, "req-8", -32601, "Method not supported: foo/bar");

		expect(written.map((line) => JSON.parse(line.trim()))).toEqual([
			{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sid-1" } },
			{ jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "selected", optionId: "allow" } } },
			{ jsonrpc: "2.0", id: "req-8", error: { code: -32601, message: "Method not supported: foo/bar" } },
		]);
		expect(written.every((line) => line.endsWith("\n"))).toBe(true);
	});

	it("stdin 不可写或写入抛异常时静默丢弃，不向调用方抛出", () => {
		const rpc = new AcpStdioRpc({ label: "test" });
		const closed = makeProc({ writable: false });
		const broken = makeProc({ writeThrows: true });

		expect(() => rpc.sendNotification(closed.proc, "session/cancel")).not.toThrow();
		expect(() => rpc.sendResponse(closed.proc, 1, {})).not.toThrow();
		expect(() => rpc.sendErrorResponse(closed.proc, 1, -32601, "nope")).not.toThrow();
		expect(() => rpc.sendNotification(broken.proc, "session/cancel")).not.toThrow();
		expect(() => rpc.sendResponse(broken.proc, 1, {})).not.toThrow();
		expect(() => rpc.sendErrorResponse(broken.proc, 1, -32601, "nope")).not.toThrow();
		expect(closed.written).toHaveLength(0);
	});

	it("handleResponse 未命中 pending 时返回 false", () => {
		const rpc = new AcpStdioRpc({ label: "test" });
		expect(rpc.handleResponse({ id: 999, result: {} })).toBe(false);
		expect(rpc.handleResponse({ result: {} })).toBe(false);
	});
});

describe("extractAcpToolOutputText", () => {
	it("preferRawOutput: true（agy 语义）时 rawOutput 严格优先，取不到才回落 content", () => {
		// rawOutput 的 string / { output } / { error } 是 agy 的已知形态，直接胜出
		expect(
			extractAcpToolOutputText(
				{ rawOutput: "raw text", content: [{ content: { text: "content text" } }] },
				{ preferRawOutput: true },
			),
		).toBe("raw text");
		expect(
			extractAcpToolOutputText(
				{ rawOutput: { output: "raw output" }, content: [{ text: "content text" }] },
				{ preferRawOutput: true },
			),
		).toBe("raw output");
		expect(extractAcpToolOutputText({ rawOutput: { error: "raw error" } }, { preferRawOutput: true })).toBe(
			"raw error",
		);

		// 严格形态认不出（这里是 codebuddy 的 text 形态）→ 回落到 content
		expect(
			extractAcpToolOutputText(
				{ rawOutput: { type: "text", text: "structured" }, content: [{ content: { text: "content text" } }] },
				{ preferRawOutput: true },
			),
		).toBe("content text");

		// content 也没有 → JSON 序列化兜底，保证前端不空白
		expect(
			extractAcpToolOutputText({ rawOutput: { type: "text", text: "structured" } }, { preferRawOutput: true }),
		).toBe('{"type":"text","text":"structured"}');
	});

	it("preferRawOutput: false（codebuddy 语义）时 content 优先，rawOutput 宽松解包兜底", () => {
		expect(
			extractAcpToolOutputText(
				{ rawOutput: { output: "raw output" }, content: [{ content: { text: "content text" } }] },
				{ preferRawOutput: false },
			),
		).toBe("content text");

		// codebuddy 实测形态 rawOutput.text（无 content 时才生效）
		expect(
			extractAcpToolOutputText(
				{ rawOutput: { type: "text", text: "Stdout: hi\nExit Code: 0" } },
				{ preferRawOutput: false },
			),
		).toBe("Stdout: hi\nExit Code: 0");
		// 数组与嵌套 content 都能递归解包
		expect(extractAcpToolOutputText({ rawOutput: ["a", "b"] }, { preferRawOutput: false })).toBe("a\nb");
		expect(extractAcpToolOutputText({ rawOutput: { content: { text: "nested" } } }, { preferRawOutput: false })).toBe(
			"nested",
		);
	});

	it("preferRawOutput: true + rawOutputMode: lenient（codebuddy 原语义）时宽松 rawOutput 优先，取不到回落 content", () => {
		expect(
			extractAcpToolOutputText(
				{ rawOutput: { type: "text", text: "Stdout: hi" }, content: [{ content: { text: "short" } }] },
				{ preferRawOutput: true, rawOutputMode: "lenient" },
			),
		).toBe("Stdout: hi");
		expect(
			extractAcpToolOutputText(
				{ rawOutput: {}, content: [{ content: { text: "fallback content" } }] },
				{ preferRawOutput: true, rawOutputMode: "lenient" },
			),
		).toBe("fallback content");
	});

	it("缺省按 rawOutput 优先，空 update 返回空串", () => {
		expect(
			extractAcpToolOutputText({
				rawOutput: { output: "raw output" },
				content: [{ content: { text: "content text" } }],
			}),
		).toBe("raw output");
		expect(extractAcpToolOutputText(undefined)).toBe("");
		expect(extractAcpToolOutputText(null)).toBe("");
		expect(extractAcpToolOutputText({})).toBe("");
		// content 只认数组形态，非数组 content 不参与提取
		expect(extractAcpToolOutputText({ content: { text: "not-array" } }, { preferRawOutput: false })).toBe("");
		// 多个 content 片段按行拼接
		expect(
			extractAcpToolOutputText(
				{ content: [{ content: { text: "line-1" } }, { text: "line-2" }, { text: "" }] },
				{ preferRawOutput: false },
			),
		).toBe("line-1\nline-2");
	});
});
