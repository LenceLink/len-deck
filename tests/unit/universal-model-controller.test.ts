import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientStateStore } from "../../server/client-state.js";
import type { BaseAgentDriver } from "../../server/universal/driver-base.js";
import type { UniversalSessionStore } from "../../server/universal/session-store.js";
import {
	applyCurrentModel,
	applyCurrentThinking,
	clearDefaultModel,
	listModels,
	resolveProjectDefaultModel,
	seedDefaultClaudeModels,
	seedDefaultDshModels,
	setModel,
	setThinking,
	type UniversalModelControllerHost,
} from "../../server/universal/universal-model-controller.js";
import type { UniversalModelInfo } from "../../server/universal/universal-model-stats.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "universal-model-controller-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function makeConv(overrides: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		id: "conv-1",
		title: "测试会话",
		createdAt: 0,
		updatedAt: 0,
		messages: [],
		...overrides,
	} as unknown as UniversalConversation;
}

function makeHost(overrides: Partial<UniversalModelControllerHost> = {}): UniversalModelControllerHost {
	const agentDir = overrides.agentDir ?? makeTempDir();
	const activeConv = overrides.activeConv ?? makeConv();
	const driver =
		overrides.driver ??
		({
			id: "codex",
			name: "Codex",
			setModel: vi.fn(async () => {}),
			setThinkingLevel: vi.fn(),
			getSupportedThinkingLevels: vi.fn(() => ["low", "medium", "high"]),
		} as unknown as BaseAgentDriver);
	const stateStore =
		overrides.stateStore ??
		({
			getProjectModel: vi.fn(() => undefined),
			getDefaultModel: vi.fn(() => undefined),
			getNewChatModel: vi.fn(() => undefined),
			saveProjectModel: vi.fn(),
			saveNewChatModel: vi.fn(),
			saveDefaultModel: vi.fn(),
		} as unknown as ClientStateStore);
	return {
		clientId: "client-1",
		engine: "codex",
		agentDir,
		cwd: "/ws",
		store: { queueWrite: vi.fn() } as unknown as UniversalSessionStore,
		stateStore,
		activeConv,
		activeConvId: activeConv.id,
		disposed: false,
		switchingProject: false,
		unpersistedConvIds: new Set(),
		modelsMap: new Map<string, UniversalModelInfo>(),
		driver,
		currentModel: "default",
		thinkingLevel: "medium",
		lastAnnouncedModel: null,
		dynamicModelsLoaded: false,
		refreshingModels: false,
		pendingModelRestoreConvId: null,
		isConvStreaming: vi.fn(() => false),
		send: vi.fn(),
		emitNotice: vi.fn(),
		flushSnapshot: vi.fn(),
		pushSettings: vi.fn(),
		settings: { pushClaudePermission: vi.fn() },
		...overrides,
	};
}

describe("universal-model-controller 协作者", () => {
	it("seedDefaultClaudeModels / seedDefaultDshModels 同时写入规范 ID 与裸 ID", () => {
		const claudeHost = makeHost({
			driver: { id: "claude-code", name: "Claude" } as unknown as BaseAgentDriver,
		});
		seedDefaultClaudeModels(claudeHost);
		expect(claudeHost.modelsMap.has("claude-code/sonnet")).toBe(true);
		expect(claudeHost.modelsMap.has("sonnet")).toBe(true);

		const dshHost = makeHost();
		seedDefaultDshModels(dshHost);
		expect(dshHost.modelsMap.get("deepseek/deepseek-v4-flash")?.provider).toBe("deepseek");
		expect(dshHost.modelsMap.has("deepseek-v4-pro")).toBe(true);
	});

	it("applyCurrentModel 空值直接返回，底层 setModel 失败时不抛错但已更新内存状态", async () => {
		const setModelMock = vi.fn(async () => {
			throw new Error("driver offline");
		});
		const host = makeHost({
			driver: { id: "codex", name: "Codex", setModel: setModelMock } as unknown as BaseAgentDriver,
		});
		await applyCurrentModel(host, "");
		expect(setModelMock).not.toHaveBeenCalled();

		await expect(applyCurrentModel(host, "codex/gpt-5")).resolves.toBeUndefined();
		expect(host.currentModel).toBe("codex/gpt-5");
		expect(setModelMock).toHaveBeenCalledWith("codex/gpt-5");
	});

	it("applyCurrentThinking 对非当前 driver 不改宿主内存状态", () => {
		const host = makeHost();
		const setThinking = vi.fn();
		const otherDriver = { id: "other", setThinkingLevel: setThinking } as unknown as BaseAgentDriver;
		applyCurrentThinking(host, "high", otherDriver);
		expect(host.thinkingLevel).toBe("medium");
		expect(setThinking).toHaveBeenCalledWith("high");

		applyCurrentThinking(host, "");
		expect(setThinking).toHaveBeenCalledTimes(1);
	});

	it("setModel 手动切换时写回会话基线与持久化；silent 模式跳过持久化与提示", async () => {
		const conv = makeConv();
		const host = makeHost({ activeConv: conv, activeConvId: conv.id });
		await setModel(host, "gpt-5");
		expect(host.currentModel).toBe("gpt-5");
		expect(conv.lastModel).toBe("gpt-5");
		expect(conv.lastThinking).toBe(host.thinkingLevel);
		expect(host.store.queueWrite).toHaveBeenCalledWith("/ws", conv);
		expect(host.emitNotice).toHaveBeenCalled();
		expect(host.lastAnnouncedModel).toBe("gpt-5");

		vi.clearAllMocks();
		await setModel(host, "gpt-5-mini", { silent: true });
		expect(host.currentModel).toBe("gpt-5-mini");
		expect(host.store.queueWrite).not.toHaveBeenCalled();
		expect(host.emitNotice).not.toHaveBeenCalled();
	});

	it("setModel 底层 driver.setModel 抛错时向上抛出（不静默吞掉）", async () => {
		const host = makeHost({
			driver: {
				id: "codex",
				name: "Codex",
				setModel: vi.fn(async () => {
					throw new Error("setModel failed");
				}),
			} as unknown as BaseAgentDriver,
		});
		await expect(setModel(host, "gpt-5", { silent: true })).rejects.toThrow("setModel failed");
	});

	it("setThinking 按驱动支持档位 clamp 并更新会话基线", () => {
		const conv = makeConv();
		const driverSetThinking = vi.fn();
		const host = makeHost({
			activeConv: conv,
			activeConvId: conv.id,
			driver: {
				id: "codex",
				name: "Codex",
				setThinkingLevel: driverSetThinking,
				getSupportedThinkingLevels: vi.fn(() => ["low", "high"]),
			} as unknown as BaseAgentDriver,
		});
		setThinking(host, "bogus-level");
		expect(driverSetThinking).toHaveBeenCalledWith(host.thinkingLevel);
		expect(conv.lastThinking).toBe(host.thinkingLevel);
		expect(host.store.queueWrite).toHaveBeenCalled();
		expect(host.flushSnapshot).toHaveBeenCalled();
	});

	it("listModels 对 builtin 兜底列表不误标 dynamicModelsLoaded，disposed 时直接返回", async () => {
		const listModelsMock = vi.fn(async () => [{ id: "gpt-5", name: "GPT-5", discoverySource: "builtin" as const }]);
		const host = makeHost({
			driver: { id: "codex", name: "Codex", listModels: listModelsMock } as unknown as BaseAgentDriver,
		});
		await listModels(host);
		expect(host.dynamicModelsLoaded).toBe(false);
		expect(host.modelsMap.has("codex/gpt-5")).toBe(true);
		expect(host.send).toHaveBeenCalledWith(expect.objectContaining({ type: "models" }));
		expect(host.refreshingModels).toBe(false);

		const disposedHost = makeHost({
			disposed: true,
			driver: { id: "codex", name: "Codex", listModels: listModelsMock } as unknown as BaseAgentDriver,
		});
		await listModels(disposedHost);
		expect(disposedHost.refreshingModels).toBe(false);
		expect(disposedHost.send).not.toHaveBeenCalled();
	});

	it("resolveProjectDefaultModel 无保存值时 dsh 回退 deepseek，其余回退 default", () => {
		expect(resolveProjectDefaultModel(makeHost({ driver: { id: "dsh" } as unknown as BaseAgentDriver }))).toBe(
			"deepseek/deepseek-v4-flash",
		);
		expect(resolveProjectDefaultModel(makeHost())).toBe("default");
	});

	it("clearDefaultModel 清空持久化并广播 null", () => {
		const host = makeHost();
		clearDefaultModel(host);
		expect(host.stateStore?.saveDefaultModel).toHaveBeenCalledWith("", "codex");
		expect(host.send).toHaveBeenCalledWith({ type: "default_model", modelId: null });
		expect(host.flushSnapshot).toHaveBeenCalled();
	});
});
