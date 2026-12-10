import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyContextUsageUpdate,
	normalizeModelForDriver,
	recalculateStatsFromMessages,
	resolveConversationModelId,
	resolveCurrentModelContextWindow,
	resolveModelInfoById,
	type UniversalModelInfo,
} from "../../server/universal/universal-model-stats.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeConv(overrides: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		id: "conv-1",
		title: "测试会话",
		createdAt: 0,
		updatedAt: 0,
		messages: [],
		...overrides,
	} as UniversalConversation;
}

describe("universal-model-stats 纯函数", () => {
	it("resolveConversationModelId 优先 lastModel，缺省回溯最后一条 assistant 消息", () => {
		expect(resolveConversationModelId(null)).toBe("");
		expect(resolveConversationModelId(makeConv({ lastModel: " openai/gpt-4o " }))).toBe("openai/gpt-4o");
		const conv = makeConv({
			messages: [
				{ id: "m1", role: "assistant", content: [], timestamp: 1, model: "first/model" },
				{ id: "m2", role: "user", content: [], timestamp: 2 },
				{ id: "m3", role: "assistant", content: [], timestamp: 3, model: "last/model" },
			] as UniversalConversation["messages"],
		});
		expect(resolveConversationModelId(conv)).toBe("last/model");
	});

	it("normalizeModelForDriver 处理 claude-code 与 agy 同族前缀", () => {
		const models = new Map<string, UniversalModelInfo>([
			["agy/claude-sonnet", { id: "claude-sonnet", name: "Claude Sonnet", provider: "agy", vision: true }],
		]);
		expect(normalizeModelForDriver("claude-old", "claude-code", models, (m) => `normalized:${m}`)).toBe(
			"normalized:claude-old",
		);
		expect(normalizeModelForDriver("agy/claude-sonnet", "agy", models, (m) => m)).toBe("agy/claude-sonnet");
		expect(normalizeModelForDriver("agy-quick/claude-sonnet", "agy-acp", models, (m) => m)).toBe(
			"agy-acp/claude-sonnet",
		);
		expect(normalizeModelForDriver("openai/gpt-4o", "dsh", models, (m) => m)).toBe("openai/gpt-4o");
	});

	it("resolveModelInfoById 命中 modelsMap，未命中时按 provider/bare id 兜底", () => {
		const models = new Map<string, UniversalModelInfo>([
			["deepseek/deepseek-v4-flash", { id: "deepseek-v4-flash", name: "DS", provider: "deepseek", vision: true }],
		]);
		expect(resolveModelInfoById("deepseek/deepseek-v4-flash", (m) => m, models, "dsh")).toEqual({
			id: "deepseek-v4-flash",
			name: "DS",
			provider: "deepseek",
			vision: true,
		});
		expect(resolveModelInfoById("openai/gpt-4o", (m) => m, new Map(), "dsh")).toEqual({
			id: "gpt-4o",
			name: "gpt-4o",
			provider: "openai",
			vision: true,
		});
		expect(resolveModelInfoById("deepseek-v4-flash", (m) => m, new Map(), "dsh")).toEqual({
			id: "deepseek-v4-flash",
			name: "DeepSeek V4 Flash",
			provider: "deepseek",
			vision: true,
		});
	});

	it("applyContextUsageUpdate 初始化 stats 并保持非法 token 原值", () => {
		const conv = makeConv();
		applyContextUsageUpdate(conv, { contextTokens: 500, contextWindow: 1000 }, undefined, () => 999);
		expect(conv.stats?.contextUsage).toEqual({ tokens: 500, contextWindow: 1000, percent: 50 });

		applyContextUsageUpdate(conv, { contextTokens: 0 }, undefined, () => 999);
		expect(conv.stats?.contextUsage).toEqual({ tokens: 500, contextWindow: 1000, percent: 50 });
	});

	it("recalculateStatsFromMessages 按剩余 assistant 消息重算 token、费用与上下文占用", () => {
		const conv = makeConv({
			messages: [
				{
					id: "m1",
					role: "assistant",
					content: [],
					timestamp: 1,
					usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, costUSD: 0.01 },
					stepUsages: [{ label: "step-1", inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 }],
				},
				{ id: "m2", role: "user", content: [], timestamp: 2 },
			] as UniversalConversation["messages"],
		});
		recalculateStatsFromMessages(conv, 1000);
		expect(conv.stats).toEqual({
			tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, total: 18 },
			cost: 0.01,
			contextUsage: { tokens: 18, contextWindow: 1000, percent: 2 },
		});
	});

	it("resolveCurrentModelContextWindow 优先 models.json，其次 driver 与引擎族回退", () => {
		const dir = makeTempDir("pi-model-stats-");
		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({ providers: { p: { models: [{ id: "my-model", contextWindow: 123456 }] } } }),
			"utf8",
		);
		expect(resolveCurrentModelContextWindow(dir, "provider/my-model", { id: "dsh" })).toBe(123456);
		expect(resolveCurrentModelContextWindow(dir, "unknown", { id: "dsh", getContextWindow: () => 64_000 })).toBe(
			64_000,
		);
		expect(resolveCurrentModelContextWindow(dir, "claude-sonnet", { id: "agy" })).toBe(200_000);
		expect(resolveCurrentModelContextWindow(dir, "other", { id: "dsh" })).toBe(200_000);
	});
});
