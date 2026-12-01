import { describe, expect, it } from "vitest";
import { mergeAdoptedModels } from "../../web/src/components/ModelConfigModal.js";

describe("采纳模型合并已有模型缺失参数 (mergeAdoptedModels)", () => {
	it("补全已有模型缺失的视觉、推理、上下文、最大输出、别名与思考档位，保留已有非空参数", () => {
		const existing = [
			{
				id: "cn:deepseek-v4-flash",
				name: "",
				reasoning: false,
				input: "text" as const,
				contextWindow: "",
				maxTokens: "",
			},
			{
				id: "cn:custom",
				name: "我的自定义名称",
				reasoning: true,
				input: "text-image" as const,
				contextWindow: "128000",
				maxTokens: "16000",
				thinkingLevelMap: { low: "low", high: "high" },
			},
		];

		const selected = [
			{
				id: "cn:deepseek-v4-flash",
				name: "Deepseek-V4-Flash",
				reasoning: true,
				input: ["text", "image"] as ("text" | "image")[],
				contextWindow: 1000000,
				maxTokens: 50000,
				thinkingLevelMap: { high: "high", xhigh: "xhigh" },
			},
			{
				id: "cn:custom",
				name: "上游名称",
				reasoning: false,
				input: ["text"] as ("text" | "image")[],
				contextWindow: 64000,
				maxTokens: 4096,
				thinkingLevelMap: { medium: "medium" },
			},
			{
				id: "cn:new-model",
				name: "New Model",
				reasoning: true,
				input: ["text", "image"] as ("text" | "image")[],
				contextWindow: 200000,
				maxTokens: 32000,
			},
		];

		const merged = mergeAdoptedModels(existing, selected);
		expect(merged).toHaveLength(3);

		// 已有模型缺失的参数全部被补全
		expect(merged[0]).toEqual({
			id: "cn:deepseek-v4-flash",
			name: "Deepseek-V4-Flash",
			reasoning: true,
			input: "text-image",
			contextWindow: "1000000",
			maxTokens: "50000",
			thinkingLevelMap: { high: "high", xhigh: "xhigh" },
		});

		// 已有非空参数不被覆盖
		expect(merged[1]).toEqual({
			id: "cn:custom",
			name: "我的自定义名称",
			reasoning: true,
			input: "text-image",
			contextWindow: "128000",
			maxTokens: "16000",
			thinkingLevelMap: { low: "low", high: "high" },
		});

		// 新模型正常追加
		expect(merged[2]).toEqual({
			id: "cn:new-model",
			name: "New Model",
			reasoning: true,
			input: "text-image",
			contextWindow: "200000",
			maxTokens: "32000",
		});
	});
});
