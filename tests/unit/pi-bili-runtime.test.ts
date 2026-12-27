import { beforeEach, describe, expect, it, vi } from "vitest";

const { isBillionContextEnabledMock, ensureBillionContextProxyReadyMock, buildBiliModelProxyUrlMock } = vi.hoisted(
	() => ({
		isBillionContextEnabledMock: vi.fn(),
		ensureBillionContextProxyReadyMock: vi.fn(),
		buildBiliModelProxyUrlMock: vi.fn(),
	}),
);

vi.mock("../../server/domains/billion-context-proxy.js", () => ({
	isBillionContextEnabled: isBillionContextEnabledMock,
	ensureBillionContextProxyReady: ensureBillionContextProxyReadyMock,
	buildBiliModelProxyUrl: buildBiliModelProxyUrlMock,
}));

import { wrapPiModelRuntimeWithBili } from "../../server/pi-bili-runtime.js";

function createFakeStream(events: unknown[], finalResult: unknown) {
	return {
		async result() {
			return finalResult;
		},
		async *[Symbol.asyncIterator]() {
			for (const ev of events) {
				yield ev;
			}
		},
	};
}

describe("wrapPiModelRuntimeWithBili", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("开启 bili 时同步返回带 .result() 的流对象，支持 completeSimple 链式调用并改写 baseUrl", async () => {
		isBillionContextEnabledMock.mockReturnValue(true);
		ensureBillionContextProxyReadyMock.mockResolvedValue({ port: 19999 });
		buildBiliModelProxyUrlMock.mockReturnValue("http://127.0.0.1:19999/bili/openai/https://api.example.com/v1");

		const receivedModels: Array<{ baseUrl?: string }> = [];
		const runtime = {
			streamSimple(model: { api?: string; baseUrl?: string }) {
				receivedModels.push(model);
				return createFakeStream([{ type: "done", message: { content: [{ type: "text", text: "feat: ok" }] } }], {
					stopReason: "stop",
					content: [{ type: "text", text: "feat: ok" }],
				});
			},
			completeSimple(model: unknown) {
				return (
					this.streamSimple(model as { api?: string; baseUrl?: string }) as { result: () => Promise<unknown> }
				).result();
			},
		};

		wrapPiModelRuntimeWithBili(runtime);

		const res = await runtime.completeSimple({
			api: "openai-completions",
			baseUrl: "https://api.example.com/v1",
		});

		expect(res).toEqual({
			stopReason: "stop",
			content: [{ type: "text", text: "feat: ok" }],
		});
		expect(receivedModels).toEqual([
			{
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:19999/bili/openai/https://api.example.com/v1",
			},
		]);
	});

	it("开启 bili 时支持 for await 异步迭代流事件", async () => {
		isBillionContextEnabledMock.mockReturnValue(true);
		ensureBillionContextProxyReadyMock.mockResolvedValue({ port: 19999 });
		buildBiliModelProxyUrlMock.mockReturnValue("http://127.0.0.1:19999/bili/openai/https://api.example.com/v1");

		const events = [
			{ type: "text_delta", delta: "hello" },
			{ type: "done", message: { stopReason: "stop" } },
		];
		const runtime = {
			streamSimple(_model: unknown) {
				return createFakeStream(events, { stopReason: "stop" });
			},
		};

		wrapPiModelRuntimeWithBili(runtime);

		const collected: unknown[] = [];
		for await (const ev of runtime.streamSimple({
			api: "openai-completions",
			baseUrl: "https://api.example.com/v1",
		} as never) as unknown as AsyncIterable<unknown>) {
			collected.push(ev);
		}
		expect(collected).toEqual(events);
	});

	it("探测 bili 代理失败时回退直连并仍保留 .result()", async () => {
		isBillionContextEnabledMock.mockReturnValue(true);
		ensureBillionContextProxyReadyMock.mockRejectedValue(new Error("proxy down"));
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		const receivedModels: Array<{ baseUrl?: string }> = [];
		const runtime = {
			streamSimple(model: { api?: string; baseUrl?: string }) {
				receivedModels.push(model);
				return createFakeStream([], { stopReason: "stop", content: [{ type: "text", text: "fallback" }] });
			},
		};

		wrapPiModelRuntimeWithBili(runtime);
		const stream = runtime.streamSimple({
			api: "openai-completions",
			baseUrl: "https://api.example.com/v1",
		} as never) as unknown as {
			result: () => Promise<unknown>;
		};
		const res = await stream.result();

		expect(res).toEqual({ stopReason: "stop", content: [{ type: "text", text: "fallback" }] });
		expect(receivedModels).toEqual([{ api: "openai-completions", baseUrl: "https://api.example.com/v1" }]);
		warnSpy.mockRestore();
	});

	it("未开启 bili 时直接同步透传原 streamSimple 返回值", () => {
		isBillionContextEnabledMock.mockReturnValue(false);
		const sentinel = createFakeStream([], { ok: true });
		const receivedOptions: unknown[] = [];
		const runtime = {
			streamSimple(_model: unknown, _context?: unknown, options?: unknown) {
				receivedOptions.push(options);
				return sentinel;
			},
		};

		wrapPiModelRuntimeWithBili(runtime);
		const rawOptions = { sessionId: "sess-direct-1", headers: { "x-custom": "1" } };
		const out = runtime.streamSimple(
			{ api: "openai-completions", baseUrl: "https://api.example.com/v1" } as never,
			{} as never,
			rawOptions as never,
		);
		expect(out).toBe(sentinel);
		// 未经 bili 直连时不注入 x-session-id
		expect(receivedOptions[0]).toBe(rawOptions);
		expect((receivedOptions[0] as { headers?: Record<string, string> }).headers).toEqual({ "x-custom": "1" });
	});

	it("命中 bili 代理分支时将 options.sessionId 注入 x-session-id 且不原地修改原对象", async () => {
		isBillionContextEnabledMock.mockReturnValue(true);
		ensureBillionContextProxyReadyMock.mockResolvedValue({ port: 19999 });
		buildBiliModelProxyUrlMock.mockReturnValue("http://127.0.0.1:19999/bili/openai/https://api.example.com/v1");

		const receivedOptions: Array<{ sessionId?: string; headers?: Record<string, string> }> = [];
		const runtime = {
			streamSimple(
				_model: unknown,
				_context?: unknown,
				options?: { sessionId?: string; headers?: Record<string, string> },
			) {
				receivedOptions.push(options ?? {});
				return createFakeStream([], { stopReason: "stop" });
			},
		};

		wrapPiModelRuntimeWithBili(runtime);

		const origHeaders = { "x-custom": "keep" };
		const origOptions = { sessionId: "  sess-uuid-123  ", headers: origHeaders };
		const stream = runtime.streamSimple(
			{ api: "openai-completions", baseUrl: "https://api.example.com/v1" } as never,
			{} as never,
			origOptions as never,
		) as unknown as { result: () => Promise<unknown> };
		await stream.result();

		expect(receivedOptions).toEqual([
			{
				sessionId: "  sess-uuid-123  ",
				headers: {
					"x-custom": "keep",
					"x-session-id": "sess-uuid-123",
				},
			},
		]);
		// 原对象与原 headers 不被原地修改
		expect(origHeaders).toEqual({ "x-custom": "keep" });
		expect(receivedOptions[0]).not.toBe(origOptions);
	});

	it("已有大小写任意的 x-session-id 头时不覆盖原值", async () => {
		isBillionContextEnabledMock.mockReturnValue(true);
		ensureBillionContextProxyReadyMock.mockResolvedValue({ port: 19999 });
		buildBiliModelProxyUrlMock.mockReturnValue("http://127.0.0.1:19999/bili/openai/https://api.example.com/v1");

		const receivedOptions: Array<{ headers?: Record<string, string> }> = [];
		const runtime = {
			streamSimple(_model: unknown, _context?: unknown, options?: { headers?: Record<string, string> }) {
				receivedOptions.push(options ?? {});
				return createFakeStream([], { stopReason: "stop" });
			},
		};

		wrapPiModelRuntimeWithBili(runtime);

		const origOptions = { sessionId: "sess-new", headers: { "X-Session-Id": "sess-explicit" } };
		const stream = runtime.streamSimple(
			{ api: "openai-completions", baseUrl: "https://api.example.com/v1" } as never,
			{} as never,
			origOptions as never,
		) as unknown as { result: () => Promise<unknown> };
		await stream.result();

		expect(receivedOptions[0]).toBe(origOptions);
		expect(receivedOptions[0]?.headers).toEqual({ "X-Session-Id": "sess-explicit" });
	});

	it("sessionId 缺失或空白时不注入 x-session-id，探测失败回退直连时也不注入", async () => {
		isBillionContextEnabledMock.mockReturnValue(true);
		ensureBillionContextProxyReadyMock.mockResolvedValue({ port: 19999 });
		buildBiliModelProxyUrlMock.mockReturnValue("http://127.0.0.1:19999/bili/openai/https://api.example.com/v1");

		const receivedOptions: unknown[] = [];
		const runtime = {
			streamSimple(_model: unknown, _context?: unknown, options?: unknown) {
				receivedOptions.push(options);
				return createFakeStream([], { stopReason: "stop" });
			},
		};

		wrapPiModelRuntimeWithBili(runtime);

		const blankOptions = { sessionId: "   ", headers: { "x-a": "1" } };
		const s1 = runtime.streamSimple(
			{ api: "openai-completions", baseUrl: "https://api.example.com/v1" } as never,
			{} as never,
			blankOptions as never,
		) as unknown as { result: () => Promise<unknown> };
		await s1.result();
		expect(receivedOptions[0]).toBe(blankOptions);

		// 探测 bili 代理失败回退直连：不注入 x-session-id
		ensureBillionContextProxyReadyMock.mockRejectedValueOnce(new Error("proxy down"));
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const fallbackOptions = { sessionId: "sess-fallback", headers: { "x-b": "2" } };
		const s2 = runtime.streamSimple(
			{ api: "openai-completions", baseUrl: "https://api.example.com/v1" } as never,
			{} as never,
			fallbackOptions as never,
		) as unknown as { result: () => Promise<unknown> };
		await s2.result();
		expect(receivedOptions[1]).toBe(fallbackOptions);
		expect((receivedOptions[1] as { headers?: Record<string, string> }).headers).toEqual({ "x-b": "2" });
		warnSpy.mockRestore();
	});
});
