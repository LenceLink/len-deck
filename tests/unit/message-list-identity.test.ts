// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MessageList, syncStreamRenderKeys, type StreamKeyTracker } from "../../web/src/components/MessageList";
import { LanguageProvider } from "../../web/src/i18n";
import { syncMessagesFromState } from "../../web/src/messages-store";
import type { UiMessage, UiState } from "../../web/src/types";

const lifecycle = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));
vi.mock("../../web/src/components/Message", async (original) => {
	const actual = await original<typeof import("../../web/src/components/Message")>();
	return {
		...actual,
		Message: (props: Parameters<typeof actual.Message>[0]) => {
			useEffect(() => {
				lifecycle.mounts++;
				return () => {
					lifecycle.unmounts++;
				};
			}, []);
			return createElement(actual.Message, props);
		},
	};
});

let root: Root;
let container: HTMLDivElement;
const empty = new Map();
const text = (value: string) => ({ type: "text" as const, text: value });
const tool = {
	type: "toolCall" as const,
	id: "tc-identity",
	name: "bash",
	argumentsText: '{"command":"echo identity"}',
};
const message = (id: string, content: UiMessage["content"]): UiMessage =>
	({ id, role: "assistant", content, timestamp: 1 }) as UiMessage;

function render(messages: UiMessage[], streamingMessage: UiMessage | null) {
	const state = {
		conversationId: "identity",
		sessionId: "identity-session",
		messages,
		streamingMessage,
		isStreaming: !!streamingMessage,
		queue: { steering: [], followUp: [] },
		// syncMessagesFromState 会读 state.stats.tokens，缺了会直接抛 TypeError
		stats: { tokens: {} },
	} as unknown as UiState;
	// 生产路径经 messages-store 局部订阅取数（use-chat.ts:869 每次更新后 syncMessagesFromState），
	// 测试直传 state 会让 useLiveMessages 走 fallback，导致 stableKeyMap 拿不到流式→持久化的 key 映射。
	syncMessagesFromState(state);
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
					// custom 分支默认 mergeWorkCluster=true 聚合工作流卡片；本用例验证非聚合流式节点 DOM 身份稳定性
					mergeWorkCluster: false,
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
	lifecycle.mounts = lifecycle.unmounts = 0;
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
	document.documentElement.style.removeProperty("--flow-inline-stream");
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("MessageList stable assistant ownership", () => {
	it.each([false, true])("keeps the first cluster and real tool DOM on finalization (flow=%s)", (flow) => {
		document.documentElement.style.setProperty("--flow-inline-stream", flow ? "1" : "0");
		render([], message("stream-tool", [tool]));
		const cluster = container.querySelector("[data-cluster-id]");
		const card = container.querySelector(".toolcall");
		const shell = container.querySelector(".msg-assistant");
		expect(card).not.toBeNull();
		render([message("a-tool", [tool])], null);
		expect(container.querySelector("[data-cluster-id]")).toBe(cluster);
		expect(container.querySelector(".msg-assistant")).toBe(shell);
		expect(container.querySelector(".toolcall")).not.toBeNull();
		expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
	});

	it.each([false, true])("keeps an empty/tool tail in its parent when prose arrives (flow=%s)", (flow) => {
		document.documentElement.style.setProperty("--flow-inline-stream", flow ? "1" : "0");
		const history = [message("a-tool", [tool])];
		render(history, message("stream-tail", []));
		const cluster = container.querySelector("[data-cluster-id]")!;
		// 空 stream-tail 不挂载占位消息，首个可见块（thinking）到达后进入同一簇，此后全程保持 DOM 身份稳定
		render(history, message("stream-tail", [{ type: "thinking", thinking: "Considering identity" } as any]));
		const card = container.querySelector(".toolcall");
		render(history, message("stream-tail", [text("Stable `identity` paragraph.")]));
		const paragraph = container.querySelector(".md p");
		const code = paragraph?.querySelector("code");
		expect(paragraph).not.toBeNull();
		expect(code).not.toBeNull();
		expect(container.querySelector("[data-cluster-id]")).toBe(cluster);
		expect(container.querySelector(".toolcall")).toBe(card);
		if (!flow) {
			expect((cluster as HTMLElement).style.display).toBe("contents");
			expect(paragraph!.closest(".turn-tools-trail")).toBeNull();
		}
		render([...history, message("a-tail", [text("Stable `identity` paragraph.")])], null);
		expect(container.querySelector(".md p")).toBe(paragraph);
		expect(container.querySelector(".md p code")).toBe(code);
		expect(lifecycle).toEqual({ mounts: 2, unmounts: 0 });
	});

	it("keeps first flow prose and inline code through stream finalization", () => {
		document.documentElement.style.setProperty("--flow-inline-stream", "1");
		render([], message("stream-prose", [text("Stable `identity` paragraph.")]));
		const cluster = container.querySelector(".flow-turn");
		const paragraph = container.querySelector(".md p");
		const code = paragraph?.querySelector("code");
		expect(code).not.toBeNull();
		render([message("a-prose", [text("Stable `identity` paragraph.")])], null);
		expect(container.querySelector(".flow-turn")).toBe(cluster);
		expect(container.querySelector(".md p")).toBe(paragraph);
		expect(container.querySelector(".md p code")).toBe(code);
		expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
	});

	it.each([false, true])("keeps the first empty frame through tools and prose (flow=%s)", (flow) => {
		document.documentElement.style.setProperty("--flow-inline-stream", flow ? "1" : "0");
		// 空 content 流式占位帧交由 StreamingWaitLine 渲染，不提前挂载空 assistant DOM
		render([], message("stream-first", []));
		expect(container.querySelector("[data-cluster-id]")).toBeNull();
		render([], message("stream-first", [tool]));
		const cluster = container.querySelector("[data-cluster-id]");
		const shell = container.querySelector(".msg-assistant");
		expect(cluster).not.toBeNull();
		render([], message("stream-first", [tool, text("Final answer.")]));
		expect(container.querySelector("[data-cluster-id]")).toBe(cluster);
		expect(container.querySelector(".msg-assistant")).toBe(shell);
		render([message("a-first", [tool, text("Final answer.")])], null);
		expect(container.querySelector("[data-cluster-id]")).toBe(cluster);
		expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
	});

	it("preserves old and new message instances when finalization starts the next stream", () => {
		render([], message("stream-old", [text("Old answer.")]));
		const oldShell = container.querySelector(".msg-assistant");
		const old = message("a-old", [text("Old answer.")]);
		render([old], message("stream-new", []));
		expect(container.querySelector(".msg-assistant")).toBe(oldShell);
		// stream-new 尚无可见内容时不挂载空 DOM
		expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
		render([old], message("stream-new", [text("New ")]));
		expect(container.querySelector(".msg-assistant")).toBe(oldShell);
		expect(lifecycle).toEqual({ mounts: 2, unmounts: 0 });
		render([old, message("a-new", [text("New answer.")])], null);
		expect(container.querySelector(".msg-assistant")).toBe(oldShell);
		expect(lifecycle).toEqual({ mounts: 2, unmounts: 0 });
	});

	it("transfers an old pending stream when persisted copy and next stream overlap", () => {
		const tracker: StreamKeyTracker = { convKey: "c", pending: null, finalizedMap: new Map() };
		syncStreamRenderKeys(tracker, "c", [], { id: "stream-old", role: "assistant" });
		const old = { id: "a-old", role: "assistant" as const };
		syncStreamRenderKeys(tracker, "c", [old], { id: "stream-old", role: "assistant" });
		const map = syncStreamRenderKeys(tracker, "c", [old], { id: "stream-new", role: "assistant" });
		expect(map.get("a-old")).toBe("stream-old");
		expect(tracker.pending).toEqual({ index: 1, streamKey: "stream-new" });
		syncStreamRenderKeys(tracker, "c", [old, { id: "a-new", role: "assistant" }], null);
		expect(map.get("a-new")).toBe("stream-new");
	});
});
