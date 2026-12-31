import { useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import "../../web/src/styles.css";
import { createChatScrollFsmState, type ChatScrollFsmState } from "../../web/src/components/chat-scroll-fsm";
import { usePrependAnchor } from "../../web/src/hooks/usePrependAnchor";
import type { UiMessage } from "../../web/src/types";

/** 等待两帧，确保 React 提交与浏览器真实排版完成 */
async function flushLayout(): Promise<void> {
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
}

const ITEM_HEIGHT = 120;
const TOTAL = 500;
const VIEWPORT_HEIGHT = 600;

/** 构造带唯一可搜索文本的已定稿消息（固定 120px 高，与 contain-intrinsic-size 对齐，避免估算差抖动） */
function makeMsg(id: string, index: number): UiMessage {
	return {
		id,
		role: index % 2 === 0 ? "user" : "assistant",
		content: [{ type: "text", text: `消息正文 ${index} 唯一标记 MSG-${index}` }],
		timestamp: 1_700_000_000_000 + index,
	} as unknown as UiMessage;
}

interface HarnessApi {
	readonly scroller: HTMLDivElement | null;
	prepend(count: number): void;
}

function LongHistoryHarness({ initial, apiRef }: { initial: UiMessage[]; apiRef: { current: HarnessApi | null } }) {
	const [messages, setMessages] = useState<UiMessage[]>(initial);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const fsmRef = useRef<ChatScrollFsmState>(createChatScrollFsmState(null, false, "conv-df06"));
	const progUntilRef = useRef(0);
	const { capturePrependAnchor } = usePrependAnchor({
		scrollRef,
		messages,
		convResetKey: "conv-df06",
		fsmRef,
		progUntilRef,
	});

	apiRef.current = {
		get scroller() {
			return scrollRef.current;
		},
		prepend(count: number) {
			capturePrependAnchor();
			setMessages((prev) => {
				const earlier = Array.from({ length: count }, (_, i) => makeMsg(`early-${i}`, -(count - i)));
				return [...earlier, ...prev];
			});
		},
	};

	return (
		<div
			ref={scrollRef}
			data-testid="df06-scroller"
			style={{ height: VIEWPORT_HEIGHT, width: 480, overflowY: "auto", position: "relative" }}
		>
			{messages.map((m) => (
				<div
					key={m.id}
					className="msg-cv-auto"
					data-lazy-id={m.id}
					style={{ height: ITEM_HEIGHT, boxSizing: "border-box", padding: "8px 12px" }}
				>
					<div style={{ height: "100%", overflow: "hidden" }}>
						{String((m.content[0] as { text?: string } | undefined)?.text ?? "")}
					</div>
				</div>
			))}
		</div>
	);
}

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mount(node: React.ReactNode): void {
	activeHost = document.createElement("div");
	document.body.appendChild(activeHost);
	activeRoot = createRoot(activeHost);
	activeRoot.render(node);
}

afterEach(async () => {
	activeRoot?.unmount();
	activeRoot = null;
	activeHost?.remove();
	activeHost = null;
	await flushLayout();
});

describe("DF-06 长历史 content-visibility: auto 真浏览器回归", () => {
	it("500 条静态已定稿消息滚动至中部后头部前插，锚点视口偏差 ≤ 2px", async () => {
		const initial = Array.from({ length: TOTAL }, (_, i) => makeMsg(`m-${i}`, i));
		const apiRef: { current: HarnessApi | null } = { current: null };
		mount(<LongHistoryHarness initial={initial} apiRef={apiRef} />);
		await flushLayout();

		const scroller = apiRef.current!.scroller!;
		expect(scroller).toBeTruthy();
		// 滚至中部（第 250 条贴视口顶部）
		scroller.scrollTop = 250 * ITEM_HEIGHT;
		await flushLayout();

		const anchor = scroller.querySelector<HTMLElement>('[data-lazy-id="m-252"]')!;
		expect(anchor).toBeTruthy();
		expect(getComputedStyle(anchor).contentVisibility).toBe("auto");
		const beforeTop = anchor.getBoundingClientRect().top;

		apiRef.current!.prepend(20);
		await flushLayout();
		await flushLayout();

		const afterTop = anchor.getBoundingClientRect().top;
		expect(Math.abs(afterTop - beforeTop)).toBeLessThanOrEqual(2);
	});

	it("离屏首尾消息保持可被文本搜索命中（content-visibility: auto 而非 hidden）", async () => {
		const initial = Array.from({ length: TOTAL }, (_, i) => makeMsg(`m-${i}`, i));
		const apiRef: { current: HarnessApi | null } = { current: null };
		mount(<LongHistoryHarness initial={initial} apiRef={apiRef} />);
		await flushLayout();

		const scroller = apiRef.current!.scroller!;
		const first = scroller.querySelector<HTMLElement>('[data-lazy-id="m-0"]')!;
		const last = scroller.querySelector<HTMLElement>('[data-lazy-id="m-499"]')!;
		for (const el of [first, last]) {
			const cs = getComputedStyle(el);
			expect(cs.contentVisibility).toBe("auto");
			expect(cs.display).not.toBe("none");
			expect(cs.visibility).not.toBe("hidden");
		}
		expect(scroller.textContent).toContain("MSG-0");
		expect(scroller.textContent).toContain("MSG-499");

		// Chromium 的 window.find 等价于 find-in-page：离屏跳过渲染的子树依然可被命中
		const findInPage = (text: string): boolean => {
			window.getSelection()?.removeAllRanges();
			const win = window as Window & {
				find?: (text: string, caseSensitive?: boolean, backwards?: boolean, wrapAround?: boolean) => boolean;
			};
			return typeof win.find === "function" ? win.find(text, false, false, true) : false;
		};
		expect(findInPage("MSG-0")).toBe(true);
		expect(findInPage("MSG-499")).toBe(true);
	});
});
