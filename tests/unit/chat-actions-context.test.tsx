// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, memo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { ChatActionsProvider, useChatActions, type ChatActions } from "../../web/src/chat-actions-context.js";

let root: Root | null = null;

function makeActions(overrides: Partial<ChatActions> = {}): ChatActions {
	return {
		send: vi.fn(),
		onUiAction: vi.fn(),
		onOpenSettings: vi.fn(),
		onManagePlugins: vi.fn(),
		onOpenBgTasks: vi.fn(),
		onOpenGlobalSearch: vi.fn(),
		onOpenProjectPicker: vi.fn(),
		onOpenIconEdit: vi.fn(),
		onOpenPanel: vi.fn(),
		onToggleZenMode: vi.fn(),
		onOpenSandboxModal: vi.fn(),
		onCreateCli: vi.fn(),
		openFile: vi.fn(),
		openTerminalDrawer: vi.fn(),
		...overrides,
	};
}

function render(node: ReturnType<typeof createElement>) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(node);
	});
	return { container, rerender: (next: ReturnType<typeof createElement>) => act(() => root!.render(next)) };
}

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

describe("ChatActionsContext", () => {
	it("未包裹 Provider 时 useChatActions 返回 null 而不抛错", () => {
		let observed: ChatActions | null | undefined;
		function Probe() {
			observed = useChatActions();
			return null;
		}
		render(createElement(Probe));
		expect(observed).toBeNull();
	});

	it("Provider 注入同一份 actions 对象，且引用变化时可被消费方感知", () => {
		const seen: (ChatActions | null)[] = [];
		function Probe() {
			seen.push(useChatActions());
			return null;
		}
		const first = makeActions();
		const second = makeActions();
		const { rerender } = render(createElement(ChatActionsProvider, { actions: first }, createElement(Probe)));
		expect(seen.at(-1)).toBe(first);
		rerender(createElement(ChatActionsProvider, { actions: first }, createElement(Probe)));
		expect(seen.at(-1)).toBe(first);
		rerender(createElement(ChatActionsProvider, { actions: second }, createElement(Probe)));
		expect(seen.at(-1)).toBe(second);
	});

	it("actions 引用不变时 memo 消费方不会因父组件重渲染而重渲染", () => {
		const actions = makeActions();
		let renders = 0;
		const Probe = memo(function Probe() {
			useChatActions();
			renders += 1;
			return null;
		});
		const { rerender } = render(createElement(ChatActionsProvider, { actions }, createElement(Probe)));
		expect(renders).toBe(1);
		rerender(createElement(ChatActionsProvider, { actions }, createElement(Probe)));
		expect(renders).toBe(1);
		const next = makeActions();
		rerender(createElement(ChatActionsProvider, { actions: next }, createElement(Probe)));
		expect(renders).toBe(2);
	});

	it("无 Provider 时消费方回退到 prop 回调", () => {
		const onOpenPanel = vi.fn();
		function PanelButton({ onOpenPanel: prop }: { onOpenPanel?: (side: "left" | "right") => void }) {
			const actions = useChatActions();
			const resolved = prop ?? actions?.onOpenPanel;
			return createElement("button", { type: "button", onClick: () => resolved?.("left") }, "open");
		}
		const { container } = render(createElement(PanelButton, { onOpenPanel }));
		act(() => container.querySelector<HTMLButtonElement>("button")!.click());
		expect(onOpenPanel).toHaveBeenCalledWith("left");
	});

	it("有 Provider 时省略 prop 从 Context 消费，传入 prop 时 prop 优先", () => {
		const actions = makeActions();
		const propFn = vi.fn();
		function PanelButton({ onOpenPanel: prop }: { onOpenPanel?: (side: "left" | "right") => void }) {
			const ctx = useChatActions();
			const resolved = prop ?? ctx?.onOpenPanel;
			return createElement("button", { type: "button", onClick: () => resolved?.("right") }, "open");
		}
		const { container, rerender } = render(
			createElement(ChatActionsProvider, { actions }, createElement(PanelButton, {})),
		);
		act(() => container.querySelector<HTMLButtonElement>("button")!.click());
		expect(actions.onOpenPanel).toHaveBeenCalledWith("right");
		expect(propFn).not.toHaveBeenCalled();

		rerender(createElement(ChatActionsProvider, { actions }, createElement(PanelButton, { onOpenPanel: propFn })));
		act(() => container.querySelector<HTMLButtonElement>("button")!.click());
		expect(propFn).toHaveBeenCalledWith("right");
		expect(actions.onOpenPanel).toHaveBeenCalledTimes(1);
	});
});
