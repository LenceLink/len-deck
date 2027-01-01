import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	findSessionFiles,
	findSessionFilesAsync,
	findSessionFilesForCwd,
	findSessionFilesForCwdAsync,
	projectKey,
	readSessionLog,
	readSessionLogAsync,
} from "../../server/dsh/dsh-sessions.js";
import { CanvasOrchestrator } from "../../server/canvas/canvas-orchestrator.js";

const dirs: string[] = [];
function makeTmpDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length) {
		const d = dirs.pop()!;
		rmSync(d, { recursive: true, force: true });
	}
});

describe("DF-19 服务端热路径去同步 I/O", () => {
	it("dsh-sessions 异步与同步扫描排序一致，readSessionLogAsync 解析结果等价", async () => {
		const root = makeTmpDir("df19-dsh-");
		const cwd = "/tmp/demo-project";
		const projDir = join(root, projectKey(cwd));
		const s1 = join(projDir, "sess-1");
		const s2 = join(projDir, "sess-2");
		mkdirSync(s1, { recursive: true });
		mkdirSync(s2, { recursive: true });

		const f1 = join(s1, "events.jsonl");
		const f2 = join(s2, "events.jsonl");
		writeFileSync(
			f1,
			[
				JSON.stringify({ type: "session", id: "sess-1", cwd }),
				JSON.stringify({
					type: "user/message",
					seq: 1,
					time: 1000,
					data: { content: [{ type: "text", text: "first" }] },
				}),
			].join("\n"),
		);
		writeFileSync(
			f2,
			[
				JSON.stringify({ type: "session", id: "sess-2", cwd }),
				JSON.stringify({
					type: "user/message",
					seq: 1,
					time: 2000,
					data: { content: [{ type: "text", text: "second" }] },
				}),
			].join("\n"),
		);
		// f2 更新，应排在前面
		utimesSync(f1, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
		utimesSync(f2, new Date(1_700_000_060_000), new Date(1_700_000_060_000));

		expect(findSessionFiles(projDir)).toEqual([f2, f1]);
		expect(await findSessionFilesAsync(projDir)).toEqual([f2, f1]);
		expect(findSessionFilesForCwd(root, cwd)).toEqual([f2, f1]);
		expect(await findSessionFilesForCwdAsync(root, cwd)).toEqual([f2, f1]);

		const syncLog = readSessionLog(f2);
		const asyncLog = await readSessionLogAsync(f2);
		expect(asyncLog).toEqual(syncLog);
	});

	it("CanvasOrchestrator.appendLog 异步落盘在 flushNodeLog 后可读且 clearNodeLog 不会复活已清日志", async () => {
		const dataDir = makeTmpDir("df19-canvas-");
		const orch = new CanvasOrchestrator(dataDir, dataDir);
		// 触发终态异步落盘
		(orch as any).appendLog("g1", "n1", "done", "completed");
		await orch.flushNodeLog("g1", "n1");
		const reloaded = new CanvasOrchestrator(dataDir, dataDir);
		expect(reloaded.getNodeLog("g1", "n1").some((e) => e.kind === "done" && e.text === "completed")).toBe(true);

		// 触发异步落盘后立即清空，确保不会把旧日志写回磁盘
		(orch as any).appendLog("g1", "n1", "done", "should-be-cleared");
		orch.clearNodeLog("g1", "n1");
		await orch.flushNodeLog("g1", "n1");
		const afterClear = new CanvasOrchestrator(dataDir, dataDir);
		expect(afterClear.getNodeLog("g1", "n1")).toEqual([]);

		// 拒绝非法路径穿越 graphId / nodeId，不读取也不删除 dataDir 下的其他 JSON 文件
		const victim = join(dataDir, "victim.json");
		writeFileSync(victim, JSON.stringify([{ id: "secret", ts: 1, kind: "done", text: "secret" }]));
		expect(afterClear.getNodeLog("g1", "../../../victim")).toEqual([]);
		afterClear.clearNodeLog("g1", "../../../victim");
		await afterClear.flushNodeLog("g1", "../../../victim");
		expect(JSON.parse(readFileSync(victim, "utf8"))).toHaveLength(1);
	});
});
