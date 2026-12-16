import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UniversalSession, UniversalSessionStore, MockAgentDriver } from "../../server/universal/index.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { PromptAttachment, ServerMessage, UiState } from "../../server/protocol.js";
import { uploadsRoot } from "../../server/uploads.js";

describe("UniversalSession background followUp queue drain", () => {
	let dir: string;
	let session: UniversalSession;
	let store: UniversalSessionStore;
	let ui: UiState | null;
	let sentPrompts: Array<{ text: string; cwd: string; sink: AgentEventSink }>;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "universal-followup-"));
		store = new UniversalSessionStore(dir, "mock");
		ui = null;
		sentPrompts = [];
		const makeDriver = (cwd: string) => {
			const drv = new MockAgentDriver(cwd);
			drv.sendPrompt = async (text, _attachments, sink) => {
				sentPrompts.push({ text, cwd, sink });
			};
			return drv;
		};
		session = new UniversalSession({
			clientId: "followup-test",
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			store,
			driver: makeDriver(dir),
			driverFactory: makeDriver,
			send: (wire: ServerMessage) => {
				if (wire.type === "snapshot") ui = wire.state;
			},
		});
	});

	afterEach(async () => {
		session.dispose();
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	it("drains followUp queue automatically when a detached background turn completes", async () => {
		// 1. 会话 A 开始第一轮生成
		const p1 = session.prompt("first task");
		await viWait(() => sentPrompts.length === 1);
		const convA = session.activeConversationId();

		// 2. 在生成期间将 Q1 加入排队
		await session.prompt("queued follow-up question", undefined, true);
		expect(ui?.queue.followUp).toEqual(["queued follow-up question"]);

		// 3. 切到新会话 B，触发会话 A 挂入后台 (bgTurns)
		await session.newChat();
		expect(session.activeConversationId()).not.toBe(convA);

		// 4. 在新会话 B 中发起一个请求，确保 A 已完全处于 !isFg 后台状态
		const pB = session.prompt("task in B");
		await viWait(() => sentPrompts.length === 2);

		// 5. 结束会话 A 的第一轮后台任务
		sentPrompts[0].sink.onTextDelta("answer 1");
		sentPrompts[0].sink.onTurnComplete();
		await p1;

		// 6. 断言：会话 A 的排队消息应自动出队并在后台触发下一次 prompt
		await viWait(() => sentPrompts.length === 3);
		expect(sentPrompts[2].text).toBe("queued follow-up question");
		expect(sentPrompts[2].cwd).toBe(dir);

		// 7. 结束排队消息的回复后，队列应彻底清空
		sentPrompts[2].sink.onTextDelta("answer 2");
		sentPrompts[2].sink.onTurnComplete();

		// 切回会话 A 验证状态与消息历史
		await session.switchConversation(convA);
		expect(ui?.queue.followUp).toEqual([]);
		expect(
			ui?.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("queued follow-up question")),
		).toBe(true);
		expect(ui?.messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("answer 2"))).toBe(
			true,
		);

		// 清理 B
		sentPrompts[1].sink.onTurnComplete();
		await pB;
	});

	it("allows peer viewers to send followUp prompts and abort an active turn without readOnly lock", async () => {
		const convA = session.activeConversationId();
		const p1 = session.prompt("owner task");
		await viWait(() => sentPrompts.length === 1);

		let viewerUi = null as UiState | null;
		const viewerStore = new UniversalSessionStore(dir, "mock");
		const viewer = new UniversalSession({
			clientId: "viewer-client",
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			store: viewerStore,
			driver: new MockAgentDriver(dir),
			initialConvId: convA,
			send: (wire: ServerMessage) => {
				if (wire.type === "snapshot") viewerUi = wire.state;
			},
			findStreamingPeer: () => session,
		});

		try {
			await viewer.switchConversation(convA);
			expect(viewerUi?.sharedConversation).toEqual({
				owner: "followup-test",
				conversationId: convA,
			});
			expect(viewerUi?.sharedConversation?.readOnly).toBeUndefined();

			await viewer.prompt("peer follow-up", undefined, true);
			expect(ui?.queue.followUp).toEqual(["peer follow-up"]);

			await viewer.abort();
			expect(session.isStreaming).toBe(false);
			await p1;
		} finally {
			viewer.dispose();
		}
	});

	it("回合末尾落位插话后立即结束，不误报“本轮未收到模型任何输出”且不落盘空 error 助手消息", async () => {
		const notices: Array<{ level: string; message: string }> = [];
		const drv = new MockAgentDriver(dir);
		drv.sendPrompt = async (text, _attachments, sink) => {
			sentPrompts.push({ text, cwd: dir, sink });
		};
		drv.steerTurn = async (_sid, text) => {
			sentPrompts[0]?.sink.onUserMessageChunk?.(text);
			return { ok: true };
		};

		const localSession = new UniversalSession({
			clientId: "tail-steer-test",
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			store: new UniversalSessionStore(dir, "mock"),
			driver: drv,
			send: (wire: ServerMessage) => {
				if (wire.type === "snapshot") ui = wire.state;
				if (wire.type === "notice") notices.push({ level: wire.level, message: wire.text });
			},
		});

		try {
			const p1 = localSession.prompt("首轮问题");
			await viWait(() => sentPrompts.length === 1);
			sentPrompts[0].sink.onTextDelta("首轮实质回复");
			// 回合末尾落位用户插话，随后驱动直接结束本轮
			sentPrompts[0].sink.onUserMessageChunk?.("末尾插话");
			sentPrompts[0].sink.onTurnComplete({ stopReason: "end_turn" });
			await p1;

			expect(notices.some((n) => n.level === "error" && n.message.includes("未收到模型任何输出"))).toBe(false);
			const msgs = ui?.messages ?? [];
			expect(msgs.some((m) => m.role === "assistant" && m.stopReason === "error")).toBe(false);
			expect(msgs.some((m) => m.role === "user" && JSON.stringify(m.content).includes("末尾插话"))).toBe(true);
		} finally {
			localSession.dispose();
		}
	});

	it("流式期间排队 followUp 后 abort，排队消息保留在队列中不被静默吞掉", async () => {
		const p1 = session.prompt("running task");
		await viWait(() => sentPrompts.length === 1);

		await session.prompt("queued after abort", undefined, true);
		expect(ui?.queue.followUp).toEqual(["queued after abort"]);

		await session.abort();
		await p1;
		await new Promise((r) => setTimeout(r, 30));

		// 不应启动第二轮，且排队消息仍保留在 followUp 队列中
		expect(sentPrompts.length).toBe(1);
		expect(ui?.queue.followUp).toEqual(["queued after abort"]);
	});

	it("steer 迟到拒绝或 steerTurn 抛异常时自动降级回 followUp 队列，不丢失消息", async () => {
		const drv = new MockAgentDriver(dir);
		let steerCalls = 0;
		drv.sendPrompt = async (text, _attachments, sink) => {
			sentPrompts.push({ text, cwd: dir, sink });
		};
		drv.steerTurn = async () => {
			steerCalls += 1;
			if (steerCalls === 1) {
				throw new Error("rpc socket closed");
			}
			return { ok: true };
		};

		const localSession = new UniversalSession({
			clientId: "steer-fallback-test",
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			store: new UniversalSessionStore(dir, "mock"),
			driver: drv,
			send: (wire: ServerMessage) => {
				if (wire.type === "snapshot") ui = wire.state;
			},
		});

		try {
			// 先将延迟置 0 以便立即触发 commitSteerItem
			const s = localSession as unknown as {
				turn: { driverSessionId: string | null } | null;
				commitSteerItem: (turn: unknown, id: string) => Promise<void>;
			};
			const p1 = localSession.prompt("task 1");
			await viWait(() => sentPrompts.length === 1);
			if (s.turn) s.turn.driverSessionId = "sid-mock-1";

			// 1) steerTurn 抛异常 -> 捕获并自动降级为 followUp
			await localSession.prompt("steer throws");
			const steerId1 = ui?.queue.entries?.steering?.[0]?.id;
			expect(steerId1).toBeTruthy();
			await s.commitSteerItem(s.turn, steerId1!);
			expect(ui?.queue.followUp).toContain("steer throws");

			// 2) steerTurn 已被确认但随后迟到拒绝 -> 通过 onSteerRejected 降级回 followUp
			await localSession.prompt("steer late reject");
			const steerId2 = ui?.queue.entries?.steering?.[0]?.id;
			expect(steerId2).toBeTruthy();
			await s.commitSteerItem(s.turn, steerId2!);
			sentPrompts[0].sink.onSteerRejected?.("steer late reject", "late busy");
			expect(ui?.queue.followUp).toEqual(["steer throws", "steer late reject"]);

			// 结束本轮，清理
			sentPrompts[0].sink.onTextDelta("done");
			sentPrompts[0].sink.onTurnComplete();
			await p1;
		} finally {
			localSession.dispose();
		}
	});

	it("连续插话两条且第二条已提交但刚好撞上会话正常结束时，自动转入 followUp 并依次运行（含后续排队消息）", async () => {
		const drv = new MockAgentDriver(dir);
		drv.sendPrompt = async (text, _attachments, sink) => {
			sentPrompts.push({ text, cwd: dir, sink });
		};
		drv.steerTurn = async () => ({ ok: true });

		const localSession = new UniversalSession({
			clientId: "steer-end-race-test",
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			store: new UniversalSessionStore(dir, "mock"),
			driver: drv,
			send: (wire: ServerMessage) => {
				if (wire.type === "snapshot") ui = wire.state;
			},
		});

		try {
			const s = localSession as unknown as {
				turn: { driverSessionId: string | null } | null;
				commitSteerItem: (turn: unknown, id: string) => Promise<void>;
			};
			const p1 = localSession.prompt("task 1");
			await viWait(() => sentPrompts.length === 1);
			if (s.turn) s.turn.driverSessionId = "sid-mock-race";

			// 第一条插话：已提交且被引擎回流消费
			await localSession.prompt("steer 1");
			const steerId1 = ui?.queue.entries?.steering?.[0]?.id;
			expect(steerId1).toBeTruthy();
			await s.commitSteerItem(s.turn, steerId1!);
			sentPrompts[0].sink.onTextDelta("part 1");
			sentPrompts[0].sink.onUserMessageChunk?.("steer 1");

			// 第二条插话：已提交但刚好撞上本轮结束，引擎未回流 user_message_chunk
			await localSession.prompt("steer 2");
			const steerId2 = ui?.queue.entries?.steering?.[0]?.id;
			expect(steerId2).toBeTruthy();
			await s.commitSteerItem(s.turn, steerId2!);

			// 再追加一条显式排队消息，验证顺序为 steer 2 -> queued 3
			await localSession.prompt("queued 3", undefined, true);
			expect(ui?.queue.followUp).toEqual(["queued 3"]);

			// 本轮正常结束：steer 2 应自动作为下一轮立即启动，queued 3 留在排队队列
			sentPrompts[0].sink.onTextDelta("part 2");
			sentPrompts[0].sink.onTurnComplete();
			await p1;

			await viWait(() => sentPrompts.length === 2);
			expect(sentPrompts[1].text).toBe("steer 2");
			expect(ui?.queue.followUp).toEqual(["queued 3"]);

			// 第二轮结束后，queued 3 自动接力启动
			sentPrompts[1].sink.onTextDelta("reply 2");
			sentPrompts[1].sink.onTurnComplete();

			await viWait(() => sentPrompts.length === 3);
			expect(sentPrompts[2].text).toBe("queued 3");
			sentPrompts[2].sink.onTextDelta("reply 3");
			sentPrompts[2].sink.onTurnComplete();
		} finally {
			localSession.dispose();
		}
	});

	it("未满缓冲窗的插话撞上本轮提前结束时，保留剩余缓冲时间允许撤回", async () => {
		const drv = new MockAgentDriver(dir);
		drv.sendPrompt = async (text, _attachments, sink) => {
			sentPrompts.push({ text, cwd: dir, sink });
		};
		drv.steerTurn = async () => ({ ok: true });

		const localSession = new UniversalSession({
			clientId: "steer-grace-window-test",
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			store: new UniversalSessionStore(dir, "mock"),
			driver: drv,
			send: (wire: ServerMessage) => {
				if (wire.type === "snapshot") ui = wire.state;
			},
		});
		try {
			const p1 = localSession.prompt("first");
			await viWait(() => sentPrompts.length === 1);

			// 回复生成中发一条插话（默认 1.5s 缓冲窗内，尚未 committed）
			await localSession.prompt("cancel me");
			const steerId = ui?.queue.entries?.steering?.[0]?.id;
			expect(steerId).toBeTruthy();

			// 本轮在 1.5s 内立刻正常结束：插话转入 followUp 但保留剩余缓冲，不应立即发出
			sentPrompts[0].sink.onTextDelta("done quickly");
			sentPrompts[0].sink.onTurnComplete();
			await p1;

			expect(sentPrompts.length).toBe(1);
			expect(ui?.queue.followUp).toEqual(["cancel me"]);

			// 在剩余缓冲时间内撤回/删除成功，后续不会再发出
			const removed = localSession.removeQueued("followUp", "cancel me", 0, steerId);
			expect(removed).toBe(true);
			expect(ui?.queue.followUp).toEqual([]);
		} finally {
			localSession.dispose();
		}
	});

	it("插话携带本地文件附件时，提交前物化并让附件卡片带可预览 path", async () => {
		const drv = new MockAgentDriver(dir);
		let steerAttachments: PromptAttachment[] | undefined;
		drv.sendPrompt = async (text, _attachments, sink) => {
			sentPrompts.push({ text, cwd: dir, sink });
		};
		drv.steerTurn = async (_sid, text, attachments) => {
			steerAttachments = attachments;
			sentPrompts[0]?.sink.onUserMessageChunk?.(text);
			return { ok: true };
		};

		const localSession = new UniversalSession({
			clientId: "steer-attachment-test",
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			store: new UniversalSessionStore(dir, "mock"),
			driver: drv,
			send: (wire: ServerMessage) => {
				if (wire.type === "snapshot") ui = wire.state;
			},
		});

		try {
			const s = localSession as unknown as {
				turn: { driverSessionId: string | null } | null;
				commitSteerItem: (turn: unknown, id: string) => Promise<void>;
			};
			const p1 = localSession.prompt("task 1");
			await viWait(() => sentPrompts.length === 1);
			if (s.turn) s.turn.driverSessionId = "sid-steer-attachment";

			const payload = Buffer.from("fake-video-bytes");
			await localSession.prompt("插话发视频", [
				{
					path: "",
					name: "VID_demo.mp4",
					fileData: payload.toString("base64"),
					size: payload.length,
					mimeType: "video/mp4",
				},
			]);
			const steerId = ui?.queue.entries?.steering?.[0]?.id;
			expect(steerId).toBeTruthy();
			await s.commitSteerItem(s.turn, steerId!);

			// 驱动收到已物化的附件：有 uploadPath、已剥离 base64，且文件真实落盘
			const uploadPath = steerAttachments?.[0]?.uploadPath;
			expect(uploadPath).toBeTruthy();
			expect(uploadPath!.startsWith(uploadsRoot(dir))).toBe(true);
			expect(steerAttachments?.[0]?.fileData).toBeUndefined();
			expect(readFileSync(uploadPath!, "utf8")).toBe("fake-video-bytes");

			// 会话里的附件卡片 details.path 指向落盘文件，前端可点击预览
			await viWait(() => (ui?.messages ?? []).some((m) => m.role === "custom" && m.customType === "file"));
			const card = (ui?.messages ?? []).find((m) => m.role === "custom" && m.customType === "file");
			expect((card?.details as { path?: string } | undefined)?.path).toBe(uploadPath);

			sentPrompts[0].sink.onTextDelta("done");
			sentPrompts[0].sink.onTurnComplete();
			await p1;
		} finally {
			localSession.dispose();
		}
	});
});

async function viWait(pred: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!pred()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await new Promise((r) => setTimeout(r, 10));
	}
}
