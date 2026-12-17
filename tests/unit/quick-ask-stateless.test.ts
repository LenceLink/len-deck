import { beforeEach, describe, expect, it, vi } from "vitest";

const { createQuickAskRuntimeMock } = vi.hoisted(() => ({
	createQuickAskRuntimeMock: vi.fn(),
}));

vi.mock("../../server/quick-ask.js", () => ({
	createQuickAskRuntime: createQuickAskRuntimeMock,
}));

import { runQuickAskStatelessPrompt } from "../../server/domains/quick-ask.js";

describe("runQuickAskStatelessPrompt", () => {
	const completeSimple = vi.fn();
	const getModel = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		createQuickAskRuntimeMock.mockResolvedValue({
			getModel,
			completeSimple,
		});
	});

	it("默认使用 16384 输出上限并在开启思考档位时透传 reasoning", async () => {
		const fakeModel = { provider: "wbapi-oi", id: "hy4flash-free" };
		getModel.mockReturnValue(fakeModel);
		completeSimple.mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "feat: align thinking budget" }],
		});

		const ac = new AbortController();
		const text = await runQuickAskStatelessPrompt({
			rawSettings: {
				quickAskModel: "wbapi-oi/hy4flash-free",
				quickAskThinking: "high",
			},
			fallbackModelSpec: "agy-acp/default",
			defaultDriverId: "agy-acp",
			agentDir: "/tmp/agent",
			systemPrompt: "sys",
			userPrompt: "diff",
			signal: ac.signal,
		});

		expect(text).toBe("feat: align thinking budget");
		expect(completeSimple).toHaveBeenCalledTimes(1);
		const callOptions = completeSimple.mock.calls[0][2];
		expect(callOptions.maxTokens).toBe(16384);
		expect(callOptions.reasoning).toBe("high");
	});

	it("命中独立 API 模型但返回空正文时直接报错，不回退到 agy-acp runEphemeral", async () => {
		const fakeModel = { provider: "wbapi-oi", id: "hy4flash-free" };
		getModel.mockReturnValue(fakeModel);
		completeSimple.mockResolvedValue({
			stopReason: "length",
			content: [{ type: "thinking", thinking: "exhausted budget" }],
		});

		const runEphemeral = vi.fn();
		const ac = new AbortController();

		await expect(
			runQuickAskStatelessPrompt({
				rawSettings: {
					quickAskModel: "wbapi-oi/hy4flash-free",
					quickAskThinking: "off",
				},
				fallbackModelSpec: "agy-acp/default",
				defaultDriverId: "agy-acp",
				agentDir: "/tmp/agent",
				systemPrompt: "sys",
				userPrompt: "diff",
				signal: ac.signal,
				runEphemeral,
			}),
		).rejects.toThrow("Model wbapi-oi/hy4flash-free returned an empty response");

		expect(runEphemeral).not.toHaveBeenCalled();
	});
});
