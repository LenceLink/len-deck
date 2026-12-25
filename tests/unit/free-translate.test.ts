import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	freeTranslate,
	maskTechnicalMarkdown,
	resetFreeTranslateState,
	resolveFreeTargetLang,
	unmaskTechnicalMarkdown,
} from "../../server/free-translate.js";
import { parseFreeTranslateMode } from "../../shared/quick-ask-translate.js";

function jsonResp(body: unknown, status = 200): Response {
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	} as unknown as Response;
}

describe("free-translate 遮罩与语言解析", () => {
	beforeEach(() => {
		resetFreeTranslateState();
	});

	it("maskTechnicalMarkdown / unmaskTechnicalMarkdown 保护代码块、行内代码、URL 与路径", () => {
		const raw = [
			"Keep {{0}} untouched.",
			"```ts",
			"const x = 1;",
			"```",
			"Check `if (!res.writableEnded) return;` in server/quick-ask.ts and https://example.com/a/b.",
		].join("\n");
		const { masked, tokens } = maskTechnicalMarkdown(raw);
		expect(masked).not.toContain("const x = 1;");
		expect(masked).not.toContain("if (!res.writableEnded) return;");
		expect(masked).not.toContain("https://example.com/a/b");
		expect(masked).not.toContain("server/quick-ask.ts");
		// 原文已有 {{0}}，新占位符不得冲突。
		expect(tokens.some((t) => t.index === 0)).toBe(false);

		// 模拟机翻把占位符改成全角大括号或加空格。
		const mangled = masked.replace("{{1}}", "｛｛ 1 ｝｝");
		expect(unmaskTechnicalMarkdown(mangled, tokens)).toBe(raw);
	});

	it("resolveFreeTargetLang 支持 auto 自动互译方向与常见语言映射", () => {
		expect(resolveFreeTargetLang("auto", "Let me check this.").lang).toBe("zh-CN");
		expect(resolveFreeTargetLang("auto", "让我检查一下这段代码。").lang).toBe("en");
		expect(resolveFreeTargetLang("zh-TW", "hello").edge).toBe("zh-Hant");
		expect(resolveFreeTargetLang("en-US", "你好").google).toBe("en");
	});

	it("parseFreeTranslateMode 正确解析 free/* 标识", () => {
		expect(parseFreeTranslateMode("free/auto")).toBe("auto");
		expect(parseFreeTranslateMode("free/google")).toBe("google");
		expect(parseFreeTranslateMode("free/google-gtx")).toBe("google");
		expect(parseFreeTranslateMode("free/edge")).toBe("edge");
		expect(parseFreeTranslateMode("openai/gpt-4o")).toBeNull();
		expect(parseFreeTranslateMode(null)).toBeNull();
	});
});

describe("freeTranslate 通道回退与缓存", () => {
	beforeEach(() => {
		resetFreeTranslateState();
	});

	it("auto 模式优先 google-gtx，失败时自动回退 edge，并命中内存缓存", async () => {
		const calls: string[] = [];
		const fetcher = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			calls.push(url);
			if (url.includes("translate.googleapis.com")) {
				return jsonResp({ error: "rate limited" }, 429);
			}
			return jsonResp([{ translations: [{ text: "来自边缘的译文" }] }]);
		}) as unknown as typeof fetch;

		const first = await freeTranslate("Check `server/quick-ask.ts` now.", {
			targetLang: "zh-CN",
			mode: "auto",
			fetcher,
		});
		expect(first.provider).toBe("free/edge");
		expect(first.cached).toBe(false);
		expect(first.text).toBe("来自边缘的译文");
		expect(calls).toHaveLength(2);

		// 相同请求命中缓存，不再发起网络请求。
		const second = await freeTranslate("Check `server/quick-ask.ts` now.", {
			targetLang: "zh-CN",
			mode: "auto",
			fetcher,
		});
		expect(second.cached).toBe(true);
		expect(second.provider).toBe("free/edge");
		expect(calls).toHaveLength(2);
	});

	it("纯代码块/路径文本直接原样返回，不浪费网络请求", async () => {
		const fetcher = vi.fn() as unknown as typeof fetch;
		const codeOnly = "```js\nconsole.log(1);\n```";
		const res = await freeTranslate(codeOnly, { targetLang: "zh-CN", mode: "auto", fetcher });
		expect(res.text).toBe(codeOnly);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("google-gtx 与 edge 全部失败时显式抛出错误", async () => {
		const fetcher = vi.fn(async () => jsonResp({}, 503)) as unknown as typeof fetch;
		await expect(freeTranslate("Hello world", { targetLang: "zh-CN", mode: "auto", fetcher })).rejects.toThrow(
			/Free translate failed/,
		);
	});

	it("不误伤斜杠词组，并避免与原文全角占位符索引冲突", async () => {
		const input = "Permissions: read/write/execute and literal ｛｛0｝｝ with `code`.";
		const { masked, tokens } = maskTechnicalMarkdown(input);
		expect(masked).toContain("read/write/execute");
		expect(masked).not.toContain("`code`");
		expect(tokens.every((t) => t.index !== 0)).toBe(true);
		expect(unmaskTechnicalMarkdown(masked, tokens)).toBe(input);
	});

	it("超长单行分片不会切断占位符且保持原始拼接结构", async () => {
		const longText = `${"a".repeat(3495)} \`server/quick-ask.ts\` ${"b".repeat(120)}`;
		const chunks: string[] = [];
		const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			const params = new URLSearchParams(String(init?.body ?? ""));
			const q = params.get("q") ?? "";
			chunks.push(q);
			return jsonResp([[[q]]]);
		}) as unknown as typeof fetch;
		const res = await freeTranslate(longText, { targetLang: "zh-CN", mode: "google", fetcher });
		expect(chunks.length).toBeGreaterThanOrEqual(2);
		for (const chunk of chunks) {
			expect(chunk).not.toMatch(/\{\{\d*\}?$/);
			expect(chunk).not.toMatch(/^\}?\d*\}\}/);
			expect((chunk.match(/\{\{/g) ?? []).length).toBe((chunk.match(/\}\}/g) ?? []).length);
		}
		expect(res.text).toBe(longText);
	});
});
