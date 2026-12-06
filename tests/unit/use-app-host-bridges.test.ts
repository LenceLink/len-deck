// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useAppHostBridges } from "../../web/src/hooks/useAppHostBridges.js";
import { registerFocusSink } from "../../web/src/composer-bridge.js";
import type { ChatState } from "../../web/src/chat/chat-types.js";
import type { Translate } from "../../web/src/i18n.js";

let root: Root | null = null;

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	document.body.innerHTML = "";
});

function mountProbe(chatOverrides: Partial<ChatState> = {}) {
	const chat = {
		ready: true,
		state: { conversationId: "conv-1", cwd: "/tmp/project" },
		activeConversationId: "conv-1",
		terminals: [],
		...chatOverrides,
	} as unknown as ChatState;
	const send = vi.fn(() => true);
	const terminal = { create: vi.fn(), restart: vi.fn(), select: vi.fn() };
	const setView = vi.fn();
	const setTermDrawerOpen = vi.fn();
	const t = ((key: string) => key) as Translate;

	function Probe() {
		useAppHostBridges({
			cwd: "/tmp/project",
			t,
			pushNotice: vi.fn(),
			setView,
			setActiveGroupId: vi.fn(),
			chat,
			send,
			terminal,
			setTermDrawerOpen,
		});
		return null;
	}

	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(Probe));
	});
	return { send, terminal, setView, setTermDrawerOpen };
}

function dispatch(name: string, detail: unknown) {
	act(() => {
		window.dispatchEvent(new CustomEvent(name, { detail }));
	});
}

describe("useAppHostBridges 全局命令事件", () => {
	it("plugin-run-command：新建终端并切到终端视图", () => {
		const p = mountProbe();
		dispatch("pi-web-ui:plugin-run-command", { title: "启动服务", command: "npm run dev" });

		expect(p.terminal.create).toHaveBeenCalledTimes(1);
		expect(p.terminal.create).toHaveBeenCalledWith(
			expect.objectContaining({
				conversationId: "conv-1",
				title: "启动服务",
				cwd: "/tmp/project",
				running: true,
				command: { name: "启动服务", command: "npm run dev", cwd: "${pwd}" },
			}),
		);
		expect(p.terminal.select).toHaveBeenCalledTimes(1);
		expect(p.setTermDrawerOpen).toHaveBeenCalledWith(true);
		expect(p.setView).toHaveBeenCalledWith("terminal");
	});

	it("plugin-run-command：已有同名终端时重启并复用", () => {
		const p = mountProbe({
			terminals: [
				{
					id: "term-1",
					conversationId: "conv-1",
					title: "启动服务",
					cwd: "/tmp/project",
					cols: 80,
					rows: 24,
				} as never,
			],
		});
		dispatch("pi-web-ui:plugin-run-command", { title: "启动服务", command: "npm run dev" });

		expect(p.terminal.restart).toHaveBeenCalledWith("term-1");
		expect(p.terminal.create).not.toHaveBeenCalled();
		expect(p.send).toHaveBeenCalledWith(
			expect.objectContaining({ type: "run_command", terminalId: "term-1", conversationId: "conv-1" }),
		);
		expect(p.terminal.select).toHaveBeenCalledWith("term-1");
	});

	it("switch-conversation：切回聊天并聚焦输入框", () => {
		const focus = vi.fn();
		registerFocusSink(focus);
		const p = mountProbe();
		dispatch("pi-web-ui:switch-conversation", "conv-2");

		expect(p.setView).toHaveBeenCalledWith("chat");
		expect(p.send).toHaveBeenCalledWith({ type: "switch_conversation", id: "conv-2" });
		expect(focus).toHaveBeenCalledTimes(1);
		registerFocusSink(null);
	});
});
