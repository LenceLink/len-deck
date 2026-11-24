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
});
