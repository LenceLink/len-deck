// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { reducer, writeLocalUiLayout } from "../../web/src/chat/chat-reducer.js";
import { sessionWsHandlers } from "../../web/src/chat/ws-handlers-session.js";
import { createOptimisticQueueTracker, recordOptimisticQueueAdd } from "../../web/src/optimistic-queue.js";

function baseState(): any {
	return {
		status: "closed",
		ready: false,
		terminals: [{ id: "t1" }],
		hostMetrics: { cpu: 1 },
		latencyMs: 12,
		files: [],
		fileChanged: null,
		fileContent: null,
		optimisticQueue: createOptimisticQueueTracker(),
	};
}

function makeUi(overrides: Record<string, unknown> = {}): any {
	return {
		conversationId: "conv-1",
		clientId: "client-1",
		cwd: "/tmp/proj",
		sessionId: "sess-1",
		rev: 1,
		messages: [],
		streamingMessage: null,
		isStreaming: false,
		model: null,
		thinkingLevel: "off",
		availableThinkingLevels: [],
		queue: { steering: [], followUp: [] },
		tools: [],
		version: 1,
		...overrides,
	};
}

function makeChatState(ui: any): any {
	return {
		...baseState(),
		status: "open",
		ready: true,
		engine: "pi",
		state: ui,
		notices: [],
		sessions: [],
		projectSessions: {},
		liveOutputs: new Map(),
		toolStatuses: new Map(),
		approval: null,
		approvals: [],
		goal: { reviewing: false },
	};
}

function snapshotAction(ui: any): any {
	return { type: "snapshot", state: ui };
}

function deltaAction(state: any, appended: any[] = []): any {
	return {
		type: "snapshot_delta",
		msg: {
			type: "snapshot_delta",
			conversationId: state.conversationId,
			rev: state.rev,
			baseRev: state.rev - 1,
			appended,
			state,
		},
	};
}

afterEach(() => localStorage.clear());

describe("chat-reducer", () => {
	it("status open 保留 ready，closed 清空 terminals/hostMetrics/latency", () => {
		const open = reducer(baseState(), { type: "status", status: "open" } as any);
		expect(open.status).toBe("open");
		expect(open.ready).toBe(false);
		expect(open.terminals).toEqual([{ id: "t1" }]);

		const closed = reducer({ ...baseState(), ready: true, status: "open" }, {
			type: "status",
			status: "closed",
		} as any);
		expect(closed.ready).toBe(false);
		expect(closed.terminals).toEqual([]);
		expect(closed.hostMetrics).toBeNull();
		expect(closed.latencyMs).toBeNull();
	});

	it("status closed 为未确认的乐观排队项标记 disconnectedAt", () => {
		const recorded = recordOptimisticQueueAdd(
			createOptimisticQueueTracker(),
			{
				isStreaming: true,
				delegateMode: false,
				conversationId: "conv-1",
				queue: { steering: [], followUp: [] },
				messages: [],
			} as any,
			{ text: "hello", now: 1000 },
		);
		expect(recorded.tracker.adds).toHaveLength(1);
		const closed = reducer({ ...baseState(), status: "open", optimisticQueue: recorded.tracker }, {
			type: "status",
			status: "closed",
		} as any);
		expect(closed.optimisticQueue.adds).toHaveLength(1);
		expect(typeof closed.optimisticQueue.adds[0].disconnectedAt).toBe("number");
	});

	it("domain action 更新对应字段", () => {
		const next = reducer(baseState(), { type: "files", files: [{ path: "a" }] } as any);
		expect(next.files).toEqual([{ path: "a" }]);
		const changed = reducer(next, { type: "file_changed", path: "a" } as any);
		expect(changed.fileChanged).toEqual({ path: "a" });
	});

	it("未知 action 原样返回", () => {
		const state = baseState();
		expect(reducer(state, { type: "unknown-action" } as any)).toBe(state);
	});

	it("writeLocalUiLayout 写入本地布局偏好", () => {
		writeLocalUiLayout({ topbar: { order: ["a"] } } as any);
		expect(JSON.parse(localStorage.getItem("pi-web-ui:ui-layout")!)).toEqual({ topbar: { order: ["a"] } });
	});

	it("共享旁观态收到 conversations 推送时保留共享会话的 activeConversationId", () => {
		const sharedState = {
			...baseState(),
			activeConversationId: "delegate-conv-1",
			state: {
				conversationId: "delegate-conv-1",
				sharedConversation: { owner: "pi-delegate-1", conversationId: "delegate-conv-1", readOnly: true },
			},
		};
		const next = reducer(sharedState, {
			type: "conversations",
			conversations: [{ id: "local-conv-1" }],
			elsewhere: [{ owner: "pi-delegate-1", convId: "delegate-conv-1" }],
			activeId: "local-conv-1",
		} as any);
		expect(next.activeConversationId).toBe("delegate-conv-1");

		// 退出共享旁观后，正常使用服务端推送的本地 activeId
		const localState = {
			...baseState(),
			activeConversationId: "local-conv-1",
			state: { conversationId: "local-conv-1" },
		};
		const nextLocal = reducer(localState, {
			type: "conversations",
			conversations: [{ id: "local-conv-2" }],
			elsewhere: [],
			activeId: "local-conv-2",
		} as any);
		expect(nextLocal.activeConversationId).toBe("local-conv-2");
	});

	it("snapshot_delta 省略可选字段时清除旧值，且与同等全量 snapshot 等价", () => {
		const initial = makeUi({
			externalWorking: true,
			lastTurnClientId: "c-other",
			subagentHandoffs: [{ fromRunId: "r1", toRunId: "r2", timestamp: 100 }],
			errorMessage: "旧错误",
			nativeCli: { id: "cli-1" },
		});
		const afterSnap = reducer(makeChatState(initial), snapshotAction(initial));
		expect(afterSnap.state!.externalWorking).toBe(true);
		expect(afterSnap.state!.lastTurnClientId).toBe("c-other");

		// 服务端增量省略这些可选字段：不应再继承 ui 上的旧值
		const nextFull = makeUi({ rev: 2 });
		const afterDelta = reducer(afterSnap, deltaAction({ ...nextFull }));
		expect(afterDelta.state!.externalWorking).toBeUndefined();
		expect(afterDelta.state!.lastTurnClientId).toBeUndefined();
		expect(afterDelta.state!.subagentHandoffs).toBeUndefined();
		expect(afterDelta.state!.errorMessage).toBeUndefined();
		expect(afterDelta.state!.nativeCli).toBeUndefined();

		// 与直接收到同等全量 snapshot 的结果等价
		const afterFull = reducer(makeChatState(initial), snapshotAction(nextFull));
		expect(afterDelta.state).toEqual(afterFull.state);

		// 显式传 externalWorking: false 时以服务端新值为准
		const afterFalse = reducer(afterSnap, deltaAction(makeUi({ rev: 2, externalWorking: false })));
		expect(afterFalse.state!.externalWorking).toBe(false);
		const afterFalseFull = reducer(makeChatState(initial), snapshotAction(makeUi({ rev: 2, externalWorking: false })));
		expect(afterFalse.state).toEqual(afterFalseFull.state);
	});

	it("snapshot_delta 保留未携带的分页窗口字段，并在携带新值时覆盖", () => {
		const initial = makeUi({ historyStart: 5, historyTotal: 20, historyGeneration: "g1" });
		const afterSnap = reducer(makeChatState(initial), snapshotAction(initial));

		const omitted = reducer(afterSnap, deltaAction(makeUi({ rev: 2 })));
		expect(omitted.state!.historyStart).toBe(5);
		expect(omitted.state!.historyTotal).toBe(20);
		expect(omitted.state!.historyGeneration).toBe("g1");

		// 省略 historyTotal 且有新追加消息时，historyTotal 同步累加 appended 长度
		const appendedMsg = { id: "m-new", role: "user", content: [{ type: "text", text: "hi" }] };
		const omittedWithAppend = reducer(afterSnap, deltaAction(makeUi({ rev: 2 }), [appendedMsg]));
		expect(omittedWithAppend.state!.historyStart).toBe(5);
		expect(omittedWithAppend.state!.historyTotal).toBe(21);
		expect(omittedWithAppend.state!.historyGeneration).toBe("g1");

		const updated = reducer(
			afterSnap,
			deltaAction(makeUi({ rev: 2, historyStart: 2, historyTotal: 10, historyGeneration: "g2" })),
		);
		expect(updated.state!.historyStart).toBe(2);
		expect(updated.state!.historyTotal).toBe(10);
		expect(updated.state!.historyGeneration).toBe("g2");
	});

	it("snapshot_delta 兼容 Pi 省略 draft：undefined 保留旧草稿，null/新对象按服务端更新", () => {
		const draft = { text: "草稿内容", ts: 123 };
		const initial = makeUi({ draft });
		const afterSnap = reducer(makeChatState(initial), snapshotAction(initial));

		// 省略 draft（undefined）时保留旧草稿
		const kept = reducer(afterSnap, deltaAction(makeUi({ rev: 2 })));
		expect(kept.state!.draft).toEqual(draft);

		// 显式 draft: null 时清空
		const cleared = reducer(afterSnap, deltaAction(makeUi({ rev: 2, draft: null })));
		expect(cleared.state!.draft).toBeNull();

		// 显式新草稿对象时更新
		const nextDraft = { text: "新草稿", ts: 456 };
		const replaced = reducer(afterSnap, deltaAction(makeUi({ rev: 2, draft: nextDraft })));
		expect(replaced.state!.draft).toEqual(nextDraft);
	});

	it("snapshot_delta 失配保护：会话/版本/共享 owner 不一致时原样返回 state", () => {
		const initial = makeUi({ sharedConversation: { owner: "owner-a", conversationId: "conv-1" } });
		const afterSnap = reducer(makeChatState(initial), snapshotAction(initial));

		const wrongConv = reducer(afterSnap, deltaAction(makeUi({ conversationId: "conv-other", rev: 2 })));
		expect(wrongConv).toBe(afterSnap);

		const wrongRev = reducer(afterSnap, deltaAction(makeUi({ rev: 3 })));
		expect(wrongRev).toBe(afterSnap);

		const wrongOwner = reducer(
			afterSnap,
			deltaAction(makeUi({ rev: 2, sharedConversation: { owner: "owner-b", conversationId: "conv-1" } })),
		);
		expect(wrongOwner).toBe(afterSnap);
	});

	it("snapshot_delta 省略 pendingApproval / pendingApprovals 时清空顶层审批态（与 snapshot 对齐）", () => {
		const approvalItem = {
			id: "apr-1",
			conversationId: "conv-1",
			toolName: "bash",
			params: { command: "ls" },
		};
		const initial = makeUi({
			pendingApproval: approvalItem,
			pendingApprovals: [approvalItem],
		});
		const afterSnap = reducer(makeChatState(initial), snapshotAction(initial));
		expect(afterSnap.approval).toEqual(approvalItem);
		expect(afterSnap.approvals).toEqual([approvalItem]);

		// 服务端审批已完成并在 delta 中省略两个字段时，前端顶层审批态必须清零
		const afterDelta = reducer(afterSnap, deltaAction(makeUi({ rev: 2 })));
		expect(afterDelta.approval).toBeNull();
		expect(afterDelta.approvals).toEqual([]);
	});
});

describe("sessionWsHandlers.snapshot_delta · 失配零副作用", () => {
	function makeWsCtx(curUi: any) {
		const dispatch = vi.fn();
		const scheduleResync = vi.fn();
		const syncPendingQuestion = vi.fn();
		const wsSend = vi.fn();
		const ctx: any = {
			dispatch,
			scheduleResync,
			syncPendingQuestion,
			wsRef: { current: { readyState: 1, send: wsSend } },
			chatApi: {
				current: {
					chat: {
						state: curUi,
						activeConversationId: curUi?.conversationId ?? null,
					},
				},
			},
		};
		return { ctx, dispatch, scheduleResync, syncPendingQuestion, wsSend };
	}

	it("无基线快照（!cur）时仅请求 get_state 并立即返回，不触发 dispatch 或 syncPendingQuestion", () => {
		const { ctx, dispatch, scheduleResync, syncPendingQuestion, wsSend } = makeWsCtx(null);
		sessionWsHandlers.snapshot_delta(
			{
				type: "snapshot_delta",
				conversationId: "conv-1",
				rev: 2,
				baseRev: 1,
				appended: [],
				state: makeUi({ rev: 2, pendingQuestion: { id: "q1" } }),
			} as any,
			ctx,
		);
		expect(wsSend).toHaveBeenCalledWith(JSON.stringify({ type: "get_state" }));
		expect(scheduleResync).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
		expect(syncPendingQuestion).not.toHaveBeenCalled();
	});

	it("baseRev 或 conversationId 失配时仅触发 scheduleResync 并立即返回，零旁路副作用", () => {
		const cur = makeUi({ conversationId: "conv-1", rev: 5 });

		// baseRev 失配
		const r1 = makeWsCtx(cur);
		sessionWsHandlers.snapshot_delta(
			{
				type: "snapshot_delta",
				conversationId: "conv-1",
				rev: 7,
				baseRev: 6,
				appended: [{ id: "m-new", role: "toolResult", toolCallId: "tc-1", content: [] }],
				state: makeUi({ conversationId: "conv-1", rev: 7, pendingQuestion: null }),
			} as any,
			r1.ctx,
		);
		expect(r1.scheduleResync).toHaveBeenCalledTimes(1);
		expect(r1.dispatch).not.toHaveBeenCalled();
		expect(r1.syncPendingQuestion).not.toHaveBeenCalled();

		// conversationId 失配
		const r2 = makeWsCtx(cur);
		sessionWsHandlers.snapshot_delta(
			{
				type: "snapshot_delta",
				conversationId: "conv-other",
				rev: 6,
				baseRev: 5,
				appended: [],
				state: makeUi({ conversationId: "conv-other", rev: 6, pendingQuestion: null }),
			} as any,
			r2.ctx,
		);
		expect(r2.scheduleResync).toHaveBeenCalledTimes(1);
		expect(r2.dispatch).not.toHaveBeenCalled();
		expect(r2.syncPendingQuestion).not.toHaveBeenCalled();
	});

	it("snapshot_delta 省略 turnDiffs 时沿用上一帧，显式下发空数组时清空", () => {
		const diff = { turnId: "t1", files: [] } as any;
		const s0 = reducer(makeChatState(makeUi({ conversationId: "conv-1", rev: 1, turnDiffs: [diff] })), {
			type: "snapshot",
			state: makeUi({ conversationId: "conv-1", rev: 1, turnDiffs: [diff] }),
		});
		expect(s0.state?.turnDiffs).toEqual([diff]);

		// 服务端省略 turnDiffs（undefined）：前端必须沿用旧值
		const omittedState = makeUi({ conversationId: "conv-1", rev: 2 });
		delete (omittedState as any).turnDiffs;
		const s1 = reducer(s0, {
			type: "snapshot_delta",
			msg: {
				type: "snapshot_delta",
				conversationId: "conv-1",
				rev: 2,
				baseRev: 1,
				appended: [],
				state: omittedState,
			} as any,
		});
		expect(s1.state?.turnDiffs).toEqual([diff]);

		// 服务端显式下发 []：前端必须清空
		const s2 = reducer(s1, {
			type: "snapshot_delta",
			msg: {
				type: "snapshot_delta",
				conversationId: "conv-1",
				rev: 3,
				baseRev: 2,
				appended: [],
				state: makeUi({ conversationId: "conv-1", rev: 3, turnDiffs: [] }),
			} as any,
		});
		expect(s2.state?.turnDiffs).toEqual([]);
	});

	it("snapshot_delta 携带 replaceTail 时截尾拼接并同步 historyTotal；超界时拒收", () => {
		const m1 = { id: "m1", role: "user", content: [] } as any;
		const m2 = { id: "m2", role: "assistant", content: [] } as any;
		const m2v2 = { id: "m2", role: "assistant", content: [{ type: "text", text: "updated" }] } as any;
		const m3 = { id: "m3", role: "toolResult", content: [] } as any;

		const s0 = reducer(makeChatState(makeUi({ conversationId: "conv-1", rev: 1 })), {
			type: "snapshot",
			state: makeUi({
				conversationId: "conv-1",
				rev: 1,
				messages: [m1, m2],
				historyStart: 10,
				historyTotal: 12,
			}),
		});

		const s1 = reducer(s0, {
			type: "snapshot_delta",
			msg: {
				type: "snapshot_delta",
				conversationId: "conv-1",
				rev: 2,
				baseRev: 1,
				replaceTail: 1,
				appended: [m2v2, m3],
				state: makeUi({ conversationId: "conv-1", rev: 2 }),
			} as any,
		});
		expect(s1.state?.messages).toEqual([m1, m2v2, m3]);
		expect(s1.state?.historyTotal).toBe(13);

		// replaceTail 超过当前消息长度：防御性拒收，原样返回 state
		const s2 = reducer(s1, {
			type: "snapshot_delta",
			msg: {
				type: "snapshot_delta",
				conversationId: "conv-1",
				rev: 3,
				baseRev: 2,
				replaceTail: 5,
				appended: [],
				state: makeUi({ conversationId: "conv-1", rev: 3 }),
			} as any,
		});
		expect(s2).toBe(s1);
	});

	it("snapshot_delta 携带 replaceTail 且尾部含乐观 echo 时，先剥离 echo 再截服务端尾并保留 echo", () => {
		const m1 = { id: "m1", role: "user", content: [] } as any;
		const m2 = { id: "m2", role: "assistant", content: [{ type: "text", text: "old" }] } as any;
		const m2v2 = { id: "m2", role: "assistant", content: [{ type: "text", text: "new" }] } as any;
		const echoMsg = { id: "echo-1", role: "user", content: [{ type: "text", text: "pending" }] } as any;

		let st = reducer(makeChatState(makeUi({ conversationId: "conv-1", rev: 1 })), {
			type: "snapshot",
			state: makeUi({ conversationId: "conv-1", rev: 1, messages: [m1, m2] }),
		});
		// 注入客户端乐观 echo（位于尾部）
		st = {
			...st,
			optimisticQueue: {
				...st.optimisticQueue,
				echoes: [
					{
						messageId: "echo-1",
						conversationId: "conv-1",
						rawText: "pending",
						formattedText: "pending",
						baselineUserMsgMatches: 1,
						createdAt: Date.now(),
						clientTurnId: "turn-echo-1",
					},
				],
			} as any,
			state: { ...st.state!, messages: [m1, m2, echoMsg] },
		};

		// 服务端替换 m2 -> m2v2（replaceTail=1）：必须截掉 m2 而不是误截 echo-1，随后 echo-1 重新挂在末尾
		const s1 = reducer(st, {
			type: "snapshot_delta",
			msg: {
				type: "snapshot_delta",
				conversationId: "conv-1",
				rev: 2,
				baseRev: 1,
				replaceTail: 1,
				appended: [m2v2],
				state: makeUi({ conversationId: "conv-1", rev: 2 }),
			} as any,
		});
		expect(s1.state?.messages.map((m) => m.id)).toEqual(["m1", "m2", "echo-1"]);
		expect((s1.state?.messages[1] as any)?.content?.[0]?.text).toBe("new");

		// 若 replaceTail=3（超过真实服务端消息数 2，尽管含 echo 总长是 3）：必须拒收
		const s2 = reducer(s1, {
			type: "snapshot_delta",
			msg: {
				type: "snapshot_delta",
				conversationId: "conv-1",
				rev: 3,
				baseRev: 2,
				replaceTail: 3,
				appended: [],
				state: makeUi({ conversationId: "conv-1", rev: 3 }),
			} as any,
		});
		expect(s2).toBe(s1);
	});
});
