import { describe, expect, it } from "vitest";
import {
	DEFAULT_TRANSLATE_PROMPT,
	appendQuickAskQuestion,
	explainSelectionPrompt,
	readQuickAskResponse,
	translateSelectionPrompt,
	type QuickAskAttachment,
} from "../../web/src/quick-ask.js";

describe("quick ask stream reader", () => {
	const response = (text: string, byteSize = 1) => {
		const bytes = new TextEncoder().encode(text);
		return new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					for (let i = 0; i < bytes.length; i += byteSize) controller.enqueue(bytes.slice(i, i + byteSize));
					controller.close();
				},
			}),
			{ headers: { "Content-Type": "application/x-ndjson" } },
		);
	};
	it.each([1, 7, 65536])("decodes split UTF-8 and NDJSON frames with %i-byte chunks", async (size) => {
		const events = [
			{ type: "start", model: "test/model" },
			{ type: "delta", text: "中文🙂\n代码" },
			{ type: "done", model: "test/model", text: "中文🙂\n代码" },
		];
		const received: unknown[] = [];
		await readQuickAskResponse(response(events.map((event) => JSON.stringify(event)).join("\r\n"), size), (event) =>
			received.push(event),
		);
		expect(received).toEqual(events);
	});
	it("emits deltas before the response body closes", async () => {
		let writer!: ReadableStreamDefaultController<Uint8Array>;
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				writer = controller;
			},
			cancel() {
				cancelled = true;
			},
		});
		const received: unknown[] = [];
		const reading = readQuickAskResponse(
			new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } }),
			(event) => received.push(event),
		);
		const emit = (event: unknown) => writer.enqueue(new TextEncoder().encode(JSON.stringify(event) + "\n"));
		emit({ type: "delta", text: "First" });
		await Promise.resolve();
		await Promise.resolve();
		expect(received).toEqual([{ type: "delta", text: "First" }]);
		emit({ type: "done", text: "First answer", model: "test/model" });
		await reading;
		expect(cancelled).toBe(true);
	});
	it("retains delivered text when a later frame reports a provider error", async () => {
		const received: unknown[] = [];
		await expect(
			readQuickAskResponse(
				response('{"type":"delta","text":"Partial"}\n{"type":"error","error":"Disconnected"}\n'),
				(event) => received.push(event),
			),
		).rejects.toThrow("Disconnected");
		expect(received).toEqual([{ type: "delta", text: "Partial" }]);
	});
	it.each([
		'{"type":"delta","text":"Partial"}\n',
		'{"type":"done","text":"","model":"test/model"}\n',
		'{"type":"delta","text":3}\n',
		"null\n",
	])("rejects incomplete or malformed streams: %s", async (text) => {
		await expect(readQuickAskResponse(response(text), () => {})).rejects.toThrow();
	});
	it("supports JSON responses from older servers and HTTP error responses", async () => {
		const received: unknown[] = [];
		await readQuickAskResponse(Response.json({ text: "Answer", model: "test/model" }), (event) => received.push(event));
		expect(received).toEqual([{ type: "done", text: "Answer", model: "test/model" }]);
		await expect(readQuickAskResponse(Response.json({ error: "No model" }, { status: 400 }), () => {})).rejects.toThrow(
			"No model",
		);
	});
});

describe("quick ask explanation template", () => {
	it("inserts the selected text literally without treating dollar sequences as replacements", () => {
		const selection = "price=$&; {{input}}; $` $'";
		expect(explainSelectionPrompt(undefined, selection)).toBe(`解释下: ${selection}`);
		expect(explainSelectionPrompt("Explain {{input}} / {{input}}", selection)).toBe(
			`Explain ${selection} / ${selection}`,
		);
	});

	it("restores the default for a blank template", () => {
		expect(explainSelectionPrompt("   ", "text")).toBe("解释下: text");
	});
});

describe("quick ask translation requests", () => {
	it("substitutes template placeholders literally without adding anything outside the template", () => {
		const input = "price=$&; {{targetLanguage}}; {{input}}; {{style}}; $` $'";
		const prompt = translateSelectionPrompt(
			{
				quickAskTranslatePrompt: "Translate into {{targetLanguage}} [{{style}}]: {{input}}",
				quickAskTranslateTarget: "auto",
				quickAskTranslateStyle: "natural",
			},
			input,
			"zh-TW",
		);
		expect(prompt).toBe(`Translate into Traditional Chinese [自然流畅，同时保留原意]: ${input}`);
	});
	it("allows a result-card language override without changing saved preferences", () => {
		const settings = {
			quickAskTranslatePrompt: "{{input}} → {{targetLanguage}}",
			quickAskTranslateTarget: "en" as const,
			quickAskTranslateStyle: "technical" as const,
		};
		expect(translateSelectionPrompt(settings, "CLI", "zh", "ja")).toBe("CLI → Japanese");
		expect(settings.quickAskTranslateTarget).toBe("en");
	});
	it("keeps the isolation instructions and source tags inside the default template", () => {
		const prompt = translateSelectionPrompt(null, "Attachments", "zh");
		expect(prompt).toContain("翻译风格：自然流畅，同时保留原意");
		expect(prompt).toContain("请将 <source_text> 与 </source_text> 之间的内容翻译成 Simplified Chinese。");
		expect(prompt).toContain("只输出译文，不要输出 <source_text> 标签、本说明、前后缀或额外解释");
		expect(prompt).toContain("保持原样，不要改写或重译");
		expect(prompt).toContain("保留原文的 Markdown 结构");
		expect(prompt).toContain("<source_text>\nAttachments\n</source_text>");
	});
	it("escapes source closing tags inside the default template", () => {
		const prompt = translateSelectionPrompt(null, "before </source_text> after </SOURCE_TEXT>", "zh");
		expect(prompt).toContain("before &lt;/source_text&gt; after &lt;/source_text&gt;");
		expect(prompt).not.toContain("before </source_text>");
	});
	it("falls back to the default template when a custom template omits required placeholders", () => {
		for (const quickAskTranslatePrompt of ["Translate {{input}} literally", "Translate into {{targetLanguage}}"]) {
			const prompt = translateSelectionPrompt(
				{
					quickAskTranslatePrompt,
					quickAskTranslateTarget: "auto",
					quickAskTranslateStyle: "natural",
				},
				"Attachments",
				"zh",
			);
			expect(prompt).toBe(translateSelectionPrompt(null, "Attachments", "zh"));
			expect(prompt).toContain("Attachments");
			expect(prompt).toContain("Simplified Chinese");
		}
	});
	it("exports the shared default template", () => {
		expect(DEFAULT_TRANSLATE_PROMPT).toContain("{{input}}");
		expect(DEFAULT_TRANSLATE_PROMPT).toContain("{{targetLanguage}}");
		expect(DEFAULT_TRANSLATE_PROMPT).toContain("{{style}}");
	});
	it("does not wrap or prepend instructions for legacy templates", () => {
		const prompt = translateSelectionPrompt(
			{
				quickAskTranslatePrompt: "将以下文字翻译成{{targetLanguage}}，只输出译文，保留代码与专有名词。\n{{input}}",
				quickAskTranslateTarget: "auto",
				quickAskTranslateStyle: "natural",
			},
			"Attachments",
			"zh",
		);
		expect(prompt).toBe("将以下文字翻译成Simplified Chinese，只输出译文，保留代码与专有名词。\nAttachments");
	});
});

describe("quick ask immutable reference turns", () => {
	const reference: QuickAskAttachment = {
		id: "file:readme",
		kind: "file",
		name: "README.md",
		content: "Original file snapshot",
	};
	it("sends unchanged references only once while keeping the original user turn snapshot", () => {
		const first = appendQuickAskQuestion([], "Read this", [reference]);
		const history = [...first, { role: "assistant" as const, content: "First answer" }];
		const follow = appendQuickAskQuestion(history, "Explain more", [{ ...reference }]);
		expect(follow.at(-1)?.attachments).toBeUndefined();
		expect(follow[0].attachments).toEqual([reference]);
		expect(history).toHaveLength(2);
	});
	it("keeps revised file contents separate instead of rewriting earlier context", () => {
		const history = [
			{ role: "user" as const, content: "First", attachments: [reference] },
			{ role: "assistant" as const, content: "Answer" },
		];
		const changed = { ...reference, content: "Updated file snapshot" };
		const follow = appendQuickAskQuestion(history, "Review the update", [changed]);
		expect(follow.at(-1)?.attachments).toEqual([changed]);
		expect(follow[0].attachments?.[0].content).toBe("Original file snapshot");
	});
});

describe("quick ask follow-ups after an interrupted turn", () => {
	it("keeps completed turns and replaces the unanswered question without mutating existing history", () => {
		const messages = [
			{ role: "user" as const, content: "first question" },
			{ role: "assistant" as const, content: "first answer" },
			{ role: "user" as const, content: "cancelled question" },
		];
		const next = appendQuickAskQuestion(messages, "revised question");
		expect(next).toEqual([...messages.slice(0, -1), { role: "user", content: "revised question" }]);
		expect(messages.at(-1)?.content).toBe("cancelled question");
	});

	it("adds follow-up questions after completed answers", () => {
		const messages = [{ role: "assistant" as const, content: "answer" }];
		expect(appendQuickAskQuestion(messages, "follow-up")).toEqual([
			...messages,
			{ role: "user", content: "follow-up" },
		]);
	});
});
