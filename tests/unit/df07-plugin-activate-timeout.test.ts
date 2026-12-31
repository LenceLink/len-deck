import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginManager } from "../../server/plugins.js";
import {
	DEFAULT_PLUGIN_ACTIVATE_TIMEOUT_MS,
	PluginActivateTimeoutError,
	resolvePluginActivateTimeoutMs,
	runPluginActivationWithTimeout,
} from "../../server/plugin-activate-timeout.js";

function writePlugin(dataDir: string, id: string, manifestExtra: Record<string, unknown>, code: string): void {
	const dir = join(dataDir, "plugins", id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "manifest.json"),
		JSON.stringify({ id, name: id, version: "1.0.0", ...manifestExtra }, null, 2),
	);
	writeFileSync(join(dir, "index.mjs"), code);
}

describe("DF-07 单插件激活超时与拓扑顺序保护", () => {
	const dirs: string[] = [];
	const managers: PluginManager[] = [];

	afterEach(() => {
		for (const m of managers) m.dispose();
		managers.length = 0;
		for (const d of dirs) rmSync(d, { recursive: true, force: true });
		dirs.length = 0;
	});

	it("resolvePluginActivateTimeoutMs 优先使用覆写值、其次环境变量、默认 15s", () => {
		const prev = process.env.PI_WEB_PLUGIN_ACTIVATE_TIMEOUT_MS;
		try {
			delete process.env.PI_WEB_PLUGIN_ACTIVATE_TIMEOUT_MS;
			expect(resolvePluginActivateTimeoutMs()).toBe(DEFAULT_PLUGIN_ACTIVATE_TIMEOUT_MS);
			expect(resolvePluginActivateTimeoutMs(250)).toBe(250);
			process.env.PI_WEB_PLUGIN_ACTIVATE_TIMEOUT_MS = "1200";
			expect(resolvePluginActivateTimeoutMs()).toBe(1200);
			expect(resolvePluginActivateTimeoutMs(300)).toBe(300);
		} finally {
			if (prev === undefined) delete process.env.PI_WEB_PLUGIN_ACTIVATE_TIMEOUT_MS;
			else process.env.PI_WEB_PLUGIN_ACTIVATE_TIMEOUT_MS = prev;
		}
	});

	it("runPluginActivationWithTimeout 超时后抛 PluginActivateTimeoutError 并在迟到完成时触发 onLateResolve", async () => {
		let resolveLate!: (fn: () => void) => void;
		const lateCleanup = vi.fn();
		const onLateResolve = vi.fn((fn: () => void) => fn());

		await expect(
			runPluginActivationWithTimeout({
				pluginId: "slow-unit",
				timeoutMs: 30,
				run: () =>
					new Promise<() => void>((r) => {
						resolveLate = r;
					}),
				onLateResolve,
			}),
		).rejects.toBeInstanceOf(PluginActivateTimeoutError);

		resolveLate(lateCleanup);
		await new Promise((r) => setTimeout(r, 10));
		expect(onLateResolve).toHaveBeenCalledTimes(1);
		expect(lateCleanup).toHaveBeenCalledTimes(1);
	});

	it("挂起插件超时不阻塞其他插件激活，且依赖该插件的下游插件会级联失败并清理副作用", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "len-df07-plugins-"));
		dirs.push(dataDir);

		// 1) 挂起插件：先注册一个消息监听副作用，然后永久挂起
		(globalThis as { __df07HangMsgCalls?: number }).__df07HangMsgCalls = 0;
		writePlugin(
			dataDir,
			"hang-plugin",
			{},
			`export default async function activate(host) {
				host.onMessage(() => { globalThis.__df07HangMsgCalls = (globalThis.__df07HangMsgCalls || 0) + 1; });
				await new Promise(() => {});
			}`,
		);
		// 2) 下游插件：requires.plugins 依赖 hang-plugin
		writePlugin(
			dataDir,
			"downstream-plugin",
			{ requires: { plugins: ["hang-plugin"] } },
			`export default function activate() {}`,
		);
		// 3) 独立健康插件：应不受 hang-plugin 超时影响而正常激活
		writePlugin(
			dataDir,
			"healthy-plugin",
			{},
			`export default function activate(host) {
				host.onMessage(() => {});
			}`,
		);

		const pm = new PluginManager(dataDir, dataDir);
		pm.activateTimeoutMs = 80;
		managers.push(pm);

		const start = Date.now();
		const list = await pm.ensureLoaded(() => "en");
		const elapsed = Date.now() - start;

		expect(elapsed).toBeLessThan(2000);
		const hang = list.find((p) => p.id === "hang-plugin");
		const downstream = list.find((p) => p.id === "downstream-plugin");
		const healthy = list.find((p) => p.id === "healthy-plugin");

		expect(hang?.error).toContain("timed out after 80ms");
		expect(hang?.active).toBe(false);
		expect(downstream?.error).toBeTruthy();
		expect(downstream?.active).toBe(false);
		expect(healthy?.active).toBe(true);
		expect(healthy?.error).toBeUndefined();
		// 超时插件的 messageHandlers 已被彻底清理，不再接收消息
		pm.handleMessage("hang-plugin", { ping: 1 });
		expect((globalThis as { __df07HangMsgCalls?: number }).__df07HangMsgCalls).toBe(0);
		delete (globalThis as { __df07HangMsgCalls?: number }).__df07HangMsgCalls;
	});
});
