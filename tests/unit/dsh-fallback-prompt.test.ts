import { describe, expect, it } from "vitest";
import {
	buildDshFallbackPromptSections,
	buildDshFallbackPromptSourceDefaults,
	buildDshFallbackSystemPrompt,
} from "../../server/dsh/dsh-fallback-prompt";

const base = { cwd: "/tmp/work", promptMode: "append" as const, customSystemPrompt: "", markerGuidance: "" };

describe("DSH 兜底提示词分段", () => {
	it("append 且无自定义提示词：只有 identity 与 persona 两段", () => {
		const sections = buildDshFallbackPromptSections(base);
		expect(sections.map((s) => s.name)).toEqual(["harness:identity", "deployment:persona-prefix"]);
		expect(sections[0].text).toBe("You are a helpful AI assistant.");
		expect(sections[1].text).toBe("You are a helpful AI assistant. Your working directory is /tmp/work.");
		for (const s of sections) expect(s.chars).toBe(s.text.length);
	});

	it("append 且有自定义提示词与 marker 指引：自定义段按空行拼接两者", () => {
		const sections = buildDshFallbackPromptSections({
			...base,
			customSystemPrompt: "  be terse  ",
			markerGuidance: "  use markers  ",
		});
		expect(sections.map((s) => s.name)).toEqual([
			"harness:identity",
			"deployment:persona-prefix",
			"pi-webui:custom-prompt",
		]);
		expect(sections[2].text).toBe("be terse\n\nuse markers");
		// append 模式下 persona 不吃自定义内容
		expect(sections[1].text).toContain("/tmp/work");
	});

	it("replace 且有自定义提示词：persona 整体替换为自定义内容，不再单列自定义段", () => {
		const sections = buildDshFallbackPromptSections({
			...base,
			promptMode: "replace",
			customSystemPrompt: "only this",
		});
		expect(sections.map((s) => s.name)).toEqual(["harness:identity", "deployment:persona-prefix"]);
		expect(sections[1].text).toBe("only this");
	});

	it("replace 且无自定义提示词：persona 回落到带 cwd 的默认句", () => {
		const sections = buildDshFallbackPromptSections({ ...base, promptMode: "replace" });
		expect(sections[1].text).toBe("You are a helpful AI assistant. Your working directory is /tmp/work.");
	});

	it("系统提示词全文与 sourceDefaults 派生自同一份分段", () => {
		const input = { ...base, customSystemPrompt: "x", markerGuidance: "y" };
		const sections = buildDshFallbackPromptSections(input);
		expect(buildDshFallbackSystemPrompt(input)).toBe(sections.map((s) => s.text).join("\n\n"));
		expect(buildDshFallbackPromptSourceDefaults(input)).toEqual(
			Object.fromEntries(sections.map((s) => [s.name, s.text])),
		);
	});
});
