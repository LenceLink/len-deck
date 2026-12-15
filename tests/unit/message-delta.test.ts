import { describe, expect, it } from "vitest";
import { applyMessageDelta, type MessageDeltaMsg, type MessageDeltaUiState } from "../../web/src/message-delta.js";

type Streaming = NonNullable<MessageDeltaUiState["streamingMessage"]>;

function makeUi(streaming?: Streaming): MessageDeltaUiState {
	return {
		streamingMessage: streaming,
		stats: {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

let seq = 0;
function delta(partial: Partial<MessageDeltaMsg> = {}): MessageDeltaMsg {
	return {
		type: "message_delta",
		conversationId: "c1",
		seq: ++seq,
		messageId: "stream-100",
		usage: null,
		assistantMessageEvent: {
			type: "text_delta",
			contentIndex: undefined,
			delta: "",
		},
		...partial,
	};
}

describe("applyMessageDelta", () => {
	it("appends text deltas onto an empty streaming message and guarantees role=assistant", () => {
		const next = applyMessageDelta(makeUi(), delta({ assistantMessageEvent: { type: "text_delta", delta: "你好" } }));
		expect(next.streamingMessage?.role).toBe("assistant");
		expect(next.streamingMessage?.content).toEqual([{ type: "text", text: "你好" }]);
	});

	it("extends the existing text block without mutating previous state", () => {
		const first = applyMessageDelta(makeUi(), delta({ assistantMessageEvent: { type: "text_delta", delta: "a" } }));
		const second = applyMessageDelta(first, delta({ assistantMessageEvent: { type: "text_delta", delta: "b" } }));
		expect(second.streamingMessage?.content).toEqual([{ type: "text", text: "ab" }]);
		expect(
			applyMessageDelta(first, delta({ assistantMessageEvent: { type: "text_delta", delta: "b" } })).streamingMessage
				?.content,
		).toEqual([{ type: "text", text: "ab" }]);
		expect(first.streamingMessage?.content).toEqual([{ type: "text", text: "a" }]);
	});

	it("creates a separate thinking block then a text block with role=assistant preserved", () => {
		let ui = makeUi();
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "thinking_delta", delta: "想" } }));
		expect(ui.streamingMessage?.role).toBe("assistant");
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "thinking_delta", delta: "考" } }));
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", delta: "答" } }));
		expect(ui.streamingMessage?.role).toBe("assistant");
		expect(ui.streamingMessage?.content).toEqual([
			{ type: "thinking", thinking: "想考" },
			{ type: "text", text: "答" },
		]);
	});

	it("targets a block by contentIndex when provided", () => {
		let ui = makeUi();
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "thinking_delta", delta: "t1" } }));
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", delta: "x" } }));
		ui = applyMessageDelta(
			ui,
			delta({ assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "+2" } }),
		);
		expect(ui.streamingMessage?.content[0]).toEqual({
			type: "thinking",
			thinking: "t1+2",
		});
	});

	it("contentIndex 跳号时按 _contentIndex 归位，不插空占位块也不拆段", () => {
		let ui = makeUi();
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "A" } }));
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "C" } }));
		expect(ui.streamingMessage?.content).toEqual([
			{ type: "text", text: "A", _contentIndex: 0 },
			{ type: "text", text: "C", _contentIndex: 2 },
		]);

		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "C2" } }));
		expect(ui.streamingMessage?.content).toEqual([
			{ type: "text", text: "A", _contentIndex: 0 },
			{ type: "text", text: "CC2", _contentIndex: 2 },
		]);

		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "A2" } }));
		expect(ui.streamingMessage?.content).toEqual([
			{ type: "text", text: "AA2", _contentIndex: 0 },
			{ type: "text", text: "CC2", _contentIndex: 2 },
		]);
	});

	it("乱序到达的 contentIndex 块仍按 _contentIndex 定位追加", () => {
		let ui = makeUi();
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "b" } }));
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a" } }));
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "+" } }));
		expect(ui.streamingMessage?.content).toEqual([
			{ type: "text", text: "b+", _contentIndex: 1 },
			{ type: "text", text: "a", _contentIndex: 0 },
		]);
	});

	it("兼容无 _contentIndex 的旧块：同类型追加、类型不同原地替换", () => {
		const snap = makeUi({
			id: "stream-100",
			content: [
				{ type: "thinking", thinking: "old" },
				{ type: "text", text: "keep" },
			],
		});
		const replaced = applyMessageDelta(
			snap,
			delta({ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "new" } }),
		);
		expect(replaced.streamingMessage?.content[0]).toEqual({
			type: "text",
			text: "new",
			_contentIndex: 0,
		});
		expect(replaced.streamingMessage?.content[1]).toEqual({ type: "text", text: "keep" });

		const appended = applyMessageDelta(
			snap,
			delta({ assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "+2" } }),
		);
		expect(appended.streamingMessage?.content[0]).toEqual({ type: "thinking", thinking: "old+2" });
	});

	it("显式 contentIndex 命中已有 _contentIndex 但类型不同时原地替换", () => {
		let ui = makeUi();
		ui = applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "x" } }));
		ui = applyMessageDelta(
			ui,
			delta({ assistantMessageEvent: { type: "thinking_delta", contentIndex: 2, delta: "t" } }),
		);
		expect(ui.streamingMessage?.content).toEqual([{ type: "thinking", thinking: "t", _contentIndex: 2 }]);
	});

	it("patches onto the snapshot's streamingMessage with the same id and starts fresh on id change", () => {
		const snap = makeUi({
			id: "stream-100",
			content: [{ type: "text", text: "快照" }],
		});
		const next = applyMessageDelta(snap, delta({ assistantMessageEvent: { type: "text_delta", delta: "+" } }));
		expect(next.streamingMessage?.content).toEqual([{ type: "text", text: "快照+" }]);
		const other = applyMessageDelta(
			next,
			delta({ messageId: "stream-200", assistantMessageEvent: { type: "text_delta", delta: "新" } }),
		);
		expect(other.streamingMessage?.id).toBe("stream-200");
		expect(other.streamingMessage?.content).toEqual([{ type: "text", text: "新" }]);
	});

	it("merges usage into stats.tokens and keeps other token fields", () => {
		const next = applyMessageDelta(makeUi(), delta({ usage: { input: 10, output: 5, total: 15 } }));
		expect(next.stats.tokens).toMatchObject({ input: 10, output: 5, total: 15, cacheRead: 0 });
	});

	it("non-delta event types only update stats", () => {
		const next = applyMessageDelta(
			makeUi(),
			delta({ usage: { input: 1, output: 2, total: 3 }, assistantMessageEvent: { type: "start" } }),
		);
		expect(next.stats.tokens).toMatchObject({ total: 3 });
		expect(next.streamingMessage).toBeUndefined();
	});

	it("empty delta leaves state untouched (same reference)", () => {
		const ui = makeUi();
		expect(applyMessageDelta(ui, delta({ assistantMessageEvent: { type: "text_delta", delta: "" } }))).toBe(ui);
	});
});
