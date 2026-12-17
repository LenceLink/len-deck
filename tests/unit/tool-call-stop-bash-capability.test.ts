// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ToolCallBlock } from "../../web/src/components/ToolCallBlock.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { resetAppGlobals, setAppGlobals } from "../../web/src/app-globals.js";
import {
	DEFAULT_DSH_CAPABILITIES,
	DEFAULT_DURABLE_CAPABILITIES,
	DEFAULT_PI_CAPABILITIES,
	DEFAULT_UNIVERSAL_CAPABILITIES,
} from "../../server/engine-capabilities.js";
import type { UiToolCallBlock } from "../../web/src/types.js";

let root: Root | null = null;

const BASH_BLOCK: UiToolCallBlock = {
	type: "toolCall",
	id: "tool-1",
	name: "bash",
	argumentsText: JSON.stringify({ command: "sleep 10" }),
};

function mount(onKillBash?: () => void) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(
			createElement(
				LanguageProvider,
				null,
				createElement(ToolCallBlock as any, {
					block: BASH_BLOCK,
					view: { streaming: true, status: { toolCallId: "tool-1", toolName: "bash", isError: false, running: true } },
					onKillBash,
					wrap: false,
				}),
			),
		);
	});
	return container;
}

afterEach(() => {
	resetAppGlobals();
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

describe("ToolCallBlock 停止按钮引擎能力门控", () => {
	it("pi：运行中的 bash 命令展示停止按钮", () => {
		setAppGlobals({ engineCapabilities: { ...DEFAULT_PI_CAPABILITIES } });
		const container = mount(() => {});
		expect(container.querySelector(".toolcall-kill")).not.toBeNull();
	});

	it("不支持原生单停的引擎：即使传入 onKillBash 也隐藏停止按钮", () => {
		for (const caps of [DEFAULT_DSH_CAPABILITIES, DEFAULT_UNIVERSAL_CAPABILITIES, DEFAULT_DURABLE_CAPABILITIES]) {
			setAppGlobals({ engineCapabilities: { ...caps } });
			const container = mount(() => {});
			expect(container.querySelector(".toolcall-kill")).toBeNull();
			act(() => root!.unmount());
			root = null;
			container.remove();
		}
	});
});
