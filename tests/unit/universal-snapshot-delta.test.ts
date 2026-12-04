import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockAgentDriver, UniversalSession, UniversalSessionStore } from "../../server/universal/index.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { ServerMessage } from "../../server/protocol.js";

describe("UniversalSession incremental snapshot_delta", () => {
	let dir: string;
	let store: UniversalSessionStore;
	let driver: MockAgentDriver;
	let session: UniversalSession;
	let frames: ServerMessage[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "universal-snap-delta-"));
		store = new UniversalSessionStore(dir);
		driver = new MockAgentDriver(dir);
		frames = [];
		session = new UniversalSession({
			clientId: "snap-delta-test",
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			store,
			driver,
			send: (wire) => {
				frames.push(structuredClone(wire));
			},
		});
	});

	afterEach(async () => {
		session.dispose();
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	it("emits snapshot_delta on message append and falls back to full snapshot on forceFull, attachSink, or in-place mutation", async () => {
		let sink!: AgentEventSink;
		let finish!: () => void;
		let startedResolve!: () => void;
		const started = new Promise<void>((r) => {
			startedResolve = r;
		});
		const done = new Promise<void>((r) => {
			finish = r;
		});
		vi.spyOn(driver, "sendPrompt").mockImplementation(async (_text, _attachments, events) => {
			sink = events;
			startedResolve();
			await done;
		});

		const pending = session.prompt("hello world");
		await started;

		// 1. 构造时已下发初始全量 snapshot（messages 为空），prompt 时已走 snapshot_delta 追加用户消息
		const initialSnaps = frames.filter((f): f is Extract<ServerMessage, { type: "snapshot" }> => f.type === "snapshot");
		expect(initialSnaps.length).toBeGreaterThanOrEqual(1);
		const promptDeltas = frames.filter(
			(f): f is Extract<ServerMessage, { type: "snapshot_delta" }> => f.type === "snapshot_delta",
		);
		expect(promptDeltas.length).toBeGreaterThanOrEqual(1);
		const lastPromptDelta = promptDeltas[promptDeltas.length - 1];
		expect(lastPromptDelta.appended.some((m) => m.role === "user")).toBe(true);

		// 2. 工具结果追加后刷新快照，应下发 snapshot_delta 且仅携带新增消息
		frames = [];
		sink.onToolEnd("call-1", { output: "ok-v1" });
		session.flushSnapshot();
		const deltas1 = frames.filter(
			(f): f is Extract<ServerMessage, { type: "snapshot_delta" }> => f.type === "snapshot_delta",
		);
		expect(deltas1.length).toBe(1);
		expect(deltas1[0].baseRev).toBe(lastPromptDelta.rev);
		expect(deltas1[0].appended.length).toBe(1);
		expect((deltas1[0].appended[0] as { toolCallId?: string }).toolCallId).toBe("call-1");

		// 3. 原地更新同一 toolCallId 的结果，必须降级为全量 snapshot，防止前端漏更新
		frames = [];
		sink.onToolEnd("call-1", { output: "ok-v2" });
		session.flushSnapshot();
		const snapsAfterMutate = frames.filter(
			(f): f is Extract<ServerMessage, { type: "snapshot" }> => f.type === "snapshot",
		);
		expect(snapsAfterMutate.length).toBe(1);
		expect(
			snapsAfterMutate[0].state.messages.some(
				(m) =>
					m.role === "toolResult" &&
					m.toolCallId === "call-1" &&
					m.content[0]?.type === "text" &&
					m.content[0].text === "ok-v2",
			),
		).toBe(true);

		// 4. 新客户端 attachSink 必须强制下发全量 snapshot
		frames = [];
		const peerFrames: ServerMessage[] = [];
		session.attachSink((m) => peerFrames.push(structuredClone(m)));
		expect(peerFrames.some((f) => f.type === "snapshot")).toBe(true);
		expect(peerFrames.some((f) => f.type === "snapshot_delta")).toBe(false);

		finish();
		await pending;
	});
});
