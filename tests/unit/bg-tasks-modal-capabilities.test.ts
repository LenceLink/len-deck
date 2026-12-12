// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { BgTasksModal } from "../../web/src/components/BgTasksModal.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { resetAppGlobals, setAppGlobals } from "../../web/src/app-globals.js";
import { DEFAULT_PI_CAPABILITIES, DEFAULT_UNIVERSAL_CAPABILITIES } from "../../server/engine-capabilities.js";
import type { BgServer } from "../../server/protocol.js";

let root: Root | null = null;

const PORT_ROW: BgServer = { port: 5173, pid: 123, since: Date.now(), kind: "port", name: "vite" };
// agy 的后台任务以只读 job 行登记，面板不提供停止/自动清理
const AGY_READONLY_ROW: BgServer = {
	taskId: "session-1/task-1",
	kind: "job",
	name: "agy background task",
	since: Date.now(),
	status: "agy-readonly",
};

function mount(servers: BgServer[]) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(
			createElement(
				LanguageProvider,
				null,
				createElement(BgTasksModal as any, {
					servers,
					onClose: () => {},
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

describe("BgTasksModal 引擎能力位", () => {
	it("pi：有可停行时展示自动清理与全部关闭", () => {
		setAppGlobals({ engineCapabilities: { ...DEFAULT_PI_CAPABILITIES } });
		mount([PORT_ROW]);
		expect(document.querySelector(".bg-task-foot")).not.toBeNull();
		expect(document.querySelector(".bg-task-cleanup")).not.toBeNull();
		expect(document.querySelector("button.bg-task-btn.ghost.danger")).not.toBeNull();
	});

	it("pi：空列表仍展示自动清理，但不展示无效的全部关闭", () => {
		setAppGlobals({ engineCapabilities: { ...DEFAULT_PI_CAPABILITIES } });
		mount([]);
		expect(document.querySelector(".bg-task-cleanup")).not.toBeNull();
		expect(document.querySelector("button.bg-task-btn.ghost.danger")).toBeNull();
	});

	it("agy 等只读引擎：隐藏自动清理与全部关闭", () => {
		setAppGlobals({ engineCapabilities: { ...DEFAULT_UNIVERSAL_CAPABILITIES } });
		mount([AGY_READONLY_ROW]);
		expect(document.querySelector(".bg-task-foot")).toBeNull();
		expect(document.querySelector(".bg-task-cleanup")).toBeNull();
		expect(document.querySelector("button.bg-task-btn.ghost.danger")).toBeNull();
	});
});
