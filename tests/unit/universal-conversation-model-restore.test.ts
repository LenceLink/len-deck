import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { applyAgyNativeExternalSnapshot, type AgyWakeupHost } from "../../server/universal/agy/agy-wakeup-sync.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { ClientStateStore } from "../../server/client-state.js";
import { flushModelThinkingLevelWrites, saveModelThinkingLevelToSettings } from "../../server/model-resolver.js";
import type { BaseAgentDriver } from "../../server/universal/driver-base.js";
import type { ServerMessage, UiState } from "../../server/protocol.js";

/** 构造最小可控的 agy-acp 模拟 driver，用于验证模型恢复边界 */
function createMockAgyDriver(
	dynamicModels: { id: string; name: string; discoverySource?: "discovered" | "override" | "cache" | "builtin" }[],
): {
	driver: BaseAgentDriver;
	setModelCalls: string[];
	invalidatedSessionIds: string[];
	resumedSessionIds: string[];
	thinkingCalls: string[];
} {
	const setModelCalls: string[] = [];
	const invalidatedSessionIds: string[] = [];
	const resumedSessionIds: string[] = [];
	const thinkingCalls: string[] = [];
	let driverCwd = process.cwd();
	const driver = {
		id: "agy-acp",
		name: "Antigravity ACP",
		setCwd: (next: string) => {
			driverCwd = next;
		},
		getCwd: () => driverCwd,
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
		setThinkingLevel: (level: string) => {
			thinkingCalls.push(level);
		},
		runTurn: async () => ({ aborted: false }),
		abort: async () => {},
		dispose: () => {},
	} as unknown as BaseAgentDriver;
	return { driver, setModelCalls, invalidatedSessionIds, resumedSessionIds, thinkingCalls };
}

describe("UniversalSession 会话模型自动恢复", () => {
	let testAgentDir: string;
	let testDataDir: string;
	let store: UniversalSessionStore;
	let stateStore: ClientStateStore;

	beforeEach(() => {
		testAgentDir = mkdtempSync(join(tmpdir(), "pi-model-restore-agent-"));
		testDataDir = mkdtempSync(join(tmpdir(), "pi-model-restore-data-"));
		store = new UniversalSessionStore(testDataDir, "agy");
		stateStore = new ClientStateStore(join(testDataDir, "client-state.json"));
	});

	afterEach(async () => {
		try {
			await flushModelThinkingLevelWrites();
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
		expect(
			`${snapsBefore[snapsBefore.length - 1].state.model?.provider}/${snapsBefore[snapsBefore.length - 1].state.model?.id}`,
		).toBe("agy-acp/gemini-9-future-pro");
		expect(setModelCalls[setModelCalls.length - 1]).toBe("agy-acp/gemini-9-future-pro");

		// 切回会话 A 并拉取完整动态列表后，若目标会话模型不在完整动态列表中则不再恢复
		await session.switchConversation("uconv-a");
		await session.listModels();
		emitted.length = 0;

		await session.switchConversation("uconv-b");
		const snapsAfter = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot");
		expect(
			`${snapsAfter[snapsAfter.length - 1].state.model?.provider}/${snapsAfter[snapsAfter.length - 1].state.model?.id}`,
		).toBe("agy-acp/claude-sonnet-5-5-low");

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
			messages: [
				{ id: "m-target", role: "user", content: [{ type: "text", text: "目标会话内容" }], timestamp: now - 500 },
			],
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

		const convMsg = emitted.find(
			(m): m is Extract<ServerMessage, { type: "conversations" }> => m.type === "conversations",
		);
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
		const draftSnap = emitted
			.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot")
			.pop()!;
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
		const snapB = emitted
			.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot")
			.pop()!;
		expect(`${snapB.state.model?.provider}/${snapB.state.model?.id}`).toBe("agy-acp/gemini-4-neon-medium");

		// 2) 非流式下点击新建空白对话，应恢复到项目记忆默认模型（gemini-4-hydrogen-low），而非残留刚才旧会话的模型
		(session as any).isStreaming = false;
		(session as any).turnConvId = null;
		await session.switchConversation("uconv-legacy-b");
		emitted.length = 0;
		await session.newChat();
		const snapNew = emitted
			.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot")
			.pop()!;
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
		const snapBackA = emitted
			.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot")
			.pop()!;
		expect(`${snapBackA.state.model?.provider}/${snapBackA.state.model?.id}`).toBe("agy-acp/claude-sonnet-5-5-low");

		session.dispose();
	});

	it("新建会话的思考强度取全局记忆，切回历史会话则续接该会话上次档位", async () => {
		// 该用例自带 agy-acp 命名空间的 store：默认 store 是 claude 命名空间，会过滤掉 agy 会话
		const agyStore = new UniversalSessionStore(testDataDir, "agy-acp");
		const cwd = process.cwd();
		const now = Date.now();
		// 全局记忆：这个模型上次用过的档位是 low
		await saveModelThinkingLevelToSettings("agy-acp/gemini-4-neon-medium", "low", testAgentDir);
		// 新建会话的全局模型记忆也指向同一个模型，避免 newChat 退到 driver 默认模型
		stateStore.saveNewChatModel("agy-acp/gemini-4-neon-medium", "agy-acp");
		await agyStore.saveConversation(cwd, {
			id: "uconv-thinking",
			title: "带档位的历史会话",
			engine: "agy-acp",
			createdAt: now - 1000,
			updatedAt: now,
			lastModel: "agy-acp/gemini-4-neon-medium",
			lastThinking: "high",
			messages: [{ id: "m-think", role: "user", content: [{ type: "text", text: "hi" }], timestamp: now - 500 }],
		});

		const emitted: ServerMessage[] = [];
		const { driver, thinkingCalls } = createMockAgyDriver([
			{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
		]);
		const session = new UniversalSession({
			clientId: "c1",
			cwd,
			agentDir: testAgentDir,
			engine: "agy-acp",
			stateStore,
			send: (msg) => emitted.push(msg),
			store: agyStore,
			driver,
		});
		await session.listModels();

		// 1) 切回历史会话：续接它自己的 high，而不是全局记忆的 low
		await session.switchConversation("uconv-thinking");
		expect((session as any).currentModel).toBe("agy-acp/gemini-4-neon-medium");
		expect((session as any).thinkingLevel).toBe("high");

		// 2) 新建会话：回到全局记忆 low，不继承上一条会话的 high
		await session.newChat();

		expect((session as any).thinkingLevel).toBe("low");
		expect(thinkingCalls[thinkingCalls.length - 1]).toBe("low");

		// 3) 手动改档位：既是该会话的新基线，也刷新全局记忆（新建会话按新档位来）
		await session.switchConversation("uconv-thinking");
		session.setThinking("medium");
		expect((session as any).activeConv.lastThinking).toBe("medium");
		// setThinking 同步登记 pending 内存值，无需等待磁盘落盘，newChat 也必须立即读到新档位
		await session.newChat();
		expect((session as any).thinkingLevel).toBe("medium");

		// 4) 在新会话里再改一次（全局记忆变 high），切回历史会话仍按它自己的 medium 恢复
		session.setThinking("high");
		await session.switchConversation("uconv-thinking");
		expect((session as any).thinkingLevel).toBe("medium");

		session.dispose();
	});

	it("setModel 手动切模型立即持久化到 activeConv.lastModel，silent 不污染项目默认，空白草稿不提前落盘", async () => {
		const agyStore = new UniversalSessionStore(testDataDir, "agy-acp");
		const cwd = process.cwd();
		const now = Date.now();
		await agyStore.saveConversation(cwd, {
			id: "uconv-persisted",
			title: "已落盘会话",
			engine: "agy-acp",
			createdAt: now - 1000,
			updatedAt: now,
			lastModel: "agy-acp/gemini-4-neon-medium",
			messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: now - 500 }],
		});
		stateStore.saveProjectModel("c1", cwd, "agy-acp/gemini-4-neon-medium", "agy-acp");

		const { driver } = createMockAgyDriver([
			{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
			{ id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
			{ id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
		]);
		const session = new UniversalSession({
			clientId: "c1",
			cwd,
			agentDir: testAgentDir,
			engine: "agy-acp",
			stateStore,
			send: () => {},
			store: agyStore,
			driver,
		});
		await session.listModels();

		// 1) silent: true 不得污染 projectModel，也不得覆盖 activeConv.lastModel
		await session.setModel("agy-acp/gemini-4-hydrogen-medium", { silent: true });
		expect(stateStore.getProjectModel("c1", cwd, "agy-acp")).toBe("agy-acp/gemini-4-neon-medium");
		expect((session as any).activeConv.lastModel).toBe("agy-acp/gemini-4-neon-medium");

		// 2) 用户手动切模型（带该模型的全局思考强度记忆）：立即同步更新并持久化 activeConv.lastModel 与 lastThinking
		await saveModelThinkingLevelToSettings("agy-acp/claude-sonnet-5-5-low", "high", testAgentDir);
		await session.setModel("agy-acp/claude-sonnet-5-5-low");
		await agyStore.flush();
		const reloaded = await agyStore.loadConversation(cwd, "uconv-persisted");
		expect(reloaded?.lastModel).toBe("agy-acp/claude-sonnet-5-5-low");
		expect(reloaded?.lastThinking).toBe("high");

		// 3) 空白未发言草稿上修改模型或思考强度，不应提前落盘生成空历史会话
		await session.newChat();
		const draftId = session.activeConversationId()!;
		await session.setModel("agy-acp/gemini-4-neon-medium");
		session.setThinking("high");
		await agyStore.flush();
		expect(await agyStore.loadConversation(cwd, draftId)).toBeNull();

		session.dispose();
	});

	it("发请求前强对齐门禁：已有会话不受残留 currentModel 串台，后台新 driver 与切回前台均同步 driver.setModel", async () => {
		const agyStore = new UniversalSessionStore(testDataDir, "agy-acp");
		const cwd = process.cwd();
		const now = Date.now();
		await agyStore.saveConversation(cwd, {
			id: "uconv-fg",
			title: "前台会话",
			engine: "agy-acp",
			createdAt: now - 2000,
			updatedAt: now,
			lastModel: "agy-acp/gemini-4-neon-medium",
			lastThinking: "high",
			messages: [{ id: "m-fg", role: "user", content: [{ type: "text", text: "old" }], timestamp: now - 1000 }],
		});
		await agyStore.saveConversation(cwd, {
			id: "uconv-bg",
			title: "后台会话",
			engine: "agy-acp",
			createdAt: now - 3000,
			updatedAt: now - 500,
			lastModel: "agy-acp/claude-sonnet-5-5-low",
			lastThinking: "medium",
			messages: [{ id: "m-bg", role: "user", content: [{ type: "text", text: "bg" }], timestamp: now - 500 }],
		});

		const fgCalls: string[] = [];
		const fgThinkingCalls: string[] = [];
		const bgCalls: string[] = [];
		const bgThinkingCalls: string[] = [];
		const makeDriver = (setModelSink: string[], thinkingSink: string[], endModel?: string) =>
			({
				id: "agy-acp",
				name: "Antigravity ACP",
				setCwd: () => {},
				getCwd: () => process.cwd(),
				setModel: async (modelId: string) => {
					setModelSink.push(modelId);
				},
				listModels: async () => [
					{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
					{ id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
					{ id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
				],
				resumeSession: async () => {},
				createSession: async () => "mock-driver-sid",
				getSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
				setThinkingLevel: (level: string) => {
					thinkingSink.push(level);
				},
				sendPrompt: async (_prompt: string, _attachments: unknown, sink: any) => {
					sink.onTextDelta?.("ok");
					sink.onTurnComplete?.(
						endModel ? { model: endModel, usage: { inputTokens: 10, outputTokens: 5 } } : undefined,
					);
				},
				abort: async () => {},
				dispose: () => {},
			}) as unknown as BaseAgentDriver;

		const fgDriver = makeDriver(fgCalls, fgThinkingCalls, "agy-acp/gemini-4-hydrogen-medium");
		const bgDriver = makeDriver(bgCalls, bgThinkingCalls);

		const session = new UniversalSession({
			clientId: "c1",
			cwd,
			agentDir: testAgentDir,
			engine: "agy-acp",
			stateStore,
			send: () => {},
			store: agyStore,
			driver: fgDriver,
			driverFactory: () => bgDriver,
		});
		await session.listModels();

		// 1) 模拟内存中 currentModel 与 thinkingLevel 被异常污染，发请求前强对齐门禁应以 conv.lastModel / lastThinking 为准
		fgCalls.length = 0;
		fgThinkingCalls.length = 0;
		(session as any).currentModel = "agy-acp/claude-sonnet-5-5-low";
		(session as any).thinkingLevel = "low";
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		await session.prompt("hello");
		expect(fgCalls).toContain("agy-acp/gemini-4-neon-medium");
		expect(fgThinkingCalls).toContain("high");
		expect((session as any).thinkingLevel).toBe("high");
		// 底层实际回报不同模型时：告警并将 streamMsg.model 与 conv.lastModel 对齐为真实模型，不留分裂
		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[universal-session] 模型执行偏移 conv=uconv-fg"));
		const fgConv = (session as any).conversations.get("uconv-fg");
		const lastAsst = fgConv.messages.filter((m: any) => m.role === "assistant").pop();
		expect(lastAsst?.model).toBe("agy-acp/gemini-4-hydrogen-medium");
		expect(fgConv.lastModel).toBe("agy-acp/gemini-4-hydrogen-medium");
		warnSpy.mockRestore();

		// 2) isBgStart 独立 driver 发请求前必须同步 setModel 与 setThinkingLevel
		const bgConv = (session as any).conversations.get("uconv-bg");
		bgCalls.length = 0;
		bgThinkingCalls.length = 0;
		await session.prompt("run in bg", undefined, false, bgConv, "", { background: true, cwd });
		expect(bgCalls).toContain("agy-acp/claude-sonnet-5-5-low");
		expect(bgThinkingCalls.length).toBeGreaterThanOrEqual(1);

		// 3) attachBgTurnToForeground 切回后台轮次时应同步调用被接管前台 driver（bgDriver）的 setModel 与 setThinkingLevel
		bgCalls.length = 0;
		bgThinkingCalls.length = 0;
		(session as any).thinkingLevel = "low";
		(session as any).isStreaming = false;
		(session as any).turnConvId = null;
		(session as any).bgTurns.set("uconv-bg", {
			conv: (session as any).conversations.get("uconv-bg"),
			cwd,
			model: "agy-acp/claude-sonnet-5-5-low",
			thinking: "medium",
			driver: bgDriver,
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
		await session.switchConversation("uconv-bg");
		expect(bgCalls[bgCalls.length - 1]).toBe("agy-acp/claude-sonnet-5-5-low");
		expect(bgThinkingCalls[bgThinkingCalls.length - 1]).toBe("medium");
		expect((session as any).thinkingLevel).toBe("medium");

		// 4) 切回模型已下线（不在动态列表中）的历史会话时，虽不切模型但仍应恢复其 lastThinking
		await agyStore.saveConversation(cwd, {
			id: "uconv-removed-model",
			title: "旧模型会话",
			engine: "agy-acp",
			createdAt: now - 4000,
			updatedAt: now - 2000,
			lastModel: "agy-acp/non-existent-legacy-model",
			lastThinking: "high",
			messages: [{ id: "m-old", role: "user", content: [{ type: "text", text: "old" }], timestamp: now - 2000 }],
		});
		(session as any).isStreaming = false;
		(session as any).turnConvId = null;
		(session as any).thinkingLevel = "low";
		await session.switchConversation("uconv-removed-model");
		expect((session as any).thinkingLevel).toBe("high");

		session.dispose();
	});

	it("外部原生 agy 快照更新活跃会话 lastModel 时同步 currentModel 与快照，非活跃会话不串台", async () => {
		const cwd = process.cwd();
		const now = Date.now();
		const agyStore = new UniversalSessionStore(testDataDir, "agy");
		await agyStore.saveConversation(cwd, {
			id: "agy-ext-active",
			title: "活跃外部会话",
			engine: "agy",
			driverSessionId: "cascade-ext-active",
			createdAt: now - 2000,
			updatedAt: now - 1000,
			lastModel: "agy/gemini-4-neon-medium",
			messages: [],
		});
		await agyStore.saveConversation(cwd, {
			id: "agy-ext-other",
			title: "非活跃外部会话",
			engine: "agy",
			driverSessionId: "cascade-ext-other",
			createdAt: now - 3000,
			updatedAt: now - 2000,
			lastModel: "agy/gemini-4-neon-medium",
			messages: [],
		});

		const emitted: ServerMessage[] = [];
		const { driver, setModelCalls } = createMockAgyDriver([
			{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
			{ id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
		]);
		(driver as any).id = "agy";

		const session = new UniversalSession({
			clientId: "c-ext",
			cwd,
			agentDir: testAgentDir,
			engine: "agy",
			stateStore,
			send: (msg) => emitted.push(msg),
			store: agyStore,
			driver,
		});
		await session.switchConversation("agy-ext-active");
		expect((session as any).currentModel).toBe("agy/gemini-4-neon-medium");

		// 1) 活跃会话收到外部新模型快照：应同步更新 currentModel、driver.setModel 与下发快照
		const changed = applyAgyNativeExternalSnapshot(session as unknown as AgyWakeupHost, "cascade-ext-active", {
			conversationId: "cascade-ext-active",
			status: "CASCADE_RUN_STATUS_IDLE",
			fullyIdle: true,
			messages: [],
			maxStepIndex: -1,
			isWorking: false,
			lastModel: "agy/claude-sonnet-5-5-low",
			hasCompleteBaseline: false,
		});
		expect(changed).toBe(true);
		await new Promise((r) => setTimeout(r, 10));
		expect((session as any).currentModel).toBe("agy/claude-sonnet-5-5-low");
		expect(setModelCalls[setModelCalls.length - 1]).toBe("agy/claude-sonnet-5-5-low");
		const snapshots = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot");
		const latest = snapshots[snapshots.length - 1].state;
		expect(`${latest.model?.provider}/${latest.model?.id}`).toBe("agy/claude-sonnet-5-5-low");

		// 2) 非活跃会话收到外部新模型快照：仅更新自身 lastModel，不得污染当前活跃会话的 currentModel
		const otherChanged = applyAgyNativeExternalSnapshot(session as unknown as AgyWakeupHost, "cascade-ext-other", {
			conversationId: "cascade-ext-other",
			status: "CASCADE_RUN_STATUS_IDLE",
			fullyIdle: true,
			messages: [],
			maxStepIndex: -1,
			isWorking: false,
			lastModel: "agy/gemini-4-neon-medium",
			hasCompleteBaseline: false,
		});
		expect(otherChanged).toBe(false);
		expect((session as any).currentModel).toBe("agy/claude-sonnet-5-5-low");

		session.dispose();
	});

	it("listModels 返回 builtin 兜底表（含混入 Magpie discovered 模型）时不误标 dynamicModelsLoaded，切回与续聊保留历史模型", async () => {
		const cwd = process.cwd();
		const now = Date.now();
		await store.saveConversation(cwd, {
			id: "uconv-neon",
			title: "Neon 会话",
			engine: "agy",
			createdAt: now - 1000,
			updatedAt: now,
			lastModel: "agy/gemini-neon-medium",
			messages: [],
		});
		await store.saveConversation(cwd, {
			id: "uconv-helium",
			title: "Helium 历史会话",
			engine: "agy",
			createdAt: now - 2000,
			updatedAt: now - 500,
			lastModel: "gemini-future-helium-medium",
			messages: [],
		});

		const emitted: ServerMessage[] = [];
		const { driver, setModelCalls } = createMockAgyDriver([
			{ id: "default", name: "Default", discoverySource: "builtin" },
			{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)", discoverySource: "builtin" },
			{ id: "agy/magpie/custom-model", name: "Custom Magpie", discoverySource: "discovered" },
		]);
		(driver as any).id = "agy";
		(driver as any).createSession = async () => "mock-sid-helium";
		(driver as any).sendPrompt = async (_prompt: string, _attachments: unknown, sink: any) => {
			sink.onTextDelta?.("ok");
			sink.onTurnComplete?.({ model: "gemini-future-helium-medium" });
		};

		const session = new UniversalSession({
			clientId: "c-builtin",
			cwd,
			agentDir: testAgentDir,
			engine: "agy",
			stateStore,
			send: (msg) => emitted.push(msg),
			store,
			driver,
		});
		await Promise.resolve();

		// 1) 重启冷启动期间 listModels 回退到 builtin 兜底表，不得将 dynamicModelsLoaded 置为 true
		await session.listModels();
		expect(session.dynamicModelsLoaded).toBe(false);

		// 2) 切回不在兜底表中的历史模型会话时，应恢复原模型而不是静默停留在 neon
		await session.switchConversation("uconv-helium");
		expect((session as any).currentModel).toBe("gemini-future-helium-medium");
		expect(setModelCalls[setModelCalls.length - 1]).toBe("gemini-future-helium-medium");

		// 3) 直接发消息时，turnModel 同样保留原模型而不是回落到 currentModel
		setModelCalls.length = 0;
		await session.prompt("继续排查");
		expect(setModelCalls).toContain("gemini-future-helium-medium");

		session.dispose();
	});

	it("冷启动拿到 builtin 兜底表后，首轮正常完成会自动补拉在线模型列表并置 dynamicModelsLoaded=true", async () => {
		const cwd = process.cwd();
		const now = Date.now();
		await store.saveConversation(cwd, {
			id: "uconv-cold",
			title: "冷启动会话",
			engine: "agy",
			createdAt: now - 1000,
			updatedAt: now,
			lastModel: "agy/gemini-neon-medium",
			messages: [],
		});

		let listCallCount = 0;
		const emitted: ServerMessage[] = [];
		const { driver } = createMockAgyDriver([]);
		(driver as any).id = "agy";
		(driver as any).createSession = async () => "mock-sid-cold";
		(driver as any).sendPrompt = async (_prompt: string, _attachments: unknown, sink: any) => {
			sink.onTextDelta?.("ok");
			sink.onTurnComplete?.({ model: "agy/gemini-neon-medium" });
		};
		(driver as any).listModels = async () => {
			listCallCount += 1;
			if (listCallCount === 1) {
				return [{ id: "default", name: "Default", discoverySource: "builtin" as const }];
			}
			return [
				{ id: "default", name: "Default", discoverySource: "discovered" as const },
				{ id: "gemini-helium-medium", name: "Gemini Helium (Medium)", discoverySource: "discovered" as const },
				{ id: "gemini-neon-medium", name: "Gemini Neon (Medium)", discoverySource: "discovered" as const },
			];
		};

		const session = new UniversalSession({
			clientId: "c-cold-refresh",
			cwd,
			agentDir: testAgentDir,
			engine: "agy",
			stateStore,
			send: (msg) => emitted.push(msg),
			store,
			driver,
		});
		await Promise.resolve();

		await session.listModels();
		expect(listCallCount).toBe(1);
		expect(session.dynamicModelsLoaded).toBe(false);

		emitted.length = 0;
		await session.prompt("你好");
		// 等待 finishTurn 触发的异步补拉微任务完成
		await new Promise((r) => setTimeout(r, 20));

		expect(listCallCount).toBe(2);
		expect(session.dynamicModelsLoaded).toBe(true);
		expect(session.modelsMap.has("agy/gemini-helium-medium")).toBe(true);
		const modelFrames = emitted.filter((m): m is Extract<ServerMessage, { type: "models" }> => m.type === "models");
		expect(modelFrames.length).toBeGreaterThanOrEqual(1);

		session.dispose();
	});
});
