import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UniversalSession, UniversalSessionStore, MockAgentDriver } from "../../server/universal/index.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { ServerMessage, UiState } from "../../server/protocol.js";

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
});

async function viWait(pred: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!pred()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await new Promise((r) => setTimeout(r, 10));
	}
}
