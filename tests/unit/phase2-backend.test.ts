/**
 * 阶段 2 后端单源收敛与基础设施小修的守卫（Batch 2A + 2C）。
 *
 * 覆盖：
 * - P3-07 引擎白名单单源：`ENGINE_IDS` / `isEngineId` 必须覆盖协议层 `EngineId` 的全部取值，
 *   且四个消费点（index / ws-engine-routes / client-state / engine-probe）只从单源取；
 * - I-05 本机文件管理高危根保护：根目录 / homedir / 数据目录拒删，普通目录照常；
 * - X-03 后台执行者 on-failure：`state === "failed"` 不能被 `health().ok` 掩盖；
 * - I-06 插件事件总线超长载荷拒收（不 slice 成半截 JSON）。
 */
import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_CATALOG, ENGINE_IDS, isEngineId, type NativeCliEngineId } from "../../server/engine-catalog.js";
import { normalizeStoredEngineId } from "../../server/client-state.js";
import { MAX_BUS_PAYLOAD_CHARS, PluginManager } from "../../server/plugins.js";
import { FilesService, protectedRootKind, MACHINE_ROOT } from "../../server/files-service.js";
import { BackgroundExecutorRegistry } from "../../server/background-executors.js";
import type { EngineId, ServerMessage } from "../../server/protocol.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");

function source(relPath: string): string {
	return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

/** 上一版四处硬编码的完整列表（作为「不能漏条目」的对照基准）。 */
const LEGACY_ENGINE_IDS = [
	"pi",
	"dsh",
	"claude",
	"codex",
	"agy",
	"agy-acp",
	"agy-quick",
	"agy-q",
	"durable",
	"codebuddy-acp",
	"qoder-acp",
	"cursor-acp",
] as const;

describe("P3-07 引擎白名单单源（server/engine-catalog.ts）", () => {
	it("ENGINE_IDS 覆盖全部引擎（与历史四处硬编码逐条对齐，不多不少）", () => {
		expect([...ENGINE_IDS].sort()).toEqual([...LEGACY_ENGINE_IDS].sort());
		expect(ENGINE_IDS).toEqual(Object.keys(ENGINE_CATALOG));
		// 只读：任何模块拿到它都不能就地改写全局白名单。
		expect(Object.isFrozen(ENGINE_IDS)).toBe(true);
	});

	it("isEngineId 接受全部合法 id，拒绝任何非字符串/未知值", () => {
		for (const id of ENGINE_IDS) expect(isEngineId(id)).toBe(true);
		for (const bad of ["nope", "PI", " pi", "", "agy-acp ", "__proto__", "constructor", "toString"]) {
			expect(isEngineId(bad)).toBe(false);
		}
		for (const bad of [undefined, null, 0, 1, true, false, {}, [], () => {}, Symbol("pi")]) {
			expect(isEngineId(bad)).toBe(false);
		}
	});

	it("类型层面 EngineId 与 ENGINE_IDS 的 key 并集等价（双向可赋值）", () => {
		const toCatalog = (id: EngineId): NativeCliEngineId => id;
		const toProtocol = (id: NativeCliEngineId): EngineId => id;
		for (const id of ENGINE_IDS) {
			expect(toCatalog(id)).toBe(id);
			expect(toProtocol(id)).toBe(id);
		}
	});

	it("normalizeStoredEngineId（client-state）改为单源后行为不变", () => {
		for (const id of LEGACY_ENGINE_IDS) expect(normalizeStoredEngineId(id)).toBe(id);
		for (const bad of ["nope", "", null, undefined, 1, {}, ["pi"]]) {
			expect(normalizeStoredEngineId(bad)).toBeUndefined();
		}
	});

	it("四个消费点都只从单源取引擎白名单（禁止再写死列表）", () => {
		expect(source("server/engine-runtime.ts")).toContain("allEngines: ENGINE_IDS");
		expect(source("server/engine-runtime.ts")).toMatch(/function parseEngineId[\s\S]{0,200}isEngineId\(raw\)/);
		expect(source("server/routes/ws-engine-routes.ts")).toContain("isEngineId(msg.engine)");
		expect(source("server/routes/ws-engine-routes.ts")).toContain("ENGINE_IDS.join");
		expect(source("server/client-state.ts")).toMatch(/normalizeStoredEngineId[\s\S]{0,200}isEngineId\(raw\)/);
		expect(source("server/engine-probe.ts")).toContain(
			"ENGINE_IDS.map((id) => probeEngine(id, force, refreshRegistry))",
		);
		// 旧写法（逐条 === 链）必须彻底消失，否则新增引擎时又会被漏掉。
		for (const rel of [
			"server/engine-runtime.ts",
			"server/routes/ws-engine-routes.ts",
			"server/client-state.ts",
			"server/engine-probe.ts",
		]) {
			expect(source(rel)).not.toMatch(/raw === "agy-quick"/);
			expect(source(rel)).not.toMatch(/msg\.engine === "agy-acp"/);
		}
	});
});

describe("I-05 本机文件管理高危根保护（server/files-service.ts）", () => {
	const dirs: string[] = [];
	function tempDir(tag: string): string {
		const dir = mkdtempSync(join(tmpdir(), `piweb-phase2-${tag}-`));
		dirs.push(dir);
		return dir;
	}
	function cleanup(): void {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	}

	it("protectedRootKind：根目录 / homedir / 数据目录命中，内部路径不命中", () => {
		const home = tempDir("home");
		const data = tempDir("data");
		expect(protectedRootKind("/", { home, dataDir: data })).toBe("root");
		expect(protectedRootKind("//", { home, dataDir: data })).toBe("root");
		expect(protectedRootKind(home, { home, dataDir: data })).toBe("home");
		expect(protectedRootKind(home + "/", { home, dataDir: data })).toBe("home");
		expect(protectedRootKind(data, { home, dataDir: data })).toBe("data");
		expect(protectedRootKind(join(home, "projects"), { home, dataDir: data })).toBeNull();
		expect(protectedRootKind(join(data, "jobs"), { home, dataDir: data })).toBeNull();
		expect(protectedRootKind("", { home, dataDir: data })).toBeNull();
	});

	it.skipIf(process.platform === "win32")("posix：/etc 这类系统一级目录不算高危根（只拦根本身）", () => {
		const home = tempDir("home");
		expect(protectedRootKind("/etc", { home })).toBeNull();
	});

	it.skipIf(process.platform === "win32")("win32 之外不存在盘符根", () => {
		expect(protectedRootKind("C:\\", { home: tempDir("home") })).toBeNull();
	});

	it.skipIf(process.platform !== "win32")("win32：盘符根（C:\\ / D:\\）判为系统根", () => {
		const home = tempDir("home");
		expect(protectedRootKind("C:\\", { home })).toBe("root");
		expect(protectedRootKind("C:/", { home })).toBe("root");
		expect(protectedRootKind("D:\\", { home })).toBe("root");
		expect(protectedRootKind("C:\\Users\\public", { home })).toBeNull();
	});

	function makeService(cwd: string, protectedRoots: { home: string; dataDir: string }) {
		const seen: ServerMessage[] = [];
		const svc = new FilesService({
			emit: (m) => void seen.push(m),
			isDisposed: () => false,
			getCwd: () => cwd,
			getActiveCwd: () => cwd,
			protectedRoots,
		});
		const errors = () =>
			seen.filter((m): m is Extract<ServerMessage, { type: "notice" }> => m.type === "notice" && m.level === "error");
		return { svc, seen, errors };
	}

	it("deleteEntry 拒绝删除 homedir / 数据目录，且目标原封不动", async () => {
		const home = tempDir("home");
		const data = tempDir("data");
		const work = tempDir("work");
		mkdirSync(join(home, "keep"), { recursive: true });
		writeFileSync(join(data, "state.json"), "{}");
		const { svc, errors } = makeService(work, { home, dataDir: data });

		await svc.deleteEntry(home);
		await svc.deleteEntry(data);

		expect(errors()).toHaveLength(2);
		expect(errors()[0]?.text).toContain("拒绝删除");
		expect(existsSync(join(home, "keep"))).toBe(true);
		expect(existsSync(join(data, "state.json"))).toBe(true);
		cleanup();
	});

	it("deleteEntry 仍可删除高危根内部的普通目录（本机管理能力保留）", async () => {
		const home = tempDir("home");
		const data = tempDir("data");
		const work = tempDir("work");
		const target = join(home, "projects", "old");
		mkdirSync(target, { recursive: true });
		writeFileSync(join(target, "a.txt"), "x");
		const { svc, errors } = makeService(work, { home, dataDir: data });

		await svc.deleteEntry(target);

		expect(errors()).toEqual([]);
		expect(existsSync(target)).toBe(false);
		cleanup();
	});

	it("copyEntry(move) 拒绝把高危根移走（移动会删源）", async () => {
		const home = tempDir("home");
		const data = tempDir("data");
		const work = tempDir("work");
		mkdirSync(join(home, "keep"), { recursive: true });
		const { svc, errors } = makeService(work, { home, dataDir: data });

		await svc.copyEntry(home, work, true);

		expect(errors()).toHaveLength(1);
		expect(errors()[0]?.text).toContain("拒绝移动");
		expect(existsSync(join(home, "keep"))).toBe(true);
		cleanup();
	});

	it("生产缺省（未注入）用真实 homedir()，MACHINE_ROOT 本身不可删", async () => {
		const work = tempDir("work");
		const seen: ServerMessage[] = [];
		const svc = new FilesService({
			emit: (m) => void seen.push(m),
			isDisposed: () => false,
			getCwd: () => work,
			getActiveCwd: () => work,
		});
		// 机器根（@root）在 wireParent 层就被拒（没有父级），根本不会走到 rm。
		await svc.deleteEntry(MACHINE_ROOT);
		expect(seen.filter((m) => m.type === "notice" && m.level === "error")).toHaveLength(1);
		expect(existsSync(work)).toBe(true);
		// 缺省参数下 homedir() 一定被判为高危根。
		expect(protectedRootKind(homedir())).toBe("home");
		cleanup();
	});
});

describe("X-03 后台执行者 on-failure 重启判定", () => {
	it("start() 失败（state=failed）即使 health().ok 为 true 也会重启", async () => {
		let now = 0;
		let starts = 0;
		let failNext = true;
		const reg = new BackgroundExecutorRegistry({ now: () => now, restartCooldownMs: 0, maxRestarts: 3 });
		reg.register({
			id: "boot-broken",
			kind: "boot",
			restart: "on-failure",
			start: () => {
				starts += 1;
				if (failNext) throw new Error("boot boom");
			},
			// 关键：health() 自报健康，旧写法会因此永远不重启。
			health: () => ({ ok: true, detail: "looks fine" }),
		});

		const first = await reg.startAll();
		expect(first.failed).toEqual(["boot-broken"]);
		expect(reg.snapshot()[0]?.state).toBe("failed");
		expect(starts).toBe(1);

		failNext = false;
		now += 1;
		await reg.probe();
		expect(starts).toBe(2);
		expect(reg.snapshot()[0]?.state).toBe("running");
		expect(reg.snapshot()[0]?.restarts).toBe(1);

		// 已经 running + health ok：不再重启。
		now += 1;
		await reg.probe();
		expect(starts).toBe(2);
	});

	it("健康但从未失败的执行者不会被误重启（判定没被放宽成「总是重启」）", async () => {
		let starts = 0;
		const reg = new BackgroundExecutorRegistry({ now: () => 0, restartCooldownMs: 0 });
		reg.register({
			id: "healthy",
			kind: "boot",
			restart: "on-failure",
			start: () => void starts++,
			health: () => ({ ok: true }),
		});
		await reg.startAll();
		await reg.probe();
		await reg.probe();
		expect(starts).toBe(1);
		expect(reg.snapshot()[0]?.restarts).toBe(0);
	});

	it("restart=never 时 state=failed 也不会被自动拉起", async () => {
		let starts = 0;
		const reg = new BackgroundExecutorRegistry({ now: () => 0, restartCooldownMs: 0 });
		reg.register({
			id: "never",
			kind: "boot",
			start: () => {
				starts += 1;
				throw new Error("nope");
			},
		});
		await reg.startAll();
		await reg.probe();
		expect(starts).toBe(1);
		expect(reg.snapshot()[0]?.state).toBe("failed");
	});
});

describe("I-06 插件事件总线载荷上限", () => {
	it("上限常量为 4096 字符且导出（供宿主与插件文档引用）", () => {
		expect(MAX_BUS_PAYLOAD_CHARS).toBe(4096);
	});

	it("源码里不再出现「slice 成半截 JSON」的写法", () => {
		const src = source("server/plugins.ts");
		expect(src).not.toMatch(/s\.length > 4096 \? s\.slice\(0, 4096\)/);
		expect(src).toContain("serialized.length > MAX_BUS_PAYLOAD_CHARS");
	});

	it("真实插件 emit：正常载荷照常送达，超长载荷被拒收且不变成非法半截 JSON", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "piweb-phase2-bus-"));
		const cwd = mkdtempSync(join(tmpdir(), "piweb-phase2-bus-cwd-"));
		const pluginDir = join(dataDir, "plugins", "busprobe");
		mkdirSync(pluginDir, { recursive: true });
		writeFileSync(
			join(pluginDir, "manifest.json"),
			JSON.stringify({ id: "busprobe", name: "busprobe", version: "1.0.0", apiVersion: 2, permissions: [] }),
		);
		writeFileSync(
			join(pluginDir, "index.mjs"),
			`export default {
	activate(host) {
		const seen = [];
		globalThis.__busProbe = seen;
		host.events.on("probe:topic", (ev) => seen.push(ev.payload));
		host.events.emit("probe:topic", { ok: true, n: 1 });
		host.events.emit("probe:topic", { big: "x".repeat(${MAX_BUS_PAYLOAD_CHARS}) });
		host.events.emit("probe:topic", "plain");
	}
};`,
		);
		const mgr = new PluginManager(dataDir, cwd);
		try {
			const list = await mgr.ensureLoaded();
			expect(list.find((p) => p.id === "busprobe")?.error).toBeFalsy();
			const seen = (globalThis as { __busProbe?: unknown[] }).__busProbe ?? [];
			// 超长那条被整条拒收：只收到 2 条，且都是合法值（不会出现被截断的 JSON 字符串）。
			expect(seen).toEqual([{ ok: true, n: 1 }, "plain"]);
			for (const payload of seen)
				expect(typeof payload === "string" ? payload : JSON.stringify(payload)).not.toContain('{"big"');
		} finally {
			await mgr.dispose();
			delete (globalThis as { __busProbe?: unknown[] }).__busProbe;
			rmSync(dataDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
