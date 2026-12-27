// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ViewName } from "../../web/src/components/BarItem.types";
import {
	RIGHT_TAB_FILES,
	RIGHT_TAB_SCM,
	isRightPanelTabViewChange,
	useAppViewLayout,
	type AppViewLayoutResult,
} from "../../web/src/hooks/useAppViewLayout";

let root: Root;
let container: HTMLDivElement;
let layout: AppViewLayoutResult;
let currentView: ViewName;

function setupMatchMedia(mobile: boolean): void {
	const mq = {
		matches: mobile,
		media: "(max-width: 768px)",
		onchange: null,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		addListener: vi.fn(),
		removeListener: vi.fn(),
		dispatchEvent: vi.fn(),
	};
	Object.defineProperty(window, "matchMedia", {
		writable: true,
		configurable: true,
		value: vi.fn(() => mq),
	});
}

function Harness() {
	const [view, setView] = useState<ViewName>("chat");
	currentView = view;
	const result = useAppViewLayout({
		view,
		setView,
		chatPaneVisible: true,
		shellTerminalCount: 0,
		createShell: () => false,
		sharedReadOnly: false,
		cwd: "/workspace",
		pushNotice: () => {},
		setNativeCliCreateCwd: () => {},
	});
	layout = result;
	return createElement("div", { ref: result.layoutRef });
}

function mount(mobile: boolean): void {
	setupMatchMedia(mobile);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => root.render(createElement(Harness)));
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	localStorage.clear();
});

afterEach(() => {
	if (root) act(() => root.unmount());
	container?.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("useAppViewLayout 右栏标签切换与移动抽屉", () => {
	it("从源代码管理切到文件列表时，联动的 view 变化不应收起移动端右抽屉", () => {
		expect(isRightPanelTabViewChange("git", "chat", RIGHT_TAB_FILES)).toBe(true);
		expect(isRightPanelTabViewChange("git", "terminal", RIGHT_TAB_FILES)).toBe(true);
		expect(isRightPanelTabViewChange("git", "chat", "plugin:demo")).toBe(true);
	});

	it("从文件列表切到源代码管理时，保留移动端右抽屉", () => {
		expect(isRightPanelTabViewChange("chat", "git", RIGHT_TAB_SCM)).toBe(true);
		expect(isRightPanelTabViewChange("terminal", "git", RIGHT_TAB_SCM)).toBe(true);
	});

	it("切到其他主视图时仍需收起移动端抽屉", () => {
		expect(isRightPanelTabViewChange("git", "devices", RIGHT_TAB_SCM)).toBe(false);
		expect(isRightPanelTabViewChange("chat", "devices", RIGHT_TAB_FILES)).toBe(false);
		expect(isRightPanelTabViewChange("chat", "canvas", RIGHT_TAB_FILES)).toBe(false);
		// 源码管理标签仍在时离开 git 视图，不是右栏内部标签切换
		expect(isRightPanelTabViewChange("git", "chat", RIGHT_TAB_SCM)).toBe(false);
	});

	it("移动端从源代码管理切到文件列表再切回，右侧抽屉始终保持展开", () => {
		mount(true);

		act(() => layout.openGitDrawer());
		expect(currentView).toBe("git");
		expect(layout.drawer).toBe("right");
		expect(layout.rightTab).toBe(RIGHT_TAB_SCM);
		expect(layout.gitDrawerOpen).toBe(true);

		act(() => layout.handleRightTabChange(RIGHT_TAB_FILES));
		expect(currentView).toBe("chat");
		expect(layout.rightTab).toBe(RIGHT_TAB_FILES);
		expect(layout.drawer).toBe("right");
		expect(layout.gitDrawerOpen).toBe(false);

		act(() => layout.handleRightTabChange(RIGHT_TAB_SCM));
		expect(currentView).toBe("git");
		expect(layout.rightTab).toBe(RIGHT_TAB_SCM);
		expect(layout.drawer).toBe("right");
		expect(layout.gitDrawerOpen).toBe(true);
	});

	it("移动端从右栏切到其他主视图时仍会收起右侧抽屉", () => {
		mount(true);

		act(() => layout.openGitDrawer());
		act(() => layout.handleRightTabChange(RIGHT_TAB_FILES));
		expect(layout.drawer).toBe("right");

		act(() => layout.handleViewChange("devices"));
		expect(currentView).toBe("devices");
		expect(layout.drawer).toBeNull();
	});

	it("移动端终端抽屉已打开时，从源代码管理切到文件列表也保留右侧抽屉", () => {
		mount(true);

		act(() => layout.openTerminalDrawer());
		act(() => layout.setDrawer("right"));
		act(() => layout.openGitDrawer());
		expect(layout.termDrawerOpen).toBe(true);
		expect(currentView).toBe("git");
		expect(layout.drawer).toBe("right");

		act(() => layout.handleRightTabChange(RIGHT_TAB_FILES));
		expect(currentView).toBe("terminal");
		expect(layout.rightTab).toBe(RIGHT_TAB_FILES);
		expect(layout.drawer).toBe("right");
	});
});
