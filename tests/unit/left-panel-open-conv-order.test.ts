/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readWebCss } from "../helpers/read-web-css.js";
import { describe, expect, it, afterEach } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../../web/src/i18n.js";
import { LeftPanel } from "../../web/src/components/LeftPanel.js";
import { setAppGlobals } from "../../web/src/app-globals.js";
import { clearAllUnread, markConversationUnread } from "../../web/src/unread-conversations.js";
import { conversationOrder, recordUserPrompt } from "../../web/src/conversation-order.js";
import { computeProjectViews } from "../../web/src/components/left-panel/LeftPanelSearchView.js";
import { saveShowSubagents } from "../../web/src/subagent-visibility.js";
import { loadProjectOrderManual, saveProjectOrderManual } from "../../web/src/project-order-settings.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CSS = readWebCss();
const BOTS_CSS = readFileSync(join(ROOT, "web/src/components/agent-bots.css"), "utf8");

let root: Root | null = null;
afterEach(() => {
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	document.body.innerHTML = "";
	clearAllUnread();
	conversationOrder.clear();
});

function stubZhStorage() {
	const store = new Map<string, string>();
	Object.defineProperty(window, "localStorage", {
		value: {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => store.set(k, String(v)),
			removeItem: (k: string) => void store.delete(k),
			clear: () => store.clear(),
		} as unknown as Storage,
		writable: true,
	});
	localStorage.setItem("pi-web-ui:lang", "zh");
}

function mountLeftPanel(overrides: Record<string, unknown> = {}) {
	stubZhStorage();
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	const sent: unknown[] = [];
	const panelSend = (msg: unknown) => {
		sent.push(msg);
		return true;
	};
	const props = {
		active: true,
		sessionFile: null,
		conversations: [],
		elsewhere: [],
		sessions: [],
		projects: [{ path: "/test", lastUsed: Date.now() }],
		activeConversationId: "",
		panelSend,
		...overrides,
	};
	const rerender = (nextOverrides: Record<string, unknown>) => {
		act(() => {
			root!.render(
				createElement(
					LanguageProvider,
					null,
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					createElement(LeftPanel as any, { ...props, ...nextOverrides }),
				),
			);
		});
	};
	rerender({});
	return { container, sent, rerender };
}

describe("左栏会话位置与纯背景高亮守卫", () => {
	it("左栏三块标题（智能体 / 群组 / 项目）共用同一组左对齐令牌", () => {
		// 文字起点 = 左内边距 + 图标盒 + 图标与文字间距。两边各写死一份数字就是「智能体文字
		// 没跟项目对齐」的根因，所以只许引用同一组令牌。
		for (const token of ["--lp-title-pad", "--lp-title-icon", "--lp-title-gap"]) {
			expect(CSS, `styles.css 缺 ${token} 定义`).toContain(`${token}:`);
			expect(BOTS_CSS, `agent-bots.css 未引用 ${token}`).toContain(`var(${token},`);
		}
		const toggle = BOTS_CSS.match(/\.lp-bots-toggle\s*\{([^}]*)\}/)?.[1] ?? "";
		expect(toggle).toContain("var(--lp-title-pad,");
		expect(toggle).toContain("var(--lp-title-gap,");
	});
	it("项目头激活态不再使用选中背景且无边框线/无内阴影边框", () => {
		const blocks = Array.from(CSS.matchAll(/\.lp-project-head-row\.active\s*\{([^}]*)\}/g), (m) => m[1]!);
		expect(blocks.length).toBeGreaterThanOrEqual(1);
		for (const body of blocks) {
			expect(body).not.toMatch(/background\s*:/);
			expect(body).toMatch(/border:\s*none/);
			expect(body).toMatch(/box-shadow:\s*none/);
		}
		expect(CSS).not.toMatch(/\.lp-project-head-row\.active:hover\s*\{/);
	});

	it("项目头悬停底色仅限真实悬停指针设备，避免触屏收起后残留浅背景", () => {
		const hoverBlock = CSS.match(
			/@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)\s*\{\s*\.lp-project-head-row:hover\s*\{([^}]*)\}/,
		);
		expect(hoverBlock).toBeTruthy();
		expect(hoverBlock![1]).toMatch(/background:\s*var\(--bg-elev2/);
		// 剥离 @media (hover: hover) 保护块后，剩余样式不得存在裸悬停底色规则，防止触屏粘滞 hover 回归
		const cssWithoutHoverMedia = CSS.replace(/@media\s*\(hover:\s*hover\)[^{]*\{(?:\s*[^{}]*\{[^{}]*\})*\s*\}/g, "");
		expect(cssWithoutHoverMedia).not.toMatch(/\.lp-project-head-row:hover\s*\{[^}]*background:/);
	});

	it("触屏点按项目头时提供按压浅底反馈，松手即消失不残留", () => {
		const activeBlock = CSS.match(
			/@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)\s*\{\s*\.lp-project-head-row\.is-pressed,\s*\.lp-project-head-row\s+\.lp-project-header-item:active\s*\{([^}]*)\}/,
		);
		expect(activeBlock).toBeTruthy();
		expect(activeBlock![1]).toMatch(/background:\s*var\(--bg-elev2/);
		// 快速轻点后定时清除 is-pressed，避免浅底残留
		const leftPanel = readFileSync(join(ROOT, "web/src/components/LeftPanel.tsx"), "utf8");
		expect(leftPanel).toMatch(/is-pressed/);
		expect(leftPanel).toMatch(/flashProjectPress/);
		expect(leftPanel).toMatch(/setPressedProject\(null\)/);
	});

	it("项目分区标题的文件夹图标随折叠状态切换", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container } = mountLeftPanel({ projects: [{ path: "/test", lastUsed: Date.now() }] });
		const titleBtn = container.querySelector<HTMLButtonElement>(".panel-projects .lp-section-title")!;
		const icon = () => container.querySelector(".panel-projects .lp-section-title-chip svg")?.innerHTML ?? "";
		const expandedIcon = icon();
		expect(expandedIcon).toContain("<path");
		act(() => titleBtn.click());
		const collapsedIcon = icon();
		expect(collapsedIcon).toContain("<path");
		expect(collapsedIcon).not.toBe(expandedIcon);
	});

	it("项目头操作按钮绝对定位，hover 时不引起行内按钮宽度缩进或边框抖动", () => {
		const match = CSS.match(/\.lp-project-actions\s*\{([^}]*)\}/);
		expect(match).toBeTruthy();
		const body = match![1];
		expect(body).toContain("position: absolute");
		expect(body).toContain("right: 6px");
	});

	it("临时对话具备专用的临时胶囊标识样式且无刺眼实体边框", () => {
		expect(CSS).toMatch(/\.ephemeral-badge\s*\{[^}]*display:\s*inline-flex/);
		expect(CSS).toMatch(/\.ephemeral-badge\s*\{[^}]*var\(--amber/);
	});

	it("运行与完成未查看的会话仅通过右侧状态图标提示，不添加背景高亮", () => {
		const runningMatch = CSS.match(/\.lp-tree-session-item\.is-running\s*\{([^}]*)\}/);
		expect(runningMatch).toBeTruthy();
		expect(runningMatch![1]).toMatch(/background:\s*transparent/);
		expect(runningMatch![1]).toMatch(/box-shadow:\s*none/);

		expect(CSS).not.toMatch(/\.is-unread[^{}]*\{[^}]*\b(?:background|box-shadow)\s*:/);
	});

	it("仅仅打开历史会话查看时，不进入顶部活动列表，保留在历史列表中并展示时间戳", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const historyTime = Date.now() - 3600000;
		const sessions = [
			{ path: "/test/session-new.jsonl", sessionId: "s-new", name: "最新会话", modified: Date.now() },
			{ path: "/test/session-old.jsonl", sessionId: "s-old", name: "历史会话", modified: historyTime },
		];
		const conversations = [
			{
				id: "c-old",
				sessionId: "s-old",
				sessionFile: "/test/session-old.jsonl",
				cwd: "/test",
				title: "历史会话",
				messageCount: 5,
				isStreaming: false,
				isSubagent: false,
			},
		];

		const { container } = mountLeftPanel({
			sessions,
			conversations,
			activeConversationId: "c-old",
			sessionFile: "/test/session-old.jsonl",
		});

		const sessionRows = container.querySelectorAll(".lp-project-tree-children .lp-row");
		expect(sessionRows.length).toBe(2);

		const titles = Array.from(sessionRows).map((r) => r.querySelector(".conv-title-text")?.textContent?.trim());
		expect(titles[0]).toBe("最新会话");
		expect(titles[1]).toBe("历史会话");

		const timeEl = sessionRows[1].querySelector(".conv-time");
		expect(timeEl).toBeTruthy();
		expect(timeEl?.textContent?.trim()).toBeTruthy();
	});

	it("当前会话选中态采用强调色背景令牌且已移除「当前」徽标样式", () => {
		expect(CSS).not.toContain(".conv-current-badge");
		const match = CSS.match(/\.lp-tree-session-item\.active\s*\{([^}]*background[^}]*)\}/);
		expect(match).toBeTruthy();
		expect(match![1]).toMatch(/background:\s*var\(--session-active-bg\)/);
	});

	it.each(["local", "history", "elsewhere"] as const)(
		"%s 仅在当前查看的对话行使用选中背景高亮，不再显示「当前」徽标",
		(source) => {
			setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
			const modified = Date.now();
			const { container } = mountLeftPanel({
				conversations: [
					{
						id: "current-conv",
						sessionId: "current-session",
						cwd: "/test",
						title: "正在查看的对话",
						messageCount: 3,
						modified,
						isStreaming: false,
						isSubagent: false,
						...(source === "history" ? { sessionFile: "/test/current.jsonl" } : {}),
						...(source === "elsewhere" ? { elsewhere: true, owner: "other-window", convId: "current-conv" } : {}),
					},
					{
						id: "other-conv",
						cwd: "/test",
						title: "其他对话",
						messageCount: 2,
						modified: modified - 60_000,
						isStreaming: false,
						isSubagent: false,
					},
				],
				activeConversationId: "current-conv",
				sharedConversationOwner: source === "elsewhere" ? "other-window" : undefined,
				sessionFile: source === "history" ? "/test/current.jsonl" : null,
				sessions:
					source === "history"
						? [{ path: "/test/current.jsonl", sessionId: "current-session", name: "正在查看的对话", modified }]
						: [],
			});

			expect(container.querySelectorAll(".conv-current-badge")).toHaveLength(0);
			const activeRows = container.querySelectorAll(".lp-tree-session-item.active");
			expect(activeRows).toHaveLength(1);
			const currentRow = activeRows[0];
			const titleEl = currentRow.querySelector(".conv-title-text")!;
			expect(titleEl.textContent).toBe("正在查看的对话");
			expect(currentRow.querySelector(".conv-meta-zone .conv-time")).toBeTruthy();
		},
	);

	it("共享查看跨端运行中的会话时，高亮跟到该运行行，不落到本端同 id 的历史行", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const modified = Date.now();
		const { container } = mountLeftPanel({
			engine: "pi",
			conversations: [
				{
					// 跨端（pi-delegate 客户端）运行中的对话：id 取 sessionId，与本端局部 cN 不撞
					id: "peer-session-id",
					sessionId: "peer-session-id",
					sessionFile: "/test/peer.jsonl",
					cwd: "/test",
					title: "跨端运行的委派会话",
					messageCount: 4,
					modified,
					isStreaming: true,
					isSubagent: false,
					rowKind: "open",
					engine: "pi",
				},
				{
					// 本端同 id 的历史行：共享会话的 conversationId 是持有方局部 id（c1），会与它撞车
					id: "c1",
					sessionId: "local-sid",
					sessionFile: "/test/local.jsonl",
					cwd: "/test",
					title: "本端历史会话",
					messageCount: 6,
					modified: modified - 60_000,
					isStreaming: false,
					isSubagent: false,
					rowKind: "history",
					engine: "pi",
				},
			],
			sessions: [
				{ path: "/test/local.jsonl", sessionId: "local-sid", name: "本端历史会话", modified: modified - 60_000 },
			],
			activeConversationId: "c1",
			sharedConversationOwner: "pi-delegate-abc",
			sessionFile: "/test/peer.jsonl",
		});

		const activeRows = Array.from(container.querySelectorAll(".lp-tree-session-item.active"));
		expect(activeRows).toHaveLength(1);
		expect(activeRows[0]!.querySelector(".conv-title-text")?.textContent?.trim()).toBe("跨端运行的委派会话");
	});

	it("正在跑的会话置顶（按修改时间降序），其余按修改时间降序排列", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const sessions = [
			{ path: "/test/session-new.jsonl", sessionId: "s-new", name: "最新会话", modified: Date.now() },
			{ path: "/test/session-old.jsonl", sessionId: "s-old", name: "历史会话", modified: Date.now() - 3600000 },
		];
		const conversations = [
			{
				id: "c-old",
				sessionId: "s-old",
				sessionFile: "/test/session-old.jsonl",
				cwd: "/test",
				title: "历史会话",
				messageCount: 6,
				isStreaming: true,
				isSubagent: false,
				modified: Date.now() - 3600000,
			},
		];

		const { container } = mountLeftPanel({
			sessions,
			conversations,
			activeConversationId: "c-old",
			sessionFile: "/test/session-old.jsonl",
		});

		const sessionRows = container.querySelectorAll(".lp-project-tree-children .lp-row");
		expect(sessionRows.length).toBe(2);

		const titles = Array.from(sessionRows).map((r) => r.querySelector(".conv-title-text")?.textContent?.trim());
		expect(titles).toEqual(["历史会话", "最新会话"]);

		expect(sessionRows[0].querySelector(".status-spinner-right")).toBeTruthy();
		expect(sessionRows[0].querySelector(".conv-time")).toBeNull();
		expect(sessionRows[1].querySelector(".conv-time")).toBeTruthy();
	});

	it("运行中的置顶会话只按创建时间倒序；非置顶只按更新时间倒序", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const now = Date.now();
		const conversations = [
			{
				id: "run-old-created-new-mod",
				cwd: "/test",
				title: "运行中-旧创建新更新",
				messageCount: 5,
				isStreaming: true,
				isSubagent: false,
				createdAt: now - 300_000,
				modified: now - 1_000,
			},
			{
				id: "run-new-created-old-mod",
				cwd: "/test",
				title: "运行中-新创建旧更新",
				messageCount: 2,
				isStreaming: true,
				isSubagent: false,
				createdAt: now - 100_000,
				modified: now - 50_000,
			},
			{
				id: "idle-new-created-old-mod",
				cwd: "/test",
				title: "非置顶-新创建旧更新",
				messageCount: 2,
				isStreaming: false,
				isSubagent: false,
				createdAt: now - 10_000,
				modified: now - 200_000,
			},
			{
				id: "idle-old-created-new-mod",
				cwd: "/test",
				title: "非置顶-旧创建新更新",
				messageCount: 4,
				isStreaming: false,
				isSubagent: false,
				createdAt: now - 500_000,
				modified: now - 5_000,
			},
		];

		const { container } = mountLeftPanel({
			sessions: [],
			conversations,
			activeConversationId: "run-old-created-new-mod",
		});

		const sessionRows = container.querySelectorAll(".lp-project-tree-children .lp-row");
		const titles = Array.from(sessionRows).map((r) => r.querySelector(".conv-title-text")?.textContent?.trim());
		expect(titles).toEqual([
			"运行中-新创建旧更新",
			"运行中-旧创建新更新",
			"非置顶-旧创建新更新",
			"非置顶-新创建旧更新",
		]);
	});

	it.each(
		(["local", "elsewhere", "history"] as const).flatMap((source) =>
			(["idle", "unread", "streaming", "question", "error"] as const)
				.filter((state) => source !== "history" || (state !== "streaming" && state !== "question"))
				.map((state) => ({ source, state })),
		),
	)("$source 会话 $state 状态与时间共用最右侧位置", ({ source, state }) => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const modified = Date.now() - 60_000;
		const conversation = {
			id: "status-row",
			sessionId: "status-session",
			cwd: "/test",
			title: "状态对齐",
			messageCount: 3,
			modified,
			isSubagent: false,
			isStreaming: state === "streaming",
			hasQuestion: state === "question",
			error: state === "error" ? "运行失败" : undefined,
			agentPreset: "reviewer",
			...(source === "history" ? { sessionFile: "/test/status.jsonl" } : {}),
			...(source === "elsewhere" ? { elsewhere: true, owner: "other-window", convId: "status-row" } : {}),
		};
		if (state === "unread") markConversationUnread(conversation);
		const { container } = mountLeftPanel({
			conversations: [conversation],
			sessions:
				source === "history"
					? [{ path: "/test/status.jsonl", sessionId: conversation.sessionId, name: conversation.title, modified }]
					: [],
		});

		const row = container.querySelector(".lp-project-tree-children .lp-row");
		expect(row).toBeTruthy();
		const meta = row!.querySelector(".conv-meta-zone")!;
		if (state === "idle") {
			expect(meta.querySelector(".conv-indicator-slot")).toBeNull();
			expect(meta.lastElementChild?.classList.contains("conv-time")).toBe(true);
		} else {
			const selector = {
				unread: ".status-unread-right",
				streaming: ".status-spinner-right",
				question: ".status-question-right",
				error: ".status-error-right",
			}[state];
			expect(meta.querySelector(".conv-time")).toBeNull();
			expect(meta.lastElementChild?.classList.contains("conv-indicator-slot")).toBe(true);
			expect(meta.lastElementChild?.querySelector(selector)).toBeTruthy();
		}
	});

	it("历史会话切换转圈占用时间位置，不同时显示进度时间", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container } = mountLeftPanel({
			sessions: [{ path: "/test/loading.jsonl", name: "正在打开", modified: Date.now() }],
			transition: { kind: "session", target: "/test/loading.jsonl", progress: 45 },
		});
		const meta = container.querySelector(".session-item .conv-meta-zone")!;
		expect(meta.querySelector(".conv-time")).toBeNull();
		expect(meta.lastElementChild?.querySelector(".status-spinner-right")).toBeTruthy();
	});

	it("所有运行中的对话（包括无修改时间的新建对话和有修改时间的老对话）均不显示时间，确保右侧圆圈完全对齐", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const sessions = [
			{ path: "/test/session-old.jsonl", sessionId: "s-old", name: "老对话", modified: Date.now() - 3600000 },
			{ path: "/test/session-idle.jsonl", sessionId: "s-idle", name: "闲置对话", modified: Date.now() - 7200000 },
		];
		const conversations = [
			{
				id: "c-new",
				cwd: "/test",
				title: "新建对话",
				messageCount: 1,
				isStreaming: true,
				isSubagent: false,
			},
			{
				id: "c-old",
				sessionId: "s-old",
				sessionFile: "/test/session-old.jsonl",
				cwd: "/test",
				title: "老对话",
				modified: Date.now() - 3600000,
				messageCount: 5,
				isStreaming: true,
				isSubagent: false,
			},
		];

		const { container } = mountLeftPanel({
			sessions,
			conversations,
			activeConversationId: "c-new",
		});

		const rows = container.querySelectorAll(".lp-project-tree-children .lp-row");
		const runningSpinners = container.querySelectorAll(".lp-project-tree-children .status-spinner-right");
		expect(runningSpinners.length).toBe(2);

		const newConvTime = rows[0].querySelector(".conv-time");
		const oldConvTime = rows[1].querySelector(".conv-time");
		expect(newConvTime).toBeNull();
		expect(oldConvTime).toBeNull();

		const idleConvTime = rows[2].querySelector(".conv-time");
		expect(idleConvTime).toBeTruthy();
	});

	it("临时对话应当带有明确的临时徽标（.ephemeral-badge）且统一放置在右侧元数据区", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const conversations = [
			{
				id: "c-ephemeral",
				cwd: "/test",
				title: "临时测试对话",
				messageCount: 1,
				isStreaming: false,
				isSubagent: false,
				isEphemeral: true,
				pinned: true,
			},
		];

		const { container } = mountLeftPanel({
			conversations,
			activeConversationId: "c-ephemeral",
		});

		const badge = container.querySelector(".ephemeral-badge");
		expect(badge).toBeTruthy();
		expect(badge?.textContent).toContain("临时");

		expect(badge?.closest(".conv-meta-zone")).toBeTruthy();
		expect(container.querySelector(".conv-title-text .ephemeral-badge")).toBeNull();

		const pin = container.querySelector(".pin-badge");
		expect(pin).toBeTruthy();
		expect(pin?.closest(".conv-meta-zone")).toBeTruthy();
		expect(container.querySelector(".conv-title-text .pin-badge")).toBeNull();
	});

	it("项目内层按钮为纯透明背景，杜绝双层背景叠加", () => {
		const match = CSS.match(/\.lp-project-head-row \.lp-project-header-item[\s\S]*?\{([^}]*)\}/);
		expect(match).toBeTruthy();
		expect(match![1]).toMatch(/background:\s*transparent/);
	});

	it("历史会话折叠区保留 CSS Grid 挂载结构但禁用布局高度过渡，避免收起/展开闪白抖动", () => {
		const match = CSS.match(/^\s*\.lp-history-collapsible\s*\{([^}]*)\}/m);
		expect(match).toBeTruthy();
		expect(match![1]).toContain("grid-template-rows: 1fr");
		expect(match![1]).not.toMatch(/transition\s*:/);

		const childrenMatch = CSS.match(/^\s*\.lp-project-tree-children\s*\{([^}]*)\}/m);
		expect(childrenMatch).toBeTruthy();
		expect(childrenMatch![1]).not.toMatch(/transition\s*:/);

		const chevronMatch = CSS.match(/\.lp-project-header-item \.lp-project-chevron\s*\{([^}]*)\}/);
		expect(chevronMatch).toBeTruthy();
		expect(chevronMatch![1]).toMatch(/width:\s*14px/);
		expect(chevronMatch![1]).toMatch(/height:\s*14px/);
		expect(chevronMatch![1]).toMatch(/margin-right:\s*8px/);
		expect(chevronMatch![1]).not.toMatch(/transform/);
		expect(CSS).not.toMatch(/\.lp-project-head-row\.is-(?:collapsed|expanded)\s+\.lp-project-chevron/);
	});

	it("打开新项目时不会自动折叠已展开的其他项目", () => {
		setAppGlobals({ cwd: "/proj1", ready: true, status: "open", workspaceRoots: [] });
		const projects = [
			{ path: "/proj1", lastUsed: Date.now() },
			{ path: "/proj2", lastUsed: Date.now() - 1000 },
		];
		const projectSessions = {
			"/proj1": [{ path: "/proj1/s1.jsonl", name: "S1", modified: Date.now() }],
			"/proj2": [{ path: "/proj2/s2.jsonl", name: "S2", modified: Date.now() }],
		};

		const { container } = mountLeftPanel({
			projects,
			projectSessions,
		});

		const nodes = container.querySelectorAll(".lp-project-node");
		expect(nodes.length).toBe(2);

		const proj2Chevron = nodes[1].querySelector<HTMLElement>(".lp-project-chevron");
		expect(proj2Chevron).toBeTruthy();
		act(() => proj2Chevron!.click());

		const head1 = nodes[0].querySelector(".lp-project-head-row");
		const head2 = nodes[1].querySelector(".lp-project-head-row");
		expect(head1?.classList.contains("is-expanded")).toBe(true);
		expect(head2?.classList.contains("is-expanded")).toBe(true);
	});

	it("打开项目的加载圆圈与运行对话一致放置在右侧元数据区相同位置，左侧不残留 spinner", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container } = mountLeftPanel({
			projects: [{ path: "/test", lastUsed: Date.now() }],
			transition: { kind: "cwd", target: "/test", progress: 45 },
		});

		const projectHeader = container.querySelector(".lp-project-header-item");
		expect(projectHeader).toBeTruthy();

		const leftSpinner = projectHeader!.querySelector(".project-icon.spin");
		expect(leftSpinner).toBeNull();

		const metaZone = projectHeader!.querySelector(".conv-meta-zone");
		expect(metaZone).toBeTruthy();
		const rightSpinner = metaZone!.querySelector(".status-spinner-right");
		expect(rightSpinner).toBeTruthy();

		const timeEl = metaZone!.querySelector(".project-time.switching-pct");
		expect(timeEl).toBeTruthy();
		expect(timeEl?.textContent).toContain("45%");
	});

	it("打开的项目折叠历史对话时子树保持挂载，容器平滑收拢（collapsed），杜绝瞬间卸载消失", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const sessions = [{ path: "/test/s1.jsonl", sessionId: "s1", name: "对话 1", modified: Date.now() }];
		const { container } = mountLeftPanel({
			projects: [{ path: "/test", lastUsed: Date.now() }],
			sessions,
		});

		const chevron = container.querySelector<HTMLElement>(".lp-project-chevron");
		expect(chevron).toBeTruthy();
		const expandedIcon = chevron!.innerHTML;
		expect(expandedIcon).toContain("<svg");

		const collapsible = container.querySelector(".lp-history-collapsible");
		expect(collapsible).toBeTruthy();
		expect(collapsible?.classList.contains("expanded")).toBe(true);

		act(() => chevron!.click());
		expect(chevron!.innerHTML).not.toBe(expandedIcon);
		expect(chevron!.innerHTML).toContain("<svg");

		const treeChildren = container.querySelector(".lp-project-tree-children");
		expect(treeChildren).toBeTruthy();
		expect(treeChildren?.classList.contains("is-collapsed")).toBe(true);

		const collapsibleAfter = container.querySelector(".lp-history-collapsible");
		expect(collapsibleAfter).toBeTruthy();
		expect(collapsibleAfter?.classList.contains("collapsed")).toBe(true);
	});

	it("会话行包含稳定的 data-session-key 用于支撑移动到顶部的 FLIP 平滑补间过渡动画", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const sessions = [{ path: "/test/session-a.jsonl", sessionId: "s-a", name: "会话 A", modified: Date.now() }];
		const { container } = mountLeftPanel({
			sessions,
			conversations: [],
		});

		const row = container.querySelector<HTMLElement>(".lp-row[data-session-key]");
		expect(row).toBeTruthy();
		expect(row?.getAttribute("data-session-key")).toContain("session-a.jsonl");
	});

	it("样式守卫：.lp-history-collapsible-inner 包含 min-height: 0，svg.status-spinner-right 去除 border", () => {
		expect(CSS).toMatch(/\.lp-history-collapsible-inner\s*\{[^}]*min-height:\s*0/);
		expect(CSS).toMatch(/svg\.status-spinner-right\s*\{[^}]*border:\s*none/);
		expect(CSS).toMatch(/\.session-row-promoting\s*\{/);
	});

	it("打开运行中的对话时，不改变运行对话的原有顺序，绝不因为查看/激活而随意置顶移动", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const now = Date.now();
		const conversations = [
			{
				id: "c-1",
				cwd: "/test",
				title: "任务 1（较新）",
				messageCount: 3,
				isStreaming: true,
				isSubagent: false,
				modified: now,
			},
			{
				id: "c-2",
				cwd: "/test",
				title: "任务 2（较旧）",
				messageCount: 2,
				isStreaming: true,
				isSubagent: false,
				modified: now - 10000,
			},
		];

		const { container } = mountLeftPanel({
			conversations,
			activeConversationId: "c-2",
		});

		const rows = container.querySelectorAll(".lp-project-tree-children .lp-row");
		expect(rows.length).toBe(2);

		const titles = Array.from(rows).map((r) => r.querySelector(".conv-title-text")?.textContent?.trim());
		expect(titles[0]).toBe("任务 1（较新）");
		expect(titles[1]).toBe("任务 2（较旧）");
	});

	it("项目顺序默认手动：未设置开关时聊天不重排项目，新项目仍置顶", () => {
		setAppGlobals({ cwd: "/first", ready: true, status: "open", workspaceRoots: [] });
		const conversations = [
			{ id: "first", cwd: "/first", title: "第一个项目的对话", messageCount: 1, modified: 2000 },
			{ id: "second", cwd: "/second", title: "第二个项目的对话", messageCount: 1, modified: 1000 },
		];
		const { container, rerender } = mountLeftPanel({
			projects: [
				{ path: "/first", lastUsed: 2000 },
				{ path: "/second", lastUsed: 1000 },
			],
			conversations,
			activeConversationId: "first",
		});
		const projectOrder = () =>
			Array.from(container.querySelectorAll(".lp-project-header-item")).map((node) =>
				node.getAttribute("data-project-path"),
			);
		// 未显式关闭即手动排序（回归保护 13faec25）：默认值变了这里会先炸
		expect(loadProjectOrderManual()).toBe(true);
		expect(projectOrder()).toEqual(["/first", "/second"]);

		// /second 聊出新消息把 lastUsed 顶到最新：手动模式不重排
		rerender({
			projects: [
				{ path: "/second", lastUsed: 9000 },
				{ path: "/first", lastUsed: 2000 },
			],
			conversations,
			activeConversationId: "second",
		});
		expect(projectOrder()).toEqual(["/first", "/second"]);

		// 新出现的项目仍置顶，其余沿用用户排列
		rerender({
			projects: [
				{ path: "/second", lastUsed: 9000 },
				{ path: "/first", lastUsed: 2000 },
				{ path: "/third", lastUsed: 100 },
			],
			conversations,
			activeConversationId: "second",
		});
		expect(projectOrder()).toEqual(["/third", "/first", "/second"]);
	});

	it("用户发送提升所属项目内的会话；自动排序模式下项目按最近真实对话时间上浮", () => {
		setAppGlobals({ cwd: "/first", ready: true, status: "open", workspaceRoots: [] });
		const conversations = [
			{ id: "first", cwd: "/first", title: "第一个项目的对话", messageCount: 1, modified: 2000 },
			{
				id: "older",
				cwd: "/second",
				title: "较旧的对话",
				messageCount: 1,
				isStreaming: true,
				createdAt: 1000,
				modified: 1000,
			},
			{ id: "pinned", cwd: "/second", title: "置顶的对话", messageCount: 1, pinned: true, modified: 500 },
		];
		const { container, rerender } = mountLeftPanel({
			projects: [
				{ path: "/first", lastUsed: 2000 },
				{ path: "/second", lastUsed: 1000 },
			],
			conversations,
			activeConversationId: "first",
		});
		act(() => saveProjectOrderManual(false));
		const projectOrder = () =>
			Array.from(container.querySelectorAll(".lp-project-header-item")).map((node) =>
				node.getAttribute("data-project-path"),
			);
		expect(projectOrder()).toEqual(["/first", "/second"]);

		setAppGlobals({ cwd: "/second", ready: true, status: "open", workspaceRoots: [] });
		act(() => recordUserPrompt({ cwd: "/second", conversationId: "new" }, conversations));
		rerender({
			projects: [
				{ path: "/second", lastUsed: 3000 },
				{ path: "/first", lastUsed: 2000 },
			],
			conversations: [
				...conversations,
				{
					id: "new",
					cwd: "/second",
					title: "新对话",
					messageCount: 1,
					isStreaming: true,
					createdAt: 3000,
					modified: 3000,
				},
			],
			activeConversationId: "new",
		});

		expect(projectOrder()).toEqual(["/second", "/first"]);
		const secondProject = container.querySelector('[data-project-path="/second"]')!.closest(".lp-project-node")!;
		const titles = Array.from(secondProject.querySelectorAll(".conv-title-text")).map((node) =>
			node.textContent?.trim(),
		);
		expect(titles).toEqual(["新对话", "较旧的对话", "置顶的对话"]);
	});

	it("项目内会话始终按最新修改时间降序排列（新摘要到达即更新顺序）", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const cached = [
			{ path: "/test/a.jsonl", sessionId: "a", name: "缓存较新", modified: 200 },
			{ path: "/test/b.jsonl", sessionId: "b", name: "后来更新", modified: 100 },
		];
		const { container, rerender } = mountLeftPanel({ sessions: cached, projectSessions: {} });
		const titles = () =>
			Array.from(container.querySelectorAll(".lp-project-tree-children .conv-title-text"), (node) => node.textContent);
		expect(titles()).toEqual(["缓存较新", "后来更新"]);
		const live = [{ ...cached[1], modified: 500 }, cached[0]];
		rerender({ sessions: live, projectSessions: { "/test": live } });
		expect(titles()).toEqual(["后来更新", "缓存较新"]);
		const background = [{ ...cached[0], modified: 9000 }, ...live.slice(0, 1)];
		rerender({ sessions: background, projectSessions: { "/test": background } });
		expect(titles()).toEqual(["缓存较新", "后来更新"]);
	});

	it("运行中状态置顶，非运行态按修改时间降序排列", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const sessions = [
			{ path: "/test/new.jsonl", sessionId: "new", name: "较新", modified: 300 },
			{ path: "/test/middle.jsonl", sessionId: "middle", name: "中间", modified: 200 },
			{ path: "/test/old.jsonl", sessionId: "old", name: "较旧", modified: 100 },
		];
		const middle = {
			id: "middle-conv",
			sessionId: "middle",
			sessionFile: sessions[1].path,
			cwd: "/test",
			title: "中间",
			messageCount: 3,
			modified: 200,
		};
		const { container, rerender } = mountLeftPanel({
			sessions,
			conversations: [middle],
			activeConversationId: middle.id,
		});
		const titles = () =>
			Array.from(container.querySelectorAll(".lp-project-tree-children .conv-title-text"), (node) => node.textContent);
		expect(titles()).toEqual(["较新", "中间", "较旧"]);
		// 运行中 / 待确认 / 提问状态均置顶
		for (const status of [{ isStreaming: true }, { completionPending: true }, { hasQuestion: true }]) {
			rerender({ conversations: [{ ...middle, ...status, modified: 200 }], sessions });
			expect(titles()).toEqual(["中间", "较新", "较旧"]);
		}
		// 非运行态仅按 modified 降序，error / pinned / 未读不改变排序
		for (const status of [{ error: "failed" }, { pinned: true }, {}]) {
			rerender({ conversations: [{ ...middle, ...status, modified: 200 }], sessions });
			expect(titles()).toEqual(["较新", "中间", "较旧"]);
		}
		act(() => markConversationUnread({ id: middle.id, sessionId: "middle" }));
		expect(titles()).toEqual(["较新", "中间", "较旧"]);
		rerender({ conversations: [] });
		expect(titles()).toEqual(["较新", "中间", "较旧"]);
	});

	it("工作树子代理运行中时父树随运行态置顶，完成后按修改时间恢复排序", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const sessions = [
			{ path: "/test/new.jsonl", sessionId: "new", name: "较新", modified: 300 },
			{ path: "/test/parent.jsonl", sessionId: "parent", name: "父对话", modified: 200 },
		];
		const parent = {
			id: "parent-conv",
			sessionId: "parent",
			sessionFile: sessions[1].path,
			cwd: "/test",
			title: "父对话",
			messageCount: 3,
			modified: 200,
		};
		const { container, rerender } = mountLeftPanel({ sessions, conversations: [parent] });
		// 该用例验证子代理隐藏时父树随运行态置顶与恢复排序的行为
		saveShowSubagents(false);
		const titles = () =>
			Array.from(container.querySelectorAll(".lp-project-tree-children .conv-title-text"), (node) => node.textContent);
		const child = {
			id: "child",
			parentId: parent.id,
			cwd: "/worktree",
			title: "子代理",
			messageCount: 1,
			isSubagent: true,
			isStreaming: true,
			modified: 9999,
		};
		rerender({ conversations: [{ ...parent, isStreaming: true, modified: 9999 }, child] });
		expect(titles()).toEqual(["父对话", "较新"]);
		expect(container.querySelectorAll(".lp-project-header-item")).toHaveLength(1);
		rerender({ conversations: [parent, { ...child, isStreaming: false, modified: 19999 }] });
		expect(titles()).toEqual(["较新", "父对话"]);
		rerender({ conversations: [parent] });
		expect(titles()).toEqual(["较新", "父对话"]);
	});

	it("运行中会话始终置顶于历史会话上方，双运行态按修改时间降序", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const sessions = Array.from({ length: 10 }, (_, index) => ({
			path: `/test/s${index}.jsonl`,
			sessionId: `s${index}`,
			name: `会话${index}`,
			modified: index + 1,
		}));
		const older = {
			id: "older",
			sessionId: "s0",
			sessionFile: sessions[0].path,
			cwd: "/test",
			title: "会话0",
			messageCount: 2,
			modified: 1,
		};
		const active = {
			id: "active",
			sessionId: "s8",
			sessionFile: sessions[8].path,
			cwd: "/test",
			title: "会话8",
			messageCount: 2,
			isStreaming: true,
			modified: 9,
		};
		const conversations = [older, active];
		const { container, rerender } = mountLeftPanel({ sessions, conversations, activeConversationId: older.id });
		const titles = () =>
			Array.from(container.querySelectorAll(".lp-project-tree-children .conv-title-text"), (node) => node.textContent);
		expect(titles().slice(0, 2)).toEqual(["会话8", "会话9"]);
		expect(titles()).not.toContain("会话0");
		rerender({
			conversations: [
				{ ...active, modified: 999 },
				{ ...older, isStreaming: true, modified: 1000 },
			],
		});
		expect(titles().slice(0, 3)).toEqual(["会话0", "会话8", "会话9"]);
	});

	it("新建会话按修改时间（创建时间）降序排在顶部", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const existing = { id: "existing", cwd: "/test", title: "已有会话", messageCount: 1, modified: 100 };
		const { container, rerender } = mountLeftPanel({ conversations: [existing] });
		rerender({
			conversations: [{ id: "created", cwd: "/test", title: "新会话", messageCount: 1, modified: 9999 }, existing],
		});
		expect(Array.from(container.querySelectorAll(".conv-title-text"), (node) => node.textContent)).toEqual([
			"新会话",
			"已有会话",
		]);
	});

	it("新建 CLI 对话在历史摘要尚未返回且没有 SDK 消息时仍显示在所属项目", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container } = mountLeftPanel({
			conversations: [
				{
					id: "cli-new",
					cwd: "/test",
					title: "新建 CLI 对话",
					messageCount: 0,
					nativeCli: true,
					sessionFile: "/test/cli-new.jsonl",
				},
			],
			activeConversationId: "cli-new",
			projectSessions: { "/test": [] },
		});
		expect(container.querySelector(".lp-project-tree-children .conv-title-text")?.textContent).toBe("新建 CLI 对话");
		expect(container.querySelector(".lp-project-empty-tip")).toBeNull();
	});

	it("显示运行中 CLI 对话的运行状态指示、高亮样式与运行中计数", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container, rerender } = mountLeftPanel({
			conversations: [
				{
					id: "cli-run",
					cwd: "/test",
					title: "运行中 CLI",
					messageCount: 0,
					nativeCli: {
						config: { preset: "agy" },
						terminalId: "term-1",
						status: { phase: "working", activity: "working", updatedAt: Date.now() },
					},
					sessionFile: "/test/cli-run.jsonl",
				},
			],
			activeConversationId: "other",
			projectSessions: { "/test": [] },
		});
		const item = container.querySelector(".lp-tree-session-item");
		expect(item?.classList.contains("is-running")).toBe(true);
		expect(container.querySelector(".status-spinner-right")).toBeTruthy();
		expect(container.querySelector(".native-cli-conversation-icon")?.classList.contains("is-running")).toBe(true);
		expect(container.querySelector(".lp-project-running-badge")).toBeTruthy();

		// 只有进程状态的引擎拿不到单轮事件：活着的进程继续按在跑处理。
		rerender({
			conversations: [
				{
					id: "cli-run",
					cwd: "/test",
					title: "进程状态 CLI",
					messageCount: 0,
					nativeCli: {
						config: { preset: "agy" },
						terminalId: "term-1",
						status: { phase: "running", nativeEvents: false, updatedAt: Date.now() },
					},
					sessionFile: "/test/cli-run.jsonl",
				},
			],
			activeConversationId: "other",
			projectSessions: { "/test": [] },
		});
		expect(container.querySelector(".status-spinner-right")).toBeTruthy();

		// hook 报了 done：进程还活着（phase 回到 running），但这一轮已经结束，不该再转圈。
		rerender({
			conversations: [
				{
					id: "cli-run",
					cwd: "/test",
					title: "空闲 CLI",
					messageCount: 0,
					nativeCli: {
						config: { preset: "agy" },
						terminalId: "term-1",
						status: { phase: "running", activity: "idle", nativeEvents: true, updatedAt: Date.now() },
					},
					sessionFile: "/test/cli-run.jsonl",
				},
			],
			activeConversationId: "other",
			projectSessions: { "/test": [] },
		});
		expect(container.querySelector(".status-spinner-right")).toBeNull();
		expect(container.querySelector(".lp-tree-session-item")?.classList.contains("is-running")).toBe(false);
		expect(container.querySelector(".native-cli-conversation-icon")?.classList.contains("is-exited")).toBe(false);
		expect(container.querySelector(".lp-project-running-badge")).toBeNull();

		rerender({
			conversations: [
				{
					id: "cli-run",
					cwd: "/test",
					title: "等待输入 CLI",
					messageCount: 0,
					nativeCli: {
						config: { preset: "agy" },
						terminalId: "term-1",
						status: { phase: "waiting_input", updatedAt: Date.now() },
					},
					sessionFile: "/test/cli-run.jsonl",
				},
			],
			activeConversationId: "other",
			projectSessions: { "/test": [] },
		});
		expect(container.querySelector(".status-question-right")).toBeTruthy();
		expect(container.querySelector(".native-cli-conversation-icon")?.classList.contains("is-waiting")).toBe(true);

		rerender({
			conversations: [
				{
					id: "cli-run",
					cwd: "/test",
					title: "已退出 CLI",
					messageCount: 0,
					nativeCli: {
						config: { preset: "agy" },
						terminalId: "term-1",
						status: { phase: "exited", exitCode: 0, updatedAt: Date.now() },
					},
					sessionFile: "/test/cli-run.jsonl",
				},
			],
			activeConversationId: "other",
			projectSessions: { "/test": [] },
		});
		expect(container.querySelector(".status-spinner-right")).toBeNull();
		expect(container.querySelector(".native-cli-conversation-icon")?.classList.contains("is-exited")).toBe(true);
	});

	it("项目分隔线覆盖整个项目节点，仅出现在相邻项目之间", () => {
		const separator = CSS.match(/\.lp-project-node\s*\+\s*\.lp-project-node\s*\{([^}]*)\}/);
		expect(separator).toBeTruthy();
		expect(separator![1]).toMatch(/border-top:\s*1px solid var\(--border\)/);
		expect(separator![1]).toMatch(/padding-top:\s*[1-9]/);
	});

	it("工作区加号下拉菜单中包含新建当前项目对话选项，点击后发送 new_chat", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const { container, sent } = mountLeftPanel();

		const plusBtn = container.querySelector<HTMLButtonElement>(".lp-section-actions .lp-project-action[aria-expanded]");
		expect(plusBtn).toBeTruthy();
		act(() => {
			plusBtn!.click();
		});

		const menu = document.querySelector(".lp-workspace-menu");
		expect(menu).toBeTruthy();
		// 菜单必须挂到 body：左栏区块是 overflow: hidden 的滚动容器，内联渲染会被裁掉看不见。
		expect(container.querySelector(".lp-workspace-menu")).toBeNull();
		const newChatBtn = menu?.querySelector<HTMLButtonElement>(".lp-new-chat-btn");
		expect(newChatBtn).toBeTruthy();
		expect(newChatBtn?.textContent).toContain("新建对话");

		act(() => {
			newChatBtn!.click();
		});
		expect(sent).toContainEqual({ type: "new_chat" });
	});

	it("展开「显示更多」不改变项目内会话的可见集合与排序", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const mk = (id: string, modified: number) => ({
			path: `/test/${id}.jsonl`,
			sessionId: id,
			name: id,
			modified,
		});
		const sessions = [mk("s40", 400), mk("s36", 360), mk("s23", 230), mk("s52", 220), mk("s50", 200)];
		const { container, rerender } = mountLeftPanel({ sessions });
		const titles = () =>
			Array.from(container.querySelectorAll(".lp-project-tree-children .conv-title-text"), (node) =>
				node.textContent?.trim(),
			);
		expect(titles()).toEqual(["s40", "s36", "s23", "s52", "s50"]);

		// 初始化后新出现的已打开空闲会话（带 id、rowKind=history）：历史摘要时间比 s52 新，
		// 但 conversationOrder 会把它的 position 压到底部；可见集合与渲染必须用同一顺序。
		const fresh = mk("s53", 530);
		const openIdle = {
			id: "c-53",
			sessionId: "s53",
			sessionFile: "/test/s53.jsonl",
			cwd: "/test",
			title: "s53",
			messageCount: 2,
			modified: 530,
			isStreaming: false,
			isSubagent: false,
			rowKind: "history" as const,
		};
		rerender({ sessions: [...sessions, fresh], conversations: [openIdle], activeConversationId: openIdle.id });
		expect(titles()).toEqual(["s53", "s40", "s36", "s23", "s52"]);

		// 点击「显示更多」后前几条不应跳变
		act(() => {
			container.querySelector<HTMLButtonElement>(".lp-show-more-row")!.click();
		});
		expect(titles().slice(0, 5)).toEqual(["s53", "s40", "s36", "s23", "s52"]);
	});

	it("用户发送消息置顶在最终渲染顺序中生效（即使修改时间更旧）", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const conversations = [
			{
				id: "c-new",
				cwd: "/test",
				title: "较新会话",
				messageCount: 2,
				isStreaming: false,
				isSubagent: false,
				modified: 300,
				rowKind: "open" as const,
			},
			{
				id: "c-old",
				cwd: "/test",
				title: "较旧会话",
				messageCount: 2,
				isStreaming: false,
				isSubagent: false,
				modified: 100,
				rowKind: "open" as const,
			},
		];
		const { container, rerender } = mountLeftPanel({ conversations });
		const titles = () =>
			Array.from(container.querySelectorAll(".lp-project-tree-children .conv-title-text"), (node) =>
				node.textContent?.trim(),
			);
		expect(titles()).toEqual(["较新会话", "较旧会话"]);
		act(() => recordUserPrompt({ cwd: "/test", conversationId: "c-old" }, conversations));
		rerender({ conversations });
		// promoted 排序优先级已关闭，仍按更新时间排序
		expect(titles()).toEqual(["较新会话", "较旧会话"]);
	});

	it("在线外部会话非运行态按 modified 倒序排列（不再压过更新的普通历史会话）", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const sessions = [
			{ path: "/test/hist.jsonl", sessionId: "hist", name: "较新历史会话", modified: 500 },
			{ path: "/test/ext-fallback.jsonl", sessionId: "ext-fb", name: "回退时间外部会话", modified: 300 },
		];
		const { container } = mountLeftPanel({
			sessions,
			elsewhere: [
				{
					title: "较旧外部会话",
					cwd: "/test",
					isStreaming: false,
					modified: 200,
					owner: "pi-delegate-1",
					convId: "c1",
					sessionFile: "/test/ext-old.jsonl",
				},
				{
					title: "最新外部会话",
					cwd: "/test",
					isStreaming: false,
					modified: 800,
					owner: "pi-delegate-2",
					convId: "c2",
					sessionFile: "/test/ext-new.jsonl",
				},
				{
					title: "回退时间外部会话",
					cwd: "/test",
					isStreaming: false,
					owner: "pi-delegate-3",
					convId: "c3",
					sessionFile: "/test/ext-fallback.jsonl",
				},
			],
		});
		const titles = () =>
			Array.from(container.querySelectorAll(".lp-project-tree-children .conv-title-text"), (node) =>
				node.textContent?.trim(),
			);
		expect(titles()).toEqual(["最新外部会话", "较新历史会话", "回退时间外部会话", "较旧外部会话"]);
	});

	it("运行中的外部/子代理会话排在已发送置顶但空闲的历史会话之上", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		const activeConv = {
			id: "c-active",
			sessionId: "s-active",
			sessionFile: "/test/active.jsonl",
			cwd: "/test",
			title: "当前运行会话",
			messageCount: 2,
			isStreaming: true,
			isSubagent: false,
			modified: 100,
			rowKind: "open" as const,
		};
		const idleConv = {
			id: "c-idle",
			sessionId: "s-idle",
			sessionFile: "/test/idle.jsonl",
			cwd: "/test",
			title: "继续按钮无响应",
			messageCount: 2,
			isStreaming: false,
			isSubagent: false,
			modified: 200,
			rowKind: "history" as const,
		};
		const sessions = [{ path: "/test/idle.jsonl", sessionId: "s-idle", name: "继续按钮无响应", modified: 200 }];
		const elsewhere = [
			{
				title: "[系统约束：当前处于 pi-delegate 子任务环境]",
				cwd: "/test",
				isStreaming: true,
				owner: "pi-delegate-3",
				convId: "delegate-conv",
				sessionFile: "/test/delegate.jsonl",
			},
		];
		const { container, rerender } = mountLeftPanel({
			conversations: [activeConv, idleConv],
			sessions,
			elsewhere,
		});
		const titles = () =>
			Array.from(container.querySelectorAll(".lp-project-tree-children .conv-title-text"), (node) =>
				node.textContent?.trim(),
			);
		// 空闲会话后发送，promoted 更高；但运行中的外部会话仍必须排在它上面
		act(() => {
			recordUserPrompt({ cwd: "/test", conversationId: "c-active" }, [activeConv, idleConv]);
			recordUserPrompt({ cwd: "/test", conversationId: "c-idle" }, [activeConv, idleConv]);
		});
		rerender({ conversations: [activeConv, idleConv], sessions, elsewhere });
		expect(titles()).toEqual(["当前运行会话", "[系统约束：当前处于 pi-delegate 子任务环境]", "继续按钮无响应"]);
	});

	it("同一父行下的子代理按统一比较器排序（初始化后新增的较新子代理排在前面）", () => {
		setAppGlobals({ cwd: "/test", ready: true, status: "open", workspaceRoots: [] });
		saveShowSubagents(true);
		try {
			const parent = {
				id: "parent-conv",
				cwd: "/test",
				title: "父对话",
				messageCount: 1,
				isStreaming: false,
				isSubagent: false,
				modified: 100,
				rowKind: "open" as const,
			};
			const childOld = {
				id: "child-old",
				parentId: "parent-conv",
				cwd: "/test",
				title: "旧子代理",
				messageCount: 1,
				isStreaming: false,
				isSubagent: true,
				modified: 100,
				rowKind: "open" as const,
			};
			const { container, rerender } = mountLeftPanel({ conversations: [parent, childOld] });
			const titles = () =>
				Array.from(container.querySelectorAll(".lp-project-tree-children .conv-title-text"), (node) =>
					node.textContent?.trim(),
				);
			// 子代理默认收起，点开父行后再校验子代理排序
			const caret = container.querySelector<HTMLButtonElement>(".lp-row.lp-has-kids .lp-tree-caret");
			expect(caret).not.toBeNull();
			act(() => caret!.click());
			expect(titles()).toEqual(["父对话", "旧子代理"]);
			const childNew = {
				id: "child-new",
				parentId: "parent-conv",
				cwd: "/test",
				title: "新子代理",
				messageCount: 1,
				isStreaming: false,
				isSubagent: true,
				modified: 500,
				rowKind: "open" as const,
			};
			rerender({ conversations: [parent, childOld, childNew] });
			expect(titles()).toEqual(["父对话", "新子代理", "旧子代理"]);
		} finally {
			saveShowSubagents(false);
		}
	});

	it("搜索与收起态可见集合都按最终 orderedBlocks 顺序截断（不再用 idleSessions 顺序）", () => {
		const mkSession = (name: string, modified: number, pinned = false) => ({
			path: `/tmp/${name}.jsonl`,
			sessionId: name,
			name,
			modified,
			pinned,
		});
		const oldSessions = Array.from({ length: 50 }, (_, i) => mkSession(`sess-${i}`, 1000 - i));
		const fresh = mkSession("sess-new", 5000);
		// idleSessions 顺序模拟 conversationOrder 位置（新会话被压到最后），orderedBlocks 是最终展示顺序
		const sessionBlocks = [fresh, ...oldSessions].map((target) => ({ kind: "session" as const, target, key: 0 }));
		const model = [
			{
				serverHasMore: false,
				p: { path: "/tmp", lastUsed: 1 },
				pNorm: "/tmp",
				active: true,
				isCollapsed: false,
				isLoadingSessions: false,
				pRunningRows: [],
				idleSessions: [...oldSessions, fresh],
				activeIdleCount: 51,
				totalHistory: 51,
				orderedBlocks: sessionBlocks,
				maxVisible: 5,
				hasMore: true,
				actuallyRunningCount: 0,
				unreadCount: 0,
			},
		];
		const opts = {
			filterText: "sess",
			isHistArch: () => false,
			renameOverrides: {},
			displayName: (s: { name?: string }) => s.name ?? "",
			projectName: () => "proj",
		};
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const [search] = computeProjectViews(model as any, opts);
		expect(search?.orderedBlocks).toHaveLength(50);
		const first = search?.orderedBlocks[0];
		expect(first?.kind === "session" ? first.target.name : null).toBe("sess-new");

		// 收起态：钉住行不占用 maxVisible 配额
		const pinned = mkSession("pinned", 4000, true);
		const pinnedBlocks = [pinned, ...oldSessions].map((target) => ({ kind: "session" as const, target, key: 0 }));
		const collapsedModel = [
			{ ...model[0], idleSessions: [...oldSessions, pinned], orderedBlocks: pinnedBlocks, maxVisible: 5 },
		];
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const [collapsed] = computeProjectViews(collapsedModel as any, { ...opts, filterText: "" });
		expect(collapsed?.orderedBlocks).toHaveLength(6);
	});
});
