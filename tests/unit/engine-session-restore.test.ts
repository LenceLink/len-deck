import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClientStateStore } from "../../server/client-state.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { UniversalAgentService } from "../../server/universal/universal-service.js";
import { MockAgentDriver } from "../../server/universal/drivers/mock-driver.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("按引擎持久化并恢复上次会话", () => {
	it("ClientStateStore 按引擎隔离读写 cwd 与 sessionRef，不互相覆盖", () => {
		const dataDir = makeTempDir("pi-eng-state-");
		const store = new ClientStateStore(join(dataDir, "client-state.json"));

		store.saveEngineSession("c1", "agy-acp", { cwd: "/work/a", sessionRef: "conv-a1" });
		store.saveEngineSession("c1", "codex", { cwd: "/work/b", sessionRef: "conv-b1" });

		// 仅更新 cwd 时保留已有 sessionRef
		store.saveEngineSession("c1", "agy-acp", { cwd: "/work/a2" });
		expect(store.getEngineSession("c1", "agy-acp")).toMatchObject({
			cwd: "/work/a2",
			sessionRef: "conv-a1",
		});
		expect(store.getEngineSession("c1", "codex")).toMatchObject({
			cwd: "/work/b",
			sessionRef: "conv-b1",
		});

		// 显式传 null 清除 sessionRef
		store.saveEngineSession("c1", "agy-acp", { sessionRef: null });
		expect(store.getEngineSession("c1", "agy-acp")?.sessionRef).toBeUndefined();
		expect(store.getEngineSession("c1", "agy-acp")?.cwd).toBe("/work/a2");
	});

	it("UniversalAgentService 重建实例时恢复该引擎上次的目录与非最新会话，不被其他引擎切目录覆盖", async () => {
		const dataDir = makeTempDir("pi-eng-data-");
		const dirA = makeTempDir("pi-eng-wsA-");
		const dirB = makeTempDir("pi-eng-wsB-");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });

		// 预置 agy-acp 在 dirA 下的两条会话：conv-old（较旧）与 conv-new（较新）
		const storeA = new UniversalSessionStore(dataDir, "agy-acp");
		await storeA.saveConversation(dirA, {
			id: "conv-old",
			title: "旧会话",
			createdAt: 1000,
			updatedAt: 1000,
			messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "old" }], timestamp: 1000 }],
		});
		await storeA.saveConversation(dirA, {
			id: "conv-new",
			title: "新会话",
			createdAt: 2000,
			updatedAt: 2000,
			messages: [{ id: "m2", role: "user", content: [{ type: "text", text: "new" }], timestamp: 2000 }],
		});

		const stateStore = new ClientStateStore(join(dataDir, "client-state.json"));
		const svcAgy1 = new UniversalAgentService({
			cwd: dirA,
			dataDir,
			stateStore,
			engine: "agy-acp",
			driverFactory: (cwd) => new MockAgentDriver(cwd),
		});
		const csAgy1 = await svcAgy1.attach("client-1", () => {});
		// 切换到较旧的 conv-old，然后切走引擎（触发 detachSink）
		await csAgy1.switchConversation("conv-old");
		expect(csAgy1.activeConversationId?.()).toBe("conv-old");
		svcAgy1.detach("client-1", () => {});

		// 在另一个引擎 codex 中切到 dirB（修改全局 lastCwd）
		const svcCodex = new UniversalAgentService({
			cwd: dirA,
			dataDir,
			stateStore,
			engine: "codex",
			driverFactory: (cwd) => new MockAgentDriver(cwd),
		});
		const csCodex = await svcCodex.attach("client-1", () => {});
		await csCodex.setCwd(dirB);
		expect(stateStore.get("client-1").lastCwd).toBe(dirB);

		// 模拟服务重启：新建 UniversalAgentService 实例并重新 attach agy-acp
		const svcAgy2 = new UniversalAgentService({
			cwd: dirA,
			dataDir,
			stateStore,
			engine: "agy-acp",
			driverFactory: (cwd) => new MockAgentDriver(cwd),
		});
		const csAgy2 = await svcAgy2.attach("client-1", () => {});
		expect(csAgy2.cwd).toBe(dirA);
		expect(csAgy2.activeConversationId?.()).toBe("conv-old");
	});
});
