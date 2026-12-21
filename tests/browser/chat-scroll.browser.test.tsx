import { useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useChatScroll, type UseChatScrollReturn } from "../../web/src/components/use-chat-scroll";
import type { UiMessage } from "../../web/src/types";

/** 等待两帧，确保 React 提交与浏览器真实排版完成 */
async function flushLayout(): Promise<void> {
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
}

interface HarnessProps {
	messages: UiMessage[];
	isStreaming: boolean;
	conversationId: string;
	viewportHeight: number;
	onApi: (api: UseChatScrollReturn) => void;
}

function ChatScrollHarness({ messages, isStreaming, conversationId, viewportHeight, onApi }: HarnessProps) {
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const contentRef = useRef<HTMLDivElement | null>(null);
	const questions = messages
		.filter((m) => m.role === "user")
		.map((m) => ({
			id: m.id,
			text: String((m.content?.[0] as { text?: string } | undefined)?.text ?? m.id),
		}));
	const api = useChatScroll({
		scrollRef,
		contentRef,
		messages,
		isStreaming,
		conversationId,
		sessionFile: `/tmp/${conversationId}.jsonl`,
		questions,
		hasEarlier: false,
		loadEarlier: () => {},
		scheduleActiveFromScroll: () => {},
	});
	onApi(api);
	return (
		<div
			ref={scrollRef}
			data-testid="chat-scroll-box"
			onWheel={api.handleWheel}
			onTouchStart={api.handleTouchStart}
			onTouchMove={api.handleTouchMove}
			onTouchEnd={api.handleTouchEnd}
			onPointerDown={api.handlePointerDown}
			onScroll={api.onScroll}
			style={{
				height: viewportHeight,
				width: 360,
				overflowY: "auto",
				position: "relative",
				border: "1px solid #444",
			}}
		>
			<div ref={contentRef} data-testid="chat-scroll-content">
				{messages.map((m) => (
					<div
						key={m.id}
						data-msg-id={m.id}
						data-role={m.role}
						style={{
							minHeight:
								m.role === "assistant" ? Number((m.content?.[0] as { text?: string } | undefined)?.text) || 120 : 80,
							padding: 12,
							boxSizing: "border-box",
						}}
					>
						{m.id}
					</div>
				))}
			</div>
		</div>
	);
}

function makeMsg(id: string, role: "user" | "assistant", heightPx: number): UiMessage {
	return {
		id,
		role,
		content: [{ type: "text", text: String(heightPx) }],
		timestamp: Date.now(),
	} as unknown as UiMessage;
}

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function renderHarness(props: HarnessProps): void {
	if (!activeHost) {
		activeHost = document.createElement("div");
		document.body.appendChild(activeHost);
		activeRoot = createRoot(activeHost);
	}
	activeRoot!.render(<ChatScrollHarness {...props} />);
}

afterEach(async () => {
	activeRoot?.unmount();
	activeRoot = null;
	activeHost?.remove();
	activeHost = null;
	await flushLayout();
});

describe("useChatScroll 真浏览器稳态回归（4A）", () => {
	it("覆盖：流式长回复停靠 → 视口变矮保持贴底 → 滚轮上滑脱离 → 切换会话复位", async () => {
		let latestApi!: UseChatScrollReturn;
		const baseMessages: UiMessage[] = [
			makeMsg("u1", "user", 80),
			makeMsg("a1", "assistant", 260),
			makeMsg("u2", "user", 80),
			makeMsg("a2", "assistant", 260),
		];

		// 1. 初始贴底加载
		renderHarness({
			messages: baseMessages,
			isStreaming: false,
			conversationId: "conv-1",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();

		const box = document.querySelector<HTMLElement>("[data-testid='chat-scroll-box']")!;
		expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
		await vi.waitFor(() => {
			expect(latestApi.stickBottom).toBe(true);
			expect(latestApi.stickRef.current).toBe(true);
			expect(latestApi.escapedRef.current).toBe(false);
		});

		// 2. 视口变矮（模拟软键盘弹起 300 -> 180），贴底态应继续保持贴底
		renderHarness({
			messages: baseMessages,
			isStreaming: false,
			conversationId: "conv-1",
			viewportHeight: 180,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		await vi.waitFor(() => {
			const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
			expect(dist).toBeLessThanOrEqual(4);
			expect(latestApi.escapedRef.current).toBe(false);
		});

		// 恢复视口 300，进入流式超长最终回复（高度 700 > 300）→ 触发停靠（pinned-reply-top），不滚到最底
		const streamingMessages = [...baseMessages, makeMsg("u3", "user", 80), makeMsg("a3", "assistant", 700)];
		renderHarness({
			messages: streamingMessages,
			isStreaming: true,
			conversationId: "conv-1",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		await vi.waitFor(() => {
			// 自动跟随仍为 true（stickRef），且未处于 escaped
			expect(latestApi.stickRef.current).toBe(true);
			expect(latestApi.escapedRef.current).toBe(false);
			// 超长回复停靠在回复顶部附近，而不是直接拉到底部
			const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
			expect(dist).toBeGreaterThan(100);
		});

		// 3. 用户滚轮上滑脱离
		box.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
		box.scrollTop = Math.max(0, box.scrollTop - 120);
		box.dispatchEvent(new Event("scroll", { bubbles: true }));
		await flushLayout();
		await vi.waitFor(() => {
			expect(latestApi.escapedRef.current).toBe(true);
			expect(latestApi.stickRef.current).toBe(false);
			expect(latestApi.stickBottom).toBe(false);
		});

		// 4. 切换会话复位：escapedRef 归零、重新贴底
		const conv2Messages: UiMessage[] = [makeMsg("c2-u1", "user", 80), makeMsg("c2-a1", "assistant", 480)];
		renderHarness({
			messages: conv2Messages,
			isStreaming: false,
			conversationId: "conv-2",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		await vi.waitFor(() => {
			expect(latestApi.escapedRef.current).toBe(false);
			expect(latestApi.stickRef.current).toBe(true);
			expect(latestApi.stickBottom).toBe(true);
			const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
			expect(dist).toBeLessThanOrEqual(4);
		});
	});
});
