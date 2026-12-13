import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientStateStore } from "../../server/client-state.js";
import {
	DEFAULT_INTERRUPTED_RESUME_TTL_MS,
	isUniversalMessagesLastTurnCompleted,
	runEngineInterruptedResume,
	scheduleBackgroundRestartResume,
} from "../../server/domains/restart-resume.js";
import { resumeDshInterruptedRuns } from "../../server/dsh/dsh-restart-resume.js";
import { UniversalAgentService } from "../../server/universal/universal-service.js";

const tempDirs: string[] = [];

function makeStore(): ClientStateStore {
	const dir = mkdtempSync(join(tmpdir(), "pi-restart-resume-"));
	tempDirs.push(dir);
	return new ClientStateStore(join(dir, "client-state.json"));
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("restart-resume multi-engine persistence & background resume", () => {
	it("isolates interrupted entries per engineId without overwriting sibling engines", () => {
		const store = makeStore();
		const now = Date.now();
		store.saveInterrupted(
			"client-a",
			[{ title: "Pi Task", cwd: "/proj/a", at: now, sessionFile: "/tmp/pi-1.jsonl" }],
			"pi",
		);
		store.saveInterrupted(
			"client-a",
			[{ title: "Agy Task", cwd: "/proj/b", at: now, sessionId: "agy-conv-1" }],
			"agy-acp",
		);

		expect(store.listInterrupted("client-a", "pi")).toHaveLength(1);
		expect(store.listInterrupted("client-a", "agy-acp")).toHaveLength(1);
		expect(store.listAllInterrupted()).toHaveLength(2);

		// 仅消账 agy-acp，不影响 pi
		store.dropInterrupted("client-a", ["agy-conv-1"], "agy-acp");
		expect(store.listInterrupted("client-a", "agy-acp")).toHaveLength(0);
		expect(store.listInterrupted("client-a", "pi")).toHaveLength(1);
	});

	it("defaults autoResumeOnRestart to true and skips background resume when disabled", async () => {
		const storeOn = makeStore();
		expect(storeOn.getSettingsSnapshot("client-default").autoResumeOnRestart).toBe(true);

		const now = Date.now();
		storeOn.saveInterrupted("client-on", [{ title: "Run 1", cwd: "/proj/1", at: now, sessionId: "conv-1" }], "agy-acp");
		const resumedOn: Array<{ engineId: string; clientId: string }> = [];
		await scheduleBackgroundRestartResume({
			stateStore: storeOn,
			ensureEngine: (engineId) =>
				({
					resumeInterruptedInBackground: async (clientId: string) => {
						resumedOn.push({ engineId, clientId });
					},
				}) as any,
			logger: { log: () => {}, warn: () => {} },
		});
		expect(resumedOn).toEqual([{ engineId: "agy-acp", clientId: "client-on" }]);

		// 关闭全局开关后，任何引擎都不应再触发后台自动续跑
		const storeOff = makeStore();
		storeOff.saveSettings("client-off", { autoResumeOnRestart: false });
		storeOff.saveInterrupted(
			"client-off",
			[{ title: "Run 2", cwd: "/proj/2", at: now, sessionId: "conv-2" }],
			"claude",
		);
		const resumedOff: Array<{ engineId: string; clientId: string }> = [];
		await scheduleBackgroundRestartResume({
			stateStore: storeOff,
			ensureEngine: (engineId) =>
				({
					resumeInterruptedInBackground: async (clientId: string) => {
						resumedOff.push({ engineId, clientId });
					},
				}) as any,
			logger: { log: () => {}, warn: () => {} },
		});
		expect(resumedOff).toEqual([]);
	});

	it("acknowledges only after restore succeeds, respects TTL, and prevents concurrent re-entry", async () => {
		const store = makeStore();
		const now = Date.now();
		store.saveInterrupted(
			"client-b",
			[
				{ title: "Fresh", cwd: "/proj", at: now, sessionId: "s-fresh" },
				{
					title: "Stale",
					cwd: "/proj",
					at: now - DEFAULT_INTERRUPTED_RESUME_TTL_MS - 60_000,
					sessionId: "s-stale",
				},
			],
			"codex",
		);

		const notices: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const restore = vi.fn(async () => {
			await gate;
		});

		const p1 = runEngineInterruptedResume({
			clientId: "client-b",
			engineId: "codex",
			stateStore: store,
			emitNotice: (m) => notices.push(m.text),
			restoreAndContinue: restore,
		});
		// 并发二次触发应被防重入锁直接忽略
		const p2 = runEngineInterruptedResume({
			clientId: "client-b",
			engineId: "codex",
			stateStore: store,
			emitNotice: (m) => notices.push(m.text),
			restoreAndContinue: restore,
		});
		release();
		await Promise.all([p1, p2]);

		expect(restore).toHaveBeenCalledTimes(1);
		expect(store.listInterrupted("client-b", "codex")).toHaveLength(0);
		expect(notices.some((t) => t.includes("Stale"))).toBe(true);
		expect(notices.some((t) => t.includes("Fresh"))).toBe(true);
	});

	it("does not run restore when autoResumeOnRestart is false and drops entries after notifying", async () => {
		const store = makeStore();
		store.saveSettings("client-c", { autoResumeOnRestart: false });
		store.saveInterrupted("client-c", [{ title: "Paused", cwd: "/proj", at: Date.now(), sessionId: "s-off" }], "dsh");

		const notices: string[] = [];
		const restore = vi.fn(async () => {});
		await runEngineInterruptedResume({
			clientId: "client-c",
			engineId: "dsh",
			stateStore: store,
			emitNotice: (m) => notices.push(m.text),
			restoreAndContinue: restore,
		});

		expect(restore).not.toHaveBeenCalled();
		expect(store.listInterrupted("client-c", "dsh")).toHaveLength(0);
		expect(notices.some((t) => t.includes("已关闭"))).toBe(true);
	});

	it("surfaces a warning notice when DSH auto-resume prompt fails instead of swallowing the error", async () => {
		const store = makeStore();
		store.saveInterrupted("client-d", [{ title: "Broken", cwd: "/proj", at: Date.now(), sessionId: "s-err" }], "dsh");

		const notices: Array<{ level: string; text: string }> = [];
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await resumeDshInterruptedRuns({
				clientId: "client-d",
				stateStore: store,
				isQuiesced: () => false,
				client: {
					cwd: "/proj",
					setCwd: vi.fn(async () => {}),
					switchSession: vi.fn(async () => {}),
					prompt: vi.fn(async () => {
						throw new Error("driver unavailable");
					}),
					emitNotice: (level, text) => notices.push({ level, text }),
					streamingSummariesForRestart: () => [],
				},
			});
			await Promise.resolve();
			expect(notices.some((n) => n.level === "warning" && n.text.includes("driver unavailable"))).toBe(true);
			expect(warnSpy).toHaveBeenCalled();
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("detects completed last turn in Universal messages to avoid re-activating finished sessions", () => {
		expect(isUniversalMessagesLastTurnCompleted([])).toBe(false);
		expect(isUniversalMessagesLastTurnCompleted([{ role: "user", content: [{ type: "text", text: "hi" }] }])).toBe(
			false,
		);
		expect(
			isUniversalMessagesLastTurnCompleted([{ role: "toolResult", content: [{ type: "text", text: "ok" }] }]),
		).toBe(false);
		expect(
			isUniversalMessagesLastTurnCompleted([
				{ role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "partial" }] },
			]),
		).toBe(false);
		expect(
			isUniversalMessagesLastTurnCompleted([
				{ role: "assistant", stopReason: "error", content: [{ type: "text", text: "failed" }] },
			]),
		).toBe(false);
		expect(
			isUniversalMessagesLastTurnCompleted([
				{
					role: "assistant",
					content: [
						{ type: "text", text: "checking..." },
						{ type: "toolCall", text: "" },
					],
				},
			]),
		).toBe(false);
		expect(
			isUniversalMessagesLastTurnCompleted([{ role: "assistant", content: [{ type: "thinking", text: "hmm" }] }]),
		).toBe(false);
		expect(
			isUniversalMessagesLastTurnCompleted([
				{ role: "user", content: [{ type: "text", text: "先只排查原因" }] },
				{
					role: "assistant",
					content: [
						{ type: "thinking", text: "done" },
						{ type: "text", text: "需要修复时再说，我只做了只读排查。" },
					],
				},
			]),
		).toBe(true);
		expect(isUniversalMessagesLastTurnCompleted([{ role: "assistant", content: "已完成" }])).toBe(true);
	});

	it("awaits store.flush() during UniversalAgentService.disposeAll() so aborted turn work persists before exit", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "pi-universal-dispose-flush-"));
		tempDirs.push(dataDir);
		const svc = new UniversalAgentService({
			cwd: dataDir,
			dataDir,
			engine: "agy-acp",
		});
		let flushed = false;
		const store = (
			svc as unknown as { store: { queueWrite: (cwd: string, conv: any) => void; flush: () => Promise<void> } }
		).store;
		const origFlush = store.flush.bind(store);
		vi.spyOn(store, "flush").mockImplementation(async () => {
			await origFlush();
			flushed = true;
		});

		const conv = {
			id: "uconv-dispose-test",
			title: "dispose flush test",
			engine: "agy-acp",
			createdAt: Date.now(),
			updatedAt: Date.now(),
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() },
				{
					id: "a-1",
					role: "assistant",
					stopReason: "aborted",
					content: [{ type: "thinking", thinking: "working before restart" }],
					timestamp: Date.now(),
				},
			],
		};
		// 模拟 session.dispose -> finalizeTurn 排队的异步写入
		svc.sessions.set("c1", {
			isDisposed: false,
			listLocalStreamingTurns: () => [],
			dispose: () => {
				store.queueWrite(dataDir, conv);
			},
		} as any);

		await svc.disposeAll();
		expect(flushed).toBe(true);
		const loaded = (
			svc as unknown as { store: { loadConversation: (cwd: string, id: string) => any } }
		).store.loadConversation(dataDir, conv.id);
		expect(loaded?.messages).toHaveLength(2);
		expect(loaded?.messages[1]?.stopReason).toBe("aborted");
	});
});
