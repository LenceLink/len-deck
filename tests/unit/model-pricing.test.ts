import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	calculateUsageCost,
	computeConversationCost,
	computeConversationCostBreakdown,
	getModelPricingFilePath,
	loadModelPricingConfig,
	resolveModelPrice,
} from "../../server/universal/model-pricing.js";

const PRICING = {
	overrideDriverCost: true,
	models: {
		"openai/gpt-4o": { input: 5, output: 15, cacheRead: 1, cacheWrite: 2 },
		"claude-*": { input: 3, output: 9, cacheRead: 0.3, cacheWrite: 1 },
		"*": { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
	},
};

let tempDir = "";

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "pi-model-pricing-"));
	vi.stubEnv("PI_WEB_MODEL_PRICING_FILE", join(tempDir, "missing.json"));
	vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", JSON.stringify(PRICING));
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(tempDir, { recursive: true, force: true });
});

describe("model-pricing 配置解析与匹配", () => {
	it("读取 env JSON，并按精确 > 通配符 > default 的优先级匹配", () => {
		const config = loadModelPricingConfig();
		expect(config.rules.length).toBe(3);

		expect(resolveModelPrice("gpt-4o", "openai", config)).toEqual({
			input: 5,
			output: 15,
			cacheRead: 1,
			cacheWrite: 2,
		});
		expect(resolveModelPrice("claude-sonnet-4", undefined, config)).toEqual({
			input: 3,
			output: 9,
			cacheRead: 0.3,
			cacheWrite: 1,
		});
		expect(resolveModelPrice("unknown-model", undefined, config)).toEqual({
			input: 1,
			output: 2,
			cacheRead: 0.1,
			cacheWrite: 0.2,
		});
	});

	it("模型 id 带 provider 前缀时优先匹配完整 key", () => {
		const config = loadModelPricingConfig();
		expect(resolveModelPrice("openai/gpt-4o", undefined, config)?.input).toBe(5);
	});

	it("未显式配置 overrideDriverCost 时默认按 API 价格表计费", () => {
		vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", JSON.stringify({ models: PRICING.models }));
		const config = loadModelPricingConfig();
		expect(config.overrideDriverCost).toBe(true);
	});

	it("非法 env JSON 回退为空配置且不抛错", () => {
		vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", "{not-json");
		const config = loadModelPricingConfig();
		expect(config.rules).toEqual([]);
		expect(resolveModelPrice("gpt-4o", undefined, config)).toBeNull();
	});

	it("支持 PI_WEB_MODEL_PRICING_FILE 覆盖默认路径", () => {
		vi.stubEnv("PI_WEB_MODEL_PRICING_FILE", join(tempDir, "custom.json"));
		expect(getModelPricingFilePath()).toBe(join(tempDir, "custom.json"));
	});
});

describe("model-pricing 费用计算", () => {
	const price = { input: 5, output: 15, cacheRead: 1, cacheWrite: 2 };

	it("按四类 token 计算单次 usage 费用", () => {
		expect(
			calculateUsageCost(
				{ inputTokens: 1_000_000, outputTokens: 2_000_000, cacheRead: 3_000_000, cacheWrite: 4_000_000 },
				price,
			),
		).toBe(5 + 30 + 3 + 8);
	});

	it("负数/非法 token 按 0 处理", () => {
		expect(calculateUsageCost({ input: -1, output: undefined, cacheRead: Number.NaN }, price)).toBe(0);
	});

	it("优先按逐条 assistant usage 汇总；缺 usage 时用 stats.tokens 余额兜底", () => {
		const conv = {
			lastModel: "openai/gpt-4o",
			messages: [
				{
					role: "assistant",
					model: "openai/gpt-4o",
					usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
			stats: { tokens: { input: 2_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 } },
		};
		// 已覆盖 input 1M，剩余 input 1M + output 1M；全部按 gpt-4o 价格补算。
		expect(computeConversationCost(conv)).toBe(5 + 5 + 15);
		const detail = computeConversationCostBreakdown(conv);
		expect(detail.breakdown).toMatchObject({ input: 10, output: 15, total: 25 });
	});

	it("默认按 API 价格表计费，忽略消息里的 driver costUSD", () => {
		const conv = {
			lastModel: "openai/gpt-4o",
			messages: [
				{
					role: "assistant",
					model: "openai/gpt-4o",
					usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 99 },
				},
			],
		};
		expect(computeConversationCost(conv)).toBe(5);
	});

	it("显式 overrideDriverCost=false 时保留 driver costUSD", () => {
		vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", JSON.stringify({ overrideDriverCost: false, models: PRICING.models }));
		const conv = {
			lastModel: "openai/gpt-4o",
			messages: [
				{
					role: "assistant",
					model: "openai/gpt-4o",
					usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 99 },
				},
			],
		};
		expect(computeConversationCost(conv)).toBe(99);
	});

	it("未配置自定义计价时沿用会话已有 cost", () => {
		vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", JSON.stringify({ models: {} }));
		expect(computeConversationCost({ stats: { cost: 1.23 } })).toBe(1.23);
	});
});
