import { describe, expect, it } from "vitest";
import { resolveAgyAcpModelAndEffort } from "../../server/universal/drivers/agy-acp.js";

describe("resolveAgyAcpModelAndEffort", () => {
	it("Magpie 网关模型将思考强度拼成 :level 后缀且不再重复下发 thought_level", () => {
		expect(resolveAgyAcpModelAndEffort("wb2api/deepseek-v4.1-flash-merge", "low")).toEqual({
			modelId: "wb2api/deepseek-v4.1-flash-merge:low",
			effort: "",
		});
		expect(resolveAgyAcpModelAndEffort("wb2api/deepseek-v4.1-flash-merge", "max")).toEqual({
			modelId: "wb2api/deepseek-v4.1-flash-merge:xhigh",
			effort: "",
		});
		expect(resolveAgyAcpModelAndEffort("wb2api/deepseek-v4.1-flash-merge", "off")).toEqual({
			modelId: "wb2api/deepseek-v4.1-flash-merge",
			effort: "",
		});
	});

	it("已自带 :level 或 -level 后缀时不重复拼接", () => {
		expect(resolveAgyAcpModelAndEffort("wb2api/deepseek-v4.1-flash-merge:high", "low")).toEqual({
			modelId: "wb2api/deepseek-v4.1-flash-merge:high",
			effort: "",
		});
	});

	it("官方直连模型保持原 modelId 并通过 thought_level 传递档位", () => {
		expect(resolveAgyAcpModelAndEffort("gemini-4-neon", "high")).toEqual({
			modelId: "gemini-4-neon",
			effort: "high",
		});
	});
});
