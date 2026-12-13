import { describe, expect, it } from "vitest";
import { runWorkspaceCommand, workspaceCommandPending } from "../../server/workspace-queue.js";
import { BackgroundExecutorRegistry } from "../../server/background-executors.js";

describe("wave1 · 主题 1B 队列与启动链防卡死超时（P3-09 / P3-10）", () => {
	it("P3-09: 单条工作区命令超时后触发 AbortSignal 并释放队列，后续命令不被饿死", async () => {
		const session = {};
		let aborted = false;
		const p1 = runWorkspaceCommand(
			session,
			(signal) =>
				new Promise<string>(() => {
					signal.addEventListener("abort", () => {
						aborted = true;
					});
				}),
			{ timeoutMs: 40, label: "stuck-cmd" },
		);
		const p2 = runWorkspaceCommand(session, () => "second-ok", { timeoutMs: 500 });

		await expect(p1).rejects.toThrow(/timed out after 40ms \(stuck-cmd\)/);
		expect(aborted).toBe(true);
		await expect(p2).resolves.toBe("second-ok");
		await Promise.resolve();
		expect(workspaceCommandPending(session)).toBe(false);
	});

	it("P3-10: boot 阶段单个执行者卡死时超时标记 failed 并继续启动后续执行者", async () => {
		const logs: string[] = [];
		const reg = new BackgroundExecutorRegistry({
			startTimeoutMs: 60,
			log: (_level, msg) => logs.push(msg),
		});
		let secondStarted = false;
		reg.register({
			id: "hung-boot",
			kind: "boot",
			start: () => new Promise<void>(() => {}),
		});
		reg.register({
			id: "healthy-boot",
			kind: "boot",
			start: () => {
				secondStarted = true;
			},
		});

		const res = await reg.startAll();
		expect(res.failed).toEqual(["hung-boot"]);
		expect(res.started).toEqual(["healthy-boot"]);
		expect(secondStarted).toBe(true);
		const snap = reg.snapshot();
		const hung = snap.find((e) => e.id === "hung-boot");
		expect(hung?.state).toBe("failed");
		expect(hung?.lastError).toMatch(/timed out/);
		expect(logs.some((l) => l.includes("hung-boot") && l.includes("timed out"))).toBe(true);
	});
});
