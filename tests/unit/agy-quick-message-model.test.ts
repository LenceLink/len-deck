import { describe, expect, it } from "vitest";
import { formatMessageModelForEngine, normalizeModelForDriver } from "../../server/universal/universal-model-stats.js";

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
});
