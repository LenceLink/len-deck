// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MessageList } from "../../web/src/components/MessageList.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { UiMessage, UiState } from "../../web/src/types.js";

let root: Root;
let container: HTMLDivElement;
const empty = new Map();

function renderList(messages: UiMessage[], isStreaming: boolean, streamingMessage: UiMessage | null = null) {
	const state = {
		conversationId: "pi-work-cluster",
		sessionId: "pi-work-cluster-session",
		messages,
		streamingMessage,
		isStreaming,
		turnTiming: { startedAt: 1000 },
		queue: { steering: [], followUp: [] },
	} as unknown as UiState;
	act(() =>
		root.render(
			createElement(
				LanguageProvider,
				null,
				createElement(MessageList, {
					state,
					liveOutputs: empty,
					toolStatuses: empty,
					toolsWrap: true,
					mergeWorkCluster: true,
					minimalNewChat: true,
				}),
			),
		),
	);
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.spyOn(document, "hidden", "get").mockReturnValue(true);
	document.documentElement.dataset.theme = "light";
	document.documentElement.style.removeProperty("--flow-inline-stream");
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	Element.prototype.scrollIntoView = vi.fn();
	vi.stubGlobal(
		"matchMedia",
		vi.fn().mockImplementation((query: string) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener: vi.fn(),
			removeListener: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			dispatchEvent: vi.fn(),
		})),
	);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("PI 引擎工具执行结束写入 toolResult 后且会话仍在流式进行中时，Working 折叠块保持展开不收起", () => {
	const userMsg = {
		id: "u1",
		role: "user",
		content: [{ type: "text", text: "测一下当前网速" }],
		timestamp: 1000,
	} as unknown as UiMessage;

	const assistantToolCall = {
		id: "a1",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "准备运行 speedtest" },
			{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "speedtest-cli" } },
		],
		timestamp: 1100,
	} as unknown as UiMessage;

	const toolResultMsg = {
		id: "tr1",
		role: "toolResult",
		toolCallId: "tc1",
		toolName: "bash",
		content: [{ type: "text", text: "Download: 500 Mbps" }],
		timestamp: 2000,
	} as unknown as UiMessage;

	// 阶段 1：工具调用输出完毕、工具正在执行（无 streamingMessage，isStreaming=true）
	renderList([userMsg, assistantToolCall], true, null);
	let cluster = container.querySelector(".work-cluster");
	expect(cluster?.classList.contains("is-working")).toBe(true);
	expect(cluster?.classList.contains("is-open")).toBe(true);

	// 阶段 2：工具执行完毕，PI 引擎将 toolResult 追加到 messages 末尾，下一轮尚未开始（streamingMessage=null, isStreaming=true）
	renderList([userMsg, assistantToolCall, toolResultMsg], true, null);
	cluster = container.querySelector(".work-cluster");
	expect(cluster?.classList.contains("is-working")).toBe(true);
	expect(cluster?.classList.contains("is-open")).toBe(true);
	expect(container.querySelector(".work-cluster-toggle")?.getAttribute("aria-expanded")).toBe("true");
	expect(container.querySelector(".work-cluster-label")?.textContent).toMatch(/^Working for /);

	// 阶段 3：最终回答结束（isStreaming=false），此时允许自动收起
	const assistantFinal = {
		id: "a2",
		role: "assistant",
		content: [{ type: "text", text: "当前下行 500 Mbps" }],
		timestamp: 3000,
	} as unknown as UiMessage;
	renderList([userMsg, assistantToolCall, toolResultMsg, assistantFinal], false, null);
	cluster = container.querySelector(".work-cluster");
	expect(cluster?.classList.contains("is-working")).toBe(false);
	expect(cluster?.classList.contains("is-open")).toBe(false);
});
