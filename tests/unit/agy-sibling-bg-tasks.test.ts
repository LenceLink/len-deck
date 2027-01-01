import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BgServer, ServerMessage } from "../../server/protocol.js";
import { UniversalAgentService } from "../../server/universal/universal-service.js";
import { UniversalSession } from "../../server/universal/universal-session.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "len-deck-agy-sib-bg-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("同底层 CLI 引擎组后台任务聚合", () => {
	it("agy-quick 能聚合 agy-acp 的后台任务并附带 originEngine，且刷新不循环递归", async () => {
		const dir = makeTempDir();
		const acpMessages: ServerMessage[] = [];
		const quickMessages: ServerMessage[] = [];

		const acpSvc = new UniversalAgentService({ cwd: dir, dataDir: dir, engine: "agy-acp" });
		const quickSvc = new UniversalAgentService({ cwd: dir, dataDir: dir, engine: "agy-quick" });

		acpSvc.siblingBgTasksProvider = () => quickSvc.collectAllBgTasks();
		quickSvc.siblingBgTasksProvider = () => acpSvc.collectAllBgTasks();

		let acpRefreshCalls = 0;
		let quickRefreshCalls = 0;
		acpSvc.onBgTasksChanged = () => {
			acpRefreshCalls++;
			quickSvc.refreshBgTasks();
		};
		quickSvc.onBgTasksChanged = () => {
			quickRefreshCalls++;
			acpSvc.refreshBgTasks();
		};

		const acpSession = (await acpSvc.attach("c1", (m) => acpMessages.push(m))) as UniversalSession;
		const quickSession = (await quickSvc.attach("c1", (m) => quickMessages.push(m))) as UniversalSession;

		const log1 = join(dir, "task-101.log");
		const log2 = join(dir, "task-202.log");
		writeFileSync(log1, "running...\n");
		writeFileSync(log2, "running...\n");

		// 模拟 agy-acp 会话内产生一个后台任务
		(acpSession as unknown as { agyBgTasks: Map<string, BgServer> }).agyBgTasks.set("sid-1/task-101", {
			taskId: "sid-1/task-101",
			kind: "job",
			name: "vitest run",
			since: Date.now(),
			status: "agy-readonly",
			origin: "conv-acp-1",
			originCwd: dir,
			logPath: log1,
		});

		// 模拟 agy-quick 会话内产生一个后台任务
		(quickSession as unknown as { agyBgTasks: Map<string, BgServer> }).agyBgTasks.set("sid-2/task-202", {
			taskId: "sid-2/task-202",
			kind: "job",
			name: "quick lookup",
			since: Date.now(),
			status: "agy-readonly",
			origin: "conv-quick-1",
			originCwd: dir,
			logPath: log2,
		});

		await quickSession.terminals.listBgServers();
		const lastQuickBg = [...quickMessages].reverse().find((m) => m.type === "bg_servers") as
			Extract<ServerMessage, { type: "bg_servers" }> | undefined;
		expect(lastQuickBg).toBeDefined();
		const taskIds = lastQuickBg!.servers.map((s) => s.taskId);
		expect(taskIds).toContain("sid-1/task-101");
		expect(taskIds).toContain("sid-2/task-202");

		const fromAcp = lastQuickBg!.servers.find((s) => s.taskId === "sid-1/task-101");
		const fromQuick = lastQuickBg!.servers.find((s) => s.taskId === "sid-2/task-202");
		expect(fromAcp?.originEngine).toBe("agy-acp");
		expect(fromQuick?.originEngine).toBe("agy-quick");

		// 触发变更通知时，仅单向通知兄弟引擎刷新，不递归触发 onBgTasksChanged
		(acpSession as unknown as { pushLocalBgTasksChanged(): void }).pushLocalBgTasksChanged();
		expect(acpRefreshCalls).toBe(1);
		expect(quickRefreshCalls).toBe(0);

		await acpSvc.disposeAll();
		await quickSvc.disposeAll();
	});
});
