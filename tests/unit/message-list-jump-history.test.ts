// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MessageList } from "../../web/src/components/MessageList.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { setAppSend } from "../../web/src/app-globals.js";
import type { UiMessage, UiState } from "../../web/src/types.js";

let root: Root;
let container: HTMLDivElement;
const empty = new Map<string, never>();

const msg = (id: string, role: "user" | "assistant", timestamp: number, text = id): UiMessage =>
	({ id, role, timestamp, content: [{ type: "text", text }] }) as UiMessage;

function makeState(messages: UiMessage[], historyStart: number, extra: Partial<UiState> = {}): UiState {
	return {
		conversationId: "conv-1",
		sessionId: "sess-1",
		sessionFile: "/tmp/sess.jsonl",
		messages,
		streamingMessage: null,
		isStreaming: false,
		queue: { steering: [], followUp: [] },
		historyStart,
		historyTotal: historyStart + messages.length,
		stats: { tokens: {} },
		...extra,
	} as unknown as UiState;
}

function render(state: UiState, props: Record<string, unknown> = {}) {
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
					minimalNewChat: true,
					...props,
				}),
			),
		),
	);
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.spyOn(document, "hidden", "get").mockReturnValue(true);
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
	Element.prototype.scrollIntoView = vi.fn();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	setAppSend(null);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("MessageList 搜索/深链跳转目标不在首屏时拉全量历史", () => {
	it("jumpTarget 未命中且 historyStart > 0：请求全量历史、不提前结束跳转，找到后再跳", () => {
		const sent: unknown[] = [];
		setAppSend((m) => {
			sent.push(m);
			return true;
		});
		const onJumpDone = vi.fn();
		const jumpTarget = { path: "/tmp/sess.jsonl", role: "user" as const, timestamp: 100 };

		render(makeState([msg("m-3", "user", 300)], 2), { jumpTarget, onJumpDone });

		const loadEarlier = sent.filter((m) => (m as { type?: string }).type === "load_earlier_messages") as Array<
			Record<string, unknown>
		>;
		expect(loadEarlier).toHaveLength(1);
		expect(loadEarlier[0]).toMatchObject({
			type: "load_earlier_messages",
			all: true,
			conversationId: "conv-1",
			beforeId: "m-3",
			before: 2,
		});
		expect(onJumpDone).not.toHaveBeenCalled();

		// 同目标同历史窗口重复渲染不重复发请求
		render(makeState([msg("m-3", "user", 300)], 2), { jumpTarget, onJumpDone });
		expect(sent.filter((m) => (m as { type?: string }).type === "load_earlier_messages")).toHaveLength(1);

		// 全量历史到达、目标出现：执行跳转并结束
		render(makeState([msg("m-1", "user", 100), msg("m-3", "user", 300)], 0), { jumpTarget, onJumpDone });
		expect(onJumpDone).toHaveBeenCalledTimes(1);
		expect(container.querySelector('[data-msg-id="m-1"]')?.classList.contains("msg-flash")).toBe(true);
	});

	it("urlJumpMessageId 未命中且 historyStart > 0：请求全量历史，目标到达后结束 URL 跳转", () => {
		const sent: unknown[] = [];
		setAppSend((m) => {
			sent.push(m);
			return true;
		});
		const onUrlJumpDone = vi.fn();

		render(makeState([msg("m-3", "user", 300)], 1), { urlJumpMessageId: "m-old", onUrlJumpDone });
		expect(sent.filter((m) => (m as { type?: string }).type === "load_earlier_messages")).toEqual([
			expect.objectContaining({ type: "load_earlier_messages", all: true, before: 1 }),
		]);
		expect(onUrlJumpDone).not.toHaveBeenCalled();

		render(makeState([msg("m-old", "assistant", 50), msg("m-3", "user", 300)], 0), {
			urlJumpMessageId: "m-old",
			onUrlJumpDone,
		});
		expect(onUrlJumpDone).toHaveBeenCalledTimes(1);
		expect(container.querySelector('[data-msg-id="m-old"]')?.classList.contains("msg-flash")).toBe(true);
	});

	it("historyStart === 0 仍未找到目标时保持既有行为：直接结束跳转且不再拉历史", () => {
		const sent: unknown[] = [];
		setAppSend((m) => {
			sent.push(m);
			return true;
		});
		const onJumpDone = vi.fn();
		render(makeState([msg("m-3", "user", 300)], 0), {
			jumpTarget: { path: "/tmp/sess.jsonl", role: "user", timestamp: 999 },
			onJumpDone,
		});
		expect(onJumpDone).toHaveBeenCalledTimes(1);
		expect(sent.filter((m) => (m as { type?: string }).type === "load_earlier_messages")).toHaveLength(0);
	});
});
