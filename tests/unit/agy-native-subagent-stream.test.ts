import { describe, expect, it, vi } from "vitest";
import {
	type AgyPendingSubagentArgs,
	type AgySubagentSpawnInfo,
	dispatchAgySideEffects,
	extractAgySubagentSpawnInfo,
	isAgyInvokeSubagentTool,
} from "../../server/universal/agy-side-effects.js";
import { AgyCascadeProjection, type AgyProjectedSnapshot } from "../../server/universal/agy-state-mapper.js";
import { handleAgySubagentSpawned, type AgySessionAdapterHost } from "../../server/universal/agy-session-adapter.js";
import { applyAgyNativeExternalSnapshot, type AgyWakeupHost } from "../../server/universal/agy-wakeup-sync.js";
import {
	AgyNativeStreamManager,
	type AgyNativeStreamHost,
	type SessionStreamEntry,
} from "../../server/universal/drivers/agy-native-stream.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";
import { refreshSessions } from "../../server/universal/universal-session-list.js";

function makeConversation(partial: Partial<UniversalConversation> & { id: string }): UniversalConversation {
	return {
		title: partial.id,
		cwd: "/tmp/proj",
		engine: "agy",
		messages: [],
		createdAt: 1000,
		updatedAt: 1000,
		...partial,
	};
}

function makeSnapshot(partial: Partial<AgyProjectedSnapshot> = {}): AgyProjectedSnapshot {
	return {
		trajectoryId: "traj-1",
		status: "CASCADE_RUN_STATUS_IDLE",
		fullyIdle: true,
		isWorking: false,
		messages: [],
		maxStepIndex: -1,
		hasCompleteBaseline: true,
		...partial,
	};
}

describe("agy 原生子代理实时挂流（方案 A）", () => {
	it("识别 invoke_subagent / invokeSubagent 并从真实格式结果提取 conversationId 与元数据", () => {
		expect(isAgyInvokeSubagentTool("invoke_subagent")).toBe(true);
		expect(isAgyInvokeSubagentTool("invokeSubagent")).toBe(true);
		expect(isAgyInvokeSubagentTool("run_command")).toBe(false);

		const resultText = [
			"Created At: 2026-12-22T18:30:35+08:00",
			"Completed At: 2026-12-22T18:30:36+08:00",
			"Created the following subagent:",
			"{",
			'  "conversationId": "971ab626-0e52-463c-afea-7abed5a29654",',
			'  "logAbsoluteUri": "file:///root/.gemini/antigravity-cli/brain/971ab626/.system_generated/logs/transcript.jsonl",',
			'  "workspaceUris": ["file:///projects/len-deck-dev"]',
			"}",
		].join("\n");

		const info = extractAgySubagentSpawnInfo(
			"invoke_subagent",
			resultText,
			{ role: "Proposal Reviewer", typeName: "research", prompt: "review" },
			"tc-1",
		);
		expect(info).toEqual({
			conversationId: "971ab626-0e52-463c-afea-7abed5a29654",
			toolName: "invoke_subagent",
			toolCallId: "tc-1",
			role: "Proposal Reviewer",
			typeName: "research",
			prompt: "review",
			logAbsoluteUri: "file:///root/.gemini/antigravity-cli/brain/971ab626/.system_generated/logs/transcript.jsonl",
		});

		expect(extractAgySubagentSpawnInfo("invoke_subagent", "no json here")).toBeNull();
		expect(extractAgySubagentSpawnInfo("run_command", resultText)).toBeNull();
	});

	it("dispatchAgySideEffects 跨帧关联 tool_start 参数与 tool_end 结果并在 suppressTurnStatus 下正常触发", () => {
		const projection = new AgyCascadeProjection("parent-1");
		const pendingSubagentArgs = new Map<string, AgyPendingSubagentArgs>();
		const waitingState = {
			waitingKeys: new Set<string>(),
			pendingInteractions: new Map(),
			nextRequestId: (kind: "approval" | "question") => `req-${kind}`,
			pendingSubagentArgs,
		};
		const spawned: AgySubagentSpawnInfo[] = [];

		dispatchAgySideEffects({
			cascadeId: "parent-1",
			update: {},
			projection,
			deltas: [
				{
					type: "tool_start",
					stepIndex: 1,
					toolCallId: "tc-sub-1",
					toolName: "invokeSubagent",
					args: { Role: "Code Auditor", TypeName: "research", Prompt: "audit" },
				},
			],
			waitingState,
			options: { suppressTurnStatus: true },
			target: { onSubagentSpawned: (info) => spawned.push(info) },
		});
		expect(spawned).toHaveLength(0);
		expect(pendingSubagentArgs.get("tc-sub-1")).toEqual({
			role: "Code Auditor",
			typeName: "research",
			prompt: "audit",
		});

		// 失败的 tool_end 不派发且必须清理暂存参数
		dispatchAgySideEffects({
			cascadeId: "parent-1",
			update: {},
			projection,
			deltas: [
				{
					type: "tool_start",
					stepIndex: 2,
					toolCallId: "tc-sub-fail",
					toolName: "invoke_subagent",
					args: { Role: "Fail" },
				},
				{
					type: "tool_end",
					stepIndex: 3,
					toolCallId: "tc-sub-fail",
					toolName: "invoke_subagent",
					resultText: '{"conversationId":"should-not-emit-1234"}',
					isError: true,
				},
			],
			waitingState,
			options: { suppressTurnStatus: true },
			target: { onSubagentSpawned: (info) => spawned.push(info) },
		});
		expect(pendingSubagentArgs.has("tc-sub-fail")).toBe(false);
		expect(spawned).toHaveLength(0);

		// 成功的 tool_end 跨帧消费参数并派发
		dispatchAgySideEffects({
			cascadeId: "parent-1",
			update: {},
			projection,
			deltas: [
				{
					type: "tool_end",
					stepIndex: 4,
					toolCallId: "tc-sub-1",
					toolName: "invokeSubagent",
					resultText: 'Created:\n{"conversationId":"sub-uuid-12345678"}',
					isError: false,
				},
			],
			waitingState,
			options: { suppressTurnStatus: true },
			target: { onSubagentSpawned: (info) => spawned.push(info) },
		});
		expect(pendingSubagentArgs.has("tc-sub-1")).toBe(false);
		expect(spawned).toEqual([
			{
				conversationId: "sub-uuid-12345678",
				toolName: "invokeSubagent",
				toolCallId: "tc-sub-1",
				role: "Code Auditor",
				typeName: "research",
				prompt: "audit",
			},
		]);
	});

	it("handleAgySubagentSpawned 幂等建单 agy-<subId>、自动挂流并保护已有消息", () => {
		const parent = makeConversation({ id: "uconv-parent", driverSessionId: "parent-sid" });
		const conversations = new Map<string, UniversalConversation>([[parent.id, parent]]);
		const attachExternalSession = vi.fn();
		const queueWrite = vi.fn();
		const refreshSessionsFn = vi.fn();
		const host = {
			cwd: "/tmp/proj",
			engine: "agy",
			driver: { id: "agy", attachExternalSession },
			disposed: false,
			conversations,
			store: { queueWrite },
			isConvStreaming: () => false,
			findConversationByDriverSessionId: (sid: string) =>
				[...conversations.values()].find((c) => c.driverSessionId === sid),
			refreshSessions: refreshSessionsFn,
		} as unknown as AgySessionAdapterHost;

		handleAgySubagentSpawned(host, "parent-sid", {
			conversationId: "sub-1",
			toolName: "invoke_subagent",
			role: "Reviewer",
			typeName: "research",
		});

		const created = conversations.get("agy-sub-1");
		expect(created).toBeDefined();
		expect(created?.isSubagent).toBe(true);
		expect(created?.subagentParentId).toBe("uconv-parent");
		expect(created?.subagentType).toBe("research");
		expect(created?.title).toBe("Reviewer");
		expect(created?.externalWorking).toBe(true);
		expect(attachExternalSession).toHaveBeenCalledWith("sub-1", { autoSubagent: true });
		expect(queueWrite).toHaveBeenCalledTimes(1);
		expect(refreshSessionsFn).toHaveBeenCalledTimes(1);

		// 重复触发时保留已有消息
		created!.messages = [
			{ id: "m1", role: "assistant", content: [{ type: "text", text: "progress" }], timestamp: 1 } as any,
		];
		created!.externalWorking = true;
		handleAgySubagentSpawned(host, "parent-sid", {
			conversationId: "sub-1",
			toolName: "invoke_subagent",
			role: "Reviewer",
			typeName: "research",
		});
		expect(conversations.get("agy-sub-1")?.messages).toHaveLength(1);
		expect(attachExternalSession).toHaveBeenCalledTimes(2);
		expect(refreshSessionsFn).toHaveBeenCalledTimes(1);
	});

	it("applyAgyNativeExternalSnapshot 在子代理退出 working 且未打开时刷新侧栏并释放流", () => {
		const sub = makeConversation({
			id: "agy-sub-done",
			driverSessionId: "sub-done",
			isSubagent: true,
			subagentParentId: "uconv-parent",
			externalWorking: true,
		});
		const conversations = new Map<string, UniversalConversation>([[sub.id, sub]]);
		const detachExternalSession = vi.fn();
		const refreshSessionsFn = vi.fn(async () => {});
		const host: AgyWakeupHost = {
			disposed: false,
			conversations,
			agyRollbackSyncSuppressed: new Set(),
			activeConvId: "uconv-parent",
			currentModel: "gemini-test",
			driver: { id: "agy", detachExternalSession },
			store: { loadConversation: () => null, queueWrite: vi.fn() },
			isConvStreaming: () => false,
			flushSnapshot: vi.fn(),
			refreshSessions: refreshSessionsFn,
			hasAgyMessagesChanged: () => false,
			reconcileAgyStatsFromMessages: () => false,
		};

		const applied = applyAgyNativeExternalSnapshot(host, "sub-done", makeSnapshot({ isWorking: false }));
		expect(applied).toBe(true);
		expect(sub.externalWorking).toBe(false);
		expect(refreshSessionsFn).toHaveBeenCalledTimes(1);
		expect(detachExternalSession).toHaveBeenCalledWith("sub-done");

		// 若用户正打开该子代理，不主动断流
		sub.externalWorking = true;
		host.activeConvId = sub.id;
		detachExternalSession.mockClear();
		applyAgyNativeExternalSnapshot(host, "sub-done", makeSnapshot({ isWorking: false }));
		expect(detachExternalSession).not.toHaveBeenCalled();
	});

	it("流池淘汰优先级：普通空闲流 → 自动子代理流 → 手动外部流", () => {
		const deleteProjectionIfInactive = vi.fn();
		const manager = new AgyNativeStreamManager(
			{
				client: {} as any,
				projections: new Map(),
				waitingKeysBySession: new Map(),
				pendingInteractions: new Map(),
				isDisposed: () => false,
				isAborted: () => false,
				getActiveSessionId: () => "active-main",
				getActiveTurn: () => null,
				setConnected: () => {},
				getExternalStateListener: () => null,
				getExternalSideEffectsListener: () => null,
				ensureProjection: () => new AgyCascadeProjection("x"),
				getOrCreateWaitingKeys: () => new Set(),
				clearPendingInteractionsForSession: () => {},
				handleStreamEnvelope: () => {},
				deleteProjectionIfInactive,
				resolveDisplayModelId: () => "m",
			} as AgyNativeStreamHost,
			{ maxStreams: 3 },
		);

		const makeEntry = (cascadeId: string, lastActiveAt: number): SessionStreamEntry => ({
			cascadeId,
			abortController: new AbortController(),
			needsInitialBaseline: false,
			baselineReady: true,
			baselineResolvers: [],
			externalTimer: null,
			idleTimer: null,
			manualStop: false,
			closed: false,
			lastActiveAt,
		});

		manager.sessionStreams.set("active-main", makeEntry("active-main", 1));
		manager.sessionStreams.set("manual-watch", makeEntry("manual-watch", 2));
		manager.externalWatchedSessions.add("manual-watch");
		manager.sessionStreams.set("auto-sub", makeEntry("auto-sub", 3));
		manager.externalWatchedSessions.add("auto-sub");
		manager.autoWatchedSubagents.add("auto-sub");

		// 无普通空闲流时，优先淘汰 auto-sub，保护 manual-watch 与 active-main
		manager.evictIdleSessionStreamsIfNeeded("new-sub");
		expect(manager.sessionStreams.has("auto-sub")).toBe(false);
		expect(manager.autoWatchedSubagents.has("auto-sub")).toBe(false);
		expect(manager.sessionStreams.has("manual-watch")).toBe(true);
		expect(manager.sessionStreams.has("active-main")).toBe(true);

		// 若存在普通空闲流，优先淘汰普通空闲流
		manager.sessionStreams.set("auto-sub-2", makeEntry("auto-sub-2", 1));
		manager.externalWatchedSessions.add("auto-sub-2");
		manager.autoWatchedSubagents.add("auto-sub-2");
		manager.sessionStreams.set("plain-idle", makeEntry("plain-idle", 10));
		manager.evictIdleSessionStreamsIfNeeded("new-sub-2");
		expect(manager.sessionStreams.has("plain-idle")).toBe(false);
		expect(manager.sessionStreams.has("auto-sub-2")).toBe(true);
	});

	it("refreshSessions 将 externalWorking=true 的 agy-* 子代理标为 open 且 streaming", async () => {
		const parent = makeConversation({ id: "uconv-p", driverSessionId: "p-sid" });
		const sub = makeConversation({
			id: "agy-sub-run",
			driverSessionId: "sub-run",
			isSubagent: true,
			subagentParentId: "uconv-p",
			externalWorking: true,
		});
		const conversations = new Map<string, UniversalConversation>([
			[parent.id, parent],
			[sub.id, sub],
		]);
		let captured: any[] = [];
		await refreshSessions(
			{
				cwd: "/tmp/proj",
				lang: "zh",
				disposed: false,
				isStreaming: false,
				activeConvId: parent.id,
				conversations,
				unpersistedConvIds: new Set(),
				bgTurns: new Map(),
				sinks: new Set(),
				sessionDrafts: { delete: () => {} },
				isConvStreaming: () => false,
				isConvStreamingLocal: () => false,
				getFollowUpQueue: () => [],
				getPendingQuestionForConv: () => null,
				listLocalStreamingTurns: () => [],
				dismissConversation: async () => {},
				refreshSessions: async () => {},
				flushSnapshot: () => {},
				send: (msg: any) => {
					if (msg?.type === "conversations") captured = msg.conversations ?? [];
				},
				emitNotice: () => {},
				onLocalConversations: (convs: any[]) => {
					captured = convs;
				},
				store: {
					listConversationSummaries: () => [...conversations.values()],
					loadConversation: () => null,
				},
				driver: {
					hasActiveSessionStream: () => true,
					resumeSession: async () => {},
				},
			} as any,
			{ force: true },
		);
		const subSummary = captured.find((c) => c.id === "agy-sub-run");
		expect(subSummary).toBeDefined();
		expect(subSummary.isStreaming).toBe(true);
		expect(subSummary.rowKind).toBe("open");
		const parentSummary = captured.find((c) => c.id === "uconv-p");
		expect(parentSummary?.rowKind).toBe("open");
	});
});
