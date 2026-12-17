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

/** 阻塞式驱动：sendPrompt 挂起到 finishTurn()，用于验证流式期间服务端主动推送运行态 */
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

describe("universal 前台轮次运行态推送", () => {
	it("已有会话在前台发消息后立即推送 isStreaming/rowKind=open 的 conversations 帧，无需等轮次结束", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-universal-fg-running-"));
		dirs.push(dir);
		const store = new UniversalSessionStore(dir, "mock");
		const frames: ServerMessage[] = [];
		const driver = new BlockingDriver(dir);
		const session = new UniversalSession({
			clientId: "fg-running-test",
			cwd: dir,
			send: (msg) => frames.push(msg),
			store,
			driver,
			driverFactory: () => driver,
		});

		try {
			await session.newChat();
			const convId = session.activeConversationId();

			// 第一轮：跑完并等结束帧落地，使该会话已有历史记录
			void session.prompt("第一轮");
			await waitFor(() => driver.pendingTurns > 0, "第一轮开始");
			driver.finishTurn();
			await waitFor(() => !session.isConvStreamingLocal(convId), "第一轮结束");
			await session.refreshSessions();
			frames.length = 0;

			// 第二轮（已有会话，非新建）：不手动调 refreshSessions，验证服务端主动推送运行态
			void session.prompt("第二轮");
			await waitFor(() => driver.pendingTurns > 0, "第二轮开始");
			const convFrames = frames.filter((msg): msg is ConversationsMessage => msg.type === "conversations");
			const latest = convFrames.at(-1)?.conversations.find((c) => c.id === convId);
			expect(latest).toMatchObject({ isStreaming: true, rowKind: "open" });
		} finally {
			session.dispose();
		}
	});
});
