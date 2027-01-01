// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UiMessage, UiState } from "../../web/src/types";

const renderCounts = new Map<string, number>();
const lastPropsById = new Map<string, { isLast?: boolean; streaming?: boolean; hasRetry: boolean; qnIndex?: number }>();

vi.mock("../../web/src/components/Message", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../web/src/components/Message")>();
	const React = await import("react");
	const TrackedMessage = React.memo(function TrackedMessage(props: Parameters<typeof actual.Message>[0]) {
		const id = props.message.id;
		renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1);
		lastPropsById.set(id, {
			isLast: props.isLast,
			streaming: props.streaming,
			hasRetry: Boolean(props.onRetry),
			qnIndex: props.qnIndex,
		});
		return React.createElement(
			"div",
			{
				"data-testid": `msg-${id}`,
				"data-msg-id": id,
				"data-is-last": props.isLast ? "1" : "0",
				"data-streaming": props.streaming ? "1" : "0",
			},
			props.message.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
		);
	});
	return {
		...actual,
		Message: TrackedMessage,
	};
});

import { MessageList } from "../../web/src/components/MessageList";
import {
	cancelPendingMessageDeltas,
	pushMessageDelta,
	setMessageDeltaBatchingForTest,
	syncMessagesFromState,
} from "../../web/src/messages-store";
import { LanguageProvider } from "../../web/src/i18n";

function makeHistoryMessages(count: number): UiMessage[] {
	const list: UiMessage[] = [];
	for (let i = 0; i < count; i++) {
		const isUser = i % 2 === 0;
		list.push({
			id: `hist-${i}`,
			role: isUser ? "user" : "assistant",
			timestamp: 1_700_000_000_000 + i * 1000,
			content: [{ type: "text", text: isUser ? `question ${i}` : `answer ${i}` }],
		});
	}
	return list;
}

function makeUiState(messages: UiMessage[], overrides: Partial<UiState> = {}): UiState {
	return {
		clientId: "c1",
		cwd: "/tmp",
		workspaceRoots: [],
		homeDir: "/home/user",
		desktopDir: "/home/user/Desktop",
		sessionId: "s1",
		sessionFile: "/tmp/s1.jsonl",
		conversationId: "conv-island",
		isEphemeral: false,
		sandbox: null,
		worktree: null,
		rev: 1,
		streamingMessage: null,
		isStreaming: false,
		model: { id: "m1", name: "Model 1", provider: "p1", vision: true },
		thinkingLevel: "off",
		availableThinkingLevels: ["off"],
		queue: { steering: [], followUp: [] },
		errorMessage: undefined,
		retry: null,
		compaction: null,
		pendingQuestion: null,
		actionSuggestions: null,
		pendingApproval: null,
		plan: null,
		planMode: false,
		delegateMode: false,
		delegateConvId: null,
		agentPreset: { id: "standard", name: "全功能", locked: true },
		permission: "workspace-write-never",
		tools: [],
		version: 1,
		piConfigured: true,
		piAgentInstalled: true,
		stats: {
			totalMessages: messages.length,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: 0, contextWindow: 128000, percent: 0 },
		},
		messages,
		...overrides,
	};
}

describe("DF-05 StreamingTurnIsland memo isolation", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
		renderCounts.clear();
		lastPropsById.clear();
		setMessageDeltaBatchingForTest(false);
		cancelPendingMessageDeltas();
		syncMessagesFromState(null);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		setMessageDeltaBatchingForTest(null);
		cancelPendingMessageDeltas();
		syncMessagesFromState(null);
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("causes 0 re-renders on 200 historical cards across 50 message_delta updates and preserves idle isLast", () => {
		const history = makeHistoryMessages(200);
		const latestUser: UiMessage = {
			id: "user-current",
			role: "user",
			timestamp: 1_700_000_999_000,
			content: [{ type: "text", text: "current turn question" }],
		};
		const initialMessages = [...history, latestUser];
		const state = makeUiState(initialMessages, { isStreaming: true });
		syncMessagesFromState(state);

		const onRetry = vi.fn();
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(MessageList, { state, onRetry })));
		});

		// 先推第 1 条 delta 建立流式消息（hasVisible false -> true），再记录历史卡片基线渲染次数
		act(() => {
			pushMessageDelta({
				type: "message_delta",
				conversationId: "conv-island",
				seq: 1,
				messageId: "stream-turn-101",
				usage: { input: 100, output: 1, total: 101 },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "start " },
			});
		});

		const baselineHistoryCounts = new Map<string, number>();
		for (const msg of history) {
			baselineHistoryCounts.set(msg.id, renderCounts.get(msg.id) ?? 0);
		}
		const streamBefore = renderCounts.get("stream-turn-101") ?? 0;
		expect(streamBefore).toBeGreaterThanOrEqual(1);

		// 连续推 50 次 message_delta：仅流式孤岛更新，全部 200 条历史卡片必须严格 0 次重渲染
		for (let i = 0; i < 50; i++) {
			act(() => {
				pushMessageDelta({
					type: "message_delta",
					conversationId: "conv-island",
					seq: i + 2,
					messageId: "stream-turn-101",
					usage: { input: 100, output: i + 2, total: 102 + i },
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `tok${i} ` },
				});
			});
		}

		for (const msg of history) {
			expect(renderCounts.get(msg.id) ?? 0).toBe(baselineHistoryCounts.get(msg.id));
		}
		expect((renderCounts.get("stream-turn-101") ?? 0) - streamBefore).toBe(50);

		// 定稿进入空闲态：最后一条已落盘助手消息的 isLast 必须为 true，承接 onRetry
		const finalizedAssistant: UiMessage = {
			id: "assistant-final-101",
			role: "assistant",
			timestamp: 1_700_001_000_000,
			content: [{ type: "text", text: "final answer" }],
		};
		const idleState = makeUiState([...initialMessages, finalizedAssistant], {
			isStreaming: false,
			streamingMessage: null,
			turnTiming: { startedAt: 1_700_000_999_000, finishedAt: 1_700_001_000_000 },
		});
		syncMessagesFromState(idleState);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(MessageList, { state: idleState, onRetry })));
		});

		expect(lastPropsById.get("assistant-final-101")).toEqual({
			isLast: true,
			streaming: false,
			hasRetry: true,
			qnIndex: undefined,
		});
		// 孤岛内的用户消息必须正确接收 qnIndex（避免漏传导致最后一轮问题编号徽章丢失）
		expect(lastPropsById.get("user-current")?.qnIndex).toBe(100);

		// P1-2 回归：定稿后再发送新一轮 user 消息，上一轮 assistant 回复保持同一 DOM 节点（零 remount）
		const prevFinalNode = container.querySelector('[data-msg-id="assistant-final-101"]');
		expect(prevFinalNode).not.toBeNull();
		const nextUser: UiMessage = {
			id: "u-turn-102",
			role: "user",
			timestamp: 1_700_002_000_000,
			content: [{ type: "text", text: "next turn question" }],
		};
		const nextAssistant: UiMessage = {
			id: "a-turn-102",
			role: "assistant",
			timestamp: 1_700_002_001_000,
			content: [{ type: "text", text: "next turn answer" }],
		};
		const nextTurnState = makeUiState([...initialMessages, finalizedAssistant, nextUser, nextAssistant], {
			isStreaming: false,
			streamingMessage: null,
			turnDiffs: [
				{
					turnId: "diff-turn-101",
					userMessageId: "user-current",
					createdAt: 1_700_001_000_000,
					files: [{ path: "a.ts", displayPath: "a.ts", status: "modified", additions: 1, deletions: 0, patch: "" }],
				},
				{
					turnId: "diff-turn-102",
					userMessageId: "u-turn-102",
					createdAt: 1_700_002_001_000,
					files: [{ path: "b.ts", displayPath: "b.ts", status: "added", additions: 2, deletions: 0, patch: "" }],
				},
			],
		});
		syncMessagesFromState(nextTurnState);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(MessageList, { state: nextTurnState, onRetry })));
		});
		expect(container.querySelector('[data-msg-id="assistant-final-101"]')).toBe(prevFinalNode);
		expect(lastPropsById.get("u-turn-102")?.qnIndex).toBe(101);
		// 多轮驻留孤岛时，前序轮次与最新轮次的 TurnDiffSummaryCard 均须完整渲染
		expect(container.querySelectorAll(".turn-diff-card").length).toBe(2);
	});
});
