import { describe, expect, it } from "vitest";
import {
	emptyDraft,
	emptyModel,
	getPresetTagLabel,
	mergeAdoptedModels,
	parseEnrichHints,
	toDraft,
} from "../../web/src/components/model-config-presets.js";

describe("model-config-presets", () => {
	it("emptyModel / emptyDraft 提供稳定默认值", () => {
		expect(emptyModel()).toEqual({
			id: "",
			name: "",
			reasoning: false,
			input: "text",
			contextWindow: "",
			maxTokens: "",
		});
		expect(emptyDraft()).toMatchObject({
			providerId: "",
			enabled: true,
			api: "openai-completions",
			authHeader: true,
			models: [emptyModel()],
		});
	});

	it("mergeAdoptedModels 只补缺失字段，已有值不被覆盖", () => {
		const existing = [{ ...emptyModel(), id: "gpt-4o", name: "My GPT", contextWindow: "128000" }];
		const merged = mergeAdoptedModels(existing, [
			{ id: "gpt-4o", name: "Server GPT", contextWindow: 256000, maxTokens: 8192, input: ["text", "image"] },
			{ id: "new-model", name: "New", reasoning: true, contextWindow: 32000, maxTokens: 4096 },
		]);
		expect(merged).toHaveLength(2);
		expect(merged[0]).toMatchObject({
			id: "gpt-4o",
			name: "My GPT",
			contextWindow: "128000",
			maxTokens: "8192",
			input: "text-image",
		});
		expect(merged[1]).toMatchObject({ id: "new-model", name: "New", reasoning: true, contextWindow: "32000" });
	});

	it("toDraft 归一化 provider 与 model 字段", () => {
		const draft = toDraft({
			providerId: "p",
			enabled: false,
			name: "P",
			api: "anthropic-messages",
			baseUrl: "http://x",
			hasApiKey: true,
			authHeader: true,
			models: [{ id: "m", input: ["text", "image"], contextWindow: 1000, maxTokens: 200, compat: { a: 1 } }],
		} as any);
		expect(draft).toMatchObject({
			providerId: "p",
			enabled: false,
			api: "anthropic-messages",
			hasApiKey: true,
			authHeader: true,
			models: [{ id: "m", input: "text-image", contextWindow: "1000", maxTokens: "200", compat: { a: 1 } }],
		});
	});

	it("parseEnrichHints 只收 k=v 行", () => {
		expect(parseEnrichHints("a=1\n b = two \nbad\n=x\nc=")).toEqual({ a: "1", b: "two" });
	});

	it("getPresetTagLabel 已知标签走翻译，未知标签原样返回", () => {
		const t = (k: string) => `T:${k}`;
		expect(getPresetTagLabel("官方", t)).toBe("T:presetTagOfficial");
		expect(getPresetTagLabel("custom", t)).toBe("custom");
	});
});
