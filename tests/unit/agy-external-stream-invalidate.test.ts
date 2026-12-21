import { describe, expect, it, vi } from "vitest";
import {
	sessionConversationsAsync,
	syncExternalConversation,
	type UniversalSessionListHost,
} from "../../server/universal/universal-session-list.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

function makeConv(overrides: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		id: "agy-cas-1",
		title: "Test Conv",
		createdAt: 1000,
		updatedAt: 2000,
		engine: "agy",
		driverSessionId: "cas-1",
		agySyncedStep: 75,
		messages: [{ id: "agy-live-u-75", role: "user", content: [{ type: "text", text: "测试下" }], timestamp: 2000 }],
		...overrides,
	};
}

function makeHost(opts: {
	memConv: UniversalConversation;
	diskConv: UniversalConversation;
	hasActiveSessionStream?: (sid: string) => boolean;
}): {
	host: UniversalSessionListHost;
	invalidateSession: ReturnType<typeof vi.fn>;
	flushSnapshot: ReturnType<typeof vi.fn>;
} {
	const invalidateSession = vi.fn();
	const flushSnapshot = vi.fn();
	const conversations = new Map<string, UniversalConversation>([[opts.memConv.id, opts.memConv]]);
	const host: UniversalSessionListHost = {
		cwd: "/tmp/paicli",
		lang: "zh",
		disposed: false,
		isStreaming: false,
		activeConvId: opts.memConv.id,
		conversations,
		unpersistedConvIds: new Set(),
		bgTurns: new Map(),
		sinks: new Set([{}]),
		sessionDrafts: { delete: vi.fn() },
		store: {
			listConversationSummaries: () => [opts.diskConv],
			listConversationSummariesAsync: async () => [opts.diskConv],
			loadConversation: () => opts.diskConv,
			loadConversationAsync: async () => opts.diskConv,
		},
		driver: {
			invalidateSession,
			...(opts.hasActiveSessionStream ? { hasActiveSessionStream: opts.hasActiveSessionStream } : {}),
			resumeSession: vi.fn().mockResolvedValue(undefined),
		},
		isConvStreaming: () => false,
		isConvStreamingLocal: () => false,
		listLocalStreamingTurns: () => [],
		getFollowUpQueue: () => [],
		dismissConversation: vi.fn().mockResolvedValue(undefined),
		refreshSessions: vi.fn().mockResolvedValue(undefined),
		flushSnapshot,
		send: vi.fn(),
		emitNotice: vi.fn(),
	};
	return { host, invalidateSession, flushSnapshot };
}

describe("原生 agy 活跃长驻流免受落盘广播 invalidateSession 误杀", () => {
	it("syncExternalConversation：活跃长驻流不触发 invalidateSession，且保留 externalWorking 与更高 agySyncedStep", () => {
		const memConv = makeConv({ agySyncedStep: 76, externalWorking: true, updatedAt: 2000 });
		const staleDisk = makeConv({ agySyncedStep: 75, externalWorking: undefined, updatedAt: 2005 });
		const { host, invalidateSession } = makeHost({
			memConv,
			diskConv: staleDisk,
			hasActiveSessionStream: (sid) => sid === "cas-1",
		});

		syncExternalConversation(host, "/tmp/paicli", "agy-cas-1", "updated");

		expect(invalidateSession).not.toHaveBeenCalled();
		// 较旧的磁盘 agySyncedStep 不覆盖更新的内存态
		expect(host.conversations.get("agy-cas-1")?.agySyncedStep).toBe(76);
		expect(host.conversations.get("agy-cas-1")?.externalWorking).toBe(true);
	});

	it("syncExternalConversation：活跃长驻流接受同水位/更新水位磁盘元数据并保留 externalWorking", () => {
		const memConv = makeConv({ agySyncedStep: 75, externalWorking: true, updatedAt: 2000, title: "旧标题" });
		const freshDisk = makeConv({ agySyncedStep: 75, externalWorking: undefined, updatedAt: 2010, title: "新标题" });
		const { host, invalidateSession } = makeHost({
			memConv,
			diskConv: freshDisk,
			hasActiveSessionStream: (sid) => sid === "cas-1",
		});

		syncExternalConversation(host, "/tmp/paicli", "agy-cas-1", "updated");

		expect(invalidateSession).not.toHaveBeenCalled();
		expect(host.conversations.get("agy-cas-1")?.title).toBe("新标题");
		expect(host.conversations.get("agy-cas-1")?.externalWorking).toBe(true);
	});

	it("syncExternalConversation：ACP 驱动（无 hasActiveSessionStream）仍正常调用 invalidateSession", () => {
		const memConv = makeConv({ id: "uconv-1", engine: "agy-acp", updatedAt: 2000 });
		const freshDisk = makeConv({ id: "uconv-1", engine: "agy-acp", updatedAt: 2500 });
		const { host, invalidateSession } = makeHost({
			memConv,
			diskConv: freshDisk,
		});

		syncExternalConversation(host, "/tmp/paicli", "uconv-1", "updated");

		expect(invalidateSession).toHaveBeenCalledWith("cas-1");
	});

	it("sessionConversationsAsync：磁盘更新但原生 agy 持有活跃长驻流时不调用 invalidateSession", async () => {
		const memConv = makeConv({ updatedAt: 2000 });
		const freshDisk = makeConv({ updatedAt: 2500 });
		const { host, invalidateSession } = makeHost({
			memConv,
			diskConv: freshDisk,
			hasActiveSessionStream: (sid) => sid === "cas-1",
		});

		await sessionConversationsAsync(host, "/tmp/paicli");

		expect(invalidateSession).not.toHaveBeenCalled();
	});
});
