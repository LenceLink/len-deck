import { mkdtempSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UniversalSession, UniversalSessionStore, MockAgentDriver } from "../../server/universal/index.js";
import { ClientStateStore } from "../../server/client-state.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { ServerMessage } from "../../server/protocol.js";

/** 轮询等待条件成立，避免依赖固定 sleep */
async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
		await new Promise((r) => setTimeout(r, 5));
	}
}

describe("UniversalSession setCwd / 切换会话不误中止运行中会话", () => {
	let root: string;
	let dirA: string;
	let dirB: string;
	let session: UniversalSession;
	let store: UniversalSessionStore;
	let stateStore: ClientStateStore;
	let sentPrompts: Array<{ text: string; cwd: string; sink: AgentEventSink; driver: MockAgentDriver }>;
	let abortSpies: Array<{ driver: MockAgentDriver; abort: ReturnType<typeof vi.spyOn> }>;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "universal-setcwd-"));
		dirA = join(root, "a");
		dirB = join(root, "b");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });
		store = new UniversalSessionStore(root, "mock");
		stateStore = new ClientStateStore(join(root, "client-state.json"));
		stateStore.remember("setcwd-test", dirA, { promote: false });
		sentPrompts = [];
		abortSpies = [];
		const makeDriver = (cwd: string) => {
			const drv = new MockAgentDriver(cwd);
			// 覆写 sendPrompt：捕获 sink 由测试控制回合结束时机，并记录 abort 调用
			drv.sendPrompt = async (text, _attachments, sink) => {
				sentPrompts.push({ text, cwd, sink, driver: drv });
			};
			const abortSpy = vi.spyOn(drv, "abort");
			abortSpies.push({ driver: drv, abort: abortSpy });
			return drv;
		};
		session = new UniversalSession({
			clientId: "setcwd-test",
			cwd: dirA,
			dataDir: root,
			agentDir: root,
			store,
			stateStore,
			driver: makeDriver(dirA),
			driverFactory: makeDriver,
			send: (_wire: ServerMessage) => {},
		});
	});

	afterEach(async () => {
		session.dispose();
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	it("同目录 setCwd 直接忽略，不中止前台运行中的轮次", async () => {
		const p = session.prompt("task in A");
		await waitFor(() => sentPrompts.length === 1);
		const entry = sentPrompts[0];

		await session.setCwd(dirA);
		expect(session.isStreaming).toBe(true);
		expect(abortSpies.every((s) => s.abort.mock.calls.length === 0)).toBe(true);

		entry.sink.onTurnComplete();
		await p;
	});

	it("前台轮次结束时应把用户正在查看的后台运行会话接回前台", async () => {
		const pA = session.prompt("task A");
		await waitFor(() => sentPrompts.length === 1);
		const convA = session.activeConversationId();
		await store.flush();

		// 新建会话 B，A 挂入后台；B 在前台流式
		await session.newChat();
		const pB = session.prompt("task B");
		await waitFor(() => sentPrompts.length === 2);

		// 用户切回仍在后台运行的 A（前台 B 仍在流式）
		await session.switchConversation(convA);
		expect(session.activeConversationId()).toBe(convA);

		// 前台 B 完成：A 应被接回前台继续流式，而不是留下 activeConvId=A 但 isStreaming=false 的错位状态
		sentPrompts[1].sink.onTurnComplete();
		await pB;
		expect(session.isStreaming).toBe(true);
		expect(session.activeConversationId()).toBe(convA);

		// 此时切项目（setCwd 到其他目录）：A 应转入后台继续运行，绝不能被 abort
		await session.setCwd(dirB);
		expect(abortSpies.every((s) => s.abort.mock.calls.length === 0)).toBe(true);

		// 切回 A 项目后 A 仍在运行（未中止）
		await session.switchConversation(convA);
		expect(session.isStreaming).toBe(true);
		expect(session.activeConversationId()).toBe(convA);

		sentPrompts[0].sink.onTurnComplete();
		await pA;
	});

	it("跨目录 setCwd 在无前台流式时不中止后台运行中的会话", async () => {
		const pA = session.prompt("task A");
		await waitFor(() => sentPrompts.length === 1);
		const convA = session.activeConversationId();
		await store.flush();

		// A 挂入后台，前台停在新建的空白会话（无流式）
		await session.newChat();

		await session.setCwd(dirB);
		expect(abortSpies.every((s) => s.abort.mock.calls.length === 0)).toBe(true);

		// 切回 A 所在项目仍能接回运行中的 A
		await session.switchConversation(convA);
		expect(session.isStreaming).toBe(true);
		expect(session.activeConversationId()).toBe(convA);

		sentPrompts[0].sink.onTurnComplete();
		await pA;
	});
});
