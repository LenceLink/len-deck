// @vitest-environment jsdom
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetAppGlobals, setAppGlobals, setAppSend } from "../../web/src/app-globals.js";
import { ENGINE_CATALOG } from "../../server/engine-catalog";
import { EnginePicker, SUPPORTED_ENGINES } from "../../web/src/components/EnginePicker.js";
import { isEngineLifecycleCommand } from "../../web/src/hooks/useAppNotificationEffects.js";
import { LanguageProvider } from "../../web/src/i18n.js";

describe("引擎列表元数据与安装检测 (SUPPORTED_ENGINES & EnginePicker)", () => {
	let container: HTMLDivElement;
	let sentMessages: any[] = [];
	let runCommandEvents: CustomEvent[] = [];
	const onRunCommand = (e: Event) => {
		runCommandEvents.push(e as CustomEvent);
	};

	beforeEach(() => {
		sentMessages = [];
		runCommandEvents = [];
		setAppSend((msg) => {
			sentMessages.push(msg);
			return true;
		});
		localStorage.setItem("pi-web-ui:lang", "zh");

		container = document.createElement("div");
		document.body.appendChild(container);

		window.addEventListener("pi-web-ui:plugin-run-command", onRunCommand);
	});

	afterEach(() => {
		window.removeEventListener("pi-web-ui:plugin-run-command", onRunCommand);
		resetAppGlobals();
		setAppSend(null);
		document.body.innerHTML = "";
	});

	it("SUPPORTED_ENGINES 完整定义了各引擎的全局包名与一键安装命令", () => {
		const pi = SUPPORTED_ENGINES.find((e) => e.id === "pi");
		const dsh = SUPPORTED_ENGINES.find((e) => e.id === "dsh");
		const claude = SUPPORTED_ENGINES.find((e) => e.id === "claude");

		expect(pi).toBeDefined();
		expect(pi?.packageName).toBe("@earendil-works/pi-coding-agent");

		// DSH 的可卸载包与安装命令同时覆盖 TUI，避免只装库却启动不了 dsh-tui。
		expect(dsh).toBeDefined();
		expect(dsh?.packageName).toBe("@deepseek-ai/dsh");
		expect(dsh?.installCommand).toBe("npm i -g @deepseek-ai/dsh @deepseek-harness-tui/dsh-tui");

		expect(claude).toBeDefined();
		expect(claude?.packageName).toBe("@anthropic-ai/claude-code");
		expect(claude?.installCommand).toBe("npm i -g @anthropic-ai/claude-code @agentclientprotocol/claude-agent-acp");
		const codex = SUPPORTED_ENGINES.find((e) => e.id === "codex");
		expect(codex?.packageName).toBe("@openai/codex");
		expect(codex?.installCommand).toBe("npm i -g @openai/codex @agentclientprotocol/codex-acp");
	});

	it("包名与安装命令单一来源于引擎目录，界面不再手抄一份", () => {
		for (const item of SUPPORTED_ENGINES) {
			const engine = ENGINE_CATALOG[item.id as keyof typeof ENGINE_CATALOG];
			// 界面元数据省略空值（undefined），语义上等价于引擎目录里的 null
			expect(item.packageName ?? null).toBe(engine.packageName);
			expect(item.installCommand ?? null).toBe(engine.installCommand);
		}
	});

	it("终端引擎安装/更新命令识别覆盖 curl 安装（cursor-acp）与 npm/update 命令", () => {
		expect(isEngineLifecycleCommand("curl https://cursor.com/install -fsSL | bash")).toBe(true);
		expect(isEngineLifecycleCommand("npm i -g @tencent-ai/codebuddy-code")).toBe(true);
		expect(isEngineLifecycleCommand("npm uninstall -g @qoder-ai/qodercli")).toBe(true);
		expect(isEngineLifecycleCommand("agent update")).toBe(true);
		expect(isEngineLifecycleCommand("agy update")).toBe(true);
		expect(isEngineLifecycleCommand("ls -la")).toBe(false);
		expect(isEngineLifecycleCommand("")).toBe(false);
	});

	it("未安装的引擎显示「未安装」标签与「安装」按钮，点击条目不会自动安装，只有点「安装」按钮才触发安装终端", () => {
		setAppGlobals({
			engine: "pi",
			hiddenEngines: [],
			engines: [
				{ id: "pi", installed: true, packageName: "@earendil-works/pi-coding-agent" },
				{ id: "dsh", installed: false, packageName: "@deepseek-ai/dsh" },
				{ id: "claude", installed: false, packageName: "@anthropic-ai/claude-code" },
			],
		});

		const root = createRoot(container);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(EnginePicker, null)));
		});

		const triggerBtn = document.body.querySelector(".engine-picker-btn") as HTMLElement;
		expect(triggerBtn).toBeTruthy();
		act(() => {
			triggerBtn.click();
		});

		expect(sentMessages).toContainEqual({ type: "check_engines" });

		const items = document.body.querySelectorAll(".engine-picker-item");
		expect(items.length).toBe(SUPPORTED_ENGINES.length);

		const dshItem = Array.from(items).find((el) => el.classList.contains("engine-dsh")) as HTMLElement;
		expect(dshItem).toBeTruthy();
		expect(dshItem.classList.contains("uninstalled")).toBe(true);

		const uninstalledTag = dshItem.querySelector(".engine-picker-item-tag.uninstalled");
		expect(uninstalledTag).toBeTruthy();
		expect(uninstalledTag?.textContent).toBe("未安装");

		const installBtn = dshItem.querySelector(".engine-picker-install-btn") as HTMLButtonElement;
		expect(installBtn).toBeTruthy();
		expect(installBtn.textContent).toContain("安装");

		sentMessages = [];
		act(() => {
			installBtn.click();
		});
		expect(sentMessages.filter((m) => m.type === "switch_engine")).toHaveLength(0);
		expect(runCommandEvents).toHaveLength(1);
		expect(runCommandEvents[0].detail.command).toBe("npm i -g @deepseek-ai/dsh @deepseek-harness-tui/dsh-tui");
		expect(runCommandEvents[0].detail.title).toBe("安装 DSH 引擎");

		act(() => {
			triggerBtn.click();
		});
		const newDshItem = document.body.querySelector(".engine-picker-item.engine-dsh") as HTMLElement;
		expect(newDshItem).toBeTruthy();
		act(() => {
			newDshItem.click();
		});
		expect(sentMessages.filter((m) => m.type === "switch_engine")).toHaveLength(0);
		// 点击未安装条目只关闭面板，不再自动触发安装命令
		expect(runCommandEvents).toHaveLength(1);
	});

	it("已安装的引擎显示特色定位标签、不显示安装按钮，点击正常触发 switch_engine 切换", () => {
		setAppGlobals({
			engine: "pi",
			engines: [
				{ id: "pi", installed: true, packageName: "@earendil-works/pi-coding-agent" },
				{ id: "dsh", installed: true, packageName: "@deepseek-ai/dsh", version: "0.2.0" },
			],
		});

		const root = createRoot(container);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(EnginePicker, null)));
		});

		const triggerBtn = document.body.querySelector(".engine-picker-btn") as HTMLElement;
		act(() => {
			triggerBtn.click();
		});

		const dshItem = document.body.querySelector(".engine-picker-item.engine-dsh") as HTMLElement;
		expect(dshItem).toBeTruthy();
		expect(dshItem.classList.contains("uninstalled")).toBe(false);

		expect(dshItem.querySelector(".engine-picker-item-tag.uninstalled")).toBeNull();
		expect(dshItem.querySelector(".engine-picker-install-btn")).toBeNull();

		sentMessages = [];
		act(() => {
			dshItem.click();
		});
		expect(sentMessages).toContainEqual({ type: "switch_engine", engine: "dsh" });
		expect(runCommandEvents).toHaveLength(0);
	});

	it("已安装的 Codex 可从选择器切换", () => {
		setAppGlobals({ engine: "pi", engines: [{ id: "codex", installed: true, packageName: "@openai/codex" }] });
		const root = createRoot(container);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(EnginePicker, null)));
		});
		act(() => {
			(document.body.querySelector(".engine-picker-btn") as HTMLElement).click();
		});
		const item = document.body.querySelector(".engine-picker-item.engine-codex") as HTMLElement;
		expect(item.textContent).toContain("CODEX");
		expect(item.querySelector(".engine-picker-install-btn")).toBeNull();
		act(() => {
			item.click();
		});
		expect(sentMessages).toContainEqual({ type: "switch_engine", engine: "codex" });
		act(() => root.unmount());
	});

	it("已安装但存在新版本的引擎显示「可更新」标签，紧凑面板不再渲染更新按钮", () => {
		setAppGlobals({
			engine: "pi",
			engines: [
				{ id: "pi", installed: true, packageName: "@earendil-works/pi-coding-agent" },
				{
					id: "dsh",
					installed: true,
					packageName: "@deepseek-ai/dsh",
					version: "0.1.0",
					latestVersion: "0.2.0",
					hasUpdate: true,
				},
			],
		});

		const root = createRoot(container);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(EnginePicker, null)));
		});

		const triggerBtn = document.body.querySelector(".engine-picker-btn") as HTMLElement;
		act(() => {
			triggerBtn.click();
		});

		const dshItem = document.body.querySelector(".engine-picker-item.engine-dsh") as HTMLElement;
		expect(dshItem).toBeTruthy();
		const updateTag = dshItem.querySelector(".engine-picker-item-tag.update-available");
		expect(updateTag).toBeTruthy();
		expect(updateTag?.textContent).toBe("可更新");
		// 紧凑面板（a20f21b7）只保留状态标签，去掉更新/卸载按钮
		expect(dshItem.querySelector(".engine-picker-update-btn")).toBeNull();
		expect(dshItem.querySelector(".engine-picker-uninstall-btn")).toBeNull();

		sentMessages = [];
		act(() => {
			dshItem.click();
		});
		expect(sentMessages).toContainEqual({ type: "switch_engine", engine: "dsh" });
		expect(runCommandEvents).toHaveLength(0);
	});

	it("正在执行后台更新的引擎显示「更新中…」标签，紧凑面板无更新按钮", () => {
		setAppGlobals({
			engine: "pi",
			engines: [
				{ id: "pi", installed: true, packageName: "@earendil-works/pi-coding-agent" },
				{
					id: "dsh",
					installed: true,
					packageName: "@deepseek-ai/dsh",
					version: "0.1.0",
					latestVersion: "0.2.0",
					hasUpdate: true,
					updating: true,
				},
			],
		});

		const root = createRoot(container);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(EnginePicker, null)));
		});

		const triggerBtn = document.body.querySelector(".engine-picker-btn") as HTMLElement;
		act(() => {
			triggerBtn.click();
		});

		const dshItem = document.body.querySelector(".engine-picker-item.engine-dsh") as HTMLElement;
		expect(dshItem).toBeTruthy();
		const updateTag = dshItem.querySelector(".engine-picker-item-tag.update-available");
		expect(updateTag).toBeTruthy();
		expect(updateTag?.textContent).toBe("更新中…");
		expect(dshItem.querySelector(".engine-picker-update-btn")).toBeNull();
	});

	it("面板默认通过 Portal 挂载到 document.body，不留在触发容器内", () => {
		setAppGlobals({
			engine: "pi",
			engines: [
				{ id: "pi", installed: true, packageName: "@earendil-works/pi-coding-agent" },
				{ id: "dsh", installed: true, packageName: "@deepseek-ai/dsh" },
			],
		});

		const root = createRoot(container);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(EnginePicker, { bar: "bottom" })));
		});

		const triggerBtn = document.body.querySelector(".engine-picker-btn") as HTMLElement;
		expect(triggerBtn).toBeTruthy();
		act(() => {
			triggerBtn.click();
		});

		const panelInBody = document.body.querySelector(".engine-picker-panel") as HTMLElement;
		expect(panelInBody).toBeTruthy();
		expect(container.contains(panelInBody)).toBe(false);
	});

	it("紧凑面板不再渲染卸载按钮，第三方引擎点击条目正常切换", () => {
		setAppGlobals({
			engine: "pi",
			engines: [
				{ id: "pi", installed: true, packageName: "@earendil-works/pi-coding-agent" },
				{ id: "dsh", installed: true, packageName: "@deepseek-ai/dsh", version: "0.1.0" },
			],
		});

		const root = createRoot(container);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(EnginePicker, null)));
		});

		const triggerBtn = document.body.querySelector(".engine-picker-btn") as HTMLElement;
		act(() => {
			triggerBtn.click();
		});

		const dshItem = document.body.querySelector(".engine-picker-item.engine-dsh") as HTMLElement;
		expect(dshItem).toBeTruthy();
		expect(dshItem.querySelector(".engine-picker-uninstall-btn")).toBeNull();

		sentMessages = [];
		act(() => {
			dshItem.click();
		});
		expect(sentMessages).toContainEqual({ type: "switch_engine", engine: "dsh" });
	});

	it("内置核心引擎 pi 不显示卸载按钮", () => {
		setAppGlobals({
			engine: "dsh",
			engines: [
				{ id: "pi", installed: true, packageName: "@earendil-works/pi-coding-agent" },
				{ id: "dsh", installed: true, packageName: "@deepseek-ai/dsh", version: "0.1.0" },
			],
		});

		const root = createRoot(container);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(EnginePicker, null)));
		});

		const triggerBtn = document.body.querySelector(".engine-picker-btn") as HTMLElement;
		act(() => {
			triggerBtn.click();
		});

		const piItem = document.body.querySelector(".engine-picker-item.engine-pi") as HTMLElement;
		expect(piItem).toBeTruthy();
		expect(piItem.querySelector(".engine-picker-uninstall-btn")).toBeNull();
	});

	it("当前激活选中的引擎显示 active 状态，紧凑面板无卸载按钮", () => {
		setAppGlobals({
			engine: "dsh",
			engines: [
				{ id: "pi", installed: true, packageName: "@earendil-works/pi-coding-agent" },
				{ id: "dsh", installed: true, packageName: "@deepseek-ai/dsh", version: "0.1.0" },
			],
		});

		const root = createRoot(container);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(EnginePicker, null)));
		});

		const triggerBtn = document.body.querySelector(".engine-picker-btn") as HTMLElement;
		act(() => {
			triggerBtn.click();
		});

		const dshItem = document.body.querySelector(".engine-picker-item.engine-dsh") as HTMLElement;
		expect(dshItem).toBeTruthy();
		expect(dshItem.classList.contains("active")).toBe(true);
		expect(dshItem.querySelector(".engine-picker-uninstall-btn")).toBeNull();
	});

	it("正在执行后台卸载的引擎显示「卸载中…」标签，紧凑面板无卸载按钮", () => {
		setAppGlobals({
			engine: "pi",
			engines: [
				{ id: "pi", installed: true, packageName: "@earendil-works/pi-coding-agent" },
				{
					id: "dsh",
					installed: true,
					packageName: "@deepseek-ai/dsh",
					version: "0.1.0",
					uninstalling: true,
				},
			],
		});

		const root = createRoot(container);
		act(() => {
			root.render(createElement(LanguageProvider, null, createElement(EnginePicker, null)));
		});

		const triggerBtn = document.body.querySelector(".engine-picker-btn") as HTMLElement;
		act(() => {
			triggerBtn.click();
		});

		const dshItem = document.body.querySelector(".engine-picker-item.engine-dsh") as HTMLElement;
		expect(dshItem).toBeTruthy();

		const uninstallTag = dshItem.querySelector(".engine-picker-item-tag.uninstalling");
		expect(uninstallTag).toBeTruthy();
		expect(uninstallTag?.textContent).toBe("卸载中…");
		expect(dshItem.querySelector(".engine-picker-uninstall-btn")).toBeNull();
	});
});
