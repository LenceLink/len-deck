import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
	BaseAgentDriver,
	UniversalSession,
	UniversalSessionStore,
	type AgentCapabilities,
	type AgentEventSink,
} from "../../server/universal/index.js";
import type { ServerMessage } from "../../server/protocol.js";

type ConversationsMessage = Extract<ServerMessage, { type: "conversations" }>;

/** 阻塞式驱动：sendPrompt 挂起到 finishTurn()，用于稳定复现「流式中排队 + 切走」 */
class BlockingDriver extends BaseAgentDriver {
	readonly id = "mock";
	readonly name = "Blocking Mock";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: false,
		supportsHistoryEdit: false,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
	};
	private waiting: Array<{ sink: AgentEventSink; release: () => void }> = [];

	async createSession(): Promise<string> {
		return `blocking-session-${this.waiting.length + 1}`;
	}

	async resumeSession(_sessionId: string): Promise<void> {}

	async abort(): Promise<void> {
		for (const item of this.waiting.splice(0)) item.release();
	}

	dispose(): void {
		for (const item of this.waiting.splice(0)) item.release();
	}

	async sendPrompt(prompt: string, _attachments: undefined, sink: AgentEventSink): Promise<void> {
		sink.onTextDelta(`reply:${prompt}`);
		await new Promise<void>((release) => this.waiting.push({ sink, release }));
	}

	/** 让当前阻塞的回合正常收尾（触发 onTurnComplete → finalizeTurn） */
	finishTurn(): void {
		const item = this.waiting.shift();
		if (!item) throw new Error("没有等待中的回合");
		item.sink.onTurnComplete({ model: "blocking-model" });
		item.release();
	}

	get pendingTurns(): number {
		return this.waiting.length;
	}
}

async function waitFor(predicate: () => boolean, what: string, timeout = 3000): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < timeout) {
		if (predicate()) return;
		await sleep(10);
	}
	throw new Error(`等待超时：${what}`);
}

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	}
});

describe("universal 排队续跑的完成边沿", () => {
	it("排队期间摘要带 completionPending，只有后台续跑轮真正结束才产生一次完成边沿", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-universal-queue-"));
		dirs.push(dir);
		const store = new UniversalSessionStore(dir, "mock");
		const frames: ServerMessage[] = [];
		const driver = new BlockingDriver(dir);
		const session = new UniversalSession({
			clientId: "queue-completion-test",
			cwd: dir,
			send: (msg) => frames.push(msg),
			store,
			driver,
			driverFactory: () => driver,
		});

		const convStates = (convId: string) =>
			frames
				.filter((msg): msg is ConversationsMessage => msg.type === "conversations")
				.map((msg) => {
					const conv = msg.conversations.find((c) => c.id === convId);
					return { isStreaming: conv?.isStreaming, completionPending: conv?.completionPending };
				});

		try {
			await session.newChat();
			const convA = session.activeConversationId();
			void session.prompt("第一轮");
			await waitFor(() => session.isConvStreamingLocal(convA) && driver.pendingTurns > 0, "第一轮开始");

			// 流式中排队：摘要必须立刻带上 completionPending（否则客户端会提前判定完成）
			await session.prompt("排队续跑", undefined, true);
			await session.refreshSessions();
			expect(convStates(convA).at(-1)).toEqual({ isStreaming: true, completionPending: true });

			// 切走到新会话后结束第一轮：排队轮还没跑，不能出现「已完成」的边沿
			await session.newChat();
			driver.finishTurn();
			await waitFor(() => driver.pendingTurns > 0, "后台续跑轮开始");
			const afterFirstRound = convStates(convA);
			expect(afterFirstRound).toContainEqual({ isStreaming: false, completionPending: true });
			expect(afterFirstRound.at(-1)).toEqual({ isStreaming: true, completionPending: false });

			// 后台续跑轮真正结束：这是唯一一次完成边沿
			driver.finishTurn();
			await waitFor(() => !session.isConvStreamingLocal(convA), "后台轮结束");
			expect(convStates(convA).at(-1)).toEqual({ isStreaming: false, completionPending: false });

			let completionEdges = 0;
			let prevRunning = false;
			for (const state of convStates(convA)) {
				const running = Boolean(state.isStreaming || state.completionPending);
				if (prevRunning && !running) completionEdges += 1;
				prevRunning = running;
			}
			expect(completionEdges).toBe(1);
		} finally {
			session.dispose();
		}
	});
});
