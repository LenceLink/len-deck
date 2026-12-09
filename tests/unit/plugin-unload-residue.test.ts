import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginManager } from "../../server/plugins.js";

/**
 * 插件卸载不许留痕（结构性不变量，issue #1159 之后「注册即 effect」在插件宿主的落点）。
 *
 * 为什么要有这条：宿主有 8 张「按插件 id 记账」的表，回收清单是手写的两处
 * （`deactivateEntry` 一份、`dispose()` 一份），新加一张表忘了写就变成「插件已卸载，工具/命令
 * 还在列表里」。这里用**公开读面**断言：卸载后任何列表里都不许再出现这个插件。
 */
let dir: string;
let mgr: PluginManager;

const PLUGIN = "residue-demo";

function writePlugin(): void {
	const pdir = join(dir, "plugins", PLUGIN);
	mkdirSync(pdir, { recursive: true });
	writeFileSync(
		join(pdir, "manifest.json"),
		JSON.stringify({
			name: PLUGIN,
			version: "1.0.0",
			alwaysOn: true,
			permissions: ["tools", "ui"],
		}),
	);
	writeFileSync(
		join(pdir, "index.mjs"),
		`export default {
			activate(host) {
				host.registerAgentTool({
					name: "residue_tool",
					description: "demo",
					parameters: {},
					execute: async () => ({ ok: true }),
				});
				host.registerCommand({ name: "residue-cmd", description: "demo", run: async () => ({ ok: true }) });
				host.registerMarker({ id: "residue-marker", tag: "residue", apply: () => null });
				host.ui.register({ id: "residue-ui-item", slot: "leftpanel.projects.actions", label: "demo" });
				host.registerBackgroundTask({ id: "residue-bg", label: "demo" });
				host.schedule(60_000, () => {});
				host.effect("residue-effect", () => {});
				host.onSettingsChanged(() => {});
			},
		};`,
	);
}

/** 卸载后所有公开读面里都不许再出现这个插件。 */
function residue(): string[] {
	const hits: string[] = [];
	const tag = (where: string) => hits.push(where);
	if (mgr.alwaysOnSnapshot().some((p) => p.id === PLUGIN && p.active)) tag("active");
	if (mgr.listCommands().some((c) => String(c.name).startsWith("residue"))) tag("commands");
	if (mgr.getAgentToolsGrouped().some((g) => g.pluginId === PLUGIN)) tag("agent-tools");
	if (mgr.bgTasks().some((t) => t.plugin === PLUGIN || String(t.taskId).includes("residue"))) tag("bg-tasks");
	return hits;
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "plugin-residue-"));
	mgr = new PluginManager(dir, dir);
	writePlugin();
	await mgr.ensureAlwaysOnLoaded();
});

afterEach(async () => {
	await mgr.dispose();
	rmSync(dir, { recursive: true, force: true });
});

describe("插件卸载不留痕", () => {
	it("激活后登记物确实在（否则后面的断言没意义）", () => {
		expect(mgr.getAgentToolsGrouped().some((g) => g.pluginId === PLUGIN)).toBe(true);
		expect(mgr.listCommands().some((c) => String(c.name).startsWith("residue"))).toBe(true);
	});

	it("目录消失后 reload：所有列表都不再出现这个插件", async () => {
		rmSync(join(dir, "plugins", PLUGIN), { recursive: true, force: true });
		await mgr.reload();
		expect(residue()).toEqual([]);
	});

	it("dispose 之后同样没有残留", async () => {
		await mgr.dispose();
		expect(residue()).toEqual([]);
	});
});
