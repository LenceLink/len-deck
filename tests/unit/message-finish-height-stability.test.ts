// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { Message, stripInlineMarkers } from "../../web/src/components/Message.js";
import { syncStreamRenderKeys, type StreamKeyTracker } from "../../web/src/components/MessageList.js";
import { StreamMarkdown, hasSmoothHandoff } from "../../web/src/components/StreamMarkdown.js";
import { stepSmoothStream } from "../../web/src/stream-markdown.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { UiMessage } from "../../web/src/types.js";
import { stripMarkers } from "../../server/markers/index.js";
import {
	DshStreamAccumulator,
	assistantMessageEventToUiMessage,
	extractDshAssistantRawText,
} from "../../server/dsh/dsh-serialize.js";

let root: Root | null = null;

function renderMessage(message: UiMessage, streaming = false) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(
			createElement(
				LanguageProvider,
				null,
				createElement(Message, {
					message,
					toolResults: new Map(),
					liveOutputs: new Map(),
					toolStatuses: new Map(),
					streaming,
					isLast: true,
				} as unknown as Parameters<typeof Message>[0]),
			),
		);
	});
	return container;
}

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
	vi.restoreAllMocks();
});

describe("防止对话结束前后高度跳动与结构稳定性", () => {
	const assistantMessage = {
		id: "ast-1",
		role: "assistant",
		content: [{ type: "text", text: "这是正在输出的文本内容。" }],
		timestamp: Date.now(),
	} as unknown as UiMessage;

	it("流式进行中（streaming=true）与结束后（streaming=false），消息操作栏保持存在，避免结束瞬间突插一行高度", () => {
		const streamingContainer = renderMessage(assistantMessage, true);
		const streamingActions = streamingContainer.querySelector(".msg-actions");
		expect(streamingActions).not.toBeNull();

		if (root) act(() => root!.unmount());
		root = null;
		streamingContainer.remove();

		const finishedContainer = renderMessage(assistantMessage, false);
		const finishedActions = finishedContainer.querySelector(".msg-actions");
		expect(finishedActions).not.toBeNull();
	});

	it("纯工具调用与纯思考在流式前后均不渲染 .msg-actions，保持高度恒定", () => {
		const toolMessage = {
			id: "ast-tool",
			role: "assistant",
			content: [{ type: "toolCall", id: "tc-1", name: "bash", argumentsText: '{"command":"echo 1"}' }],
			timestamp: Date.now(),
		} as unknown as UiMessage;

		const c1 = renderMessage(toolMessage, true);
		expect(c1.querySelector(".msg-actions")).toBeNull();
		if (root) act(() => root!.unmount());
		root = null;
		c1.remove();

		const c2 = renderMessage(toolMessage, false);
		expect(c2.querySelector(".msg-actions")).toBeNull();
	});

	it("流式气泡定稿转入 state.messages 时保持 React renderKey 不变，避免整树卸载重挂载", () => {
		const tracker: StreamKeyTracker = {
			convKey: "conv-1:session-1",
			pending: null,
			finalizedMap: new Map(),
		};
		const transferred: Array<[string, string]> = [];

		const map1 = syncStreamRenderKeys(
			tracker,
			"conv-1:session-1",
			[{ id: "u-900-1", role: "user" }],
			{ id: "stream-1000", role: "assistant" },
			(from, to) => transferred.push([from, to]),
		);
		expect(map1.get("stream-1000") ?? "stream-1000").toBe("stream-1000");

		const map2 = syncStreamRenderKeys(
			tracker,
			"conv-1:session-1",
			[
				{ id: "u-900-1", role: "user" },
				{ id: "a-1000-2", role: "assistant" },
			],
			null,
			(from, to) => transferred.push([from, to]),
		);
		expect(map2.get("a-1000-2")).toBe("stream-1000");
		expect(transferred).toEqual([["stream-1000", "a-1000-2"]]);

		syncStreamRenderKeys(
			tracker,
			"conv-1:session-1",
			[
				{ id: "u-900-1", role: "user" },
				{ id: "a-1000-2", role: "assistant" },
				{ id: "t-call-1", role: "toolResult" },
			],
			{ id: "stream-2000", role: "assistant" },
		);
		const map3 = syncStreamRenderKeys(
			tracker,
			"conv-1:session-1",
			[
				{ id: "u-900-1", role: "user" },
				{ id: "a-1000-2", role: "assistant" },
				{ id: "t-call-1", role: "toolResult" },
				{ id: "a-2000-4", role: "assistant" },
			],
			null,
		);
		expect(map3.get("a-1000-2")).toBe("stream-1000");
		expect(map3.get("a-2000-4")).toBe("stream-2000");

		const mapReset = syncStreamRenderKeys(tracker, "conv-2:session-2", [{ id: "a-1000-2", role: "assistant" }], null);
		expect(mapReset.size).toBe(0);
	});

	it("流式消失与持久消息到达分属两帧时仍保持 renderKey，不丢映射", () => {
		const tracker: StreamKeyTracker = { convKey: "conv-1:session-1", pending: null, finalizedMap: new Map() };
		syncStreamRenderKeys(tracker, "conv-1:session-1", [{ id: "u-900-1", role: "user" }], {
			id: "stream-1000",
			role: "assistant",
		});
		// 第一帧：流式消息已消失，持久消息尚未进快照 —— pending 必须保留
		const mapGap = syncStreamRenderKeys(tracker, "conv-1:session-1", [{ id: "u-900-1", role: "user" }], null);
		expect(mapGap.size).toBe(0);
		expect(tracker.pending?.streamKey).toBe("stream-1000");
		// 第二帧：持久消息到达，仍能映射回同一个 key
		const mapAfter = syncStreamRenderKeys(
			tracker,
			"conv-1:session-1",
			[
				{ id: "u-900-1", role: "user" },
				{ id: "a-1000-2", role: "assistant" },
			],
			null,
		);
		expect(mapAfter.get("a-1000-2")).toBe("stream-1000");
		expect(tracker.pending).toBe(null);
	});

	it("流式中断后新一轮 user 消息先到时放弃映射，不误绑", () => {
		const tracker: StreamKeyTracker = { convKey: "conv-1:session-1", pending: null, finalizedMap: new Map() };
		syncStreamRenderKeys(tracker, "conv-1:session-1", [{ id: "u-900-1", role: "user" }], {
			id: "stream-3000",
			role: "assistant",
		});
		syncStreamRenderKeys(
			tracker,
			"conv-1:session-1",
			[
				{ id: "u-900-1", role: "user" },
				{ id: "u-4000-1", role: "user" },
			],
			null,
		);
		expect(tracker.pending).toBe(null);
		expect(tracker.finalizedMap.size).toBe(0);
	});

	it("会话回滚截断导致消息数小于 pending.index 时清空 pending，避免后续误绑", () => {
		const tracker: StreamKeyTracker = { convKey: "conv-1:session-1", pending: null, finalizedMap: new Map() };
		syncStreamRenderKeys(
			tracker,
			"conv-1:session-1",
			[
				{ id: "u-900-1", role: "user" },
				{ id: "a-900-2", role: "assistant" },
				{ id: "u-1000-1", role: "user" },
			],
			{ id: "stream-5000", role: "assistant" },
		);
		expect(tracker.pending?.index).toBe(3);
		// 回滚截断到仅剩 1 条消息且流式已停
		syncStreamRenderKeys(tracker, "conv-1:session-1", [{ id: "u-900-1", role: "user" }], null);
		expect(tracker.pending).toBe(null);
	});

	it("收尾排空单帧步长封顶 40 字，避免积压过大时一帧跳高", () => {
		const longText = "一二三四五六七八九十".repeat(100);
		expect(stepSmoothStream(longText, 100, true) - 100).toBe(40);
		expect(stepSmoothStream(longText, 995, true)).toBe(997);
	});

	it("StreamMarkdown 跨挂载交接消费后清空单槽，且仅靠 resumedRef 也能排空至全文", () => {
		let rafSeq = 0;
		const rafMap = new Map<number, FrameRequestCallback>();
		const origRaf = globalThis.requestAnimationFrame;
		const origCancel = globalThis.cancelAnimationFrame;
		globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
			const id = ++rafSeq;
			rafMap.set(id, cb);
			return id;
		};
		globalThis.cancelAnimationFrame = (id: number) => {
			rafMap.delete(id);
		};
		const flushFrame = (ts: number) => {
			const batch = [...rafMap.values()];
			rafMap.clear();
			for (const cb of batch) cb(ts);
		};
		const text = "这是一段用于测试跨挂载平滑交接的较长正文内容。".repeat(10);
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		try {
			// 实例 1：流式推进一帧，登记 smoothHandoff 后卸载
			act(() => {
				root!.render(createElement(StreamMarkdown, { text, active: true, finishing: false }));
			});
			act(() => {
				flushFrame(100);
			});
			expect(hasSmoothHandoff(text)).toBe(true);

			// 实例 2：重挂载接替（即使 finishing=false，resumedRef 也要驱动排空并清空单槽）
			const onSettled = vi.fn();
			act(() => {
				root!.render(
					createElement(StreamMarkdown, { key: "remounted", text, active: false, finishing: false, onSettled }),
				);
			});
			expect(hasSmoothHandoff(text)).toBe(false);
			// 推进多帧直至排空完成
			for (let t = 200; t <= 1000 && rafMap.size > 0; t += 20) {
				act(() => {
					flushFrame(t);
				});
			}
			expect(onSettled).toHaveBeenCalled();
			expect(container.textContent).toBe(text);
			expect(hasSmoothHandoff(text)).toBe(false);
		} finally {
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancel;
		}
	});

	it("多槽平滑交接池：并发两个不同前缀的 StreamMarkdown 互不覆盖彼此的交接进度", () => {
		const origRaf = globalThis.requestAnimationFrame;
		const origCancel = globalThis.cancelAnimationFrame;
		const rafMap = new Map<number, FrameRequestCallback>();
		let nextId = 1;
		globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
			const id = nextId++;
			rafMap.set(id, cb);
			return id;
		}) as typeof requestAnimationFrame;
		globalThis.cancelAnimationFrame = ((id: number) => {
			rafMap.delete(id);
		}) as typeof cancelAnimationFrame;
		const flushFrame = (ts: number) => {
			const batch = [...rafMap.values()];
			rafMap.clear();
			for (const cb of batch) cb(ts);
		};
		const textA = "正文流式输出内容 A，用于验证独立槽位不会互相覆盖。".repeat(8);
		const textB = "思考流式输出内容 B，与正文同时推进并独立保留交接槽。".repeat(8);
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		try {
			act(() => {
				root!.render(
					createElement(
						"div",
						null,
						createElement(StreamMarkdown, { key: "a", text: textA, active: true }),
						createElement(StreamMarkdown, { key: "b", text: textB, active: true }),
					),
				);
			});
			act(() => {
				flushFrame(100);
			});
			expect(hasSmoothHandoff(textA)).toBe(true);
			expect(hasSmoothHandoff(textB)).toBe(true);
		} finally {
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancel;
		}
	});

	it("smoothHandoffPool 按 scope 隔离：同前缀不同作用域互不命中也互不清空", () => {
		const origRaf = globalThis.requestAnimationFrame;
		const origCancel = globalThis.cancelAnimationFrame;
		const rafMap = new Map<number, FrameRequestCallback>();
		let nextId = 1;
		globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
			const id = nextId++;
			rafMap.set(id, cb);
			return id;
		}) as typeof requestAnimationFrame;
		globalThis.cancelAnimationFrame = ((id: number) => {
			rafMap.delete(id);
		}) as typeof cancelAnimationFrame;
		const flushFrame = (ts: number) => {
			const batch = [...rafMap.values()];
			rafMap.clear();
			for (const cb of batch) cb(ts);
		};
		const sharedText = "这是完全相同开头的较长文本，用于验证不同 handoffScope 之间的严格隔离。".repeat(6);
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		try {
			act(() => {
				root!.render(createElement(StreamMarkdown, { text: sharedText, active: true, handoffScope: "assistant-text" }));
			});
			act(() => {
				flushFrame(100);
			});
			expect(hasSmoothHandoff(sharedText, "assistant-text")).toBe(true);
			expect(hasSmoothHandoff(sharedText, "thinking")).toBe(false);
			expect(hasSmoothHandoff(sharedText)).toBe(false);

			// 用其他 scope 重挂载不得消费 assistant-text 的交接槽
			act(() => {
				root!.render(
					createElement(StreamMarkdown, {
						key: "other-scope",
						text: sharedText,
						active: false,
						handoffScope: "thinking",
					}),
				);
			});
			expect(hasSmoothHandoff(sharedText, "assistant-text")).toBe(true);
		} finally {
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancel;
		}
	});

	it("仅靠 handoff 续接排空时（active=false, finishing=false）仍启用尾段保护，且掉帧按 dt 补偿（封顶 3 拍）", () => {
		const origRaf = globalThis.requestAnimationFrame;
		const origCancel = globalThis.cancelAnimationFrame;
		const rafMap = new Map<number, FrameRequestCallback>();
		let nextId = 1;
		globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
			const id = nextId++;
			rafMap.set(id, cb);
			return id;
		}) as typeof requestAnimationFrame;
		globalThis.cancelAnimationFrame = ((id: number) => {
			rafMap.delete(id);
		}) as typeof cancelAnimationFrame;
		const flushFrame = (ts: number) => {
			const batch = [...rafMap.values()];
			rafMap.clear();
			for (const cb of batch) cb(ts);
		};
		const text = "请参考 [查看文档](https://example.com/very/long/path/to/doc/page.html) 了解完整说明。";
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		try {
			// 实例 1 推进两帧后卸载，交由实例 2 仅靠 handoff 续接（active=false, finishing=false）
			act(() => {
				root!.render(createElement(StreamMarkdown, { text, active: true, handoffScope: "resume-mask" }));
			});
			act(() => {
				flushFrame(100);
			});
			act(() => {
				flushFrame(125);
			});
			act(() => {
				root!.render(
					createElement(StreamMarkdown, {
						key: "resumed",
						text,
						active: false,
						finishing: false,
						handoffScope: "resume-mask",
					}),
				);
			});
			// 推进到未闭合 URL 中间：尾段保护仍生效，不把半截 `https://example.com/` 暴露为纯文本
			act(() => {
				flushFrame(200);
			});
			act(() => {
				flushFrame(220);
			});
			const renderedMid = container.textContent ?? "";
			expect(renderedMid).toBe("请参考 查看文档");
			expect(renderedMid).not.toContain("https://example.com/");

			// 独立验证掉帧按 dt 补偿：同等纯文本下，掉帧 dt=100ms（封顶 3 拍）比正常 dt=25ms（1 拍）推进更快
			const plain = "一二三四五六七八九十".repeat(12);
			act(() => {
				root!.render(createElement(StreamMarkdown, { key: "dt-check", text: plain, active: true }));
			});
			act(() => {
				flushFrame(1000);
			});
			const afterFirst = container.textContent?.length ?? 0;
			act(() => {
				flushFrame(1025);
			});
			const stepNormal = (container.textContent?.length ?? 0) - afterFirst;
			const beforeDrop = container.textContent?.length ?? 0;
			act(() => {
				flushFrame(1125);
			});
			const stepDropped = (container.textContent?.length ?? 0) - beforeDrop;
			expect(stepNormal).toBeGreaterThan(0);
			expect(stepDropped).toBeGreaterThan(stepNormal * 2);
		} finally {
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancel;
		}
	});

	it("前后端同构剥离内联标记（含流式末尾半截标记与 DSH 序列化），且保留原始文本供 MarkerService 执行", () => {
		const raw =
			"[[conv:rename:检查 Issue #621 处理状态]]是的，代码已在本地工作区完成。\n\n[[action:suggest:立即修复,prompt=请修复]]";
		expect(stripMarkers(raw)).toBe("是的，代码已在本地工作区完成。");
		expect(stripInlineMarkers(raw, false)).toBe("是的，代码已在本地工作区完成。");

		const streamingRaw = "正文内容 [[B]] 正常保留 [[action:suggest:半截";
		expect(stripMarkers(streamingRaw, { stripTrailingIncomplete: true })).toBe("正文内容 [[B]] 正常保留");
		expect(stripInlineMarkers(streamingRaw, true)).toBe("正文内容 [[B]] 正常保留");

		const dshEventData = {
			message: {
				id: "msg-1",
				time: 123456,
				content: [{ type: "text", text: raw }],
			},
		};
		expect(extractDshAssistantRawText(dshEventData)).toBe(raw);
		const dshUi = assistantMessageEventToUiMessage(dshEventData);
		expect(dshUi?.content).toEqual([{ type: "text", text: "是的，代码已在本地工作区完成。", truncated: false }]);

		const acc = new DshStreamAccumulator(1, 0);
		acc.apply({ type: "block-start", index: 0, blockType: "text" });
		acc.apply({ type: "text-delta", index: 0, text: streamingRaw });
		expect(acc.toUiMessage().content).toEqual([{ type: "text", text: "正文内容 [[B]] 正常保留" }]);
	});
});
