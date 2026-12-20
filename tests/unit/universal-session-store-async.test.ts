import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizePathKey } from "../../server/client-state.js";
import type { ServerMessage } from "../../server/protocol.js";
import { UniversalSessionStore, resetUniversalStoreCacheForTests } from "../../server/universal/session-store.js";
import { refreshSessions, type UniversalSessionListHost } from "../../server/universal/universal-session-list.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-universal-store-async-"));
	tempDirs.push(dir);
	return dir;
}

function cwdHash(cwd: string): string {
	return createHash("sha256").update(normalizePathKey(cwd)).digest("hex").slice(0, 16);
}

function makeConv(overrides: Partial<UniversalConversation> & { id: string }): UniversalConversation {
	const now = Date.now();
	return {
		title: overrides.id,
		createdAt: now,
		updatedAt: now,
		messages: [
			{
				id: `${overrides.id}-m1`,
				role: "user",
				content: [{ type: "text", text: `首条消息 ${overrides.id}` }],
				timestamp: now,
			},
		],
		...overrides,
	};
}

function makeHost(
	cwd: string,
	store: UniversalSessionListHost["store"],
	sent: ServerMessage[],
): UniversalSessionListHost {
	return {
		cwd,
		lang: "zh",
		disposed: false,
		isStreaming: false,
		activeConvId: "",
		conversations: new Map(),
		unpersistedConvIds: new Set(),
		bgTurns: new Map(),
		sinks: new Set(),
		sessionDrafts: { delete: () => {} },
		store,
		driver: { resumeSession: async () => undefined },
		isConvStreaming: () => false,
		isConvStreamingLocal: () => false,
		listLocalStreamingTurns: () => [],
		getFollowUpQueue: () => [],
		dismissConversation: async () => {},
		refreshSessions: async () => {},
		flushSnapshot: () => {},
		send: (msg) => sent.push(msg),
		emitNotice: () => {},
	};
}

afterEach(async () => {
	vi.restoreAllMocks();
	resetUniversalStoreCacheForTests();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("UniversalSessionStore 异步只读热路径", () => {
	it("listConversationSummariesAsync / listConversationsAsync / loadConversationAsync 与同步版一致并命中缓存", async () => {
		const dataDir = await createTempDir();
		const cwd = "/tmp/universal-async-parity";
		const store = new UniversalSessionStore(dataDir, "claude");
		const now = Date.now();
		const convA = makeConv({
			id: "uconv-a",
			title: "会话 A",
			engine: "claude",
			updatedAt: now + 2,
			messages: [
				{ id: "a-m1", role: "user", content: [{ type: "text", text: "A 的第一条" }], timestamp: now },
				{ id: "a-m2", role: "assistant", content: [{ type: "text", text: "A 的回复" }], timestamp: now + 1 },
			],
		});
		const convB = makeConv({ id: "uconv-b", title: "会话 B", engine: "claude", updatedAt: now + 1 });
		await store.saveConversation(cwd, convA);
		await store.saveConversation(cwd, convB);
		await store.flush();

		const summaries = await store.listConversationSummariesAsync(cwd);
		expect(summaries.map((c) => c.id)).toEqual(["uconv-a", "uconv-b"]);
		expect(summaries).toEqual(store.listConversationSummaries(cwd));
		const summaryA = summaries.find((c) => c.id === "uconv-a");
		expect(summaryA).toMatchObject({ messageCount: 2, firstUserText: "A 的第一条", messages: [] });

		const fullList = await store.listConversationsAsync(cwd);
		expect(fullList.map((c) => c.id)).toEqual(["uconv-a", "uconv-b"]);
		expect(fullList.find((c) => c.id === "uconv-a")?.messages.length).toBe(2);
		expect(fullList.map((c) => c.id)).toEqual(store.listConversations(cwd).map((c) => c.id));

		const loaded = await store.loadConversationAsync(cwd, "uconv-a");
		expect(loaded).toEqual(store.loadConversation(cwd, "uconv-a"));
		expect(loaded?.title).toBe("会话 A");
		expect(loaded?.messages.map((m) => m.id)).toEqual(["a-m1", "a-m2"]);
		expect(await store.loadConversationAsync(cwd, "uconv-missing")).toBeNull();
		expect(store.loadConversation(cwd, "uconv-missing")).toBeNull();

		// 缓存命中验证：固定整秒 mtime 后，以相同 size 覆盖为空白内容但保持 mtime/size 不变，
		// 摘要缓存与完整文件缓存都应直接命中而不重新解析（否则 JSON.parse 会失败导致结果丢失）。
		const convFile = join(dataDir, "universal-sessions", "claude", cwdHash(cwd), "uconv-a.json");
		const fixedSec = Math.floor((await stat(convFile)).mtimeMs / 1000);
		await utimes(convFile, fixedSec, fixedSec);
		await store.listConversationSummariesAsync(cwd);
		await store.loadConversationAsync(cwd, "uconv-a");
		const fixedStat = await stat(convFile);
		await writeFile(convFile, Buffer.alloc(fixedStat.size, 0x20));
		await utimes(convFile, fixedSec, fixedSec);

		const cachedSummaries = await store.listConversationSummariesAsync(cwd);
		expect(cachedSummaries.find((c) => c.id === "uconv-a")?.title).toBe("会话 A");
		const cachedLoaded = await store.loadConversationAsync(cwd, "uconv-a");
		expect(cachedLoaded?.title).toBe("会话 A");
		expect(cachedLoaded?.messages.length).toBe(2);
		const cachedFullList = await store.listConversationsAsync(cwd);
		expect(cachedFullList.find((c) => c.id === "uconv-a")?.title).toBe("会话 A");
	});

	it("异步读保持 agy 族引擎隔离语义与 legacy 会话合并语义", async () => {
		const dataDir = await createTempDir();
		const cwd = "/tmp/universal-async-isolation";
		const storeQuick = new UniversalSessionStore(dataDir, "agy-quick");
		const storeAcp = new UniversalSessionStore(dataDir, "agy-acp");
		await storeQuick.saveConversation(
			cwd,
			makeConv({ id: "uconv-quick-1", engine: "agy-quick", driverSessionId: "drv-quick" }),
		);
		await storeAcp.saveConversation(
			cwd,
			makeConv({ id: "uconv-acp-1", engine: "agy-acp", driverSessionId: "drv-acp" }),
		);

		expect((await storeQuick.listConversationSummariesAsync(cwd)).map((c) => c.id)).toEqual(["uconv-quick-1"]);
		expect((await storeQuick.listConversationsAsync(cwd)).map((c) => c.id)).toEqual(["uconv-quick-1"]);
		expect((await storeAcp.listConversationSummariesAsync(cwd)).map((c) => c.id)).toEqual(["uconv-acp-1"]);
		expect((await storeAcp.listConversationsAsync(cwd)).map((c) => c.id)).toEqual(["uconv-acp-1"]);
		expect(await storeAcp.loadConversationAsync(cwd, "uconv-quick-1")).toBeNull();
		expect((await storeAcp.loadConversationAsync(cwd, "uconv-quick-1", { allowSiblingEngines: true }))?.engine).toBe(
			"agy-quick",
		);

		// legacy 会话（旧版位于 universal-sessions/<cwdHash> 下）应被异步列表/加载合并可见
		const legacyCwd = "/tmp/universal-async-legacy";
		const legacyDir = join(dataDir, "universal-sessions", cwdHash(legacyCwd));
		await mkdir(legacyDir, { recursive: true });
		const legacyConv = makeConv({
			id: "uconv-legacy-1",
			title: "旧版会话",
			engine: "claude",
			updatedAt: Date.now() + 10,
		});
		await writeFile(join(legacyDir, "uconv-legacy-1.json"), JSON.stringify(legacyConv));
		const claudeStore = new UniversalSessionStore(dataDir, "claude");
		const legacySummaries = await claudeStore.listConversationSummariesAsync(legacyCwd);
		expect(legacySummaries.map((c) => c.id)).toContain("uconv-legacy-1");
		const legacyList = await claudeStore.listConversationsAsync(legacyCwd);
		expect(legacyList.map((c) => c.id)).toContain("uconv-legacy-1");
		const legacyLoaded = await claudeStore.loadConversationAsync(legacyCwd, "uconv-legacy-1");
		expect(legacyLoaded?.title).toBe("旧版会话");
		await claudeStore.flush();
	});

	it("getGlobalDriverSessionIdsAsync 与同步版缓存命中、返回副本且写删后立即失效", async () => {
		const dataDir = await createTempDir();
		const cwd = "/tmp/universal-async-driver-ids";
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation(cwd, makeConv({ id: "uconv-1", engine: "claude", driverSessionId: "drv-1" }));
		await store.saveConversation(cwd, makeConv({ id: "agy-native-1", engine: "claude", driverSessionId: "drv-agy" }));
		await store.flush();

		const asyncIds = await store.getGlobalDriverSessionIdsAsync();
		expect(asyncIds.has("drv-1")).toBe(true);
		expect(asyncIds.has("drv-agy")).toBe(false);
		expect([...store.getGlobalDriverSessionIds()].sort()).toEqual([...asyncIds].sort());

		// 返回副本隔离：调用方原地修改不得污染缓存
		asyncIds.add("poison-async");
		expect((await store.getGlobalDriverSessionIdsAsync()).has("poison-async")).toBe(false);
		const syncIds = store.getGlobalDriverSessionIds();
		syncIds.add("poison-sync");
		expect(store.getGlobalDriverSessionIds().has("poison-sync")).toBe(false);
		expect((await store.getGlobalDriverSessionIdsAsync()).has("poison-sync")).toBe(false);

		// 缓存命中：TTL 内外部直接落盘的新文件不会触发重扫；store 写入后立即失效并可见
		const cwdDir = join(dataDir, "universal-sessions", "claude", cwdHash(cwd));
		await writeFile(
			join(cwdDir, "uconv-external.json"),
			JSON.stringify(makeConv({ id: "uconv-external", engine: "claude", driverSessionId: "drv-external" })),
		);
		expect(store.getGlobalDriverSessionIds().has("drv-external")).toBe(false);
		expect((await store.getGlobalDriverSessionIdsAsync()).has("drv-external")).toBe(false);

		await store.saveConversation(cwd, makeConv({ id: "uconv-2", engine: "claude", driverSessionId: "drv-2" }));
		const afterSave = await store.getGlobalDriverSessionIdsAsync();
		expect(afterSave.has("drv-2")).toBe(true);
		expect(afterSave.has("drv-external")).toBe(true);

		await store.deleteConversation(cwd, "uconv-2");
		const afterDelete = await store.getGlobalDriverSessionIdsAsync();
		expect(afterDelete.has("drv-2")).toBe(false);
		expect(store.getGlobalDriverSessionIds().has("drv-2")).toBe(false);
		expect(await store.loadConversationAsync(cwd, "uconv-2")).toBeNull();
		expect((await store.listConversationSummariesAsync(cwd)).map((c) => c.id)).not.toContain("uconv-2");

		// TTL 到期后重新扫描，可见外部新增文件
		await writeFile(
			join(cwdDir, "uconv-external-2.json"),
			JSON.stringify(makeConv({ id: "uconv-external-2", engine: "claude", driverSessionId: "drv-external-2" })),
		);
		expect((await store.getGlobalDriverSessionIdsAsync()).has("drv-external-2")).toBe(false);
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
		try {
			expect((await store.getGlobalDriverSessionIdsAsync()).has("drv-external-2")).toBe(true);
		} finally {
			nowSpy.mockRestore();
		}

		// queueWrite 走同一写链，同样在落盘后失效缓存
		store.queueWrite(cwd, makeConv({ id: "uconv-queued", engine: "claude", driverSessionId: "drv-queued" }));
		await store.flush();
		expect((await store.getGlobalDriverSessionIdsAsync()).has("drv-queued")).toBe(true);
	});

	it("并发写入与异步读取交错无异常且写路径串行护栏保持最终快照", async () => {
		const dataDir = await createTempDir();
		const cwd = "/tmp/universal-async-concurrent";
		const store = new UniversalSessionStore(dataDir, "claude");
		const now = Date.now();
		const initial = makeConv({ id: "uconv-serial", title: "first", engine: "claude", updatedAt: now });
		await store.saveConversation(cwd, initial);

		// 同一文件连续入队两个快照：串行写链保证按入队顺序落盘，最终为最后一份
		store.queueWrite(cwd, { ...initial, title: "second", updatedAt: now + 1 });
		store.queueWrite(cwd, { ...initial, title: "third", updatedAt: now + 2 });
		// 同一文件并发 saveConversation：入队顺序即落盘顺序，后调用者最后落盘
		const sameFileWrites = Promise.all([
			store.saveConversation(cwd, { ...initial, title: "fourth", updatedAt: now + 3 }),
			store.saveConversation(cwd, { ...initial, title: "fifth", updatedAt: now + 4 }),
		]);

		const otherWrites = Promise.all([
			store.saveConversation(
				cwd,
				makeConv({ id: "uconv-p1", title: "p1", engine: "claude", driverSessionId: "drv-p1" }),
			),
			store.saveConversation(
				cwd,
				makeConv({ id: "uconv-p2", title: "p2", engine: "claude", driverSessionId: "drv-p2" }),
			),
			store.saveConversation(
				cwd,
				makeConv({ id: "uconv-p3", title: "p3", engine: "claude", driverSessionId: "drv-p3" }),
			),
		]);

		// 与写入交错启动多路异步读取，不应抛异常
		const reads = Promise.all([
			store.listConversationSummariesAsync(cwd),
			store.listConversationsAsync(cwd),
			store.loadConversationAsync(cwd, "uconv-serial"),
			store.getGlobalDriverSessionIdsAsync(),
		]);
		await Promise.all([sameFileWrites, otherWrites]);
		const [summaries, full, loaded, ids] = await reads;
		expect(Array.isArray(summaries)).toBe(true);
		expect(Array.isArray(full)).toBe(true);
		expect(loaded === null || typeof loaded.id === "string").toBe(true);
		expect(ids instanceof Set).toBe(true);

		await store.flush();
		const finalLoaded = await store.loadConversationAsync(cwd, "uconv-serial");
		expect(finalLoaded?.title).toBe("fifth");
		const finalSummaries = await store.listConversationSummariesAsync(cwd);
		expect(finalSummaries.map((c) => c.id).sort()).toEqual(["uconv-p1", "uconv-p2", "uconv-p3", "uconv-serial"]);
		const finalIds = await store.getGlobalDriverSessionIdsAsync();
		expect(finalIds.has("drv-p1")).toBe(true);
		expect(finalIds.has("drv-p2")).toBe(true);
		expect(finalIds.has("drv-p3")).toBe(true);
	});

	it("refreshSessions 优先使用异步 store 方法，旧同步 mock 可优雅降级", async () => {
		const cwd = "/tmp/universal-session-list-async-fallback";
		const conv = makeConv({ id: "uconv-list-1", title: "列表会话", engine: "claude" });
		const asyncSent: ServerMessage[] = [];
		let syncSummaryCalled = false;
		let syncLoadCalled = false;
		const asyncHost = makeHost(
			cwd,
			{
				listConversationSummaries: () => {
					syncSummaryCalled = true;
					return [];
				},
				loadConversation: () => {
					syncLoadCalled = true;
					return null;
				},
				listConversationSummariesAsync: async () => [{ ...conv, messageCount: 1, messages: [] }],
				loadConversationAsync: async () => conv,
			},
			asyncSent,
		);
		await refreshSessions(asyncHost);
		expect(syncSummaryCalled).toBe(false);
		expect(syncLoadCalled).toBe(false);
		expect(asyncSent.some((m) => m.type === "conversations")).toBe(true);
		expect(asyncSent.some((m) => m.type === "sessions")).toBe(true);

		const syncSent: ServerMessage[] = [];
		const syncHost = makeHost(
			cwd,
			{
				listConversationSummaries: () => [{ ...conv, messageCount: 1, messages: [] }],
				loadConversation: () => conv,
			},
			syncSent,
		);
		await refreshSessions(syncHost);
		const conversationsMsg = syncSent.find(
			(m): m is Extract<ServerMessage, { type: "conversations" }> => m.type === "conversations",
		);
		expect(conversationsMsg?.conversations.map((c) => c.id)).toEqual(["uconv-list-1"]);
		const sessionsMsg = syncSent.find((m): m is Extract<ServerMessage, { type: "sessions" }> => m.type === "sessions");
		expect(sessionsMsg?.sessions.map((s) => s.sessionId)).toEqual(["uconv-list-1"]);
	});

	it("refreshSessions 触发 loadConversationAsync 刷新内存会话且并发乱序只保留最新帧", async () => {
		const cwd = "/tmp/universal-session-list-seq";
		const now = Date.now();
		const memOld = makeConv({ id: "uconv-seq", title: "旧内存标题", engine: "claude", updatedAt: now });
		const diskNew = makeConv({ id: "uconv-seq", title: "磁盘新标题", engine: "claude", updatedAt: now + 50 });
		const sent: ServerMessage[] = [];
		let asyncLoadCalls = 0;
		let resolveSlow!: (v: UniversalConversation[]) => void;
		let callCount = 0;
		const host = makeHost(
			cwd,
			{
				listConversationSummaries: () => [],
				loadConversation: () => null,
				listConversationSummariesAsync: () => {
					callCount += 1;
					if (callCount === 1) {
						return new Promise<UniversalConversation[]>((r) => {
							resolveSlow = r;
						});
					}
					return Promise.resolve([{ ...diskNew, messageCount: 1, messages: [] }]);
				},
				loadConversationAsync: async () => {
					asyncLoadCalls += 1;
					return diskNew;
				},
			},
			sent,
		);
		host.conversations.set(memOld.id, memOld);

		// 发起较慢的第一次刷新，再发起较快的第二次刷新
		const slowRefresh = refreshSessions(host);
		const fastRefresh = refreshSessions(host);
		await fastRefresh;
		expect(asyncLoadCalls).toBe(1);
		expect(host.conversations.get("uconv-seq")?.title).toBe("磁盘新标题");

		// 慢刷新后返回旧摘要，因 refreshSeq 已过期应被静默丢弃，不再重复发帧
		const sentCountAfterFast = sent.length;
		resolveSlow([{ ...memOld, title: "过时慢帧", messageCount: 1, messages: [] }]);
		await slowRefresh;
		expect(sent.length).toBe(sentCountAfterFast);
		expect(host.conversations.get("uconv-seq")?.title).toBe("磁盘新标题");
	});
});
