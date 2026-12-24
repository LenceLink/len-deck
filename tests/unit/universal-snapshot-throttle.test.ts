import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UniversalSession } from "../../server/universal/universal-session.js";

function writeTranscript(homeDir: string, convId: string, steps: Array<Record<string, unknown>>): void {
	const dir = join(homeDir, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "transcript.jsonl"), steps.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf-8");
}

describe("universal-session 快照节流与唤醒同步收口", () => {
	let origHome: string | undefined;
	let tempHome: string;

	beforeEach(() => {
		origHome = process.env.HOME;
		tempHome = mkdtempSync(join(tmpdir(), "pi-universal-throttle-"));
		process.env.HOME = tempHome;
	});

	afterEach(() => {
		if (origHome === undefined) delete process.env.HOME;
		else process.env.HOME = origHome;
		rmSync(tempHome, { recursive: true, force: true });
		vi.useRealTimers();
	});

	it("snapshotScheduler 使用 universal 局部 350ms 间隔并合并高频调度", () => {
		vi.useFakeTimers();
		const session = Object.create(UniversalSession.prototype) as any;
		session.disposed = false;
		const emitNow = vi.fn();
		session.emitSnapshotNow = emitNow;

		session.scheduleThrottledSnapshot();
		session.scheduleThrottledSnapshot();
		session.scheduleThrottledSnapshot();

		vi.advanceTimersByTime(349);
		expect(emitNow).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(emitNow).toHaveBeenCalledTimes(1);
		expect(emitNow.mock.calls[0]?.[0]).toBeUndefined();
	});

	it("delta 活跃期快照降频到 2000ms，窗口过期后回落 350ms", () => {
		vi.useFakeTimers();
		const session = Object.create(UniversalSession.prototype) as any;
		session.disposed = false;
		session.sinks = new Set([() => {}]);
		session.activeConvId = "conv-delta";
		session.cwd = "/tmp/universal-throttle-proj";
		const emitNow = vi.fn();
		session.emitSnapshotNow = emitNow;

		session.emitConvEvent(
			session.cwd,
			"conv-delta",
			{
				type: "message_delta",
				conversationId: "conv-delta",
				seq: 1,
				messageId: "m-1",
				usage: null,
				assistantMessageEvent: { type: "text_delta", delta: "x" },
			},
			{ local: true },
		);
		session.scheduleThrottledSnapshot();
		vi.advanceTimersByTime(1999);
		expect(emitNow).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(emitNow).toHaveBeenCalledTimes(1);

		// 超过 DELTA_ACTIVE_WINDOW_MS（1500ms）无新 delta 后回落 350ms
		vi.advanceTimersByTime(1600);
		session.scheduleThrottledSnapshot();
		vi.advanceTimersByTime(349);
		expect(emitNow).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(1);
		expect(emitNow).toHaveBeenCalledTimes(2);
	});

	it("acceptPeerConversationUpdate 对活跃会话走节流调度而非全量直刷", () => {
		const calls: string[] = [];
		const session = Object.create(UniversalSession.prototype) as any;
		session.disposed = false;
		session.isConvStreamingLocal = () => false;
		session.cwd = "/tmp/universal-throttle-proj";
		session.activeConvId = "conv-1";
		session.sinks = new Set([{}]);
		session.conversations = new Map();
		session.scheduleThrottledSnapshot = () => calls.push("throttled");
		session.flushSnapshot = () => calls.push("flush");
		session.refreshSessions = async () => {};

		UniversalSession.prototype.acceptPeerConversationUpdate.call(session, session.cwd, "conv-1");

		expect(calls).toEqual(["throttled"]);
	});

	it("syncAgyWakeupForConv 仅末尾追加新消息时不传 forceFull", () => {
		const convId = "conv-throttle-wakeup-1";
		writeTranscript(tempHome, convId, [
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n第一轮\n</USER_REQUEST>",
				created_at: "2026-11-24T10:00:00Z",
			},
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				content: "第一轮回复",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T10:00:10Z",
			},
			{
				step_index: 3,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n第二轮\n</USER_REQUEST>",
				created_at: "2026-11-24T10:01:00Z",
			},
			{
				step_index: 4,
				type: "PLANNER_RESPONSE",
				content: "第二轮回复",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T10:01:10Z",
			},
		]);

		const conv = {
			id: "uconv-throttle-wakeup-1",
			driverSessionId: convId,
			agySyncedStep: 2,
			createdAt: 1,
			updatedAt: 1,
			messages: [
				{
					id: "u-1",
					role: "user",
					content: [{ type: "text", text: "第一轮" }],
					timestamp: Date.parse("2026-11-24T10:00:00Z"),
				},
				{
					id: "a-2",
					role: "assistant",
					content: [{ type: "text", text: "第一轮回复" }],
					timestamp: Date.parse("2026-11-24T10:00:10Z"),
				},
			],
		};

		const flushes: Array<boolean | undefined> = [];
		const fakeSession = {
			conversations: new Map([[conv.id, conv]]),
			activeConvId: conv.id,
			agyWatchers: new Map(),
			agyRollbackSyncSuppressed: new Set(),
			disposed: false,
			currentModel: "gemini-4-neon-medium",
			store: { queueWrite: () => {}, loadConversation: () => conv },
			isConvStreaming: () => false,
			isConvStreamingLocal: () => false,
			flushSnapshot: (forceFull?: boolean) => {
				flushes.push(forceFull);
			},
			refreshSessions: async () => {},
			reconcileAgyStatsFromMessages: (UniversalSession.prototype as unknown as Record<string, unknown>)
				.reconcileAgyStatsFromMessages,
		};
		const syncFn = (
			UniversalSession.prototype as unknown as {
				syncAgyWakeupForConv: (this: unknown, c: unknown, cwd: string, force?: boolean) => boolean;
			}
		).syncAgyWakeupForConv;

		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(true);
		expect(conv.messages).toHaveLength(4);
		expect(flushes).toEqual([undefined]);
	});
});
