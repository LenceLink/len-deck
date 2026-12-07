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
		const runtime = {
			streamSimple(_model: unknown) {
				return sentinel;
			},
		};

		wrapPiModelRuntimeWithBili(runtime);
		const out = runtime.streamSimple({ api: "openai-completions", baseUrl: "https://api.example.com/v1" } as never);
		expect(out).toBe(sentinel);
	});
});
