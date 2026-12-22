import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeJsonAtomic } from "../../server/atomic-file.js";
import {
	configureDefaultProviderProcessRegistry,
	createProcProcessInspector,
	createProviderProcessRegistry,
	parseProcStat,
	parseProviderProcessRecord,
	sweepOrphanProviderProcesses,
	type InspectProcessResult,
	type ProcessIdentity,
	type ProcessInspector,
	type ProviderProcessRecord,
} from "../../server/provider-processes.js";
import { spawnChild } from "../../server/spawn-child.js";

const NODE = process.execPath;
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "len-provider-proc-"));
	tempDirs.push(dir);
	return dir;
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	if (!(await predicate())) throw new Error("waitFor timeout");
}

function identity(pid: number, token: string, pgid: number | null = pid): ProcessIdentity {
	return { pid, pgid, token };
}

function makeRecord(overrides: Partial<ProviderProcessRecord> = {}): ProviderProcessRecord {
	return {
		schema: 1,
		id: "rec-1",
		cmd: "node",
		createdAt: "2026-12-23T00:00:00.000Z",
		owner: identity(40001, "boot:1"),
		child: identity(40002, "boot:2"),
		processGroup: false,
		...overrides,
	};
}

async function writeRecord(dir: string, record: unknown, name = "rec.json"): Promise<void> {
	await writeJsonAtomic(join(dir, name), record, 2, { mode: 0o600 });
}

function makeInspector(map: Record<number, InspectProcessResult>): ProcessInspector & { calls: number[] } {
	const calls: number[] = [];
	return {
		calls,
		async inspect(pid: number) {
			calls.push(pid);
			return map[pid] ?? { status: "dead" };
		},
	};
}

function aliveInspector(prefix = "tok"): ProcessInspector {
	return {
		async inspect(pid: number) {
			return { status: "alive", identity: identity(pid, `${prefix}:${pid}`) };
		},
	};
}

afterEach(async () => {
	configureDefaultProviderProcessRegistry(null);
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("parseProcStat", () => {
	it("正常解析 state / pgid / starttime", () => {
		const raw = "123 (my (weird) proc) S 1 123 123 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 987654 12345 123 0";
		expect(parseProcStat(raw)).toEqual({ state: "S", pgid: 123, starttime: "987654" });
	});

	it("pgid 非正整数时为 null，starttime 必须为纯数字", () => {
		const base = "123 (node) S 1 0 123 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0";
		expect(parseProcStat(base)).toEqual({ state: "S", pgid: null, starttime: "987654" });
		const badStart = base.replace("987654", "abc");
		expect(parseProcStat(badStart)).toBeNull();
	});

	it("非法输入返回 null", () => {
		expect(parseProcStat("")).toBeNull();
		expect(parseProcStat("123 (node S 1 2 3")).toBeNull();
		expect(parseProcStat("123 (node) S 1")).toBeNull();
		expect(parseProcStat("123 (node) 1 1 123 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0")).toBeNull();
	});
});

describe("createProcProcessInspector", () => {
	it("Linux：boot_id 只读一次，Z 僵尸 / ENOENT 为 dead，EPERM 为 unknown", async () => {
		let bootReads = 0;
		const stat = "321 (node) S 1 321 321 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555 0 0";
		const zombie = "322 (node) Z 1 322 322 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 556 0 0";
		const inspector = createProcProcessInspector({
			platform: "linux",
			async readFile(path) {
				if (path === "/proc/sys/kernel/random/boot_id") {
					bootReads++;
					return " boot-abc \n";
				}
				if (path === "/proc/321/stat") return stat;
				if (path === "/proc/322/stat") return zombie;
				if (path === "/proc/323/stat") throw Object.assign(new Error("no"), { code: "ENOENT" });
				if (path === "/proc/324/stat") throw Object.assign(new Error("perm"), { code: "EPERM" });
				throw Object.assign(new Error("missing"), { code: "ENOENT" });
			},
		});
		expect(await inspector.inspect(321)).toEqual({
			status: "alive",
			identity: { pid: 321, pgid: 321, token: "boot-abc:555" },
		});
		expect(await inspector.inspect(322)).toEqual({ status: "dead" });
		expect(await inspector.inspect(323)).toEqual({ status: "dead" });
		expect((await inspector.inspect(324)).status).toBe("unknown");
		expect(bootReads).toBe(1);
	});

	it("非 Linux 平台返回 unknown（fail-closed）", async () => {
		const readFile = vi.fn(async () => "");
		const inspector = createProcProcessInspector({ platform: "darwin", readFile });
		expect(await inspector.inspect(process.pid)).toEqual({ status: "unknown", reason: "unsupported_platform" });
		expect(readFile).not.toHaveBeenCalled();
	});
});

describe("createProviderProcessRegistry", () => {
	it("trackChild 原子落盘（0600）并在子进程退出后自动删文件", async () => {
		const dir = await makeTempDir();
		const registry = createProviderProcessRegistry({ dir, inspector: aliveInspector() });
		const child = spawn(NODE, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
		try {
			const handle = registry.trackChild(child, { cmd: "node", label: "t", processGroup: false });
			expect(await handle.ready).toBe(true);
			const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
			expect(files).toEqual([`${handle.id}.json`]);
			const record = parseProviderProcessRecord(await readFile(handle.filePath, "utf8"));
			expect(record).not.toBeNull();
			expect(record!.schema).toBe(1);
			expect(record!.cmd).toBe("node");
			expect(record!.label).toBe("t");
			expect(record!.owner.pid).toBe(process.pid);
			expect(record!.child.pid).toBe(child.pid);
			expect(record!.child.token).toBe(`tok:${child.pid}`);
			if (process.platform !== "win32") expect((await stat(handle.filePath)).mode & 0o777).toBe(0o600);
			const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
			child.kill("SIGKILL");
			await exited;
			await waitFor(async () => !(await exists(handle.filePath)));
			expect(await exists(handle.filePath)).toBe(false);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
	});

	it("已退出子进程返回 no-op handle；unregister 幂等清理", async () => {
		const dir = await makeTempDir();
		const registry = createProviderProcessRegistry({ dir, inspector: aliveInspector() });
		const quick = spawn(NODE, ["-e", "process.exit(0)"], { stdio: "ignore" });
		await new Promise<void>((resolve) => quick.once("exit", () => resolve()));
		const noop = registry.trackChild(quick, { cmd: "node", processGroup: false });
		expect(await noop.ready).toBe(false);
		await noop.unregister();
		expect(await readdir(dir)).toEqual([]);

		const live = spawn(NODE, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
		try {
			const handle = registry.trackChild(live, { cmd: "node", processGroup: false });
			expect(await handle.ready).toBe(true);
			await handle.unregister();
			await handle.unregister();
			expect(await exists(handle.filePath)).toBe(false);
		} finally {
			if (live.exitCode === null && live.signalCode === null) live.kill("SIGKILL");
		}
	});

	it("竞态：子进程在异步写盘进行中退出，写后清理分支生效且不残留登记文件", async () => {
		const dir = await makeTempDir();
		let childRef: ChildProcess | null = null;
		let writeInvoked = false;
		const registry = createProviderProcessRegistry({
			dir,
			inspector: aliveInspector("race"),
			writeJsonFile: async (filePath, data, indent, options) => {
				writeInvoked = true;
				await writeJsonAtomic(filePath, data, indent, options);
				// 文件已真实落盘后、返回前让子进程退出，精确触发 writeJsonFile 后的 exited 清理分支
				if (childRef && childRef.exitCode === null && childRef.signalCode === null) {
					const exited = new Promise<void>((resolve) => childRef!.once("exit", () => resolve()));
					childRef.kill("SIGKILL");
					await exited;
				}
			},
		});
		const child = spawn(NODE, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
		childRef = child;
		const handle = registry.trackChild(child, { cmd: "node", processGroup: false });
		expect(await handle.ready).toBe(false);
		expect(writeInvoked).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(await readdir(dir)).toEqual([]);
	});

	it("owner 首次探测失败不永久锁死缓存，后续 trackChild 可重试成功", async () => {
		const dir = await makeTempDir();
		let ownerAttempts = 0;
		const flakyInspector: ProcessInspector = {
			async inspect(pid) {
				if (pid === process.pid) {
					ownerAttempts++;
					if (ownerAttempts === 1) return { status: "unknown", reason: "transient" };
				}
				return { status: "alive", identity: identity(pid, `retry:${pid}`) };
			},
		};
		const registry = createProviderProcessRegistry({ dir, inspector: flakyInspector });
		const child = spawn(NODE, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
		try {
			const first = registry.trackChild(child, { cmd: "node", processGroup: false });
			expect(await first.ready).toBe(false);
			await first.unregister();
			const second = registry.trackChild(child, { cmd: "node", processGroup: false });
			expect(await second.ready).toBe(true);
			expect(ownerAttempts).toBe(2);
			await second.unregister();
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
	});
});

describe("sweepOrphanProviderProcesses", () => {
	it("目录不存在返回全 0 报告", async () => {
		const dir = join(await makeTempDir(), "missing");
		const sendSignal = vi.fn();
		const report = await sweepOrphanProviderProcesses({ dir, inspector: aliveInspector(), sendSignal });
		expect(report).toEqual({
			scanned: 0,
			killed: 0,
			cleanedDead: 0,
			cleanedCorrupt: 0,
			skippedAliveOwner: 0,
			skippedPidReused: 0,
			skippedUnknown: 0,
			errors: 0,
		});
		expect(sendSignal).not.toHaveBeenCalled();
	});

	it("owner 存活时跳过并保留登记文件", async () => {
		const dir = await makeTempDir();
		await writeRecord(dir, makeRecord({ owner: identity(40001, "boot:1"), child: identity(40002, "boot:2") }));
		const sendSignal = vi.fn();
		const inspector = makeInspector({
			40001: { status: "alive", identity: identity(40001, "boot:1") },
			40002: { status: "alive", identity: identity(40002, "boot:2") },
		});
		const report = await sweepOrphanProviderProcesses({ dir, inspector, sendSignal, currentPid: 99999 });
		expect(report.skippedAliveOwner).toBe(1);
		expect(report.killed).toBe(0);
		expect(sendSignal).not.toHaveBeenCalled();
		expect(await exists(join(dir, "rec.json"))).toBe(true);
	});

	it("owner.pid 等于当前进程且 token 匹配时直接跳过（防启动并发冲突）", async () => {
		const dir = await makeTempDir();
		await writeRecord(dir, makeRecord({ owner: identity(555, "boot:cur"), child: identity(40002, "boot:2") }));
		const sendSignal = vi.fn();
		const inspector = makeInspector({});
		const report = await sweepOrphanProviderProcesses({
			dir,
			inspector,
			sendSignal,
			currentPid: 555,
			currentOwnerToken: "boot:cur",
		});
		expect(report.skippedAliveOwner).toBe(1);
		expect(inspector.calls).not.toContain(555);
		expect(sendSignal).not.toHaveBeenCalled();
		expect(await exists(join(dir, "rec.json"))).toBe(true);
	});

	it("owner 已死（dead / PID 复用）且 child 身份精确匹配时清扫（含进程组、ESRCH 回退、非进程组）", async () => {
		const dir = await makeTempDir();
		await writeRecord(
			dir,
			makeRecord({
				id: "r1",
				owner: identity(40001, "boot:1"),
				child: identity(40011, "boot:11", 40011),
				processGroup: true,
			}),
			"r1.json",
		);
		await writeRecord(
			dir,
			makeRecord({
				id: "r2",
				owner: identity(40002, "boot:2"),
				child: identity(40012, "boot:12", null),
				processGroup: false,
			}),
			"r2.json",
		);
		await writeRecord(
			dir,
			makeRecord({
				id: "r3",
				owner: identity(40003, "boot:3"),
				child: identity(40013, "boot:13", 40013),
				processGroup: true,
			}),
			"r3.json",
		);
		const calls: Array<[number, NodeJS.Signals]> = [];
		const sendSignal = (pid: number, signal: NodeJS.Signals): void => {
			calls.push([pid, signal]);
			if (pid === -40013) throw Object.assign(new Error("no group"), { code: "ESRCH" });
		};
		const inspector = makeInspector({
			40002: { status: "alive", identity: identity(40002, "boot:other") },
			40011: { status: "alive", identity: identity(40011, "boot:11", 40011) },
			40012: { status: "alive", identity: identity(40012, "boot:12", null) },
			40013: { status: "alive", identity: identity(40013, "boot:13", 40013) },
		});
		const report = await sweepOrphanProviderProcesses({ dir, inspector, sendSignal, currentPid: 99999 });
		expect(report.killed).toBe(3);
		expect(calls).toContainEqual([-40011, "SIGKILL"]);
		expect(calls).not.toContainEqual([40011, "SIGKILL"]);
		expect(calls).toContainEqual([40012, "SIGKILL"]);
		expect(calls).toContainEqual([-40013, "SIGKILL"]);
		expect(calls).toContainEqual([40013, "SIGKILL"]);
		expect(await readdir(dir)).toEqual([]);
	});

	it("child 已死清理文件；最终 ESRCH 计入 cleanedDead；EPERM 计入 errors 且保留文件", async () => {
		const dir = await makeTempDir();
		await writeRecord(
			dir,
			makeRecord({ id: "dead", owner: identity(42001, "boot:1"), child: identity(42002, "boot:2") }),
			"dead.json",
		);
		await writeRecord(
			dir,
			makeRecord({ id: "gone", owner: identity(42003, "boot:3"), child: identity(42004, "boot:4") }),
			"gone.json",
		);
		await writeRecord(
			dir,
			makeRecord({ id: "perm", owner: identity(42005, "boot:5"), child: identity(42006, "boot:6") }),
			"perm.json",
		);
		const sendSignal = (pid: number): void => {
			if (pid === 42004) throw Object.assign(new Error("no"), { code: "ESRCH" });
			if (pid === 42006) throw Object.assign(new Error("perm"), { code: "EPERM" });
		};
		const inspector = makeInspector({
			42004: { status: "alive", identity: identity(42004, "boot:4") },
			42006: { status: "alive", identity: identity(42006, "boot:6") },
		});
		const report = await sweepOrphanProviderProcesses({ dir, inspector, sendSignal, currentPid: 99999 });
		expect(report.cleanedDead).toBe(2);
		expect(report.errors).toBe(1);
		expect(await exists(join(dir, "dead.json"))).toBe(false);
		expect(await exists(join(dir, "gone.json"))).toBe(false);
		expect(await exists(join(dir, "perm.json"))).toBe(true);
	});

	it("child PID 复用（token 不一致）绝不发信号并清理过期文件", async () => {
		const dir = await makeTempDir();
		await writeRecord(
			dir,
			makeRecord({ owner: identity(43001, "boot:1"), child: identity(43002, "boot:old") }),
			"reuse.json",
		);
		const sendSignal = vi.fn();
		const inspector = makeInspector({
			43002: { status: "alive", identity: identity(43002, "boot:new") },
		});
		const report = await sweepOrphanProviderProcesses({ dir, inspector, sendSignal, currentPid: 99999 });
		expect(report.skippedPidReused).toBe(1);
		expect(report.killed).toBe(0);
		expect(sendSignal).not.toHaveBeenCalled();
		expect(await exists(join(dir, "reuse.json"))).toBe(false);
	});

	it("child.pid 等于当前进程时绝不自杀并清理过期文件", async () => {
		const dir = await makeTempDir();
		await writeRecord(
			dir,
			makeRecord({ owner: identity(44001, "boot:1"), child: identity(777, "boot:x") }),
			"self.json",
		);
		const sendSignal = vi.fn();
		const inspector = makeInspector({});
		const report = await sweepOrphanProviderProcesses({
			dir,
			inspector,
			sendSignal,
			currentPid: 777,
			currentOwnerToken: "boot:cur",
		});
		expect(report.skippedPidReused).toBe(1);
		expect(sendSignal).not.toHaveBeenCalled();
		expect(await exists(join(dir, "self.json"))).toBe(false);
	});

	it("损坏 JSON / 非法结构清理且不发信号；unknown 时 fail-closed 保留", async () => {
		const dir = await makeTempDir();
		await writeFile(join(dir, "broken.json"), "{not json", "utf8");
		await writeRecord(dir, { schema: 1, id: "x" }, "invalid.json");
		expect(parseProviderProcessRecord(JSON.stringify(makeRecord({ child: identity(40002, "boot:2", 0) })))).toBeNull();
		expect(parseProviderProcessRecord(JSON.stringify(makeRecord({ child: identity(40002, "boot:2", -5) })))).toBeNull();
		expect(parseProviderProcessRecord(JSON.stringify(makeRecord({ child: identity(1, "boot:1", 1) })))).toBeNull();
		expect(parseProviderProcessRecord(JSON.stringify(makeRecord({ child: identity(40002, "boot:2", 1) })))).toBeNull();
		await writeRecord(
			dir,
			makeRecord({ id: "pid1", owner: identity(40001, "boot:1"), child: identity(1, "boot:1", 1), processGroup: true }),
			"pid1.json",
		);
		await writeFile(join(dir, "note.tmp"), "fresh", "utf8");
		const staleTmp = join(dir, "stale.tmp");
		await writeFile(staleTmp, "old", "utf8");
		const past = new Date(Date.now() - 120_000);
		await utimes(staleTmp, past, past);
		await writeRecord(
			dir,
			makeRecord({ id: "ownerUnknown", owner: identity(41001, "boot:1"), child: identity(41002, "boot:2") }),
			"owner-unknown.json",
		);
		await writeRecord(
			dir,
			makeRecord({ id: "childUnknown", owner: identity(41003, "boot:3"), child: identity(41004, "boot:4") }),
			"child-unknown.json",
		);
		const sendSignal = vi.fn();
		const inspector = makeInspector({
			1: { status: "alive", identity: identity(1, "boot:1", 1) },
			41001: { status: "unknown", reason: "eperm" },
			41004: { status: "unknown", reason: "eperm" },
		});
		const report = await sweepOrphanProviderProcesses({ dir, inspector, sendSignal, currentPid: 99999 });
		expect(report.scanned).toBe(5);
		expect(report.cleanedCorrupt).toBe(3);
		expect(report.skippedUnknown).toBe(2);
		expect(report.killed).toBe(0);
		expect(sendSignal).not.toHaveBeenCalled();
		expect(await exists(join(dir, "broken.json"))).toBe(false);
		expect(await exists(join(dir, "invalid.json"))).toBe(false);
		expect(await exists(join(dir, "pid1.json"))).toBe(false);
		expect(await exists(join(dir, "owner-unknown.json"))).toBe(true);
		expect(await exists(join(dir, "child-unknown.json"))).toBe(true);
		expect(await exists(join(dir, "note.tmp"))).toBe(true);
		expect(await exists(staleTmp)).toBe(false);
	});

	it("进程组孤儿自改 pgid 移出原组时，同时清扫原组后代与子进程本体", async () => {
		const dir = await makeTempDir();
		await writeRecord(
			dir,
			makeRecord({
				id: "shifted-pgid",
				owner: identity(42001, "boot:1"),
				child: identity(42010, "boot:10", 42010),
				processGroup: true,
			}),
			"shifted.json",
		);
		const calls: Array<[number, NodeJS.Signals]> = [];
		const sendSignal = (pid: number, signal: NodeJS.Signals): void => {
			calls.push([pid, signal]);
		};
		const inspector = makeInspector({
			42001: { status: "dead" },
			// child 当前 pgid 已改为 42999（不再等于自身 pid），但 token 匹配
			42010: { status: "alive", identity: identity(42010, "boot:10", 42999) },
		});
		const report = await sweepOrphanProviderProcesses({ dir, inspector, sendSignal, currentPid: 99999 });
		expect(report.killed).toBe(1);
		expect(calls).toEqual([
			[-42010, "SIGKILL"],
			[42010, "SIGKILL"],
		]);
		expect(await exists(join(dir, "shifted.json"))).toBe(false);
	});
});

describe("spawnChild 单点接入孤儿进程追踪", () => {
	it("默认登记、detached: true 跳过、trackOrphan: false 跳过，退出后清理", async () => {
		const dir = await makeTempDir();
		const registry = createProviderProcessRegistry({ dir, inspector: aliveInspector("spawn") });
		configureDefaultProviderProcessRegistry(registry);
		const children: ChildProcess[] = [];
		try {
			const tracked = spawnChild({ cmd: NODE, args: ["-e", "setTimeout(() => {}, 60000)"] });
			children.push(tracked.child);
			await waitFor(async () => (await readdir(dir)).filter((name) => name.endsWith(".json")).length === 1);
			const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
			const record = parseProviderProcessRecord(await readFile(join(dir, files[0]!), "utf8"));
			expect(record?.child.pid).toBe(tracked.child.pid);
			expect(record?.cmd).toBe(NODE);
			expect(await tracked.stop({ timeoutMs: 5000 })).toBe(true);
			await waitFor(async () => (await readdir(dir)).filter((name) => name.endsWith(".json")).length === 0);

			const detached = spawnChild({
				cmd: NODE,
				args: ["-e", "setTimeout(() => {}, 60000)"],
				detached: true,
			});
			children.push(detached.child);
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect((await readdir(dir)).filter((name) => name.endsWith(".json"))).toEqual([]);
			expect(await detached.stop({ timeoutMs: 5000 })).toBe(true);

			const skipped = spawnChild({
				cmd: NODE,
				args: ["-e", "setTimeout(() => {}, 60000)"],
				trackOrphan: false,
			});
			children.push(skipped.child);
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect((await readdir(dir)).filter((name) => name.endsWith(".json"))).toEqual([]);
			expect(await skipped.stop({ timeoutMs: 5000 })).toBe(true);
		} finally {
			configureDefaultProviderProcessRegistry(null);
			for (const child of children) {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			}
		}
	}, 20000);
});
