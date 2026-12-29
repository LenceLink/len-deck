/**
 * 后端全量代码审计修复回归单测：
 * 覆盖 cron 分层跳跃、任务恢复 wasTracked 前置拒绝区分、驱动池容量封顶、
 * 限流器惰性清理、文件同步全 skip 暂存释放、以及 unified-sessions hasMore 分页保护等关键边界。
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCronSpec, nextCronFire } from "../../server/plugin-schedule.js";
import { HubRateLimiter } from "../../server/device-center/hub-auth.js";
import { TaskRecoveryManager } from "../../server/device-center/task-recovery.js";
import { createDeviceFileSync } from "../../server/device-center/file-sync.js";
import {
	checkoutIdleDriver,
	disposeAllIdleDrivers,
	getIdleDriverPoolSize,
	parkIdleDriver,
} from "../../server/universal/driver-pool.js";
import { UnifiedSessionIndex } from "../../server/unified-sessions.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	disposeAllIdleDrivers();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

describe("backend audit fixes", () => {
	it("nextCronFire 分层跳跃快速计算闰年 2 月 29 日触发点且结果精确", () => {
		const parts = parseCronSpec("30 14 29 2 *");
		expect(parts).not.toBeNull();
		// nextCronFire 扫描上限为 366 天，选择 2027-06-01 验证跨年命中 2028-02-29 14:30
		const fromMs = new Date(2027, 5, 1, 0, 0, 0, 0).getTime();
		const t0 = performance.now();
		const next = nextCronFire(parts!, fromMs);
		const elapsed = performance.now() - t0;
		expect(next).not.toBeNull();
		const d = new Date(next!);
		expect(d.getFullYear()).toBe(2028);
		expect(d.getMonth()).toBe(1);
		expect(d.getDate()).toBe(29);
		expect(d.getHours()).toBe(14);
		expect(d.getMinutes()).toBe(30);
		expect(elapsed).toBeLessThan(200);
	});

	it("nextCronFire 对不存在的日期（如 2 月 31 日）快速返回 null 而不阻塞", () => {
		const parts = parseCronSpec("0 0 31 2 *");
		expect(parts).not.toBeNull();
		const t0 = performance.now();
		const next = nextCronFire(parts!, new Date(2026, 0, 1).getTime());
		expect(next).toBeNull();
		expect(performance.now() - t0).toBeLessThan(200);
	});

	it("HubRateLimiter 填满 10000 键并在窗口过期后通过惰性清理恢复接受新 key", () => {
		vi.useFakeTimers();
		try {
			const limiter = new HubRateLimiter(2, 1000);
			for (let i = 0; i < 10_000; i++) {
				expect(limiter.allow(`ip-${i}`)).toBe(true);
			}
			// 窗口内满载时拒绝第 10001 个新 key
			expect(limiter.allow("ip-overflow-before-expire")).toBe(false);
			// 窗口过期后，惰性清理一次性回收全部过期 key，新 key 必须被放行
			vi.advanceTimersByTime(1500);
			expect(limiter.allow("ip-after-sweep")).toBe(true);
			expect(limiter.allow("ip-after-sweep")).toBe(true);
			expect(limiter.allow("ip-after-sweep")).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("TaskRecoveryManager.wasTracked 区分前置拒绝任务与已接管任务", async () => {
		const dir = await makeTempDir("lendeck-recovery-tracked-");
		const recovery = new TaskRecoveryManager({
			deviceId: "dev-1",
			hubUrl: "https://hub.example",
			dataDir: dir,
		});
		// 未经过 recordTaskStart 的前置拒绝任务不应被标记为 tracked
		expect(recovery.wasTracked("task-pre-reject", "att-1")).toBe(false);

		await recovery.recordTaskStart({
			taskId: "task-started",
			attemptId: "att-1",
			botId: "bot-1",
			roomId: "room-1",
			leaseToken: "tok-1",
			leaseGeneration: 1,
			deviceId: "dev-1",
		});
		expect(recovery.wasTracked("task-started", "att-1")).toBe(true);

		const entry = await recovery.recordTaskFinish(
			{
				id: "task-started",
				attemptId: "att-1",
				botId: "bot-1",
				roomId: "room-1",
				leaseToken: "tok-1",
				leaseGeneration: 1,
			},
			{ status: "completed", report: "done" },
		);
		expect(recovery.wasTracked("task-started", "att-1")).toBe(true);
		await recovery.ackOutbox("task-started", "att-1", entry.fingerprint);
		// 即使 outbox 已确认出清，wasTracked 仍为 true，避免重复直发终态事件
		expect(recovery.wasTracked("task-started", "att-1")).toBe(true);
	});

	it("createDeviceFileSync 全部由用户显式 skip 时释放暂存配额", async () => {
		const dir = await makeTempDir("lendeck-filesync-skip-");
		const root = join(dir, "workspace");
		const dataDir = join(dir, "data");
		await mkdir(root, { recursive: true });
		await mkdir(dataDir, { recursive: true });
		const sync = createDeviceFileSync({ root, dataDir, allowReceive: true });
		const data = Buffer.from("hello-new");
		const sha256 = createHash("sha256").update(data).digest("hex");
		const preview = await sync.stage({
			manifest: {
				version: 1,
				totalBytes: data.length,
				files: [{ path: "a.txt", size: data.length, sha256 }],
			},
			files: [{ path: "a.txt", base64: data.toString("base64") }],
		});
		const report = await sync.apply({
			id: preview.id,
			revision: preview.revision,
			decisions: { "a.txt": "skip" },
		});
		expect(report.applied).toEqual([]);
		expect(report.rejected).toEqual([{ path: "a.txt", reason: "Skipped by decision" }]);
		// 全部为显式 skip，无真实错误，暂存记录应已释放（再次 preview 抛出 Unknown transfer）
		await expect(sync.preview(preview.id)).rejects.toThrow(/Unknown transfer/);
	});

	it("parkIdleDriver 容量封顶淘汰最老驱动，checkoutIdleDriver 拒绝过期驱动并安全捕获 async dispose", async () => {
		vi.useFakeTimers();
		try {
			disposeAllIdleDrivers();
			const disposed: string[] = [];
			for (let i = 0; i < 20; i++) {
				const key = `agy-acp::slot-${i}`;
				const fakeDriver = {
					id: "agy-acp",
					hasLiveProcess: () => true,
					hasActiveTurn: () => false,
					dispose: vi.fn(async () => {
						disposed.push(key);
						if (i === 0) throw new Error("mock async dispose error");
					}),
				} as any;
				expect(parkIdleDriver(key, fakeDriver)).toBe(true);
			}
			expect(getIdleDriverPoolSize()).toBe(16);
			await Promise.resolve();
			expect(disposed).toEqual(["agy-acp::slot-0", "agy-acp::slot-1", "agy-acp::slot-2", "agy-acp::slot-3"]);

			// 超过 30 分钟后借出必须返回 null 并释放过期驱动
			vi.advanceTimersByTime(31 * 60_000);
			expect(checkoutIdleDriver("agy-acp::slot-19")).toBeNull();
			await Promise.resolve();
			expect(disposed).toContain("agy-acp::slot-19");
		} finally {
			vi.useRealTimers();
		}
	});

	it("UnifiedSessionIndex.syncEngineSessions 在 hasMore=true 时不删除未加载的老会话", async () => {
		const dir = await makeTempDir("lendeck-unified-hasmore-");
		const idx = new UnifiedSessionIndex(dir);
		const cwd = "/tmp/demo-project";
		// 首次全量同步两条记录
		idx.syncEngineSessions("pi", cwd, [
			{ path: "/p/s1.jsonl", name: "old", modified: 1000, messageCount: 2, firstMessage: "a" },
			{ path: "/p/s2.jsonl", name: "new", modified: 2000, messageCount: 2, firstMessage: "b" },
		]);
		expect(
			idx
				.listSessions(cwd)
				.sessions.map((x) => x.path)
				.sort(),
		).toEqual(["/p/s1.jsonl", "/p/s2.jsonl"]);

		// 增量分页同步（hasMore=true）仅返回最新一条，老会话 s1 必须保留
		idx.syncEngineSessions(
			"pi",
			cwd,
			[
				{
					path: "/p/s2.jsonl",
					name: "new",
					modified: 3000,
					messageCount: 4,
					firstMessage: "b",
				},
			],
			true,
		);
		expect(
			idx
				.listSessions(cwd)
				.sessions.map((x) => x.path)
				.sort(),
		).toEqual(["/p/s1.jsonl", "/p/s2.jsonl"]);

		// 全量同步（hasMore=false）才清理已不存在的 s1
		idx.syncEngineSessions(
			"pi",
			cwd,
			[
				{
					path: "/p/s2.jsonl",
					name: "new",
					modified: 3000,
					messageCount: 4,
					firstMessage: "b",
				},
			],
			false,
		);
		expect(idx.listSessions(cwd).sessions.map((x) => x.path)).toEqual(["/p/s2.jsonl"]);
	});
});
