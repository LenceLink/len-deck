import { describe, expect, it } from "vitest";
import { stripAgyEnginePrefix } from "../../server/universal/drivers/agy.js";
import {
	formatMessageModelForEngine,
	normalizeModelForDriver,
	type UniversalModelInfo,
} from "../../server/universal/universal-model-stats.js";

function makeModelsMap(provider: string, ids: string[]): Map<string, UniversalModelInfo> {
	const map = new Map<string, UniversalModelInfo>();
	for (const id of ids) {
		const info: UniversalModelInfo = { id, name: id, provider, vision: true };
		map.set(`${provider}/${id}`, info);
		map.set(id, info);
	}
	return map;
}

describe("formatMessageModelForEngine", () => {
	it("agy-quick 将 agy-acp/ 前缀替换为 agy-quick/", () => {
		expect(formatMessageModelForEngine("agy-acp/wb2api/deepseek-v4.1", "agy-quick")).toBe(
			"agy-quick/wb2api/deepseek-v4.1",
		);
	});

	it("非 agy-quick 引擎或非 agy-acp/ 前缀保持原样", () => {
		expect(formatMessageModelForEngine("agy-acp/wb2api/deepseek-v4.1", "agy-acp")).toBe("agy-acp/wb2api/deepseek-v4.1");
		expect(formatMessageModelForEngine("openai/gpt-5", "agy-quick")).toBe("openai/gpt-5");
		expect(formatMessageModelForEngine(undefined, "agy-quick")).toBeUndefined();
	});

	it("落盘的 agy-quick/ 前缀仍可被 normalizeModelForDriver 归一化回 agy-acp 驱动", () => {
		const map = new Map();
		expect(normalizeModelForDriver("agy-quick/wb2api/deepseek-v4.1", "agy-acp", map, (m) => m)).toBe(
			"agy-acp/wb2api/deepseek-v4.1",
		);
	});

	it("agy-q 将 agy/ 前缀替换为 agy-q/，并可被 normalizeModelForDriver 归一化回 agy 驱动", () => {
		expect(formatMessageModelForEngine("agy/gemini-4-neon-medium", "agy-q")).toBe("agy-q/gemini-4-neon-medium");
		const map = new Map();
		expect(normalizeModelForDriver("agy-q/gemini-4-neon-medium", "agy", map, (m) => m)).toBe(
			"agy/gemini-4-neon-medium",
		);
	});

	it("stripAgyEnginePrefix 统一剥离 agy/agy-q/agy-acp/agy-quick 前缀", () => {
		expect(stripAgyEnginePrefix("agy/gemini-neon-medium")).toBe("gemini-neon-medium");
		expect(stripAgyEnginePrefix("agy-q/gemini-4-neon-medium")).toBe("gemini-4-neon-medium");
		expect(stripAgyEnginePrefix("agy-acp/gemini-4-carbon-high")).toBe("gemini-4-carbon-high");
		expect(stripAgyEnginePrefix("agy-quick/wb2api/deepseek-v4.1")).toBe("wb2api/deepseek-v4.1");
	});

	it("normalizeModelForDriver 双向兼容 agy 与 agy-acp 全家族模型别名且遇到歧义不猜测", () => {
		const agyMap = makeModelsMap("agy", [
			"gemini-neon-medium",
			"gemini-carbon-high",
			"gemini-hydrogen-low",
			"gemini-helium-medium",
			"orchestrator-neon",
			"orchestrator-carbon",
			"claude-sonnet-5-5-low",
		]);
		expect(normalizeModelForDriver("agy/gemini-4-neon-medium", "agy", agyMap, (m) => m)).toBe("agy/gemini-neon-medium");
		expect(normalizeModelForDriver("agy-q/gemini-4-carbon-high", "agy", agyMap, (m) => m)).toBe(
			"agy/gemini-carbon-high",
		);
		expect(normalizeModelForDriver("agy-acp/gemini-4-hydrogen-low", "agy", agyMap, (m) => m)).toBe(
			"agy/gemini-hydrogen-low",
		);
		expect(normalizeModelForDriver("agy/gemini-pro-orchestrator-neon", "agy", agyMap, (m) => m)).toBe(
			"agy/orchestrator-neon",
		);
		expect(normalizeModelForDriver("agy/gemini-pro-orchestrator", "agy", agyMap, (m) => m)).toBe(
			"agy/orchestrator-carbon",
		);
		expect(normalizeModelForDriver("agy/claude-sonnet-5.5-low", "agy", agyMap, (m) => m)).toBe(
			"agy/claude-sonnet-5-5-low",
		);

		// 反向：agy 无版本号模型切到 agy-acp（带 -4- 与 gemini-pro-orchestrator 前缀）
		const acpMap = makeModelsMap("agy-acp", [
			"gemini-4-neon-medium",
			"gemini-4-carbon-high",
			"gemini-4-hydrogen-low",
			"gemini-pro-orchestrator-neon",
			"gemini-pro-orchestrator",
		]);
		expect(normalizeModelForDriver("agy/gemini-neon-medium", "agy-acp", acpMap, (m) => m)).toBe(
			"agy-acp/gemini-4-neon-medium",
		);
		expect(normalizeModelForDriver("agy/gemini-carbon-high", "agy-acp", acpMap, (m) => m)).toBe(
			"agy-acp/gemini-4-carbon-high",
		);
		expect(normalizeModelForDriver("agy/gemini-hydrogen-low", "agy-acp", acpMap, (m) => m)).toBe(
			"agy-acp/gemini-4-hydrogen-low",
		);
		expect(normalizeModelForDriver("agy/orchestrator-neon", "agy-acp", acpMap, (m) => m)).toBe(
			"agy-acp/gemini-pro-orchestrator-neon",
		);
		expect(normalizeModelForDriver("agy/orchestrator-carbon", "agy-acp", acpMap, (m) => m)).toBe(
			"agy-acp/gemini-pro-orchestrator",
		);

		// 歧义保护：同一驱动中同时存在多个版本（3/4 flash）时，不盲目映射无版本号输入
		const ambiguousMap = makeModelsMap("agy", ["gemini-3-flash-medium", "gemini-4-flash-medium"]);
		expect(normalizeModelForDriver("agy/gemini-flash-medium", "agy", ambiguousMap, (m) => m)).toBe(
			"agy/gemini-flash-medium",
		);
	});
});
