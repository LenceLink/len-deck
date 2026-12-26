/** @vitest-environment jsdom */
import { describe, it, expect, afterEach } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../../web/src/i18n.js";
import { LeftPanel } from "../../web/src/components/LeftPanel.js";
import { setAppGlobals } from "../../web/src/app-globals.js";
import { clearAllUnread } from "../../web/src/unread-conversations.js";
import { conversationOrder } from "../../web/src/conversation-order.js";

/**
 * 历史子代理行右侧时间列对齐守卫：
 * 父历史行末尾有 28px「…」按钮，子代理历史行没有按钮但必须有等宽占位，
 * 否则 .conv-meta-zone（margin-left:auto）的时间列会比父行右移 30px。
 */

let root: Root | null = null;
const CWD = "/w";

afterEach(() => {
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	document.body.innerHTML = "";
	clearAllUnread();
	conversationOrder.clear();
});

function stubStorage(expandedSubagents: string[] = []) {
	const store = new Map<string, string>();
	Object.defineProperty(window, "localStorage", {
		value: {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => store.set(k, String(v)),
			removeItem: (k: string) => void store.delete(k),
			clear: () => void store.clear(),
		} as unknown as Storage,
		writable: true,
	});
	localStorage.setItem("pi-web-ui:lang", "zh");
	localStorage.setItem("pi-web-ui:lp-expanded-projects", JSON.stringify([CWD]));
	localStorage.setItem("pi-web-ui:show-subagents", "true");
	localStorage.setItem("pi-web-ui:lp-expanded-subagents", JSON.stringify(expandedSubagents));
}

function mountHistoryWithSubagent(opts?: { expanded?: string[]; activeConversationId?: string }) {
	stubStorage(opts?.expanded ?? []);
	setAppGlobals({ cwd: CWD, ready: true, status: "open", workspaceRoots: [] });
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	const now = Date.now();
	act(() => {
		root!.render(
			createElement(
				LanguageProvider,
				null,
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				createElement(LeftPanel as any, {
					active: true,
					sessionFile: null,
					conversations: [],
					elsewhere: [],
					sessions: [
						{
							path: "uconv-parent",
							sessionId: "uconv-parent",
							cwd: CWD,
							name: "父会话",
							displayName: "父会话",
							firstMessage: "父会话",
							messageCount: 2,
							modified: now,
							source: "web",
							subagents: [{ id: "agy-sub-1", title: "Serial Sleeper", modified: now }],
						},
					],
					projects: [{ path: CWD, lastUsed: now }],
					activeConversationId: opts?.activeConversationId ?? null,
					panelSend: () => true,
				}),
			),
		);
	});
	return container;
}

describe("历史子代理行时间列对齐", () => {
	it("未点开过的子代理默认收起，父行显示折叠箭头", () => {
		const container = mountHistoryWithSubagent();
		expect(container.querySelector(".lp-row.lp-sub")).toBeNull();
		const caret = container.querySelector<HTMLButtonElement>(".lp-row.lp-has-kids .lp-tree-caret");
		expect(caret).not.toBeNull();
		expect(caret!.getAttribute("aria-expanded")).toBe("false");
	});

	it("点开父行后展开子代理并持久化，刷新后保持展开", () => {
		const container = mountHistoryWithSubagent();
		const caret = container.querySelector<HTMLButtonElement>(".lp-row.lp-has-kids .lp-tree-caret")!;
		act(() => caret.click());
		expect(container.querySelector(".lp-row.lp-sub")).not.toBeNull();
		expect(JSON.parse(localStorage.getItem("pi-web-ui:lp-expanded-subagents") ?? "[]")).toEqual(["uconv-parent"]);
		const saved = localStorage.getItem("pi-web-ui:lp-expanded-subagents") ?? "[]";
		act(() => root!.unmount());
		document.body.innerHTML = "";
		const reopened = mountHistoryWithSubagent({ expanded: JSON.parse(saved) });
		expect(reopened.querySelector(".lp-row.lp-sub")).not.toBeNull();
	});

	it("当前活跃的是子代理时，父行自动展开", () => {
		const container = mountHistoryWithSubagent({ activeConversationId: "agy-sub-1" });
		expect(container.querySelector(".lp-row.lp-sub")).not.toBeNull();
		expect(JSON.parse(localStorage.getItem("pi-web-ui:lp-expanded-subagents") ?? "[]")).toEqual(["uconv-parent"]);
	});

	it("子代理历史行末尾带与「…」按钮等宽的占位元素", () => {
		const container = mountHistoryWithSubagent({ expanded: ["uconv-parent"] });
		const subRow = container.querySelector(".lp-row.lp-sub");
		expect(subRow).not.toBeNull();
		const spacer = subRow!.querySelector(".lp-row-more-spacer");
		expect(spacer).not.toBeNull();
		expect(subRow!.lastElementChild?.classList.contains("lp-row-more-spacer")).toBe(true);
		const parentRow = container.querySelector(".lp-row.lp-has-kids");
		expect(parentRow?.querySelector(".lp-row-more-btn")).not.toBeNull();
	});
});
