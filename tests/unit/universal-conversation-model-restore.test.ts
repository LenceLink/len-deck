import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { ClientStateStore } from "../../server/client-state.js";
import type { BaseAgentDriver } from "../../server/universal/agent-driver.js";
import type { ServerMessage, UiState } from "../../server/protocol.js";

/** 构造最小可控的 agy-acp 模拟 driver，用于验证模型恢复边界 */
function createMockAgyDriver(dynamicModels: { id: string; name: string }[]): {
	driver: BaseAgentDriver;
	setModelCalls: string[];
	invalidatedSessionIds: string[];
	resumedSessionIds: string[];
} {
	const setModelCalls: string[] = [];
	const invalidatedSessionIds: string[] = [];
	const resumedSessionIds: string[] = [];
	const driver = {
		id: "agy-acp",
		name: "Antigravity ACP",
		setCwd: () => {},
		setModel: async (modelId: string) => {
			setModelCalls.push(modelId);
		},
		listModels: async () => dynamicModels,
		resumeSession: async (sessionId: string) => {
			resumedSessionIds.push(sessionId);
		},
		invalidateSession: (sessionId: string) => {
			invalidatedSessionIds.push(sessionId);
		},
		getSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
		setThinkingLevel: () => {},
		runTurn: async () => ({ aborted: false }),
		abort: async () => {},
		dispose: () => {},
	} as unknown as BaseAgentDriver;
	return { driver, setModelCalls, invalidatedSessionIds, resumedSessionIds };
}

describe("UniversalSession 会话模型自动恢复", () => {
	let testAgentDir: string;
	let testDataDir: string;
	let store: UniversalSessionStore;
	let stateStore: ClientStateStore;

	beforeEach(() => {
		testAgentDir = mkdtempSync(join(tmpdir(), "pi-model-restore-agent-"));
		testDataDir = mkdtempSync(join(tmpdir(), "pi-model-restore-data-"));
		store = new UniversalSessionStore(testDataDir);
		stateStore = new ClientStateStore(join(testDataDir, "client-state.json"));
	});

	afterEach(() => {
		try {
			rmSync(testAgentDir, { recursive: true, force: true });
			rmSync(testDataDir, { recursive: true, force: true });
		} catch {}
	});

	it("重启或新建连接时，初始激活会话的 lastModel 优先于项目级记忆模型", async () => {
		const cwd = process.cwd();
		const now = Date.now();
		// 模拟另一个会话刚切过模型并写入项目级记忆
		stateStore.saveProjectModel("c1", cwd, "agy-acp/claude-sonnet-5-5-low", "agy");
		await store.saveConversation(cwd, {
			id: "uconv-latest",
			title: "最近会话",
			engine: "agy",
			createdAt: now - 1000,
			updatedAt: now,
			lastModel: "agy-acp/gemini-4-neon-medium",
			messages: [],
		});

		const emitted: ServerMessage[] = [];
		const { driver, setModelCalls } = createMockAgyDriver([
			{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
			{ id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
		]);

		const session = new UniversalSession({
			clientId: "c1",
			cwd,
			agentDir: testAgentDir,
			engine: "agy",
			stateStore,
			send: (msg) => emitted.push(msg),
			store,
			driver,
		});
		// 等待构造器内微任务完成
		await Promise.resolve();
		session.flushSnapshot(true);

		const snapshots = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot");
		const latest: UiState = snapshots[snapshots.length - 1].state;
		expect(`${latest.model?.provider}/${latest.model?.id}`).toBe("agy-acp/gemini-4-neon-medium");
		expect(setModelCalls[setModelCalls.length - 1]).toBe("agy-acp/gemini-4-neon-medium");

		session.dispose();
	});

	it("listModels 尚未完成前，切回使用未收录在静态默认表中的新模型会话时不应静默丢弃", async () => {
		const cwd = process.cwd();
		const now = Date.now();
		await store.saveConversation(cwd, {
			id: "uconv-a",
			title: "会话 A",
			engine: "agy",
			createdAt: now - 2000,
			updatedAt: now,
			lastModel: "agy-acp/claude-sonnet-5-5-low",
			messages: [],
		});
		await store.saveConversation(cwd, {
			id: "uconv-b",
			title: "会话 B（新模型）",
			engine: "agy",
			createdAt: now - 3000,
			updatedAt: now - 1000,
			lastModel: "agy-acp/gemini-9-future-pro",
			messages: [],
		});

		const emitted: ServerMessage[] = [];
		const { driver, setModelCalls } = createMockAgyDriver([
			{ id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
		]);

		const session = new UniversalSession({
			clientId: "c1",
			cwd,
			agentDir: testAgentDir,
			engine: "agy",
			stateStore,
			send: (msg) => emitted.push(msg),
			store,
			driver,
		});
		await Promise.resolve();

		// 未调用 listModels 前，modelsMap 仅有静态默认表（不含 gemini-9-future-pro），应仍能恢复
		await session.switchConversation("uconv-b");
		const snapsBefore = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot");
		expect(`${snapsBefore[snapsBefore.length - 1].state.model?.provider}/${snapsBefore[snapsBefore.length - 1].state.model?.id}`).toBe(
			"agy-acp/gemini-9-future-pro",
		);
		expect(setModelCalls[setModelCalls.length - 1]).toBe("agy-acp/gemini-9-future-pro");

		// 切回会话 A 并拉取完整动态列表后，若目标会话模型不在完整动态列表中则不再恢复
		await session.switchConversation("uconv-a");
		await session.listModels();
		emitted.length = 0;

		await session.switchConversation("uconv-b");
		const snapsAfter = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot");
		expect(`${snapsAfter[snapsAfter.length - 1].state.model?.provider}/${snapsAfter[snapsAfter.length - 1].state.model?.id}`).toBe(
			"agy-acp/claude-sonnet-5-5-low",
		);

		session.dispose();
	});

	it("跨项目切换指定会话时不扫描无关项目目录，也不重复推送目标项目默认首会话快照", async () => {
		const projA = join(testAgentDir, "proj-a");
		const projUnused = join(testAgentDir, "proj-unused");
		const projB = join(testAgentDir, "proj-b");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(projA, { recursive: true });
		mkdirSync(projUnused, { recursive: true });
		mkdirSync(projB, { recursive: true });

		const now = Date.now();
		await store.saveConversation(projA, {
			id: "uconv-a1",
			title: "项目A会话",
			engine: "agy",
			createdAt: now - 1000,
			updatedAt: now,
			lastModel: "agy-acp/claude-sonnet-5-5-low",
			messages: [],
		});
		await store.saveConversation(projB, {
			id: "uconv-b0",
			title: "项目B最新无关会话",
			engine: "agy",
			createdAt: now - 500,
			updatedAt: now - 100,
			lastModel: "agy-acp/claude-sonnet-5-5-low",
			messages: [{ id: "m-b0", role: "user", content: [{ type: "text", text: "无关会话" }], timestamp: now - 100 }],
		});
		await store.saveConversation(projB, {
			id: "uconv-b-target",
			title: "项目B目标会话",
			engine: "agy",
			createdAt: now - 2000,
			updatedAt: now - 500,
			lastModel: "agy-acp/gemini-4-neon-medium",
			messages: [{ id: "m-target", role: "user", content: [{ type: "text", text: "目标会话内容" }], timestamp: now - 500 }],
		});
		stateStore.remember("c1", projUnused);
		stateStore.remember("c1", projB);
		stateStore.remember("c1", projA);

		const emitted: ServerMessage[] = [];
		const { driver, setModelCalls } = createMockAgyDriver([
			{ id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
			{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
		]);
		const session = new UniversalSession({
			clientId: "c1",
			cwd: projA,
			agentDir: testAgentDir,
			engine: "agy",
			stateStore,
			send: (msg) => emitted.push(msg),
			store,
			driver,
		});
		await Promise.resolve();
		emitted.length = 0;

		const listedCwds: string[] = [];
		const origList = store.listConversations.bind(store);
		store.listConversations = (dir: string) => {
			listedCwds.push(dir);
			return origList(dir);
		};

		await session.switchConversation("uconv-b-target");

		// 1) 不扫描排在前面的无关项目，也不在首屏推送前同步全量扫描 projB
		expect(listedCwds).not.toContain(projUnused);
		expect(listedCwds).not.toContain(projB);

		// 2) 只推送了目标会话快照，未先推送 projB 的 uconv-b0
		const snaps = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot");
		expect(snaps.length).toBeGreaterThanOrEqual(1);
		expect(snaps.every((s) => s.state.sessionId === "uconv-b-target")).toBe(true);
		const lastSnap = snaps[snaps.length - 1];
		expect(`${lastSnap.state.model?.provider}/${lastSnap.state.model?.id}`).toBe("agy-acp/gemini-4-neon-medium");
		expect(setModelCalls[setModelCalls.length - 1]).toBe("agy-acp/gemini-4-neon-medium");

		session.dispose();
	});

	it("切到其他目录后，refreshSessions 仍保留原目录后台运行任务与跨客户端运行任务的真实 cwd 状态", async () => {
		const projA = join(testAgentDir, "proj-run-a");
		const projB = join(testAgentDir, "proj-run-b");
		const projC = join(testAgentDir, "proj-run-c");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(projA, { recursive: true });
		mkdirSync(projB, { recursive: true });
		mkdirSync(projC, { recursive: true });

		const now = Date.now();
		const runningConvA = {
			id: "uconv-running-a",
			title: "量化调整 (分支)",
			engine: "agy",
			createdAt: now - 1000,
			updatedAt: now,
			messages: [],
		};
		const peerRunningConvC = {
			id: "uconv-peer-running-c",
			title: "跨设备运行任务",
			engine: "agy",
			createdAt: now - 500,
			updatedAt: now,
			messages: [],
		};
		await store.saveConversation(projA, runningConvA);
		await store.saveConversation(projB, {
			id: "uconv-idle-b",
			title: "目录B会话",
			engine: "agy",
			createdAt: now - 2000,
			updatedAt: now - 100,
			messages: [],
		});

		const emitted: ServerMessage[] = [];
		const { driver } = createMockAgyDriver([{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" }]);
		const session = new UniversalSession({
			clientId: "c1",
			cwd: projB,
			agentDir: testAgentDir,
			engine: "agy",
			stateStore,
			send: (msg) => emitted.push(msg),
			store,
			driver,
			listPeerStreamingTurns: () => [{ cwd: projC, conv: peerRunningConvC }],
		});
		// 模拟从 projA 切到 projB 后，projA 的运行中轮次留在 bgTurns 中
		(session as any).bgTurns.set(runningConvA.id, {
			conv: runningConvA,
			cwd: projA,
			driver,
			steeringQueue: [],
		});

		emitted.length = 0;
		await session.refreshSessions();

		const convMsg = emitted.find((m): m is Extract<ServerMessage, { type: "conversations" }> => m.type === "conversations");
		expect(convMsg).toBeDefined();
		const itemA = convMsg!.conversations.find((c) => c.id === runningConvA.id);
		const itemC = convMsg!.conversations.find((c) => c.id === peerRunningConvC.id);
		expect(itemA).toMatchObject({ id: runningConvA.id, cwd: projA, isStreaming: true, rowKind: "open" });
		expect(itemC).toMatchObject({ id: peerRunningConvC.id, cwd: projC, isStreaming: true, rowKind: "open" });

		session.dispose();
	});

	it("同族引擎切换（agy-acp -> agy-quick）应无缝带入原工作目录、激活会话并失效旧游标与恢复该会话模型", async () => {
		const { mkdirSync } = await import("node:fs");
		const dirQuick = join(testAgentDir, "dir-quick");
		const dirMain = join(testAgentDir, "dir-main");
		mkdirSync(dirQuick, { recursive: true });
		mkdirSync(dirMain, { recursive: true });

		const sharedAgyStore = new UniversalSessionStore(testDataDir, "agy-quick");
		const now = Date.now();
		await sharedAgyStore.saveConversation(dirQuick, {
			id: "uconv-quick-old",
			title: "极简旧会话",
			engine: "agy",
			createdAt: now - 5000,
			updatedAt: now - 4000,
			lastModel: "agy-acp/gemini-4-hydrogen-low",
			messages: [],
		});
		await sharedAgyStore.saveConversation(dirMain, {
			id: "uconv-main-latest",
			title: "主目录最新会话",
			engine: "agy",
			createdAt: now - 2000,
			updatedAt: now,
			lastModel: "agy-acp/claude-sonnet-5-5-low",
			messages: [],
		});
		await sharedAgyStore.saveConversation(dirMain, {
			id: "uconv-main-active",
			title: "主目录正在聊的会话",
			engine: "agy",
			driverSessionId: "agy-driver-sess-1",
			createdAt: now - 3000,
			updatedAt: now - 1000,
			lastModel: "agy/gemini-4-neon-medium",
			messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: now - 1000 }],
		});

		const emitted: ServerMessage[] = [];
		const { driver, setModelCalls, invalidatedSessionIds, resumedSessionIds } = createMockAgyDriver([
			{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
			{ id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
			{ id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
		]);
		const quickSession = new UniversalSession({
			clientId: "c1",
			cwd: dirQuick,
			agentDir: testAgentDir,
			engine: "agy-quick",
			stateStore,
			send: (msg) => emitted.push(msg),
			store: sharedAgyStore,
			driver,
		});
		await quickSession.listModels();
		emitted.length = 0;

		// 模拟从 agy-acp（停在 dirMain / uconv-main-active）切换到已缓存旧目录 dirQuick 的 agy-quick
		await quickSession.adoptSiblingEngineContext(dirMain, "uconv-main-active", { isEmptyDraft: false });
		quickSession.flushSnapshot(true);

		expect(quickSession.cwd).toBe(dirMain);
		expect(quickSession.activeConversationId()).toBe("uconv-main-active");
		expect(invalidatedSessionIds).toContain("agy-driver-sess-1");
		expect(resumedSessionIds).toContain("agy-driver-sess-1");
		// 即使历史会话保存的是 agy/ 前缀，切到 agy-quick（driver=agy-acp）也能归一化匹配到 agy-acp/gemini-4-neon-medium
		const snaps = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot");
		const lastSnap = snaps[snaps.length - 1];
		expect(lastSnap.state.cwd).toBe(dirMain);
		expect(lastSnap.state.sessionId).toBe("uconv-main-active");
		expect(`${lastSnap.state.model?.provider}/${lastSnap.state.model?.id}`).toBe("agy-acp/gemini-4-neon-medium");
		expect(setModelCalls[setModelCalls.length - 1]).toBe("agy-acp/gemini-4-neon-medium");

		// 若上一个引擎处于空白新建草稿，切过来应同样停在空白草稿且不弹 warning
		emitted.length = 0;
		await quickSession.adoptSiblingEngineContext(dirMain, "uconv-unpersisted-draft", { isEmptyDraft: true });
		quickSession.flushSnapshot(true);
		const warnings = emitted.filter((m) => m.type === "notice" && m.level === "warning");
		expect(warnings).toHaveLength(0);
		const draftSnap = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot").pop()!;
		expect(draftSnap.state.messages).toHaveLength(0);

		quickSession.dispose();
	});

	it("流式期间浏览无 lastModel 旧会话、新建空白对话、以及切回后台运行中会话时均不会串用其他会话的模型", async () => {
		const cwd = process.cwd();
		const now = Date.now();
		stateStore.saveProjectModel("c1", cwd, "agy-acp/gemini-4-hydrogen-low", "agy-acp");

		await store.saveConversation(cwd, {
			id: "uconv-streaming-a",
			title: "正在运行的会话 A",
			engine: "agy",
			createdAt: now - 3000,
			updatedAt: now,
			lastModel: "agy-acp/claude-sonnet-5-5-low",
			messages: [],
		});
		await store.saveConversation(cwd, {
			id: "uconv-legacy-b",
			title: "无 lastModel 的历史会话 B",
			engine: "agy",
			createdAt: now - 4000,
			updatedAt: now - 1000,
			messages: [
				{
					id: "m-asst",
					role: "assistant",
					model: "agy-acp/gemini-4-neon-medium",
					content: [{ type: "text", text: "ok" }],
					timestamp: now - 1000,
				},
			],
		});

		const emitted: ServerMessage[] = [];
		const { driver } = createMockAgyDriver([
			{ id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
			{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
			{ id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
		]);
		const session = new UniversalSession({
			clientId: "c1",
			cwd,
			agentDir: testAgentDir,
			engine: "agy-acp",
			stateStore,
			send: (msg) => emitted.push(msg),
			store,
			driver,
		});
		await session.listModels();

		// 1) 模拟会话 A 正在前台流式运行（模型为 claude-sonnet-5-5-low）时，切换查看无 lastModel 但有历史消息模型的会话 B
		(session as any).isStreaming = true;
		(session as any).turnConvId = "uconv-streaming-a";
		(session as any).currentModel = "agy-acp/claude-sonnet-5-5-low";
		emitted.length = 0;
		await session.switchConversation("uconv-legacy-b");
		const snapB = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot").pop()!;
		expect(`${snapB.state.model?.provider}/${snapB.state.model?.id}`).toBe("agy-acp/gemini-4-neon-medium");

		// 2) 非流式下点击新建空白对话，应恢复到项目记忆默认模型（gemini-4-hydrogen-low），而非残留刚才旧会话的模型
		(session as any).isStreaming = false;
		(session as any).turnConvId = null;
		await session.switchConversation("uconv-legacy-b");
		emitted.length = 0;
		await session.newChat();
		const snapNew = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot").pop()!;
		expect(`${snapNew.state.model?.provider}/${snapNew.state.model?.id}`).toBe("agy-acp/gemini-4-hydrogen-low");

		// 3) 切回挂在 bgTurns 中的后台运行会话 A 时，当前模型应同步恢复为 bgTurn.model，不残留空白对话的默认模型
		const convA = (session as any).conversations.get("uconv-streaming-a");
		(session as any).bgTurns.set("uconv-streaming-a", {
			conv: convA,
			cwd,
			model: "agy-acp/claude-sonnet-5-5-low",
			driver,
			driverSessionId: null,
			contextWindow: 200_000,
			firstTokenAt: null,
			segStartAt: null,
			segLastAt: null,
			activeGenMs: 0,
			streamChunkCount: 0,
			inToolWait: false,
			streamingMessage: null,
			streamingThinking: "",
			streamingText: "",
			pendingToolResults: [],
			steeringQueue: [],
		});
		emitted.length = 0;
		await session.switchConversation("uconv-streaming-a");
		const snapBackA = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot").pop()!;
		expect(`${snapBackA.state.model?.provider}/${snapBackA.state.model?.id}`).toBe("agy-acp/claude-sonnet-5-5-low");

		session.dispose();
	});
});
