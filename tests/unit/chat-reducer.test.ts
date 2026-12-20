// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { reducer, writeLocalUiLayout } from "../../web/src/chat/chat-reducer.js";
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

	it("snapshot_delta 省略可选字段（如 externalWorking）时立即清除旧值，且保留前端分页窗口字段", () => {
		const prev = {
			...baseState(),
			ready: true,
			status: "open",
			liveOutputs: new Map(),
			toolStatuses: new Map(),
			notices: [],
			state: {
				conversationId: "conv-1",
				rev: 1,
				isStreaming: false,
				externalWorking: true,
				subagentHandoffs: [{ id: "h1" }],
				historyStart: 10,
				historyTotal: 50,
				historyGeneration: 2,
				messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }] }],
			},
		};
		const next = reducer(prev, {
			type: "snapshot_delta",
			msg: {
				type: "snapshot_delta",
				conversationId: "conv-1",
				baseRev: 1,
				state: {
					conversationId: "conv-1",
					rev: 2,
					isStreaming: false,
					// 模拟服务端省略 externalWorking / subagentHandoffs
				},
				appended: [{ id: "m2", role: "assistant", content: [{ type: "text", text: "done" }] }],
			},
		} as any);
		expect(next.state?.externalWorking).toBeUndefined();
		expect(next.state?.subagentHandoffs).toBeUndefined();
		expect(next.state?.historyStart).toBe(10);
		expect(next.state?.historyTotal).toBe(50);
		expect(next.state?.historyGeneration).toBe(2);
		expect(next.state?.messages).toHaveLength(2);
	});
});
