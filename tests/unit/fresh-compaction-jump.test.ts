// @vitest-environment jsdom
import React, { useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compactionStableKey, useFreshCompactionId } from "../../web/src/hooks/useMessageListExtras";
import type { UiMessage } from "../../web/src/types";

function makeCompaction(id: string, ts: number, summary = "历史摘要", tokensBefore = 50000): UiMessage {
	return {
		id,
		role: "compactionSummary",
		timestamp: ts,
		tokensBefore,
		content: [{ type: "text", text: summary }],
	} as unknown as UiMessage;
}

function makeMsg(id: string, role: "user" | "assistant", ts: number, text = "msg"): UiMessage {
	return {
		id,
		role,
		timestamp: ts,
		content: [{ type: "text", text }],
	} as unknown as UiMessage;
}

describe("useFreshCompactionId", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		delete (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
	});

	function renderProbe(initial: { messages: UiMessage[]; convId: string; isCompacting?: boolean }) {
		let latest: string | null = null;
		function Harness(props: { messages: UiMessage[]; convId: string; isCompacting?: boolean }) {
			const { freshCompactionId } = useFreshCompactionId({
				liveMessages: props.messages,
				conversationId: props.convId,
				isCompacting: props.isCompacting,
			});
			useEffect(() => {
				latest = freshCompactionId;
			}, [freshCompactionId]);
			return null;
		}
		act(() => {
			root.render(React.createElement(Harness, initial));
		});
		return {
			getLatest: () => latest,
			rerender: (next: { messages: UiMessage[]; convId: string; isCompacting?: boolean }) => {
				act(() => {
					root.render(React.createElement(Harness, next));
				});
			},
		};
	}

	it("edit_message 重算 compactionSummary 序号时不再误判为新压缩卡", () => {
		const initialMessages = [
			makeMsg("u-1000-1", "user", 1000),
			makeMsg("a-1001-2", "assistant", 1001),
			makeCompaction("cs-1002-12", 1002, "前半段摘要", 42000),
			makeMsg("u-1003-13", "user", 1003),
			makeMsg("a-1004-14", "assistant", 1004),
		];
		const probe = renderProbe({ messages: initialMessages, convId: "conv-1", isCompacting: false });
		expect(probe.getLatest()).toBeNull();

		// 模拟 pi 引擎 editMessage 清空 msgIds 并重置 nextMsgId = 1 后，历史压缩卡拿到新序号 cs-1002-3
		const reorderedMessages = [
			makeMsg("u-1000-1", "user", 1000),
			makeMsg("a-1001-2", "assistant", 1001),
			makeCompaction("cs-1002-3", 1002, "前半段摘要", 42000),
			makeMsg("u-1005-4", "user", 1005),
		];
		expect(compactionStableKey(initialMessages[2])).toBe(compactionStableKey(reorderedMessages[2]));
		probe.rerender({ messages: reorderedMessages, convId: "conv-1", isCompacting: false });
		expect(probe.getLatest()).toBeNull();
	});

	it("非压缩态翻页或预览转全量露出历史中间旧压缩卡时不触发跳转", () => {
		const initialMessages = [makeMsg("u-2000-1", "user", 2000), makeMsg("a-2001-2", "assistant", 2001)];
		const probe = renderProbe({ messages: initialMessages, convId: "conv-2", isCompacting: false });
		expect(probe.getLatest()).toBeNull();

		const withOlderHistory = [
			makeMsg("u-1000-1", "user", 1000),
			makeCompaction("cs-1500-2", 1500, "更早的压缩摘要", 30000),
			...initialMessages,
		];
		probe.rerender({ messages: withOlderHistory, convId: "conv-2", isCompacting: false });
		expect(probe.getLatest()).toBeNull();
	});

	it("真正刚完成压缩（isCompacting 结束或末尾新增）时正常返回新压缩卡 id", () => {
		const base = [makeMsg("u-1000-1", "user", 1000), makeMsg("a-1001-2", "assistant", 1001)];
		const probe = renderProbe({ messages: base, convId: "conv-3", isCompacting: true });
		expect(probe.getLatest()).toBeNull();

		const afterCompact = [...base, makeCompaction("cs-1002-3", 1002, "新压缩摘要", 60000)];
		probe.rerender({ messages: afterCompact, convId: "conv-3", isCompacting: false });
		expect(probe.getLatest()).toBe("cs-1002-3");
	});
});
