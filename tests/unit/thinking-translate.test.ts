// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { ThinkingBlock } from "../../web/src/components/ThinkingBlock.js";
import { LanguageProvider } from "../../web/src/i18n.js";

let root: Root | null = null;

type FetchCall = { url: string; init?: RequestInit };

function jsonResponse(body: unknown, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: async () => JSON.stringify(body),
		json: async () => body,
	} as unknown as Response;
}

function mockFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
	const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		return handler({ url, init });
	});
	vi.stubGlobal("fetch", fn);
	return fn;
}

function quickAskCalls(fn: ReturnType<typeof mockFetch>) {
	return fn.mock.calls.filter((call) => String(call[0]).includes("/api/quick-ask"));
}

function mount(props: Partial<Parameters<typeof ThinkingBlock>[0]> & { thinking: string }) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(
			createElement(
				LanguageProvider,
				null,
				createElement(ThinkingBlock, {
					streaming: false,
					wrap: true,
					...props,
				}),
			),
		);
	});
	return container;
}

async function clickTranslate(container: HTMLElement) {
	const button = container.querySelector<HTMLButtonElement>(".thinking-tr-btn");
	expect(button).not.toBeNull();
	await act(async () => {
		button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		// 等待 requestJson 的异步链路与 React 状态更新完成。
		await Promise.resolve();
		await Promise.resolve();
	});
	return button!;
}

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("ThinkingBlock 翻译（统一随手问接口）", () => {
	it("点击翻译走 /api/quick-ask 非流式 action=translate，并清洗原文", async () => {
		const fetchMock = mockFetch(() => jsonResponse({ text: "译文结果", model: "test/model" }));
		const container = mount({
			thinking: "[[conv:1]]\nStep one",
			thinkingTranslateModel: "test/translate-model",
			thinkingTranslateTarget: "zh-CN",
			thinkingTranslateStyle: "natural",
			fallbackModel: "provider/fallback-model",
		});

		const button = await clickTranslate(container);
		const calls = quickAskCalls(fetchMock);
		expect(calls).toHaveLength(1);
		const call = calls[0];
		expect(String(call[0])).toContain("/api/quick-ask");
		const init = call[1] as RequestInit;
		expect(init.method).toBe("POST");
		// 非流式：不得带 ndjson Accept 头。
		const headers = init.headers as Record<string, string> | undefined;
		expect(headers?.Accept).toBeUndefined();
		const body = JSON.parse(String(init.body)) as {
			action?: string;
			fallbackModel?: string;
			messages?: Array<{ role: string; content: string }>;
		};
		expect(body.action).toBe("translate");
		expect(body.fallbackModel).toBe("provider/fallback-model");
		expect(body.messages).toHaveLength(1);
		expect(body.messages![0].role).toBe("user");
		const prompt = body.messages![0].content;
		expect(prompt).toContain("<source_text>");
		expect(prompt).toContain("Step one");
		expect(prompt).not.toContain("[[conv:1]]");

		const bodyEl = container.querySelector(".thinking-body");
		expect(bodyEl?.textContent).toContain("译文结果");
		expect(button.classList.contains("is-active")).toBe(true);

		// 再次点击切回原文，不重复请求。
		await act(async () => {
			button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		expect(bodyEl?.textContent).toContain("Step one");
		expect(bodyEl?.textContent).not.toContain("译文结果");
		expect(quickAskCalls(fetchMock)).toHaveLength(1);
	});

	it("相同原文与设置命中缓存，不重复发请求", async () => {
		const fetchMock = mockFetch(() => jsonResponse({ text: "缓存译文", model: "test/model" }));
		const thinking = "Unique cached thought for translate test";
		const container = mount({ thinking, thinkingTranslateTarget: "zh-CN" });
		await clickTranslate(container);
		expect(quickAskCalls(fetchMock)).toHaveLength(1);
		expect(container.querySelector(".thinking-body")?.textContent).toContain("缓存译文");

		act(() => root!.unmount());
		root = null;
		document.body.innerHTML = "";

		const container2 = mount({ thinking, thinkingTranslateTarget: "zh-CN" });
		await clickTranslate(container2);
		expect(quickAskCalls(fetchMock)).toHaveLength(1);
		expect(container2.querySelector(".thinking-body")?.textContent).toContain("缓存译文");
	});

	it("translateEnabled=false 时不显示翻译按钮", () => {
		const container = mount({ thinking: "Some thinking", translateEnabled: false });
		expect(container.querySelector(".thinking-tr-btn")).toBeNull();
	});

	it("选择 free/auto 时思考块走 /api/translate/free 并发送清洗后纯原文", async () => {
		const fetchMock = mockFetch(() =>
			jsonResponse({ text: "免费机翻结果", provider: "free/google-gtx", cached: false }),
		);
		const container = mount({
			thinking: "[[conv:2]]\nCheck `server/quick-ask.ts`.",
			thinkingTranslateModel: "free/auto",
			thinkingTranslateTarget: "zh-CN",
		});
		await clickTranslate(container);
		const freeCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes("/api/translate/free"));
		expect(freeCalls).toHaveLength(1);
		expect(quickAskCalls(fetchMock)).toHaveLength(0);
		const body = JSON.parse(String((freeCalls[0][1] as RequestInit).body)) as {
			text?: string;
			targetLang?: string;
			mode?: string;
		};
		expect(body.text).toBe("Check `server/quick-ask.ts`.");
		expect(body.targetLang).toBe("zh-CN");
		expect(body.mode).toBe("auto");
		expect(container.querySelector(".thinking-body")?.textContent).toContain("免费机翻结果");
	});

	it("接口失败时在正文顶部显示错误", async () => {
		mockFetch(() => jsonResponse({ error: "Translation is disabled" }, 403));
		const container = mount({ thinking: "Error case thinking" });
		await clickTranslate(container);
		const errorText = container.querySelector(".thinking-tr-err")?.textContent ?? "";
		expect(errorText).toMatch(/Translation is disabled in settings|翻译已在设置中关闭/);
		expect(errorText).not.toBe("Translation is disabled");
		expect(container.querySelector(".thinking-tr-btn")?.classList.contains("is-active")).toBe(false);
	});

	it("设置变更后旧译文失效并按新设置重译", async () => {
		let translateCall = 0;
		const fetchMock = mockFetch(({ url }) => {
			if (!url.includes("/api/quick-ask")) return jsonResponse({ packs: [] });
			translateCall += 1;
			return jsonResponse({ text: translateCall === 1 ? "译文一" : translateCall === 2 ? "译文二" : "译文三" });
		});
		const thinking = "Settings change invalidates translation test";
		const baseProps = {
			thinking,
			streaming: false,
			wrap: true,
			thinkingTranslateModel: "test/translate",
			thinkingTranslateStyle: "natural" as const,
			thinkingTranslateThinking: "off" as const,
		};
		const container = mount({ ...baseProps, thinkingTranslateTarget: "zh-CN" });
		await clickTranslate(container);
		expect(container.querySelector(".thinking-body")?.textContent).toContain("译文一");
		expect(quickAskCalls(fetchMock)).toHaveLength(1);

		// 目标语言变更：清空旧译文，再次点击时按新目标语言重新请求。
		act(() => {
			root!.render(
				createElement(
					LanguageProvider,
					null,
					createElement(ThinkingBlock, { ...baseProps, thinkingTranslateTarget: "en" }),
				),
			);
		});
		expect(container.querySelector(".thinking-body")?.textContent).not.toContain("译文一");
		expect(container.querySelector(".thinking-body")?.textContent).toContain(thinking);
		await clickTranslate(container);
		expect(quickAskCalls(fetchMock)).toHaveLength(2);
		const secondBody = JSON.parse(String((quickAskCalls(fetchMock)[1][1] as RequestInit).body));
		expect(secondBody.messages[0].content).toContain("English");
		expect(container.querySelector(".thinking-body")?.textContent).toContain("译文二");

		// 思考级别变更：缓存键包含思考级别，设置签名变化后再次失效并重译。
		act(() => {
			root!.render(
				createElement(
					LanguageProvider,
					null,
					createElement(ThinkingBlock, {
						...baseProps,
						thinkingTranslateTarget: "en",
						thinkingTranslateThinking: "high",
					}),
				),
			);
		});
		expect(container.querySelector(".thinking-body")?.textContent).not.toContain("译文二");
		await clickTranslate(container);
		expect(quickAskCalls(fetchMock)).toHaveLength(3);
		expect(container.querySelector(".thinking-body")?.textContent).toContain("译文三");
	});

	it("并发相同翻译请求去重，两个思考块共享同一次底层请求", async () => {
		let release!: (response: Response) => void;
		const fetchMock = mockFetch(({ url }) => {
			if (!url.includes("/api/quick-ask")) return jsonResponse({ packs: [] });
			return new Promise<Response>((resolve) => {
				release = resolve;
			});
		});
		const thinking = "Concurrent dedupe thinking text";
		const blockProps = {
			thinking,
			streaming: false,
			wrap: true,
			thinkingTranslateTarget: "zh-CN" as const,
		};
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => {
			root!.render(
				createElement(
					LanguageProvider,
					null,
					createElement(
						"div",
						null,
						createElement(ThinkingBlock, blockProps),
						createElement(ThinkingBlock, blockProps),
					),
				),
			);
		});
		const buttons = container.querySelectorAll<HTMLButtonElement>(".thinking-tr-btn");
		expect(buttons).toHaveLength(2);
		await act(async () => {
			buttons[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
			buttons[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(quickAskCalls(fetchMock)).toHaveLength(1);
		await act(async () => {
			release(jsonResponse({ text: "并发译文" }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const bodies = [...container.querySelectorAll(".thinking-body")].map((el) => el.textContent ?? "");
		expect(bodies).toHaveLength(2);
		expect(bodies.every((text) => text.includes("并发译文"))).toBe(true);
	});

	it("忽略格式非法的 fallbackModel", async () => {
		const fetchMock = mockFetch(({ url }) =>
			url.includes("/api/quick-ask") ? jsonResponse({ text: "回退过滤译文" }) : jsonResponse({ packs: [] }),
		);
		const container = mount({ thinking: "Invalid fallback thinking unique", fallbackModel: "invalid" });
		await clickTranslate(container);
		const body = JSON.parse(String((quickAskCalls(fetchMock)[0][1] as RequestInit).body));
		expect(body.fallbackModel).toBeUndefined();
		expect(container.querySelector(".thinking-body")?.textContent).toContain("回退过滤译文");
	});

	it("将 413 提示词过长错误映射为本地化文案", async () => {
		mockFetch(({ url }) =>
			url.includes("/api/quick-ask")
				? jsonResponse({ error: "Messages are too long" }, 413)
				: jsonResponse({ packs: [] }),
		);
		const container = mount({ thinking: "Too long prompt error thinking" });
		await clickTranslate(container);
		const errorText = container.querySelector(".thinking-tr-err")?.textContent ?? "";
		expect(errorText).toMatch(/Prompt is too long|提示词过长/);
		expect(errorText).toContain("16384");
		expect(errorText).not.toContain("Messages are too long");
	});

	it("切换思考内容时中止旧请求、重置忙碌态并丢弃旧响应", async () => {
		const requests: Array<{ resolve: (response: Response) => void; signal?: AbortSignal }> = [];
		const fetchMock = mockFetch(({ url, init }) => {
			if (!url.includes("/api/quick-ask")) return jsonResponse({ packs: [] });
			return new Promise<Response>((resolve) => {
				requests.push({ resolve, signal: init?.signal ?? undefined });
			});
		});
		const baseProps = {
			streaming: false,
			wrap: true,
			thinkingTranslateTarget: "zh-CN" as const,
		};
		const container = mount({ ...baseProps, thinking: "Race thinking A" });
		const button = container.querySelector<HTMLButtonElement>(".thinking-tr-btn")!;
		await act(async () => {
			button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(requests).toHaveLength(1);
		expect(requests[0].signal?.aborted).toBe(false);
		expect(button.disabled).toBe(true);

		// 切换思考内容：旧请求被中止、忙碌态清零、旧译文不落到新内容上。
		act(() => {
			root!.render(
				createElement(
					LanguageProvider,
					null,
					createElement(ThinkingBlock, { ...baseProps, thinking: "Race thinking B" }),
				),
			);
		});
		expect(requests[0].signal?.aborted).toBe(true);
		const nextButton = container.querySelector<HTMLButtonElement>(".thinking-tr-btn")!;
		expect(nextButton.disabled).toBe(false);

		// 旧响应迟到也必须丢弃。
		await act(async () => {
			requests[0].resolve(jsonResponse({ text: "旧译文A" }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const bodyAfterOld = container.querySelector(".thinking-body")?.textContent ?? "";
		expect(bodyAfterOld).toContain("Race thinking B");
		expect(bodyAfterOld).not.toContain("旧译文A");

		// 新内容可正常翻译。
		await act(async () => {
			nextButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(quickAskCalls(fetchMock)).toHaveLength(2);
		expect(requests).toHaveLength(2);
		await act(async () => {
			requests[1].resolve(jsonResponse({ text: "新译文B" }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(container.querySelector(".thinking-body")?.textContent).toContain("新译文B");
		const doneButton = container.querySelector<HTMLButtonElement>(".thinking-tr-btn")!;
		expect(doneButton.disabled).toBe(false);
		expect(doneButton.classList.contains("is-active")).toBe(true);
	});

	it("译文缓存按 LRU 保留最近 200 条并淘汰最久未用条目", async () => {
		const fetchMock = mockFetch(({ url, init }) => {
			if (!url.includes("/api/quick-ask")) return jsonResponse({ packs: [] });
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				messages?: Array<{ content?: string }>;
			};
			const prompt = body.messages?.[0]?.content ?? "";
			const index = prompt.match(/LRU cache eviction thinking item (\d+)/)?.[1] ?? "?";
			return jsonResponse({ text: `LRU译文-${index}` });
		});
		const texts = Array.from({ length: 201 }, (_, i) => `LRU cache eviction thinking item ${i}`);
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => {
			root!.render(
				createElement(
					LanguageProvider,
					null,
					createElement(
						"div",
						null,
						texts.slice(0, 200).map((thinking) =>
							createElement(ThinkingBlock, {
								key: thinking,
								thinking,
								streaming: false,
								wrap: true,
								thinkingTranslateTarget: "zh-CN" as const,
							}),
						),
					),
				),
			);
		});
		const buttons = container.querySelectorAll<HTMLButtonElement>(".thinking-tr-btn");
		expect(buttons).toHaveLength(200);
		await act(async () => {
			buttons.forEach((button) => button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(quickAskCalls(fetchMock)).toHaveLength(200);

		const resetRoot = () => {
			act(() => root!.unmount());
			root = null;
			document.body.innerHTML = "";
		};
		resetRoot();

		// 重新翻译第 0 条：命中缓存并刷新为最近使用。
		const container0 = mount({ thinking: texts[0], thinkingTranslateTarget: "zh-CN" });
		await clickTranslate(container0);
		expect(quickAskCalls(fetchMock)).toHaveLength(200);
		expect(container0.querySelector(".thinking-body")?.textContent).toContain("LRU译文-0");
		resetRoot();

		// 写入第 201 条：应淘汰最久未用的第 1 条，而不是刚访问过的第 0 条。
		const container200 = mount({ thinking: texts[200], thinkingTranslateTarget: "zh-CN" });
		await clickTranslate(container200);
		expect(quickAskCalls(fetchMock)).toHaveLength(201);
		resetRoot();

		// 第 1 条已被淘汰：重新请求。
		const container1 = mount({ thinking: texts[1], thinkingTranslateTarget: "zh-CN" });
		await clickTranslate(container1);
		expect(quickAskCalls(fetchMock)).toHaveLength(202);
		resetRoot();

		// 第 0 条仍在缓存：不再请求。
		const container0Again = mount({ thinking: texts[0], thinkingTranslateTarget: "zh-CN" });
		await clickTranslate(container0Again);
		expect(quickAskCalls(fetchMock)).toHaveLength(202);
		expect(container0Again.querySelector(".thinking-body")?.textContent).toContain("LRU译文-0");
	});

	it("卸载时中止进行中的翻译请求", async () => {
		let requestSignal: AbortSignal | undefined;
		mockFetch(({ url, init }) => {
			if (!url.includes("/api/quick-ask")) return jsonResponse({ packs: [] });
			requestSignal = init?.signal ?? undefined;
			return new Promise<Response>(() => {});
		});
		const container = mount({ thinking: "Abort translation request thinking" });
		const button = container.querySelector<HTMLButtonElement>(".thinking-tr-btn")!;
		await act(async () => {
			button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(requestSignal).toBeDefined();
		expect(requestSignal!.aborted).toBe(false);
		act(() => root!.unmount());
		root = null;
		expect(requestSignal!.aborted).toBe(true);
	});
});
