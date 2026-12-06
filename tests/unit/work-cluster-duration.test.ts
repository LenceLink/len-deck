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

function renderList(messages: UiMessage[], turnTiming: UiState["turnTiming"] = null) {
	const state = {
		conversationId: "pi-work-duration",
		sessionId: "pi-work-duration-session",
		messages,
		streamingMessage: null,
		isStreaming: false,
		turnTiming,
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

it("非最新轮含长耗时工具调用时，Worked for 取墙钟时间差而非仅累加 assistant durationMs", () => {
	const t0 = 1_796_404_095_200;
	const messages = [
		{
			id: "u1",
			role: "user",
			content: [{ type: "text", text: "实现功能" }],
			timestamp: t0,
		},
		{
			id: "a1",
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "go test ./..." } }],
			timestamp: t0 + 100,
			durationMs: 10_000,
		},
		{
			id: "tr1",
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			timestamp: t0 + 1_400_000,
			durationMs: 1_300_000,
		},
		{
			id: "a2",
			role: "assistant",
			content: [{ type: "text", text: "第一轮先回复到这里" }],
			timestamp: t0 + 1_468_289,
			durationMs: 786_904,
		},
		// 用户开启第二轮后，第一轮不再是 isLatestTurn
		{
			id: "u2",
			role: "user",
			content: [{ type: "text", text: "现在到哪儿了" }],
			timestamp: t0 + 1_495_101,
		},
		{
			id: "a3",
			role: "assistant",
			content: [{ type: "text", text: "已完成后端" }],
			timestamp: t0 + 1_505_101,
			durationMs: 9_566,
		},
	] as unknown as UiMessage[];

	renderList(messages, { startedAt: t0 + 1_495_101, finishedAt: t0 + 1_505_101 });
	const labels = Array.from(container.querySelectorAll(".work-cluster-label")).map((el) => el.textContent?.trim());
	// 第一轮真实墙钟 1,468,289ms ≈ 24m 28s，不应退化成 assistant durationMs 之和 13m 17s
	expect(labels[0]).toBe("Worked for 24m 28s");
	// 第二轮仍走最新轮 turnTiming
	expect(labels[1]).toBe("Worked for 10s");
});

it("单步纯回复无工具调用时，Worked for 仍保留精确的 assistant durationMs", () => {
	const t0 = 1_000_000;
	const messages = [
		{
			id: "u1",
			role: "user",
			content: [{ type: "text", text: "你好" }],
			timestamp: t0,
		},
		{
			id: "a1",
			role: "assistant",
			content: [{ type: "text", text: "你好！" }],
			timestamp: t0 + 50,
			durationMs: 5_200,
		},
	] as unknown as UiMessage[];

	renderList(messages, null);
	const label = container.querySelector(".work-cluster-label")?.textContent?.trim();
	expect(label).toBe("Worked for 5s");
});

it("插队切分的两个工作聚类分别展示各自消息上的 TTFT 与 tok/s", () => {
	const t0 = 2_000_000;
	const messages = [
		{
			id: "u1",
			role: "user",
			content: [{ type: "text", text: "先跑一下构建" }],
			timestamp: t0,
		},
		{
			id: "a1",
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "npm run build" } }],
			timestamp: t0 + 100,
			durationMs: 5_000,
			ttftMs: 1_200,
			tokensPerSec: 40,
		},
		{
			id: "u2",
			role: "user",
			content: [{ type: "text", text: "顺便把服务也重启了" }],
			timestamp: t0 + 95_000,
		},
		{
			id: "a2",
			role: "assistant",
			content: [{ type: "text", text: "已完成" }],
			timestamp: t0 + 103_000,
			durationMs: 3_000,
			ttftMs: 800,
			tokensPerSec: 50,
		},
	] as unknown as UiMessage[];

	renderList(messages, {
		startedAt: t0 + 95_000,
		finishedAt: t0 + 103_000,
		firstTokenAt: t0 + 95_800,
		ttftMs: 800,
		tokensPerSec: 50,
	});
	const speeds = Array.from(container.querySelectorAll(".work-cluster-speed")).map((el) => el.textContent?.trim());
	expect(speeds[0]).toContain("40 t/s");
	expect(speeds[0]).toContain("TTFT 1.2s");
	expect(speeds[1]).toContain("50 t/s");
	expect(speeds[1]).toContain("TTFT 0.8s");
});
