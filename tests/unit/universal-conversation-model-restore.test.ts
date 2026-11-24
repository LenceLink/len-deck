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
} {
	const setModelCalls: string[] = [];
	const driver = {
		id: "agy-acp",
		name: "Antigravity ACP",
		setCwd: () => {},
		setModel: async (modelId: string) => {
			setModelCalls.push(modelId);
		},
		listModels: async () => dynamicModels,
		resumeSession: async () => {},
		getSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
		setThinkingLevel: () => {},
		runTurn: async () => ({ aborted: false }),
		abort: async () => {},
		dispose: () => {},
	} as unknown as BaseAgentDriver;
	return { driver, setModelCalls };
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
});
