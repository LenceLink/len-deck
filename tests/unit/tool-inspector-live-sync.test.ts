// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { useToolInspectorLiveSync, type ToolView } from "../../web/src/components/tool-call/ToolCallExtras.js";
import {
	closeToolInspector,
	getToolInspectorState,
	openToolInspector,
	updateToolInspectorLive,
} from "../../web/src/tool-inspector-state.js";
import type { Translate } from "../../web/src/i18n.js";

let root: Root | null = null;

function mountHook(props: {
	blockId: string;
	view: ToolView;
	statusClass: "ok" | "run" | "err" | "idle";
	statusLabel: string;
	isError: boolean;
}) {
	function Probe() {
		useToolInspectorLiveSync({
			blockId: props.blockId,
			view: props.view,
			title: "bash()",
			args: '{"command":"sleep 10"}',
			statusClass: props.statusClass,
			statusLabel: props.statusLabel,
			duration: "",
			exitHint: "",
			isError: props.isError,
			isBash: false,
			t: ((key: string) => key) as Translate,
		});
		return null;
	}
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(Probe));
	});
}

function openRunningInspector(toolCallId = "call-1") {
	openToolInspector({
		isThinking: false,
		name: "bash",
		title: "bash()",
		status: "执行中...",
		statusClass: "run",
		toolCallId,
		output: "line 1",
	});
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	document.body.innerHTML = "";
	closeToolInspector();
	vi.unstubAllGlobals();
});

describe("useToolInspectorLiveSync 卸载收尾", () => {
	it("工具卡卸载且弹窗仍为 run 时收尾为 ok", () => {
		openRunningInspector();
		mountHook({
			blockId: "call-1",
			view: { streaming: true },
			statusClass: "run",
			statusLabel: "已完成",
			isError: false,
		});
		// 挂载时同步仍在 run；卸载后应收尾，不再永久转圈
		expect(getToolInspectorState()?.statusClass).toBe("run");
		act(() => root!.unmount());
		root = null;

		const state = getToolInspectorState();
		expect(state?.statusClass).toBe("ok");
		expect(state?.status).toBe("已完成");
		expect(state?.isError).toBe(false);
	});

	it("错误态卸载收尾为 err", () => {
		openRunningInspector();
		mountHook({
			blockId: "call-1",
			view: { streaming: false },
			statusClass: "run",
			statusLabel: "执行失败",
			isError: true,
		});
		act(() => root!.unmount());
		root = null;

		const state = getToolInspectorState();
		expect(state?.statusClass).toBe("err");
		expect(state?.status).toBe("执行失败");
		expect(state?.isError).toBe(true);
	});

	it("弹窗属于其他工具调用时不误改", () => {
		openRunningInspector("call-other");
		mountHook({
			blockId: "call-1",
			view: { streaming: true },
			statusClass: "run",
			statusLabel: "已完成",
			isError: false,
		});
		act(() => root!.unmount());
		root = null;

		const state = getToolInspectorState();
		expect(state?.toolCallId).toBe("call-other");
		expect(state?.statusClass).toBe("run");
	});

	it("弹窗已非 run 状态时卸载不改写", () => {
		openRunningInspector();
		mountHook({
			blockId: "call-1",
			view: { streaming: true },
			statusClass: "run",
			statusLabel: "已完成",
			isError: false,
		});
		act(() => {
			updateToolInspectorLive("call-1", { statusClass: "ok", status: "已完成" });
		});
		act(() => root!.unmount());
		root = null;

		const state = getToolInspectorState();
		expect(state?.statusClass).toBe("ok");
		expect(state?.status).toBe("已完成");
	});
});
