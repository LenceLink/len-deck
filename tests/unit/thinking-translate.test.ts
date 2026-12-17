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

	it("接口失败时在正文顶部显示错误", async () => {
		mockFetch(() => jsonResponse({ error: "Translation is disabled" }, 403));
		const container = mount({ thinking: "Error case thinking" });
		await clickTranslate(container);
		expect(container.querySelector(".thinking-tr-err")?.textContent).toContain("Translation is disabled");
		expect(container.querySelector(".thinking-tr-btn")?.classList.contains("is-active")).toBe(false);
	});
});
