import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BgServer } from "../../server/protocol.js";
import { UniversalAgentService } from "../../server/universal/universal-service.js";
import { UniversalSession } from "../../server/universal/universal-session.js";

const tempDirs: string[] = [];
const originalHome = process.env.HOME;

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "len-deck-agy-force-cancel-"));
	tempDirs.push(dir);
	return dir;
}

function writeTranscript(home: string, sid: string, lines: string[]): string {
	const dir = join(home, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "transcript.jsonl");
	writeFileSync(path, `${lines.join("\n")}\n`);
	return path;
}

function taskLine(sid: string, taskId: string, createdAt: string, logPath: string): string {
	return JSON.stringify({
		step_index: 1,
		source: "MODEL",
		type: "GENERIC",
		status: "RUNNING",
		created_at: createdAt,
		content: `Created At: ${createdAt}\nTool is running as a background task with task id: ${sid}/${taskId}\nTask Description: Timer: 1h, Prompt: 查询系统状态\nTask logs are available at: file://${logPath}`,
	});
}

function forceCancelLine(createdAt: string): string {
	return JSON.stringify({
		step_index: 2,
		source: "MODEL",
		type: "SYSTEM_MESSAGE",
		status: "DONE",
		created_at: createdAt,
		content:
			"<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T15:29:34Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to user force cancellation.\n</SYSTEM_MESSAGE>",
	});
}

afterEach(() => {
	process.env.HOME = originalHome;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("agy 后台任务 user force cancellation 清理", () => {
	it("当前会话 transcript 中的 force cancellation 通知会清理之前的定时器，保留之后新建的任务", async () => {
		const dir = makeTempDir();
		const home = makeTempDir();
		const sid = "sid-force-cancel-1";
		const convId = "conv-force-cancel-1";
		const log4 = join(dir, "task-4.log");
		const log5 = join(dir, "task-5.log");
		writeFileSync(log4, "");
		writeFileSync(log5, "");
		writeTranscript(home, sid, [
			taskLine(sid, "task-4", "2026-12-16T15:29:15Z", log4),
			forceCancelLine("2026-12-16T15:29:34Z"),
			taskLine(sid, "task-5", "2026-12-16T15:29:36Z", log5),
		]);

		const svc = new UniversalAgentService({ cwd: dir, dataDir: dir, engine: "agy-quick" });
		const session = (await svc.attach("c1", () => {})) as UniversalSession;
		const internals = session as unknown as {
			activeConvId: string | null;
			conversations: Map<string, Record<string, unknown>>;
			agyBgTasks: Map<string, BgServer>;
			agyOneShotTimers: Set<string>;
			collectLocalAgyBgTasks(): BgServer[];
		};
		internals.activeConvId = convId;
		internals.conversations.set(convId, {
			id: convId,
			title: "Scheduled Task Capability",
			driverSessionId: sid,
			messages: [],
			updatedAt: Date.now(),
			isEphemeral: false,
		});
		const since4 = Date.parse("2026-12-16T15:29:15Z");
		const since5 = Date.parse("2026-12-16T15:29:36Z");
		internals.agyBgTasks.set(`${sid}/task-4`, {
			taskId: `${sid}/task-4`,
			kind: "job",
			name: "Timer",
			since: since4,
			status: "agy-readonly",
			origin: convId,
			originCwd: dir,
			logPath: log4,
		});
		internals.agyBgTasks.set(`${sid}/task-5`, {
			taskId: `${sid}/task-5`,
			kind: "job",
			name: "Timer",
			since: since5,
			status: "agy-readonly",
			origin: convId,
			originCwd: dir,
			logPath: log5,
		});
		internals.agyOneShotTimers.add(`${sid}/task-4`);
		internals.agyOneShotTimers.add(`${sid}/task-5`);

		process.env.HOME = home;
		const tasks = internals.collectLocalAgyBgTasks();

		expect(tasks.map((t) => t.taskId)).toEqual([`${sid}/task-5`]);
		expect(internals.agyBgTasks.has(`${sid}/task-4`)).toBe(false);
		expect(internals.agyOneShotTimers.has(`${sid}/task-4`)).toBe(false);
		expect(internals.agyOneShotTimers.has(`${sid}/task-5`)).toBe(true);

		await svc.disposeAll();
	});

	it("跨会话内存残留也会按 force cancellation 通知时间清理", async () => {
		const dir = makeTempDir();
		const home = makeTempDir();
		const otherSid = "sid-force-cancel-other";
		const otherLog = join(dir, "task-9.log");
		writeFileSync(otherLog, "");
		writeTranscript(home, otherSid, [
			taskLine(otherSid, "task-9", "2026-12-16T15:29:15Z", otherLog),
			forceCancelLine("2026-12-16T15:29:34Z"),
		]);

		const svc = new UniversalAgentService({ cwd: dir, dataDir: dir, engine: "agy-quick" });
		const session = (await svc.attach("c1", () => {})) as UniversalSession;
		const internals = session as unknown as {
			activeConvId: string | null;
			conversations: Map<string, Record<string, unknown>>;
			agyBgTasks: Map<string, BgServer>;
			collectLocalAgyBgTasks(): BgServer[];
		};
		internals.activeConvId = "conv-current";
		internals.conversations.set("conv-current", {
			id: "conv-current",
			title: "Current",
			driverSessionId: "sid-current",
			messages: [],
			updatedAt: Date.now(),
			isEphemeral: false,
		});
		internals.agyBgTasks.set(`${otherSid}/task-9`, {
			taskId: `${otherSid}/task-9`,
			kind: "job",
			name: "Timer",
			since: Date.parse("2026-12-16T15:29:15Z"),
			status: "agy-readonly",
			origin: "conv-other",
			originCwd: dir,
			logPath: otherLog,
		});

		process.env.HOME = home;
		const tasks = internals.collectLocalAgyBgTasks();

		expect(tasks).toEqual([]);
		expect(internals.agyBgTasks.has(`${otherSid}/task-9`)).toBe(false);

		await svc.disposeAll();
	});

	it("日志路径和描述含字母 r/n 时完整提取且非流式状态下不会误截断为根目录导致任务消失", async () => {
		const dir = makeTempDir();
		const home = makeTempDir();
		const sid = "sid-rn-path-1";
		const convId = "conv-rn-path-1";
		const runDir = join(dir, "root-run-node");
		mkdirSync(runDir, { recursive: true });
		const logPath = join(runDir, "task-49.log");
		writeFileSync(logPath, "running\n");
		const nowIso = new Date().toISOString();
		writeTranscript(home, sid, [
			JSON.stringify({
				step_index: 49,
				source: "MODEL",
				type: "GENERIC",
				status: "RUNNING",
				created_at: nowIso,
				content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${sid}/task-49\nTask Description: sleep 20; echo done\nTask logs are available at: file://${logPath}`,
			}),
		]);

		const svc = new UniversalAgentService({ cwd: dir, dataDir: dir, engine: "agy" });
		const session = (await svc.attach("c1", () => {})) as UniversalSession;
		const internals = session as unknown as {
			activeConvId: string | null;
			conversations: Map<string, Record<string, unknown>>;
			collectLocalAgyBgTasks(): BgServer[];
		};
		internals.activeConvId = convId;
		internals.conversations.set(convId, {
			id: convId,
			title: "BG Test",
			driverSessionId: sid,
			messages: [],
			updatedAt: Date.now(),
			isEphemeral: false,
		});

		process.env.HOME = home;
		const tasks = internals.collectLocalAgyBgTasks();
		expect(tasks).toHaveLength(1);
		expect(tasks[0].taskId).toBe(`${sid}/task-49`);
		expect(tasks[0].name).toBe("sleep 20; echo done");
		expect(tasks[0].logPath).toBe(logPath);

		await svc.disposeAll();
	});

	it("原生 agy 单流在线时后台任务以实时流内存态为唯一真值，跳过 transcript 反向删除", async () => {
		const dir = makeTempDir();
		const home = makeTempDir();
		const sid = "sid-native-stream-only";
		const convId = "conv-native-stream-only";
		const staleLog = join(dir, "stale-task.log");
		writeFileSync(staleLog, "");
		// 写入一条看起来像已 force-cancel 的旧 transcript，验证单流在线时不会反向删掉实时流写入的活任务
		writeTranscript(home, sid, [
			taskLine(sid, "task-live-1", "2026-12-16T15:29:15Z", staleLog),
			forceCancelLine("2026-12-16T15:29:34Z"),
		]);

		const svc = new UniversalAgentService({ cwd: dir, dataDir: dir, engine: "agy" });
		const session = (await svc.attach("c1", () => {})) as UniversalSession;
		const internals = session as unknown as {
			activeConvId: string | null;
			conversations: Map<string, Record<string, unknown>>;
			agyBgTasks: Map<string, BgServer>;
			hasActiveNativeSessionStream: (s: string) => boolean;
			collectLocalAgyBgTasks(): BgServer[];
		};
		internals.activeConvId = convId;
		internals.conversations.set(convId, {
			id: convId,
			title: "Native Stream",
			driverSessionId: sid,
			messages: [],
			updatedAt: Date.now(),
			isEphemeral: false,
		});
		internals.agyBgTasks.set(`${sid}/task-live-1`, {
			taskId: `${sid}/task-live-1`,
			kind: "job",
			name: "live task",
			since: Date.parse("2026-12-16T15:29:15Z"),
			status: "agy-readonly",
			origin: convId,
			originCwd: dir,
			logPath: staleLog,
		});
		internals.hasActiveNativeSessionStream = (s: string) => s === sid;

		process.env.HOME = home;
		const tasks = internals.collectLocalAgyBgTasks();
		expect(tasks.map((t) => t.taskId)).toEqual([`${sid}/task-live-1`]);
		expect(internals.agyBgTasks.has(`${sid}/task-live-1`)).toBe(true);

		// 单流断开后恢复 transcript 兜底清理
		internals.hasActiveNativeSessionStream = () => false;
		const afterOffline = internals.collectLocalAgyBgTasks();
		expect(afterOffline).toEqual([]);
		expect(internals.agyBgTasks.has(`${sid}/task-live-1`)).toBe(false);

		await svc.disposeAll();
	});
});
