import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	clearAllPluginRegistrations,
	clearPluginRegistrations,
	createPluginHostApi,
	triggerPluginUiAction,
	withPluginScopeSync,
} from "../../web/src/plugin-host.js";

const ROOT = resolve(import.meta.dirname, "../..");

function makeHostApi(boundPluginId?: string) {
	return createPluginHostApi(
		{
			send: () => true,
			isReady: () => true,
			setView: () => {},
			getCwd: () => "/tmp",
			getWorkspaceRoots: () => [],
			listSessions: () => [],
			getConversationId: () => "conv-1",
			isConversationBlank: () => false,
		},
		boundPluginId,
	);
}

describe("wave1 · 主题 1C 前端插件作用域与卸载回收（P1-15 / P3-02）", () => {
	it("P1-15: createPluginHostApi 传入 boundPluginId 时不依赖全局 pluginScope，注册归属隔离", async () => {
		const apiA = makeHostApi("alpha");
		const apiB = makeHostApi("beta");
		const fnA = vi.fn();
		const fnB = vi.fn();
		apiA.onUiAction("run", fnA);
		apiB.onUiAction("run", fnB);

		expect(await triggerPluginUiAction("alpha", "run", "item-1")).toBe(true);
		expect(fnA).toHaveBeenCalledTimes(1);
		expect(fnB).toHaveBeenCalledTimes(0);

		expect(clearPluginRegistrations("alpha")).toBe(1);
		expect(await triggerPluginUiAction("alpha", "run", "item-1")).toBe(false);
		expect(await triggerPluginUiAction("beta", "run", "item-1")).toBe(true);
		expect(fnB).toHaveBeenCalledTimes(1);

		expect(clearAllPluginRegistrations()).toBeGreaterThanOrEqual(1);
		expect(await triggerPluginUiAction("beta", "run", "item-1")).toBe(false);
	});

	it("P1-15: withPluginScopeSync 把同步 mount 期注册的 onUiAction 绑定到目标插件并可回收", async () => {
		const sharedApi = makeHostApi();
		const fn = vi.fn();
		withPluginScopeSync("mounted-plugin", () => {
			sharedApi.onUiAction("open", fn);
		});
		expect(await triggerPluginUiAction("mounted-plugin", "open", "btn")).toBe(true);
		expect(fn).toHaveBeenCalledTimes(1);
		expect(clearPluginRegistrations("mounted-plugin")).toBe(1);
		expect(await triggerPluginUiAction("mounted-plugin", "open", "btn")).toBe(false);
	});

	it("P1-15 / P3-02: PluginPage.mount 纳入作用域且 plugin-loader 在卸载/epoch 变更/失败时清理注册", () => {
		const pageSrc = readFileSync(resolve(ROOT, "web/src/components/PluginPage.tsx"), "utf8");
		expect(pageSrc).toMatch(/withPluginScopeSync\(plugin\.id,\s*\(\)\s*=>/);
		const loaderSrc = readFileSync(resolve(ROOT, "web/src/plugin-loader.ts"), "utf8");
		expect(loaderSrc).toMatch(/clearAllPluginRegistrations\(\)/);
		expect(loaderSrc).toMatch(/clearPluginRegistrations\(pluginId\)/);
		expect(loaderSrc).toMatch(/cleanupPluginRuntime\(id\)/);
		expect(loaderSrc).toMatch(/cleanupPluginRuntime\(p\.id\)/);
	});
});
