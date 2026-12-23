import { afterEach, describe, expect, it } from "vitest";
import { countEffectiveCodeLines } from "../helpers/effective-lines.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	MAX_BUS_PAYLOAD_CHARS,
	PLUGIN_API_VERSION,
	PLUGIN_LOG_CAP,
	PLUGIN_LOG_TEXT_MAX,
	PluginEffectStack,
	UI_SLOTS,
	formatPluginLogText,
	isPluginLogsRequest,
	normalizePluginLogLevel,
	parseRequires,
	parseUiArrange,
	parseUiContributions,
	parseUiItem,
	readHostVersion,
	satisfiesEnginesConstraint,
	sortByRequires,
} from "../../server/plugins.js";
import { UI_SLOTS as SOURCE_UI_SLOTS } from "../../server/plugin-ui-slots.js";
import { copySnapshotForPlugins, type PluginConversationSnapshot } from "../../server/plugin-runtime-types.js";
import {
	cleanOverlaySettings,
	parseSettingsSchema,
	readSettingsOverlayFile,
	readStoredSettings,
	resolveSettingsValues,
	saveSettingsValues,
} from "../../server/plugin-settings.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("plugin split guard", () => {
	it("server/plugins.ts 有效代码行数保持在 4000 行以内（排除空行与注释）", () => {
		const lines = countEffectiveCodeLines(readFileSync(join(root, "server", "plugins.ts"), "utf8"));
		expect(lines).toBeLessThanOrEqual(4000);
	});

	it("三个新建子模块不得反向导入 ./plugins.js", () => {
		for (const file of ["server/plugin-runtime-types.ts", "server/plugin-ui-parse.ts", "server/plugin-settings.ts"]) {
			const raw = readFileSync(join(root, file), "utf8");
			const cleaned = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
			expect(cleaned, `${file} 禁止反向导入 ./plugins.js`).not.toMatch(
				/(?:from\s+|import\s*\(\s*)["']\.\/plugins\.js["']/,
			);
		}
	});

	it("plugins.ts 完整 re-export 拆出的公开常量与 UI 解析函数", () => {
		expect(UI_SLOTS).toBe(SOURCE_UI_SLOTS);
		expect(PLUGIN_LOG_CAP).toBe(200);
		expect(PLUGIN_LOG_TEXT_MAX).toBe(500);
		expect(MAX_BUS_PAYLOAD_CHARS).toBe(4096);
		expect(PLUGIN_API_VERSION).toBe(2);

		const parsed = parseUiContributions({ topbar: [{ id: "demo", label: "Demo" }] });
		expect(parsed?.items).toHaveLength(1);
		expect(parsed?.items[0]).toMatchObject({ id: "demo", slot: "topbar.primary", label: "Demo" });
		expect(parseUiItem({ id: "x", label: "X" }, "bottombar")?.slot).toBe("bottombar");
		expect(parseUiArrange([{ id: "host:files", hide: true }])).toEqual([{ id: "host:files", hide: true }]);
	});

	it("日志与依赖排序工具行为保持稳定", () => {
		expect(normalizePluginLogLevel("debug")).toBe("debug");
		expect(normalizePluginLogLevel("boot ok")).toBe("info");
		expect(formatPluginLogText(["a", 1])).toBe("a 1");
		expect(formatPluginLogText(["x".repeat(PLUGIN_LOG_TEXT_MAX + 5)])).toHaveLength(PLUGIN_LOG_TEXT_MAX);
		expect(isPluginLogsRequest({ __host: "logs", op: "get" })).toBe(true);
		expect(isPluginLogsRequest({ __host: "logs" })).toBe(true);
		expect(isPluginLogsRequest({ __host: "other" })).toBe(false);

		expect(satisfiesEnginesConstraint(">=2.0.0", "2.1.0")).toBe(true);
		expect(satisfiesEnginesConstraint("^1.2.0", "1.3.0")).toBe(true);
		expect(satisfiesEnginesConstraint("^1.2.0", "2.0.0")).toBe(false);
		expect(satisfiesEnginesConstraint("invalid", "1.0.0")).toBeNull();
		expect(readHostVersion() === null || typeof readHostVersion() === "string").toBe(true);

		expect(parseRequires({ hostApi: 2, families: ["net", " "], plugins: ["ok", "bad id"] })).toEqual({
			hostApi: 2,
			families: ["net"],
			plugins: ["ok"],
		});
		const { order, cyclic } = sortByRequires(["a", "b", "c"], (id) => (id === "b" ? ["a"] : id === "c" ? ["b"] : []));
		expect(order).toEqual(["a", "b", "c"]);
		expect(cyclic).toEqual([]);
		const loop = sortByRequires(["x", "y"], (id) => (id === "x" ? ["y"] : ["x"]));
		expect(loop.cyclic.sort()).toEqual(["x", "y"]);
	});

	it("PluginEffectStack 与快照复制行为保持稳定", () => {
		const stack = new PluginEffectStack("demo");
		const events: string[] = [];
		stack.add("first", () => events.push("first"));
		stack.add("second", () => events.push("second"));
		expect(stack.size).toBe(2);
		expect(stack.labels()).toEqual(["first", "second"]);
		const failed = stack.release();
		expect(failed).toEqual([]);
		expect(events).toEqual(["second", "first"]);
		expect(stack.isReleased).toBe(true);
		const after = stack.add("late", () => events.push("late"));
		after();
		expect(events).toEqual(["second", "first", "late"]);

		const snap: PluginConversationSnapshot = {
			clientId: "c",
			conversationId: "conv",
			isSubagent: false,
			title: "t",
			at: 1,
			isStreaming: false,
			messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }] }],
			streamingMessage: null,
			stats: { totalMessages: 1, tokens: { input: 1, output: 2, total: 3 }, cost: 0 },
		};
		const copy = copySnapshotForPlugins(snap);
		expect(copy.messages[0]).not.toBe(snap.messages[0]);
		expect(copy.messages).toEqual(snap.messages);
	});

	it("设置 schema 解析、overlay 合并与落盘行为保持稳定", async () => {
		const schema = parseSettingsSchema([
			{ key: "count", type: "number", label: "数量", default: 3, min: 1, max: 10 },
			{ key: "theme", type: "select", label: "主题", default: "dark", options: ["dark", "light"] },
			{ key: "secret", type: "secret", label: "密钥", default: "" },
			{ key: "count", type: "number", label: "重复项" },
		]);
		expect(schema.map((f) => f.key)).toEqual(["count", "theme", "secret"]);

		const cleaned = cleanOverlaySettings(schema, { count: 5, theme: "light", unknown: 1, secret: "leak" }, "en");
		expect(cleaned.values).toEqual({ count: 5, theme: "light" });
		expect(cleaned.warnings.some((w) => w.includes("unknown key"))).toBe(true);
		expect(cleaned.warnings.some((w) => w.includes("secret"))).toBe(true);

		const resolved = resolveSettingsValues(
			schema,
			{ count: 7 },
			{ count: 5, theme: "light" },
			{ get: (k) => (k === "setting:secret" ? "s3cr3t" : undefined) },
		);
		expect(resolved.values).toEqual({ count: 7, theme: "light", secret: "s3cr3t" });
		expect(resolved.sources).toEqual({ count: "stored", theme: "override", secret: "stored" });

		const dataDir = makeTempDir("plugin-split-data-");
		const stateDir = join(dataDir, "state");
		mkdirSync(stateDir, { recursive: true });
		const saved = saveSettingsValues(stateDir, schema, { count: 4, theme: "light" }, () => "en");
		expect(saved.error).toBeUndefined();
		expect(saved.clean).toEqual({ count: 4, theme: "light", secret: "" });
		await saved.commit;
		expect(readStoredSettings(stateDir)).toEqual({ count: 4, theme: "light" });

		const overrideDir = join(dataDir, "plugin-overrides");
		mkdirSync(overrideDir, { recursive: true });
		writeFileSync(join(overrideDir, "demo.json"), JSON.stringify({ settings: { theme: "light" } }));
		const overlay = readSettingsOverlayFile(dataDir, "demo");
		expect(overlay).toEqual({ raw: { theme: "light" }, warnings: [] });
		expect(readSettingsOverlayFile(dataDir, "../bad")).toEqual({ raw: {}, warnings: [] });
	});
});
