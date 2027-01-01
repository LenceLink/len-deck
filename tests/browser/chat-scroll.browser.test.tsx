import { useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useChatScroll, type UseChatScrollReturn } from "../../web/src/components/use-chat-scroll";
import { MessageList } from "../../web/src/components/MessageList";
import { LanguageProvider } from "../../web/src/i18n";
import {
	cancelPendingMessageDeltas,
	pushMessageDelta,
	setMessageDeltaBatchingForTest,
	syncMessagesFromState,
} from "../../web/src/messages-store";
import type { UiMessage, UiState } from "../../web/src/types";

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

	it("回复顶部停靠后继续流式撑高与结束：scrollTop 稳定停在回复开头不漂移", async () => {
		let latestApi!: UseChatScrollReturn;
		const baseMessages: UiMessage[] = [makeMsg("u1", "user", 80), makeMsg("a1", "assistant", 260)];

		renderHarness({
			messages: [...baseMessages, makeMsg("u2", "user", 80), makeMsg("a2", "assistant", 700)],
			isStreaming: true,
			conversationId: "conv-pin-grow",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();

		const box = document.querySelector<HTMLElement>("[data-testid='chat-scroll-box']")!;
		await vi.waitFor(() => {
			expect(latestApi.stickRef.current).toBe(true);
			expect(latestApi.escapedRef.current).toBe(false);
			expect(latestApi.stickBottom).toBe(false);
			const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
			expect(dist).toBeGreaterThan(100);
		});

		const pinnedScrollTop = box.scrollTop;

		// 流式继续吐字撑高：700 -> 1200 -> 1800
		for (const nextHeight of [1200, 1800]) {
			renderHarness({
				messages: [...baseMessages, makeMsg("u2", "user", 80), makeMsg("a2", "assistant", nextHeight)],
				isStreaming: true,
				conversationId: "conv-pin-grow",
				viewportHeight: 300,
				onApi: (api) => {
					latestApi = api;
				},
			});
			await flushLayout();
			expect(Math.abs(box.scrollTop - pinnedScrollTop)).toBeLessThanOrEqual(2);
			expect(latestApi.stickRef.current).toBe(true);
			expect(latestApi.escapedRef.current).toBe(false);
			expect(latestApi.stickBottom).toBe(false);
		}

		// 流式结束：未豁免时仍停在回复开头，不强拉到最底
		renderHarness({
			messages: [...baseMessages, makeMsg("u2", "user", 80), makeMsg("a2", "assistant", 1800)],
			isStreaming: false,
			conversationId: "conv-pin-grow",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		expect(Math.abs(box.scrollTop - pinnedScrollTop)).toBeLessThanOrEqual(2);
		expect(latestApi.stickRef.current).toBe(true);
		expect(latestApi.escapedRef.current).toBe(false);
	});

	it("停靠态点回底豁免后继续流式贴底，且新一轮超长回复重新触发停靠", async () => {
		let latestApi!: UseChatScrollReturn;
		const baseMessages: UiMessage[] = [makeMsg("u1", "user", 80), makeMsg("a1", "assistant", 260)];

		renderHarness({
			messages: [...baseMessages, makeMsg("u2", "user", 80), makeMsg("a2", "assistant", 700)],
			isStreaming: true,
			conversationId: "conv-exempt",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();

		const box = document.querySelector<HTMLElement>("[data-testid='chat-scroll-box']")!;
		await vi.waitFor(() => {
			expect(box.scrollHeight - box.scrollTop - box.clientHeight).toBeGreaterThan(100);
		});

		// 用户主动点击回底按钮：立即贴底并豁免 a2
		latestApi.scrollToBottom();
		await flushLayout();
		await vi.waitFor(() => {
			expect(box.scrollHeight - box.scrollTop - box.clientHeight).toBeLessThanOrEqual(4);
			expect(latestApi.stickBottom).toBe(true);
			expect(latestApi.stickRef.current).toBe(true);
		});

		// a2 继续流式撑高：因已豁免，应持续贴底而非跳回开头
		renderHarness({
			messages: [...baseMessages, makeMsg("u2", "user", 80), makeMsg("a2", "assistant", 1400)],
			isStreaming: true,
			conversationId: "conv-exempt",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		await vi.waitFor(() => {
			expect(box.scrollHeight - box.scrollTop - box.clientHeight).toBeLessThanOrEqual(4);
			expect(latestApi.stickBottom).toBe(true);
		});

		// 新一轮超长回复 a3 到来：上一轮豁免不泄漏，应重新停靠在 a3 开头
		renderHarness({
			messages: [
				...baseMessages,
				makeMsg("u2", "user", 80),
				makeMsg("a2", "assistant", 1400),
				makeMsg("u3", "user", 80),
				makeMsg("a3", "assistant", 750),
			],
			isStreaming: true,
			conversationId: "conv-exempt",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		await vi.waitFor(() => {
			expect(latestApi.stickRef.current).toBe(true);
			expect(latestApi.escapedRef.current).toBe(false);
			expect(latestApi.stickBottom).toBe(false);
			expect(box.scrollHeight - box.scrollTop - box.clientHeight).toBeGreaterThan(100);
		});
	});

	it("移动端触摸上滑脱离后，流式持续撑高及结束稳稳停在原位不被拉回", async () => {
		let latestApi!: UseChatScrollReturn;
		const baseMessages: UiMessage[] = [
			makeMsg("u1", "user", 80),
			makeMsg("a1", "assistant", 260),
			makeMsg("u2", "user", 80),
			makeMsg("a2", "assistant", 220),
		];

		renderHarness({
			messages: baseMessages,
			isStreaming: true,
			conversationId: "conv-touch-escape",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();

		const box = document.querySelector<HTMLElement>("[data-testid='chat-scroll-box']")!;
		await vi.waitFor(() => {
			expect(latestApi.stickBottom).toBe(true);
		});

		// 模拟手指在屏幕上向下拖（页面向上翻看历史）：clientY 增大即 direction="up"
		const makeTouchEvent = (type: string, clientY: number) => {
			const touch = new Touch({
				identifier: 1,
				target: box,
				clientX: 120,
				clientY,
				pageX: 120,
				pageY: clientY,
			});
			return new TouchEvent(type, {
				touches: type === "touchend" ? [] : [touch],
				changedTouches: [touch],
				bubbles: true,
				cancelable: true,
			});
		};

		box.dispatchEvent(makeTouchEvent("touchstart", 120));
		box.dispatchEvent(makeTouchEvent("touchmove", 180));
		box.scrollTop = Math.max(0, box.scrollTop - 160);
		box.dispatchEvent(new Event("scroll", { bubbles: true }));
		box.dispatchEvent(makeTouchEvent("touchend", 180));
		await flushLayout();

		await vi.waitFor(() => {
			expect(latestApi.escapedRef.current).toBe(true);
			expect(latestApi.stickRef.current).toBe(false);
			expect(latestApi.stickBottom).toBe(false);
		});

		const savedScrollTop = box.scrollTop;

		// 流式继续撑高至 1100px 并结束：用户阅读位置必须纹丝不动
		renderHarness({
			messages: [...baseMessages.slice(0, 3), makeMsg("a2", "assistant", 1100)],
			isStreaming: true,
			conversationId: "conv-touch-escape",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		expect(Math.abs(box.scrollTop - savedScrollTop)).toBeLessThanOrEqual(2);
		expect(latestApi.escapedRef.current).toBe(true);

		renderHarness({
			messages: [...baseMessages.slice(0, 3), makeMsg("a2", "assistant", 1100)],
			isStreaming: false,
			conversationId: "conv-touch-escape",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		expect(Math.abs(box.scrollTop - savedScrollTop)).toBeLessThanOrEqual(2);
		expect(latestApi.escapedRef.current).toBe(true);
	});

	it("工作小窗挂起与恢复：外层未动时按原模式恢复（贴底 / 顶部停靠），外层手动上滑后不抢控制权", async () => {
		let latestApi!: UseChatScrollReturn;
		const shortMessages: UiMessage[] = [
			makeMsg("u1", "user", 80),
			makeMsg("a1", "assistant", 260),
			makeMsg("u2", "user", 80),
			makeMsg("a2", "assistant", 180),
		];

		// 场景 A：贴底态挂起 → 外层未动 → 恢复后重新对齐底部
		renderHarness({
			messages: shortMessages,
			isStreaming: true,
			conversationId: "conv-work-suspend",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();

		const box = document.querySelector<HTMLElement>("[data-testid='chat-scroll-box']")!;
		await vi.waitFor(() => {
			expect(latestApi.stickBottom).toBe(true);
		});

		latestApi.suspendStickForWork();
		await flushLayout();
		expect(latestApi.escapedRef.current).toBe(true);
		const frozenTop = box.scrollTop;

		// 挂起期间外层内容增长，但外层不动
		renderHarness({
			messages: [...shortMessages.slice(0, 3), makeMsg("a2", "assistant", 260)],
			isStreaming: true,
			conversationId: "conv-work-suspend",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		expect(Math.abs(box.scrollTop - frozenTop)).toBeLessThanOrEqual(2);

		// 小窗回底触发恢复：立即追回底部
		latestApi.resumeStickAfterWork();
		await flushLayout();
		await vi.waitFor(() => {
			expect(latestApi.escapedRef.current).toBe(false);
			expect(latestApi.stickBottom).toBe(true);
			expect(box.scrollHeight - box.scrollTop - box.clientHeight).toBeLessThanOrEqual(4);
		});

		// 场景 B：挂起期间用户手动上滑外层 → 恢复时快照作废，绝不拉回底部
		latestApi.suspendStickForWork();
		await flushLayout();
		box.scrollTop = Math.max(0, box.scrollTop - 140);
		box.dispatchEvent(new Event("scroll", { bubbles: true }));
		await flushLayout();
		const userMovedTop = box.scrollTop;

		latestApi.resumeStickAfterWork();
		await flushLayout();
		expect(latestApi.escapedRef.current).toBe(true);
		expect(Math.abs(box.scrollTop - userMovedTop)).toBeLessThanOrEqual(2);

		// 场景 C：超长回复顶部停靠态挂起 → 外层未动 → 恢复后仍停在回复开头而非拉到底部
		renderHarness({
			messages: [...shortMessages, makeMsg("u3", "user", 80), makeMsg("a3", "assistant", 700)],
			isStreaming: true,
			conversationId: "conv-work-suspend-pin",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		await vi.waitFor(() => {
			expect(latestApi.stickRef.current).toBe(true);
			expect(latestApi.stickBottom).toBe(false);
			expect(box.scrollHeight - box.scrollTop - box.clientHeight).toBeGreaterThan(100);
		});

		const pinnedTopBeforeSuspend = box.scrollTop;
		latestApi.suspendStickForWork();
		await flushLayout();
		expect(latestApi.escapedRef.current).toBe(true);

		renderHarness({
			messages: [...shortMessages, makeMsg("u3", "user", 80), makeMsg("a3", "assistant", 1100)],
			isStreaming: true,
			conversationId: "conv-work-suspend-pin",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();

		latestApi.resumeStickAfterWork();
		await flushLayout();
		await vi.waitFor(() => {
			expect(latestApi.escapedRef.current).toBe(false);
			expect(latestApi.stickRef.current).toBe(true);
			expect(latestApi.stickBottom).toBe(false);
			expect(Math.abs(box.scrollTop - pinnedTopBeforeSuspend)).toBeLessThanOrEqual(2);
			expect(box.scrollHeight - box.scrollTop - box.clientHeight).toBeGreaterThan(100);
		});
	});

	it("停靠态向下滚轮离开停靠后，800ms 内紧接滚到底部仍能立即回底并豁免当前回复", async () => {
		let latestApi!: UseChatScrollReturn;
		const longMsgs: UiMessage[] = [
			makeMsg("u1", "user", 80),
			makeMsg("a1", "assistant", 220),
			makeMsg("u2", "user", 80),
			makeMsg("a2", "assistant", 900),
		];
		renderHarness({
			messages: longMsgs,
			isStreaming: true,
			conversationId: "conv-leave-stop-fast-bottom",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		const box = document.querySelector<HTMLElement>("[data-testid='chat-scroll-box']")!;

		// 1. 确认已停靠在超长回复开头
		await vi.waitFor(() => {
			expect(latestApi.stickRef.current).toBe(true);
			expect(latestApi.stickBottom).toBe(false);
			expect(box.scrollHeight - box.scrollTop - box.clientHeight).toBeGreaterThan(200);
		});

		// 2. 先在中间区域向下滚轮脱离停靠（距离底部仍 > 96px）
		box.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
		box.scrollTop += 120;
		box.dispatchEvent(new Event("scroll", { bubbles: true }));
		await flushLayout();
		expect(latestApi.escapedRef.current).toBe(true);

		// 3. 紧接着（< 800ms，模拟惯性滚动）直接滚到最底，不带额外 wheel 事件
		box.scrollTop = box.scrollHeight - box.clientHeight;
		box.dispatchEvent(new Event("scroll", { bubbles: true }));
		await flushLayout();

		// 必须立即认回贴底并豁免当前回复（若误写 userUpwardGestureTimeRef 则此处会停在 escaped）
		await vi.waitFor(() => {
			expect(latestApi.escapedRef.current).toBe(false);
			expect(latestApi.stickBottom).toBe(true);
		});

		// 4. 流式继续撑高：应贴底跟随，不再跳回开头
		renderHarness({
			messages: [
				makeMsg("u1", "user", 80),
				makeMsg("a1", "assistant", 220),
				makeMsg("u2", "user", 80),
				makeMsg("a2", "assistant", 1300),
			],
			isStreaming: true,
			conversationId: "conv-leave-stop-fast-bottom",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		await vi.waitFor(() => {
			expect(latestApi.stickBottom).toBe(true);
			expect(box.scrollHeight - box.scrollTop - box.clientHeight).toBeLessThanOrEqual(4);
		});
	});

	it("移动端触摸上滑松手后 1800ms 保护窗生效：即使容器内 touchend 先冒泡，松手后轻微回底不误重新吸底", async () => {
		let latestApi!: UseChatScrollReturn;
		const msgs: UiMessage[] = [
			makeMsg("u1", "user", 120),
			makeMsg("a1", "assistant", 360),
			makeMsg("u2", "user", 120),
			makeMsg("a2", "assistant", 260),
		];
		renderHarness({
			messages: msgs,
			isStreaming: true,
			conversationId: "conv-touch-end-guard",
			viewportHeight: 300,
			onApi: (api) => {
				latestApi = api;
			},
		});
		await flushLayout();
		const box = document.querySelector<HTMLElement>("[data-testid='chat-scroll-box']")!;

		await vi.waitFor(() => {
			expect(latestApi.stickBottom).toBe(true);
		});

		// 触摸上滑（手指下移 60px）并在容器上触发 touchend（先于 window touchend）
		const dispatchTouch = (type: "touchstart" | "touchmove" | "touchend", clientX: number, clientY: number) => {
			const t = new Touch({ identifier: 7, target: box, clientX, clientY, pageX: clientX, pageY: clientY });
			const ev = new TouchEvent(type, {
				touches: type === "touchend" ? [] : [t],
				targetTouches: type === "touchend" ? [] : [t],
				changedTouches: [t],
				bubbles: true,
				cancelable: true,
			});
			box.dispatchEvent(ev);
		};

		dispatchTouch("touchstart", 120, 120);
		dispatchTouch("touchmove", 120, 180);
		box.scrollTop = Math.max(0, box.scrollTop - 100);
		box.dispatchEvent(new Event("scroll", { bubbles: true }));
		dispatchTouch("touchend", 120, 180);
		await flushLayout();
		expect(latestApi.escapedRef.current).toBe(true);

		// 松手后不久（仍在 1800ms 保护窗内，且 dSt === 0 或微抖动贴近底部）不应误重新吸底
		box.scrollTop = box.scrollHeight - box.clientHeight - 10;
		box.dispatchEvent(new Event("scroll", { bubbles: true }));
		await flushLayout();
		expect(latestApi.escapedRef.current).toBe(true);
		expect(latestApi.stickBottom).toBe(false);
	});

	it("DF-05 流式孤岛回归：超长流式回复在吐字超出一屏时即时停靠回复开头，落盘后不从底部跳回顶部", async () => {
		setMessageDeltaBatchingForTest(false);
		cancelPendingMessageDeltas();
		syncMessagesFromState(null);

		const makeUiState = (messages: UiMessage[], overrides: Partial<UiState> = {}): UiState => ({
			clientId: "c1",
			cwd: "/tmp",
			workspaceRoots: [],
			homeDir: "/home/user",
			desktopDir: "/home/user/Desktop",
			sessionId: "s-stream-pin",
			sessionFile: "/tmp/s-stream-pin.jsonl",
			conversationId: "conv-stream-pin",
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
		});

		const baseMessages: UiMessage[] = [
			{
				id: "u-pin-1",
				role: "user",
				timestamp: 1_700_000_001_000,
				content: [{ type: "text", text: "第一轮问题" }],
			},
			{
				id: "a-pin-1",
				role: "assistant",
				timestamp: 1_700_000_002_000,
				content: [
					{ type: "text", text: Array.from({ length: 12 }, (_, i) => `历史回复第 ${i + 1} 行内容`).join("\n\n") },
				],
			},
			{
				id: "u-pin-2",
				role: "user",
				timestamp: 1_700_000_003_000,
				content: [{ type: "text", text: "请输出一段超长回复" }],
			},
		];

		activeHost = document.createElement("div");
		activeHost.style.height = "320px";
		activeHost.style.width = "420px";
		activeHost.style.display = "flex";
		activeHost.style.flexDirection = "column";
		document.body.appendChild(activeHost);
		activeRoot = createRoot(activeHost);

		try {
			const streamingState = makeUiState(baseMessages, { isStreaming: true, streamingMessage: null });
			syncMessagesFromState(streamingState);
			activeRoot.render(
				<LanguageProvider>
					<div style={{ height: "320px", display: "flex", flexDirection: "column", overflow: "hidden" }}>
						<MessageList state={streamingState} />
					</div>
				</LanguageProvider>,
			);
			await flushLayout();

			const scroller = activeHost.querySelector<HTMLElement>(".messages")!;
			expect(scroller).not.toBeNull();
			scroller.style.height = "320px";
			scroller.style.overflowY = "auto";

			// 通过 pushMessageDelta 持续流式追加，使单条流式回复远超 320px 视口高度（主 state.messages 仍不含该消息）
			const chunkText = Array.from(
				{ length: 18 },
				(_, i) => `流式段落 A-${i + 1}：这是一段用于撑高单屏的回复正文。`,
			).join("\n\n");
			pushMessageDelta({
				type: "message_delta",
				conversationId: "conv-stream-pin",
				seq: 1,
				messageId: "stream-long-1",
				usage: { input: 100, output: 50, total: 150 },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: chunkText },
			});
			await flushLayout();

			const streamNode = scroller.querySelector<HTMLElement>('[data-msg-id="stream-long-1"]')!;
			expect(streamNode).not.toBeNull();

			let pinnedTop = 0;
			await vi.waitFor(() => {
				const distToBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
				// 流式期间超出一屏必须立刻停靠在回复开头，而非一路滚到底部
				expect(distToBottom).toBeGreaterThan(100);
				const msgTop =
					streamNode.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
				expect(Math.abs(scroller.scrollTop - Math.max(0, Math.floor(msgTop - 3)))).toBeLessThanOrEqual(4);
				pinnedTop = scroller.scrollTop;
			});

			// 继续流式追加更多段落，scrollTop 应稳定停靠在回复开头
			const moreChunk =
				"\n\n" + Array.from({ length: 18 }, (_, i) => `流式段落 B-${i + 1}：继续吐字撑高列表。`).join("\n\n");
			pushMessageDelta({
				type: "message_delta",
				conversationId: "conv-stream-pin",
				seq: 2,
				messageId: "stream-long-1",
				usage: { input: 100, output: 100, total: 200 },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: moreChunk },
			});
			await flushLayout();
			expect(Math.abs(scroller.scrollTop - pinnedTop)).toBeLessThanOrEqual(4);

			// 流式结束、消息落盘进入 state.messages：scrollTop 保持在回复开头，不发生跳变
			const finalMessages: UiMessage[] = [
				...baseMessages,
				{
					id: "a-pin-2-final",
					role: "assistant",
					timestamp: 1_700_000_004_000,
					content: [{ type: "text", text: chunkText + moreChunk }],
				},
			];
			const idleState = makeUiState(finalMessages, { isStreaming: false, streamingMessage: null });
			syncMessagesFromState(idleState);
			activeRoot.render(
				<LanguageProvider>
					<div style={{ height: "320px", display: "flex", flexDirection: "column", overflow: "hidden" }}>
						<MessageList state={idleState} />
					</div>
				</LanguageProvider>,
			);
			await flushLayout();
			expect(Math.abs(scroller.scrollTop - pinnedTop)).toBeLessThanOrEqual(6);
		} finally {
			setMessageDeltaBatchingForTest(null);
			cancelPendingMessageDeltas();
			syncMessagesFromState(null);
		}
	});
});
