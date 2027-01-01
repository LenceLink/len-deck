import { describe, expect, it, vi } from "vitest";
import * as agyMagpieRoute from "../../server/domains/agy-magpie-route.js";
import {
	type AgyPendingSubagentArgs,
	type AgySubagentSpawnInfo,
	dispatchAgySideEffects,
	extractAgySubagentSpawnInfo,
	isAgyInvokeSubagentTool,
} from "../../server/universal/agy/agy-side-effects.js";
import { AgyCascadeProjection, type AgyProjectedSnapshot } from "../../server/universal/agy/agy-state-mapper.js";
import {
	handleAgySubagentSpawned,
	type AgySessionAdapterHost,
} from "../../server/universal/agy/agy-session-adapter.js";
import {
	agyWakeupState,
	applyAgyNativeExternalSnapshot,
	markAgyExternalAborted,
	stopAgyWatcher,
	syncAgyWakeupForConv,
	watchAgyTranscript,
	type AgyWakeupHost,
} from "../../server/universal/agy/agy-wakeup-sync.js";
import { buildPromptEventSink } from "../../server/universal/universal-prompt-sink.js";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AgyNativeStreamManager,
	type AgyNativeStreamHost,
	type SessionStreamEntry,
} from "../../server/universal/drivers/agy-native-stream.js";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";
import { AgyNativeDriver } from "../../server/universal/drivers/agy-native.js";
import { UniversalSession } from "../../server/universal/universal-session.js";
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
		conversationId: "sub-1",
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

	it("handleAgySubagentSpawned 在 Magpie/ACP 无法挂原生流时降级 transcript.jsonl 监听并同步落盘", () => {
		const routeSpy = vi.spyOn(agyMagpieRoute, "getAgyMagpieDualRoute").mockReturnValue(true);
		try {
			const parent = makeConversation({
				id: "uconv-magpie-p",
				driverSessionId: "magpie-parent-sid",
				lastModel: "agy/wb2api/deepseek-v4.1-flash:high",
			});
			const conversations = new Map<string, UniversalConversation>([[parent.id, parent]]);
			const attachExternalSession = vi.fn(() => true);
			const watchAgyTranscript = vi.fn();
			const saveConversation = vi.fn();
			const queueWrite = vi.fn();
			const refreshSessionsFn = vi.fn();
			const host = {
				cwd: "/tmp/proj",
				engine: "agy",
				driver: { id: "agy", attachExternalSession },
				disposed: false,
				conversations,
				store: { saveConversation, queueWrite },
				watchAgyTranscript,
				isConvStreaming: () => false,
				findConversationByDriverSessionId: (sid: string) =>
					[...conversations.values()].find((c) => c.driverSessionId === sid),
				refreshSessions: refreshSessionsFn,
			} as unknown as AgySessionAdapterHost;

			handleAgySubagentSpawned(host, "magpie-parent-sid", {
				conversationId: "magpie-sub-1",
				toolName: "invoke_subagent",
				role: "Serial 10 Tester",
				typeName: "self",
			});

			const created = conversations.get("agy-magpie-sub-1");
			expect(created).toBeDefined();
			expect(created?.lastModel).toBe("agy/wb2api/deepseek-v4.1-flash:high");
			// 父会话为 Magpie 模型时即使当前 host.driver.attachExternalSession 可返回 true，也不误挂官方 ConnectRPC 流
			expect(attachExternalSession).not.toHaveBeenCalled();
			expect(saveConversation).toHaveBeenCalledWith("/tmp/proj", created);
			expect(watchAgyTranscript).toHaveBeenCalledWith(created, "/tmp/proj", { forceTranscriptFallback: true });
			expect(refreshSessionsFn).toHaveBeenCalledTimes(1);

			// 若子代理已同步完毕且不在运行中，迟到/重复的派发事件不得将其重新置回 externalWorking=true
			created!.agySyncedStep = 10;
			created!.externalWorking = false;
			watchAgyTranscript.mockClear();
			handleAgySubagentSpawned(host, "magpie-parent-sid", {
				conversationId: "magpie-sub-1",
				toolName: "invoke_subagent",
				role: "Serial 10 Tester",
				typeName: "self",
			});
			expect(created?.externalWorking).toBe(false);
			expect(watchAgyTranscript).not.toHaveBeenCalled();
		} finally {
			routeSpy.mockRestore();
		}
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

	it("自动子代理流被流池淘汰时触发 onStreamFallback 降级，避免静默冻结", () => {
		const onStreamFallback = vi.fn();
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
				getExternalSideEffectsListener: () => ({ onStreamFallback }),
				ensureProjection: () => new AgyCascadeProjection("x"),
				getOrCreateWaitingKeys: () => new Set(),
				clearPendingInteractionsForSession: () => {},
				handleStreamEnvelope: () => {},
				deleteProjectionIfInactive: () => {},
				resolveDisplayModelId: () => "m",
			} as AgyNativeStreamHost,
			{ maxStreams: 2 },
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
		manager.sessionStreams.set("auto-sub-evict", makeEntry("auto-sub-evict", 2));
		manager.externalWatchedSessions.add("auto-sub-evict");
		manager.autoWatchedSubagents.add("auto-sub-evict");

		manager.evictIdleSessionStreamsIfNeeded("new-sub");
		expect(manager.sessionStreams.has("auto-sub-evict")).toBe(false);
		expect(onStreamFallback).toHaveBeenCalledWith("auto-sub-evict");
	});

	it("watchAgyTranscript 对 Magpie 子代理跳过 ConnectRPC attach，且终态即使当前打开也停止 transcript 轮询", () => {
		const routeSpy = vi.spyOn(agyMagpieRoute, "getAgyMagpieDualRoute").mockReturnValue(true);
		const origHome = process.env.HOME;
		const tempHome = mkdtempSync(join(tmpdir(), "pi-agy-sub-magpie-open-"));
		process.env.HOME = tempHome;
		const origVitest = process.env.VITEST;
		process.env.VITEST = "false";
		try {
			const sid = "magpie-open-sub-002";
			const logDir = join(tempHome, ".gemini-magpie", "antigravity-cli", "brain", sid, ".system_generated", "logs");
			mkdirSync(logDir, { recursive: true });
			writeFileSync(
				join(logDir, "transcript.jsonl"),
				JSON.stringify({
					step_index: 0,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					content: "done",
					created_at: new Date().toISOString(),
				}) + "\n",
				"utf-8",
			);

			const sub = makeConversation({
				id: `agy-${sid}`,
				driverSessionId: sid,
				isSubagent: true,
				lastModel: "agy/wb2api/deepseek-v4.1-flash:high",
				externalWorking: true,
				agySyncedStep: -1,
				createdAt: Date.now(),
			});
			const attachExternalSession = vi.fn(() => true);
			const host: AgyWakeupHost = {
				disposed: false,
				conversations: new Map([[sub.id, sub]]),
				agyRollbackSyncSuppressed: new Set(),
				activeConvId: sub.id,
				currentModel: "agy/gemini-helium-high",
				driver: { id: "agy", attachExternalSession },
				store: { loadConversation: () => null, queueWrite: vi.fn() },
				isConvStreaming: () => false,
				flushSnapshot: vi.fn(),
				refreshSessions: vi.fn(async () => {}),
				hasAgyMessagesChanged: (a, b) => a.length !== b.length,
				reconcileAgyStatsFromMessages: () => false,
			};

			watchAgyTranscript(host, sub, "/tmp/proj");
			expect(attachExternalSession).not.toHaveBeenCalled();
			expect(agyWakeupState(host).watchers.has(sub.id)).toBe(true);

			// 即使当前正打开该子代理，终态后也必须停止 2s transcript 轮询
			syncAgyWakeupForConv(host, sub, "/tmp/proj");
			expect(sub.externalWorking).toBeUndefined();
			expect(agyWakeupState(host).watchers.has(sub.id)).toBe(false);
		} finally {
			process.env.VITEST = origVitest;
			if (origHome === undefined) delete process.env.HOME;
			else process.env.HOME = origHome;
			routeSpy.mockRestore();
			rmSync(tempHome, { recursive: true, force: true });
		}
	});

	it("applyAgyNativeExternalSnapshot 使用 sourceDriver 释放流而非当前已切换的 host.driver", () => {
		const sub = makeConversation({
			id: "agy-sub-slot",
			driverSessionId: "sub-slot",
			isSubagent: true,
			externalWorking: true,
		});
		const hostDetach = vi.fn();
		const sourceDetach = vi.fn();
		const host: AgyWakeupHost = {
			disposed: false,
			conversations: new Map([[sub.id, sub]]),
			agyRollbackSyncSuppressed: new Set(),
			activeConvId: "other-conv",
			currentModel: "m",
			driver: { id: "agy", detachExternalSession: hostDetach },
			store: { loadConversation: () => null, queueWrite: vi.fn() },
			isConvStreaming: () => false,
			flushSnapshot: vi.fn(),
			refreshSessions: vi.fn(async () => {}),
			hasAgyMessagesChanged: () => false,
			reconcileAgyStatsFromMessages: () => false,
		};

		applyAgyNativeExternalSnapshot(host, "sub-slot", makeSnapshot({ isWorking: false }), {
			detachExternalSession: sourceDetach,
		});
		expect(sourceDetach).toHaveBeenCalledWith("sub-slot");
		expect(hostDetach).not.toHaveBeenCalled();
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

	it("buildPromptEventSink 在 Magpie/ACP onToolStart+onToolEnd(invoke_subagent) 时建单并降级挂监听，常规 ConnectRPC 不重复触发", () => {
		const routeSpy = vi.spyOn(agyMagpieRoute, "getAgyMagpieDualRoute").mockReturnValue(true);
		try {
			const parent = makeConversation({
				id: "uconv-acp-p",
				driverSessionId: "acp-parent-sid",
				lastModel: "agy/wb2api/deepseek-v4.1-flash:high",
			});
			const conversations = new Map<string, UniversalConversation>([[parent.id, parent]]);
			const attachExternalSession = vi.fn(() => true);
			const watchAgyTranscriptFn = vi.fn();
			const saveConversation = vi.fn(async () => {});
			const refreshSessionsFn = vi.fn(async () => {});
			const toolCallMeta = new Map<string, any>();
			const host = {
				cwd: "/tmp/proj",
				engine: "agy",
				disposed: false,
				activeConvId: parent.id,
				conversations,
				toolCallMeta,
				driver: { id: "agy", attachExternalSession },
				store: { saveConversation, queueWrite: vi.fn() },
				isConvStreaming: () => false,
				findConversationByDriverSessionId: (sid: string) =>
					[...conversations.values()].find((c) => c.driverSessionId === sid),
				watchAgyTranscript: watchAgyTranscriptFn,
				refreshSessions: refreshSessionsFn,
				finishActiveThinking: () => {},
				maybeStartAgyBgPollForTool: () => {},
				markFirstToken: () => {},
				pauseStreamGenTiming: () => {},
				refreshLiveRequestUsage: () => true,
				onAgyToolEndBackgroundTask: () => {},
				markMessagesMutated: () => {},
				scheduleThrottledSnapshot: () => {},
			} as any;

			const turn = {
				cwd: "/tmp/proj",
				model: "agy/wb2api/deepseek-v4.1-flash:high",
				driverSessionId: "acp-parent-sid",
				streamingMessage: { id: "a-1", role: "assistant", content: [], timestamp: 1 },
				streamingThinking: "",
				streamingText: "",
				pendingToolResults: [],
				invocationAnchors: [],
				awaitingInvocationAnchor: false,
			} as any;

			const sink = buildPromptEventSink(host, {
				turn,
				conv: parent,
				turnDriver: host.driver,
				isForeground: () => true,
			});

			sink.onToolStart("call-sub-1", "invoke_subagent", {
				Role: "Serial 10 Tester",
				TypeName: "self",
				Prompt: "run 10 tasks",
			});
			sink.onToolEnd("call-sub-1", {
				output:
					'Created the following subagent:\n{\n  "conversationId": "8c46823d-6cb7-4bc9-ad0a-eaf686a15332",\n  "logAbsoluteUri": "file:///root/.gemini-magpie/antigravity-cli/brain/8c46823d/transcript.jsonl"\n}',
			});

			const created = conversations.get("agy-8c46823d-6cb7-4bc9-ad0a-eaf686a15332");
			expect(created).toBeDefined();
			expect(created?.title).toBe("Serial 10 Tester");
			expect(created?.subagentParentId).toBe("uconv-acp-p");
			expect(created?.lastModel).toBe("agy/wb2api/deepseek-v4.1-flash:high");
			expect(attachExternalSession).not.toHaveBeenCalled();
			expect(watchAgyTranscriptFn).toHaveBeenCalledWith(created, "/tmp/proj", { forceTranscriptFallback: true });

			// 前台常规非 Magpie ConnectRPC agy 驱动：跳过 prompt sink，交由 dispatchAgySideEffects 唯一触发
			turn.model = "agy/gemini-helium-high";
			parent.lastModel = "agy/gemini-helium-high";
			sink.onToolStart("call-sub-2", "invoke_subagent", { Role: "Native Sub" });
			sink.onToolEnd("call-sub-2", {
				output: '{"conversationId":"11111111-2222-3333-4444-555555555555"}',
			});
			expect(conversations.has("agy-11111111-2222-3333-4444-555555555555")).toBe(false);

			// 后台独立 driver（turnDriver !== host.driver）未绑定外部监听时：由 prompt sink 接管并挂到 turnDriver
			const bgAttach = vi.fn(() => true);
			const bgDriver = { id: "agy", attachExternalSession: bgAttach } as any;
			const bgSink = buildPromptEventSink(host, {
				turn,
				conv: parent,
				turnDriver: bgDriver,
				isForeground: () => false,
			});
			bgSink.onToolStart("call-sub-bg", "invoke_subagent", { Role: "BG Sub" });
			bgSink.onToolEnd("call-sub-bg", {
				output: '{"conversationId":"99999999-2222-3333-4444-555555555555"}',
			});
			expect(conversations.has("agy-99999999-2222-3333-4444-555555555555")).toBe(true);
			expect(bgAttach).toHaveBeenCalledWith("99999999-2222-3333-4444-555555555555", { autoSubagent: true });
			expect(attachExternalSession).not.toHaveBeenCalled();
		} finally {
			routeSpy.mockRestore();
		}
	});

	it("syncAgyWakeupForConv 在刚建单的 externalWorking 子代理尚未落盘时不误删，显式 deleted 时才删除", () => {
		const origHome = process.env.HOME;
		const tempHome = mkdtempSync(join(tmpdir(), "pi-agy-sub-watch-"));
		process.env.HOME = tempHome;
		try {
			const sid = "magpie-live-sub-001";
			const logDir = join(tempHome, ".gemini-magpie", "antigravity-cli", "brain", sid, ".system_generated", "logs");
			mkdirSync(logDir, { recursive: true });
			writeFileSync(
				join(logDir, "transcript.jsonl"),
				JSON.stringify({
					step_index: 0,
					type: "SYSTEM_MESSAGE",
					status: "DONE",
					created_at: new Date().toISOString(),
					content: "start",
				}) + "\n",
				"utf-8",
			);

			const sub = makeConversation({
				id: `agy-${sid}`,
				driverSessionId: sid,
				isSubagent: true,
				subagentParentId: "uconv-p",
				externalWorking: true,
				agySyncedStep: -1,
			});
			const conversations = new Map<string, UniversalConversation>([[sub.id, sub]]);
			const deleted = new Set<string>();
			const host: AgyWakeupHost = {
				disposed: false,
				conversations,
				agyRollbackSyncSuppressed: new Set(),
				activeConvId: "uconv-p",
				currentModel: "agy/wb2api/deepseek-v4.1-flash:high",
				driver: { id: "agy", attachExternalSession: () => false },
				store: {
					loadConversation: () => null,
					queueWrite: vi.fn(),
					getDeletedAgyIds: () => deleted,
				},
				isConvStreaming: () => false,
				flushSnapshot: vi.fn(),
				refreshSessions: vi.fn(async () => {}),
				hasAgyMessagesChanged: (a, b) => a.length !== b.length,
				reconcileAgyStatsFromMessages: () => false,
			};

			// 异步落盘尚未完成时不得误删
			syncAgyWakeupForConv(host, sub, "/tmp/proj");
			expect(conversations.has(sub.id)).toBe(true);

			// 显式删除标记存在时必须清理
			deleted.add(sub.id);
			syncAgyWakeupForConv(host, sub, "/tmp/proj");
			expect(conversations.has(sub.id)).toBe(false);

			// 确认 watchAgyTranscript 在 attachExternalSession 返回 false 时正常进入 transcript 监听
			const sub2 = makeConversation({
				id: `agy-${sid}`,
				driverSessionId: sid,
				isSubagent: true,
				externalWorking: true,
			});
			const origVitest = process.env.VITEST;
			process.env.VITEST = "false";
			try {
				watchAgyTranscript(host, sub2, "/tmp/proj");
				expect(agyWakeupState(host).watchers.has(sub2.id)).toBe(true);
				stopAgyWatcher(host, sub2.id);
			} finally {
				process.env.VITEST = origVitest;
			}
		} finally {
			if (origHome === undefined) delete process.env.HOME;
			else process.env.HOME = origHome;
			rmSync(tempHome, { recursive: true, force: true });
		}
	});

	it("AgyNativeDriver.abortExternalSession 在原生路径直调 cancelInvocation 且不打断 activeTurn", async () => {
		const driver = new AgyNativeDriver("/tmp/proj");
		const cancelInvocation = vi.fn(async () => {});
		const finish = vi.fn();
		(driver as any).client = { cancelInvocation };
		(driver as any).activeSessionId = "parent-sid";
		(driver as any).activeTurn = { cascadeId: "parent-sid", aborted: false, finish };
		const routeSpy = vi.spyOn(agyMagpieRoute, "getAgyMagpieDualRoute").mockReturnValue(false);
		try {
			const ok = await driver.abortExternalSession("sub-sid-1");
			expect(ok).toBe(true);
			expect(cancelInvocation).toHaveBeenCalledWith("sub-sid-1");
			expect((driver as any).activeSessionId).toBe("parent-sid");
			expect((driver as any).activeTurn.aborted).toBe(false);
			expect(finish).not.toHaveBeenCalled();
		} finally {
			routeSpy.mockRestore();
		}
	});

	it("AgyNativeDriver.abortExternalSession 在 Magpie 路由优先委托已有 magpieDelegate 且不冷启", async () => {
		const driver = new AgyNativeDriver("/tmp/proj");
		(driver as any).currentModelId = "agy/wb2api/deepseek-v4.1-flash:high";
		const cancelInvocation = vi.fn(async () => {});
		(driver as any).client = { cancelInvocation };
		const routeSpy = vi
			.spyOn(agyMagpieRoute, "resolveAgyGeminiRoute")
			.mockReturnValue({ geminiDir: ".gemini-magpie" } as any);
		try {
			// 无 magpieDelegate 时直接返回 false，不误调原生 ConnectRPC
			expect(await driver.abortExternalSession("sub-magpie-1")).toBe(false);
			expect(cancelInvocation).not.toHaveBeenCalled();

			const delegateAbort = vi.fn(async () => true);
			(driver as any).magpieDelegate = { abortExternalSession: delegateAbort };
			expect(await driver.abortExternalSession("sub-magpie-1")).toBe(true);
			expect(delegateAbort).toHaveBeenCalledWith("sub-magpie-1");
			expect(cancelInvocation).not.toHaveBeenCalled();
		} finally {
			routeSpy.mockRestore();
		}
	});

	it("AgyAcpDriver.abortExternalSession 复用父会话连接执行 resume→cancel→close，不打断父 run", async () => {
		const driver = new AgyAcpDriver("/tmp/proj");
		// 无活跃连接时返回 false
		expect(await driver.abortExternalSession("sub-acp-0")).toBe(false);

		const callOrder: string[] = [];
		const conn = {
			isAlive: () => true,
			request: vi.fn(async (method: string, params: any) => {
				callOrder.push(`${method}:${params?.sessionId}`);
				return {};
			}),
			cancel: vi.fn(async (sid: string, mode: string) => {
				callOrder.push(`cancel:${sid}:${mode}`);
			}),
		};
		const parentRun = { sessionId: "parent-acp", connection: conn, cancelled: false };
		(driver as any).active = parentRun;

		const ok = await driver.abortExternalSession("sub-acp-1");
		expect(ok).toBe(true);
		expect(callOrder).toEqual(["session/resume:sub-acp-1", "cancel:sub-acp-1:notification", "session/close:sub-acp-1"]);
		expect(parentRun.cancelled).toBe(false);
		expect((driver as any).suppressReplaySessionIds.has("sub-acp-1")).toBe(false);
	});

	it("UniversalSession.abort 在 externalWorking 子代理上优先走父 bgTurn.driver 定向取消，失败时绝不误杀父会话", async () => {
		const sub = makeConversation({
			id: "agy-sub-x",
			driverSessionId: "sub-x",
			isSubagent: true,
			subagentParentId: "uconv-parent",
			externalWorking: true,
		});
		const parentAbortExternal = vi.fn(async () => true);
		const parentAbort = vi.fn(async () => {});
		const fgAbort = vi.fn(async () => {});
		const fgResume = vi.fn(async () => {});
		const notices: Array<{ level: string; text: string }> = [];
		const fakeSession = {
			activeConvId: sub.id,
			cwd: "/tmp/proj",
			isStreaming: false,
			turnConvId: null,
			abortPromise: null,
			conversations: new Map([[sub.id, sub]]),
			bgTurns: new Map([
				["uconv-parent", { driver: { abortExternalSession: parentAbortExternal, abort: parentAbort } }],
			]),
			driver: {
				getSessionId: () => "uconv-parent",
				resumeSession: fgResume,
				abort: fgAbort,
				abortExternalSession: vi.fn(async () => false),
			},
			denyPendingApprovals: vi.fn(),
			cancelPendingQuestions: vi.fn(),
			isConvStreamingLocal: () => false,
			emitNotice: (level: string, text: string) => notices.push({ level, text }),
			flushSnapshot: vi.fn(),
			refreshSessions: vi.fn(async () => {}),
		} as any;

		await UniversalSession.prototype.abort.call(fakeSession);
		expect(parentAbortExternal).toHaveBeenCalledWith("sub-x");
		expect(parentAbort).not.toHaveBeenCalled();
		expect(fgAbort).not.toHaveBeenCalled();
		expect(fgResume).not.toHaveBeenCalled();
		expect(sub.externalWorking).toBeUndefined();
		expect(notices[0]?.level).toBe("info");

		// 定向取消全部返回 false 时，不得回退到无参 driver.abort()，且保留 externalWorking 并给警告提示
		sub.externalWorking = true;
		parentAbortExternal.mockResolvedValueOnce(false);
		notices.length = 0;
		await UniversalSession.prototype.abort.call(fakeSession);
		expect(fgAbort).not.toHaveBeenCalled();
		expect(parentAbort).not.toHaveBeenCalled();
		expect(sub.externalWorking).toBe(true);
		expect(notices[0]?.level).toBe("warning");
	});

	it("markAgyExternalAborted 停止 watcher 并按指纹抑制同状态回翻，新步骤写入后自动解除抑制", () => {
		const tempHome = mkdtempSync(join(tmpdir(), "agy-sub-abort-fp-"));
		const origHome = process.env.HOME;
		process.env.HOME = tempHome;
		const sid = "sub-abort-fp-1";
		const logDir = join(tempHome, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs");
		mkdirSync(logDir, { recursive: true });
		const logPath = join(logDir, "transcript.jsonl");
		const nowIso = new Date().toISOString();
		const step0 = JSON.stringify({
			step_index: 0,
			type: "SYSTEM_MESSAGE",
			status: "DONE",
			created_at: nowIso,
			content: "sys",
		});
		const step1 = JSON.stringify({
			step_index: 1,
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at: nowIso,
			tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 2" } }],
		});
		const step2 = JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", created_at: nowIso, content: "ok" });
		writeFileSync(logPath, `${step0}\n${step1}\n${step2}\n`, "utf-8");

		try {
			const sub = makeConversation({
				id: `agy-${sid}`,
				driverSessionId: sid,
				isSubagent: true,
				externalWorking: true,
			});
			const host: AgyWakeupHost = {
				disposed: false,
				conversations: new Map([[sub.id, sub]]),
				agyRollbackSyncSuppressed: new Set(),
				activeConvId: sub.id,
				currentModel: "m",
				driver: { id: "agy", detachExternalSession: vi.fn() },
				store: { loadConversation: () => sub, queueWrite: vi.fn() },
				isConvStreaming: () => false,
				flushSnapshot: vi.fn(),
				refreshSessions: vi.fn(async () => {}),
				hasAgyMessagesChanged: (a, b) => a.length !== b.length,
				reconcileAgyStatsFromMessages: () => false,
			};

			markAgyExternalAborted(host, sub.id);
			expect(sub.externalWorking).toBeUndefined();

			// transcript 仍停在 GENERIC DONE（活跃窗口内），同步不得把 externalWorking 翻回 true
			syncAgyWakeupForConv(host, sub, "/tmp/proj");
			expect(sub.externalWorking).toBeUndefined();
			syncAgyWakeupForConv(host, sub, "/tmp/proj", true);
			expect(sub.externalWorking).toBeUndefined();

			// 追加新步骤（指纹变化）后自动解除抑制
			const step3 = JSON.stringify({
				step_index: 3,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: new Date().toISOString(),
				tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 2" } }],
			});
			writeFileSync(logPath, `${step0}\n${step1}\n${step2}\n${step3}\n`, "utf-8");
			syncAgyWakeupForConv(host, sub, "/tmp/proj");
			expect(sub.externalWorking).toBe(true);
		} finally {
			if (origHome === undefined) delete process.env.HOME;
			else process.env.HOME = origHome;
			rmSync(tempHome, { recursive: true, force: true });
		}
	});
});
