import { describe, expect, it } from "vitest";
import {
	createEngineModelNoticeTracker,
	formatEngineModelChangeNotice,
	stepEngineModelNotice,
} from "../../web/src/engine-model-notice.js";

describe("engine-model-notice", () => {
	it("首次连接加载引擎与模型时不触发提示", () => {
		const tracker = createEngineModelNoticeTracker();
		expect(stepEngineModelNotice(tracker, undefined, null)).toBeNull();
		expect(stepEngineModelNotice(tracker, "pi", { model: { provider: "openai", id: "gpt-5" } })).toBeNull();
	});

	it("切引擎且 ready 先于新 snapshot 到达时，在新模型生效后触发提示", () => {
		const tracker = createEngineModelNoticeTracker();
		const oldState = { model: { provider: "openai", id: "gpt-5", name: "GPT-5" } };
		stepEngineModelNotice(tracker, "pi", oldState);

		// ready 先到，state 仍是旧引用
		expect(stepEngineModelNotice(tracker, "claude", oldState)).toBeNull();

		// 新 snapshot 到达
		const nextState = { model: { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" } };
		const change = stepEngineModelNotice(tracker, "claude", nextState);
		expect(change).toEqual({
			engine: "claude",
			prevModelLabel: "GPT-5",
			nextModelLabel: "Claude Sonnet 4.5",
		});
		expect(formatEngineModelChangeNotice(change!, false)).toBe(
			"已切换至 CLAUDE，模型变更为 Claude Sonnet 4.5（原 GPT-5）",
		);
		expect(formatEngineModelChangeNotice(change!, true)).toBe(
			"Switched to CLAUDE, model changed to Claude Sonnet 4.5 (was GPT-5)",
		);
	});

	it("切引擎后新旧模型标识一致时不提示", () => {
		const tracker = createEngineModelNoticeTracker();
		const oldState = { model: { provider: "anthropic", id: "claude-sonnet-4-5" } };
		stepEngineModelNotice(tracker, "pi", oldState);
		expect(stepEngineModelNotice(tracker, "claude", oldState)).toBeNull();
		expect(
			stepEngineModelNotice(tracker, "claude", { model: { provider: "anthropic", id: "claude-sonnet-4-5" } }),
		).toBeNull();
	});

	it("目标引擎首帧 model 为空、后续异步回填模型时仍能准确提示", () => {
		const tracker = createEngineModelNoticeTracker();
		const oldState = { model: { provider: "openai", id: "gpt-5" } };
		stepEngineModelNotice(tracker, "pi", oldState);
		expect(stepEngineModelNotice(tracker, "codex", oldState)).toBeNull();
		// 新 snapshot 先到但 model 尚未就绪
		expect(stepEngineModelNotice(tracker, "codex", { model: null })).toBeNull();
		// 随后 model 就绪
		const change = stepEngineModelNotice(tracker, "codex", { model: { provider: "openai", id: "o3" } });
		expect(change).toEqual({
			engine: "codex",
			prevModelLabel: "gpt-5",
			nextModelLabel: "o3",
		});
	});
});
