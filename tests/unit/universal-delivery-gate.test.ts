import { mkdtempSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UniversalSession, UniversalSessionStore, MockAgentDriver } from "../../server/universal/index.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import { sendTurnPrompt, steerTurnDriver, guardDriver } from "../../server/universal/universal-delivery-host.js";
import { isRetiredTarget, SessionRetiredError } from "../../server/session-turns.js";
import type { PromptAttachment, ServerMessage } from "../../server/protocol.js";

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
		await new Promise((r) => setTimeout(r, 5));
	}
}

describe("Universal 统一投递门（switchingProject / abortPromise / dispose / 退役喂轮）", () => {
	let root: string;
	let dirA: string;
	let dirB: string;
	let store: UniversalSessionStore;
	let sentMessages: ServerMessage[];
	let sentPrompts: Array<{ text: string; cwd: string; sink: AgentEventSink; driver: MockAgentDriver }>;
	let session: UniversalSession;

	const makeDriver = (cwd: string) => {
		const drv = new MockAgentDriver(cwd);
		drv.sendPrompt = async (text, _attachments, sink) => {
			sentPrompts.push({ text, cwd, sink, driver: drv });
		};
		return drv;
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "universal-delivery-gate-"));
		dirA = join(root, "a");
		dirB = join(root, "b");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });
		store = new UniversalSessionStore(root, "mock");
		sentMessages = [];
		sentPrompts = [];
		session = new UniversalSession({
			clientId: "delivery-gate",
			cwd: dirA,
			dataDir: root,
			agentDir: root,
			store,
			driver: makeDriver(dirA),
			driverFactory: makeDriver,
			send: (msg: ServerMessage) => sentMessages.push(msg),
		});
	});

	afterEach(async () => {
		session.dispose();
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	it("switchingProject 窗口入站消息 park + prompt_queued 回执，门开自动排空", async () => {
		// 目标项目预置一个带 lastModel 的历史会话，使 setCwd 进入 restoreConversationModel 异步窗口
		await store.saveConversation(dirB, {
			id: "conv-b",
			title: "B conv",
			lastModel: "mock-model-v1",
			createdAt: 1,
			updatedAt: 2,
			messages: [
				{ id: "m1", role: "assistant", content: [{ type: "text", text: "hi" }], model: "mock-model-v1", timestamp: 2 },
			],
		});
		let releaseRestore!: () => void;
		const restoreBlocked = new Promise<void>((resolve) => {
			releaseRestore = resolve;
		});
		const originalRestore = (session as any).restoreConversationModel.bind(session);
		vi.spyOn(session as any, "restoreConversationModel").mockImplementation(async (conv: any, opts?: any) => {
			await restoreBlocked;
			return originalRestore(conv, opts);
		});

		const switchPromise = session.setCwd(dirB);
		await waitFor(() => (session as any).switchingProject === true);
		await waitFor(() => session.activeConversationId() === "conv-b");

		await session.prompt("during switching");
		expect(sentPrompts).toHaveLength(0);
		expect(
			sentMessages.some(
				(m) => m.type === "prompt_queued" && m.conversationId === "conv-b" && m.text === "during switching",
			),
		).toBe(true);

		releaseRestore();
		await switchPromise;
		await waitFor(() => sentPrompts.length === 1);
		expect(sentPrompts[0]!.text).toBe("during switching");
		expect(sentPrompts[0]!.cwd).toBe(dirB);
	});

	it("abortPromise 窗口入站消息 park，abort 收尾后自动排空", async () => {
		const pFirst = session.prompt("first task");
		await waitFor(() => sentPrompts.length === 1);
		const driver = sentPrompts[0]!.driver;
		let releaseAbort!: () => void;
		const abortGate = new Promise<void>((resolve) => {
			releaseAbort = resolve;
		});
		const originalAbort = driver.abort.bind(driver);
		vi.spyOn(driver, "abort").mockImplementation(async () => {
			await abortGate;
			return originalAbort();
		});

		const pAbort = session.abort();
		await waitFor(() => (session as any).abortPromise !== null);
		await session.prompt("during abort");
		expect(sentPrompts).toHaveLength(1);
		expect(sentMessages.some((m) => m.type === "prompt_queued" && m.text === "during abort")).toBe(true);

		releaseAbort();
		await pAbort;
		await waitFor(() => sentPrompts.length === 2);
		expect(sentPrompts[1]!.text).toBe("during abort");
		sentPrompts[1]!.sink.onTextDelta("ok");
		sentPrompts[1]!.sink.onTurnComplete();
		sentPrompts[0]!.sink.onTurnComplete();
		await pFirst;
	});

	it("同文/纯附件多条停泊按唯一键全部保留，不被同 tag 静默吞掉", async () => {
		(session as any).switchingProject = true;
		const attA: PromptAttachment = {
			path: "",
			mode: "inline",
			imageData: "img-a",
			mimeType: "image/png",
			name: "a.png",
		};
		const attB: PromptAttachment = {
			path: "",
			mode: "inline",
			imageData: "img-b",
			mimeType: "image/png",
			name: "b.png",
		};
		await session.prompt("同文待发", undefined, undefined, undefined, undefined, { clientTurnId: "turn-a" });
		await session.prompt("同文待发", [attA]);
		await session.prompt("同文待发", [attB]);
		await session.prompt("", [attA]);
		await session.prompt("", [attB]);
		const conv = (session as any).activeConv;
		expect(conv.delivery?.size).toBe(5);
		expect(sentMessages.filter((m) => m.type === "prompt_queued" && m.text === "同文待发")).toHaveLength(3);
		const pending = [...(conv.delivery?.pending ?? [])];
		expect(new Set(pending.map((i) => i.tag)).size).toBe(5);
		expect(pending[0]!.tag).toBe("user-prompt:turn-a");
	});

	it("SessionRetiredError 携带投递票据时置 accepted=false 并留队，不误判 delivered", async () => {
		const conv = (session as any).activeConv;
		const mainDriver = (session as any).driver as MockAgentDriver;
		(session as any).switchingProject = true;
		await session.prompt("退役窗口待发", undefined, undefined, "turn-retired");
		expect(conv.delivery?.size).toBe(1);
		(session as any).switchingProject = false;

		const skillsSpy = vi.spyOn(session as any, "collectUniversalSkills").mockImplementation(async () => {
			mainDriver.dispose();
			return [];
		});
		await (session as any).deliveryGate.drain(conv);
		skillsSpy.mockRestore();

		expect(isRetiredTarget(mainDriver)).toBe(true);
		expect(sentPrompts).toHaveLength(0);
		expect(conv.delivery?.size).toBe(1);
		expect(conv.delivery?.pending[0]?.tag).toBe("user-prompt:turn-retired");
		expect(sentMessages.some((m) => m.type === "prompt_rejected")).toBe(false);
	});

	it("dropIntent / dropPrompt 丢弃停泊消息时回发 prompt_rejected（含 clientTurnId 与文本）", async () => {
		const conv = (session as any).activeConv;
		(session as any).switchingProject = true;
		await session.prompt("待丢弃消息", undefined, undefined, "turn-drop");
		expect(conv.delivery?.size).toBe(1);
		sentMessages.length = 0;
		(session as any).deliveryGate.closeConversation(conv);
		expect(conv.delivery?.size).toBe(0);
		expect(
			sentMessages.some(
				(m) =>
					m.type === "prompt_rejected" &&
					m.conversationId === conv.id &&
					m.clientTurnId === "turn-drop" &&
					m.text === "待丢弃消息",
			),
		).toBe(true);

		sentMessages.length = 0;
		await session.prompt("关闭后发送", undefined, undefined, "turn-closed");
		expect(
			sentMessages.some(
				(m) =>
					m.type === "prompt_rejected" &&
					m.conversationId === conv.id &&
					m.clientTurnId === "turn-closed" &&
					m.text === "关闭后发送",
			),
		).toBe(true);
	});

	it("跨项目切换后旧会话停泊队列按 closed 丢弃并回发 prompt_rejected，不迁移到新项目", async () => {
		const pFirst = session.prompt("first task");
		await waitFor(() => sentPrompts.length === 1);
		const driver = sentPrompts[0]!.driver;
		let releaseAbort!: () => void;
		const abortGate = new Promise<void>((resolve) => {
			releaseAbort = resolve;
		});
		const originalAbort = driver.abort.bind(driver);
		vi.spyOn(driver, "abort").mockImplementation(async () => {
			await abortGate;
			return originalAbort();
		});

		const pAbort = session.abort();
		await waitFor(() => (session as any).abortPromise !== null);
		const oldConvId = session.activeConversationId();
		await session.prompt("旧项目待发", undefined, undefined, "turn-old-project");
		expect((session as any).activeConv.delivery?.size).toBe(1);
		sentMessages.length = 0;

		await session.setCwd(dirB);
		expect(session.activeConversationId()).not.toBe(oldConvId);
		expect(sentPrompts).toHaveLength(1);
		expect(
			sentMessages.some(
				(m) =>
					m.type === "prompt_rejected" &&
					m.conversationId === oldConvId &&
					m.clientTurnId === "turn-old-project" &&
					m.text === "旧项目待发",
			),
		).toBe(true);

		releaseAbort();
		await pAbort;
		sentPrompts[0]!.sink.onTurnComplete();
		await pFirst;
	});

	it("dispose() 关闭队列并通过 onDropped 通知调用方", async () => {
		const pFirst = session.prompt("first task");
		await waitFor(() => sentPrompts.length === 1);
		const driver = sentPrompts[0]!.driver;
		let releaseAbort!: () => void;
		const abortGate = new Promise<void>((resolve) => {
			releaseAbort = resolve;
		});
		const originalAbort = driver.abort.bind(driver);
		vi.spyOn(driver, "abort").mockImplementation(async () => {
			await abortGate;
			return originalAbort();
		});

		const pAbort = session.abort();
		await waitFor(() => (session as any).abortPromise !== null);
		await session.prompt("queued before dispose");
		expect(sentPrompts).toHaveLength(1);
		sentMessages.length = 0;

		session.dispose();
		expect(
			sentMessages.some(
				(m) =>
					m.type === "notice" &&
					m.level === "warning" &&
					m.text.includes("对话已关闭") &&
					m.text.includes("queued before dispose"),
			),
		).toBe(true);
		// 队列已关闭且消息不会在释放 abort 后被补投
		releaseAbort();
		await pAbort.catch(() => {});
		await new Promise((r) => setTimeout(r, 20));
		expect(sentPrompts).toHaveLength(1);
		sentPrompts[0]!.sink.onTurnComplete();
		await pFirst;
	});

	it("退役 driver 调 sendTurnPrompt / steerTurnDriver 抛 SessionRetiredError，且 createPreparedDriver 已套护盾", async () => {
		const driver = makeDriver(dirA) as MockAgentDriver & {
			steerTurn?: (sessionId: string, text: string, attachments?: PromptAttachment[]) => Promise<{ ok: boolean }>;
		};
		const steerSpy = vi.fn(async () => ({ ok: true }));
		driver.steerTurn = steerSpy;
		const guarded = guardDriver(driver);
		expect(guarded).toBe(driver);
		guarded.dispose();
		expect(isRetiredTarget(driver)).toBe(true);
		const sink: AgentEventSink = {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: () => {},
			onTurnComplete: () => {},
			onError: () => {},
		};
		await expect(sendTurnPrompt(driver, "x", undefined, sink)).rejects.toBeInstanceOf(SessionRetiredError);
		await expect(steerTurnDriver(driver, "sid", "x")).rejects.toBeInstanceOf(SessionRetiredError);
		expect(steerSpy).not.toHaveBeenCalled();

		// createPreparedDriver 直接构造的 driver 也必须先经过 guardDisposable
		const prepared = (session as any).createPreparedDriver(dirA);
		expect(isRetiredTarget(prepared)).toBe(false);
		prepared.dispose();
		expect(isRetiredTarget(prepared)).toBe(true);
	});
});
