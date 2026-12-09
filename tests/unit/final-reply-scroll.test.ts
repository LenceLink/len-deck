// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { computeFinalReplyPinTop, findFinalReplyMessageId } from "../../web/src/components/chat-scroll-helpers.js";
import type { UiMessage } from "../../web/src/types.js";

function msg(id: string, role: string, content: unknown[]): UiMessage {
	return { id, role, content } as unknown as UiMessage;
}

describe("findFinalReplyMessageId", () => {
	it("returns null while assistant is only thinking or calling tools", () => {
		const list = [
			msg("u1", "user", [{ type: "text", text: "hi" }]),
			msg("a1", "assistant", [{ type: "thinking", thinking: "pondering" }]),
		];
		expect(findFinalReplyMessageId(list)).toBeNull();

		const withTool = [
			msg("u1", "user", [{ type: "text", text: "hi" }]),
			msg("a1", "assistant", [
				{ type: "text", text: "let me check" },
				{ type: "toolCall", id: "tc1", name: "read", arguments: {} },
			]),
		];
		expect(findFinalReplyMessageId(withTool)).toBeNull();
	});

	it("returns the assistant message id when final text reply has no toolCall", () => {
		const list = [
			msg("u1", "user", [{ type: "text", text: "hi" }]),
			msg("a1", "assistant", [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }]),
			msg("tr1", "toolResult", [{ type: "text", text: "ok" }]),
			msg("a2", "assistant", [
				{ type: "thinking", thinking: "done" },
				{ type: "text", text: "Here is the final answer." },
			]),
		];
		expect(findFinalReplyMessageId(list)).toBe("a2");
	});

	it("returns the assistant message id when final text follows hook/toolCall/thinking in the same message", () => {
		const list = [
			msg("u1", "user", [{ type: "text", text: "hi" }]),
			msg("a1", "assistant", [
				{ type: "toolCall", id: "hk1", name: "hook", arguments: {} },
				{ type: "text", text: "- 已完成：进度汇报" },
				{ type: "toolCall", id: "tc1", name: "read_file", arguments: {} },
				{ type: "thinking", thinking: "analyzing" },
				{ type: "text", text: "这是真正的超长最终回复正文。" },
			]),
		];
		expect(findFinalReplyMessageId(list)).toBe("a1");

		const withTrailingHook = [
			...list,
			msg("a2", "assistant", [{ type: "toolCall", id: "hk2", name: "hook", arguments: {} }]),
		];
		expect(findFinalReplyMessageId(withTrailingHook)).toBe("a1");
	});

	it("does not cross turn boundary back to previous assistant reply", () => {
		const list = [
			msg("a1", "assistant", [{ type: "text", text: "old answer" }]),
			msg("u2", "user", [{ type: "text", text: "next question" }]),
		];
		expect(findFinalReplyMessageId(list)).toBeNull();
	});
});

describe("computeFinalReplyPinTop", () => {
	function makeScrollEl(opts: {
		scrollTop: number;
		scrollHeight: number;
		clientHeight: number;
		msgTopInViewport: number;
	}) {
		const el = document.createElement("div");
		Object.defineProperty(el, "scrollTop", { value: opts.scrollTop, configurable: true });
		Object.defineProperty(el, "scrollHeight", { value: opts.scrollHeight, configurable: true });
		Object.defineProperty(el, "clientHeight", { value: opts.clientHeight, configurable: true });
		el.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
		const msgEl = document.createElement("div");
		msgEl.setAttribute("data-msg-id", "a2");
		msgEl.getBoundingClientRect = () => ({ top: opts.msgTopInViewport }) as DOMRect;
		el.appendChild(msgEl);
		return el;
	}

	it("returns null when the entire final reply still fits in the viewport", () => {
		// msgTop = 300 - 100 + 200 = 400, anchorTop = 388; bottomTop = 800 - 500 = 300 <= 388
		const el = makeScrollEl({ scrollTop: 200, scrollHeight: 800, clientHeight: 500, msgTopInViewport: 300 });
		expect(computeFinalReplyPinTop(el, "a2")).toBeNull();
	});

	it("returns anchorTop when scrolling to bottom would push reply start above viewport", () => {
		// msgTop = 120 - 100 + 400 = 420, anchorTop = 420 (topInsetPx = 0); bottomTop = 1400 - 500 = 900 > 420
		const el = makeScrollEl({ scrollTop: 400, scrollHeight: 1400, clientHeight: 500, msgTopInViewport: 120 });
		expect(computeFinalReplyPinTop(el, "a2")).toBe(420);
	});
});
