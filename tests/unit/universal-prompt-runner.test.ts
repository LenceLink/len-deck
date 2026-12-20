import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UniversalSession, UniversalSessionStore, MockAgentDriver } from "../../server/universal/index.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import { runningCompaction } from "../../server/conversation-delivery.js";
import type { ServerMessage, UiState } from "../../server/protocol.js";

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
		await new Promise((r) => setTimeout(r, 5));
	}
}

describe("universal-prompt-runner 核心执行流", () => {
	let root: string;
	let store: UniversalSessionStore;
	let sentMessages: ServerMessage[];
	let sentPrompts: Array<{ text: string; sink: AgentEventSink; driver: MockAgentDriver }>;
	let session: UniversalSession;

	const makeDriver = (cwd: string) => {
		const drv = new MockAgentDriver(cwd);
		drv.sendPrompt = async (text, _attachments, sink) => {
			sentPrompts.push({ text, sink, driver: drv });
		};
		return drv;
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "universal-prompt-runner-"));
		store = new UniversalSessionStore(root, "mock");
		sentMessages = [];
		sentPrompts = [];
		session = new UniversalSession({
			clientId: "prompt-runner-test",
			cwd: root,
			dataDir: root,
			agentDir: root,
			store,
			driver: makeDriver(root),
			driverFactory: makeDriver,
			send: (msg: ServerMessage) => sentMessages.push(msg),
		});
	});

	afterEach(async () => {
		session.dispose();
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	it("正常执行一轮：创建会话、写入用户/助手消息并收尾清空运行态", async () => {
		const pending = session.prompt("hello runner");
		await waitFor(() => sentPrompts.length === 1);
		expect(sentPrompts[0]!.text).toBe("hello runner");
		expect(session.isStreaming).toBe(true);

		const sink = sentPrompts[0]!.sink;
		sink.onThinkingDelta("思考中");
		sink.onTextDelta("最终回复");
		sink.onToolStart("call-1", "read", { path: "a.txt" });
		sink.onToolEnd("call-1", { output: "ok" });
		sink.onTurnComplete({});
		await pending;

		expect(session.isStreaming).toBe(false);
		const snapshots = sentMessages.filter(
			(m): m is Extract<ServerMessage, { type: "snapshot" | "snapshot_delta" }> =>
				m.type === "snapshot" || m.type === "snapshot_delta",
		);
		expect(snapshots.length).toBeGreaterThan(0);
		const messages = session.activeConv.messages;
		expect(messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("hello runner"))).toBe(true);
		expect(messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("最终回复"))).toBe(true);
		expect(messages.some((m) => m.role === "toolResult" && m.toolCallId === "call-1")).toBe(true);
	});

	it("流式期间 _queue=true 进入 followUp 队列且不打断当前回合", async () => {
		const pending = session.prompt("running task");
		await waitFor(() => sentPrompts.length === 1);

		await session.prompt("queued next", undefined, true);
		expect(sentPrompts.length).toBe(1);
		expect(session.isStreaming).toBe(true);

		const last = [...sentMessages].reverse().find((m) => m.type === "snapshot");
		const state = last && last.type === "snapshot" ? (last.state as UiState) : null;
		expect(state?.queue.followUp).toEqual(["queued next"]);

		sentPrompts[0]!.sink.onTextDelta("done");
		sentPrompts[0]!.sink.onTurnComplete({});
		await pending;
		// 当前回合结束后 followUp 自动出队续跑
		await waitFor(() => sentPrompts.length === 2);
		expect(sentPrompts[1]!.text).toBe("queued next");
		sentPrompts[1]!.sink.onTextDelta("second done");
		sentPrompts[1]!.sink.onTurnComplete({});
		await waitFor(() => !session.isStreaming);
		expect(session.isStreaming).toBe(false);
	});

	it("压缩门关闭时停泊入队并回发 prompt_queued，不触达驱动", async () => {
		const conv = session.activeConv;
		conv.compaction = runningCompaction("manual", Date.now());
		await session.prompt("while compacting");

		expect(sentPrompts.length).toBe(0);
		const queued = sentMessages.find((m) => m.type === "prompt_queued");
		expect(queued).toBeDefined();
		expect(session.isStreaming).toBe(false);
	});

	it("驱动异常时发错误通知与 prompt_rejected，并收尾运行态", async () => {
		const drv = makeDriver(root);
		drv.sendPrompt = async () => {
			throw new Error("driver exploded");
		};
		const local = new UniversalSession({
			clientId: "prompt-runner-error",
			cwd: root,
			dataDir: root,
			agentDir: root,
			store,
			driver: drv,
			driverFactory: makeDriver,
			send: (msg: ServerMessage) => sentMessages.push(msg),
		});
		try {
			await local.prompt("boom", undefined, false, "client-turn-1");
			expect(local.isStreaming).toBe(false);
			expect(
				sentMessages.some(
					(m) => m.type === "prompt_rejected" && m.clientTurnId === "client-turn-1" && m.text === "boom",
				),
			).toBe(true);
			expect(
				sentMessages.some((m) => m.type === "notice" && m.level === "error" && m.text.includes("驱动执行异常")),
			).toBe(true);
		} finally {
			local.dispose();
		}
	});

	it("applyTurnModel 切模型抛错时记录告警并向当前前台会话发 warning notice", async () => {
		const drv = makeDriver(root);
		drv.setModel = async () => {
			throw new Error("model switch denied");
		};
		const localMsgs: ServerMessage[] = [];
		const local = new UniversalSession({
			clientId: "prompt-runner-model-err",
			cwd: root,
			dataDir: root,
			agentDir: root,
			store,
			driver: drv,
			driverFactory: makeDriver,
			send: (msg: ServerMessage) => localMsgs.push(msg),
		});
		try {
			await local.applyTurnModel({ model: "broken-model" } as any, drv, () => true);
			expect(
				localMsgs.some(
					(m) => m.type === "notice" && m.level === "warning" && m.text.includes("模型切换失败（broken-model）"),
				),
			).toBe(true);
		} finally {
			local.dispose();
		}
	});

	it("sink.onToolStart 仅在 agy 编码模式驱动下注册延迟 usage 补查，非编码模式不触发", async () => {
		const runCase = async (driverId: "agy-acp" | "agy-quick") => {
			let delayedCalls = 0;
			let callsBeforeComplete = 0;
			const drv = makeDriver(root);
			(drv as { id: string }).id = driverId;
			let capturedSink: AgentEventSink | null = null;
			drv.sendPrompt = async (_sid, _text, sink) => {
				capturedSink = sink;
				sink.onToolStart("call-1", "bash", { command: "echo hi" });
				await new Promise((r) => setTimeout(r, 220));
				callsBeforeComplete = delayedCalls;
				sink.onTurnComplete({});
			};
			const local = new UniversalSession({
				clientId: `prompt-runner-usage-${driverId}`,
				cwd: root,
				dataDir: root,
				agentDir: root,
				store,
				driver: drv,
				driverFactory: () => drv,
				send: () => {},
			});
			local.refreshLiveRequestUsage = (_turn, _conv, allowFileFallback) => {
				if (allowFileFallback) delayedCalls++;
				return false;
			};
			try {
				await local.prompt("check usage");
				expect(capturedSink).not.toBeNull();
				return callsBeforeComplete;
			} finally {
				local.dispose();
			}
		};

		expect(await runCase("agy-acp")).toBeGreaterThanOrEqual(1);
		expect(await runCase("agy-quick")).toBe(0);
	});
});
