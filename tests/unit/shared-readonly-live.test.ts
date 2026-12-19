import { describe, expect, it, vi } from "vitest";
import { fakeAgentService } from "../helpers/fake-session.js";
import { handleSessionLifecycleMessage } from "../../server/dispatch-domain-handlers.js";
import type { ServerMessage } from "../../server/protocol.js";

function makeFakeConv(id: string, sessionFile: string, isStreaming: boolean, sessionId?: string) {
	return {
		id,
		title: "测试对话",
		cwd: "/tmp/demo",
		independent: true,
		isSubagent: false,
		session: {
			sessionFile,
			...(sessionId ? { sessionId } : {}),
			isStreaming,
		},
	} as any;
}

describe("跨客户端流式对话自动共享与持续同屏（不再流式结束自动踢回）", () => {
	it("Pi 引擎：另一客户端正在流式输出同一 sessionFile 时自动进入只读观战，回合结束后保持同屏不踢回", () => {
		const service = fakeAgentService();
		const clients = service.clients as Map<string, any>;

		const sessionFile = "/tmp/demo/session-1.jsonl";
		const ownerConv = makeFakeConv("c1", sessionFile, true);
		let subscriber: ((msg: ServerMessage) => void) | null = null;
		const unsub = vi.fn();

		const ownerSession = {
			getConversation: (id: string) => (id === "c1" ? ownerConv : undefined),
			findConversationBySessionFile: (p: string) => (p === sessionFile ? ownerConv : undefined),
			conversationStreaming: () => ownerConv.session.isStreaming,
			sinkCount: () => 1,
			subscribeConversation: (_conv: any, cb: (msg: ServerMessage) => void) => {
				subscriber = cb;
				return unsub;
			},
		};
		const switchSession = vi.fn().mockResolvedValue(undefined);
		const flushSnapshot = vi.fn();
		const viewerSession = {
			getConversation: () => undefined,
			findConversationBySessionFile: () => undefined,
			conversationStreaming: () => false,
			sinkCount: () => 1,
			switchSession,
			flushSnapshot,
		};

		clients.set("owner-pc", ownerSession);
		clients.set("viewer-phone", viewerSession);

		const sent: ServerMessage[] = [];
		const attached = service.tryAttachStreamingSession("viewer-phone", sessionFile, (m: ServerMessage) => sent.push(m));
		expect(attached).toBe(true);
		expect(service.sharedConversationTarget("viewer-phone")?.readOnly).toBe(true);
		// 挂载共享视图后立即结束前端 session transition 进度浮条，避免卡在 26%
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			type: "transition_progress",
			kind: "session",
			target: sessionFile,
			phase: "done",
			progress: 100,
		});

		// 1) 宿主正在流式输出：推送只读 sharedConversation 快照（带 readOnly: true）
		subscriber!({
			type: "snapshot",
			state: { clientId: "owner-pc", isStreaming: true, messages: [] } as any,
		});
		expect(sent).toHaveLength(2);
		expect((sent[1] as any).state.clientId).toBe("viewer-phone");
		expect((sent[1] as any).state.sharedConversation).toEqual({
			owner: "owner-pc",
			conversationId: "c1",
			readOnly: true,
		});

		// 2) 宿主回合结束（isStreaming=false）：阶段 1 起持续同屏，不再自动释放回旧会话
		ownerConv.session.isStreaming = false;
		subscriber!({
			type: "snapshot",
			state: { clientId: "owner-pc", isStreaming: false, messages: [] } as any,
		});
		expect(unsub).not.toHaveBeenCalled();
		expect(service.sharedConversationTarget("viewer-phone")).toBeDefined();
		expect(switchSession).not.toHaveBeenCalled();
		expect((sent[2] as any).state.isStreaming).toBe(false);
		// auto-live 临时只读在双源确认回合结束后自动解锁回可写
		expect(service.sharedConversationTarget("viewer-phone")?.readOnly).toBe(false);
		expect((sent[2] as any).state.sharedConversation).toEqual({
			owner: "owner-pc",
			conversationId: "c1",
		});
		expect((sent[2] as any).state.readOnly).not.toBe(true);
	});

	it("pi-delegate 手动共享观战在回合结束后仍保持同屏", () => {
		const service = fakeAgentService();
		const clients = service.clients as Map<string, any>;
		const sessionFile = "/tmp/demo/delegate-1.jsonl";
		const ownerConv = makeFakeConv("c1", sessionFile, true);
		let subscriber: ((msg: ServerMessage) => void) | null = null;
		const unsub = vi.fn();
		const ownerSession = {
			getConversation: (id: string) => (id === "c1" ? ownerConv : undefined),
			findConversationBySessionFile: (p: string) => (p === sessionFile ? ownerConv : undefined),
			conversationStreaming: () => ownerConv.session.isStreaming,
			sinkCount: () => 1,
			subscribeConversation: (_conv: any, cb: (msg: ServerMessage) => void) => {
				subscriber = cb;
				return unsub;
			},
		};
		const switchSession = vi.fn().mockResolvedValue(undefined);
		const flushSnapshot = vi.fn();
		const viewerSession = {
			getConversation: () => undefined,
			findConversationBySessionFile: () => undefined,
			conversationStreaming: () => false,
			sinkCount: () => 1,
			switchSession,
			flushSnapshot,
		};
		clients.set("pi-delegate-test", ownerSession);
		clients.set("viewer-phone", viewerSession);

		expect(service.openSharedConversation("viewer-phone", "pi-delegate-test", "c1", () => {})).toBe(true);
		ownerConv.session.isStreaming = false;
		subscriber!({
			type: "snapshot",
			state: { clientId: "pi-delegate-test", isStreaming: false, messages: [] } as any,
		});
		expect(unsub).not.toHaveBeenCalled();
		expect(service.sharedConversationTarget("viewer-phone")).toBeDefined();
		expect(switchSession).not.toHaveBeenCalled();
	});

	it("pi-delegate 手动打开本就空闲的会话时保留共享视图并推送快照（不被立即弹回）", () => {
		const service = fakeAgentService();
		const clients = service.clients as Map<string, any>;
		const sessionFile = "/tmp/demo/delegate-sync.jsonl";
		const ownerConv = makeFakeConv("c1", sessionFile, false);
		const unsub = vi.fn();
		const ownerSession = {
			getConversation: (id: string) => (id === "c1" ? ownerConv : undefined),
			findConversationBySessionFile: (p: string) => (p === sessionFile ? ownerConv : undefined),
			conversationStreaming: () => false,
			sinkCount: () => 1,
			subscribeConversation: (_conv: any, cb: (msg: ServerMessage) => void) => {
				cb({ type: "snapshot", state: { clientId: "pi-delegate-sync", isStreaming: false, messages: [] } as any });
				return unsub;
			},
		};
		const switchSession = vi.fn().mockResolvedValue(undefined);
		clients.set("pi-delegate-sync", ownerSession);
		clients.set("viewer-phone", {
			getConversation: () => undefined,
			findConversationBySessionFile: () => undefined,
			conversationStreaming: () => false,
			sinkCount: () => 1,
			switchSession,
			flushSnapshot: vi.fn(),
		});
		const sent: ServerMessage[] = [];

		expect(
			service.openSharedConversation("viewer-phone", "pi-delegate-sync", "c1", (m: ServerMessage) => sent.push(m)),
		).toBe(true);
		expect(unsub).not.toHaveBeenCalled();
		expect(service.sharedConversationTarget("viewer-phone")?.conversation).toBe(ownerConv);
		expect(switchSession).not.toHaveBeenCalled();
		expect(sent).toHaveLength(1);
		expect((sent[0] as any).type).toBe("snapshot");
		expect((sent[0] as any).state.sharedConversation).toEqual({
			owner: "pi-delegate-sync",
			conversationId: "c1",
		});
	});

	it("宿主销毁时手动共享绑定也会切回观战端正常会话", () => {
		const service = fakeAgentService();
		const clients = service.clients as Map<string, any>;
		const sessionFile = "/tmp/demo/manual-owner.jsonl";
		const ownerConv = makeFakeConv("c1", sessionFile, true);
		const ownerSession = {
			getConversation: (id: string) => (id === "c1" ? ownerConv : undefined),
			findConversationBySessionFile: (p: string) => (p === sessionFile ? ownerConv : undefined),
			conversationStreaming: () => true,
			sinkCount: () => 1,
			subscribeConversation: () => vi.fn(),
		};
		const switchSession = vi.fn().mockResolvedValue(undefined);
		clients.set("owner-pc", ownerSession);
		clients.set("viewer-phone", {
			getConversation: () => undefined,
			findConversationBySessionFile: () => undefined,
			conversationStreaming: () => false,
			sinkCount: () => 1,
			switchSession,
			flushSnapshot: vi.fn(),
		});

		expect(service.openSharedConversation("viewer-phone", "owner-pc", "c1", () => {})).toBe(true);
		service.releaseSharedClient(ownerSession as any);
		expect(service.sharedConversationTarget("viewer-phone")).toBeUndefined();
		expect(switchSession).toHaveBeenCalledWith(sessionFile);
	});

	it("Pi 引擎：另一客户端已空闲（isStreaming=false）时不拦截，允许正常打开", () => {
		const service = fakeAgentService();
		const clients = service.clients as Map<string, any>;

		const sessionFile = "/tmp/demo/session-idle.jsonl";
		const ownerConv = makeFakeConv("c2", sessionFile, false);
		clients.set("owner-pc", {
			getConversation: () => ownerConv,
			findConversationBySessionFile: (p: string) => (p === sessionFile ? ownerConv : undefined),
			conversationStreaming: () => false,
			sinkCount: () => 1,
		});
		clients.set("viewer-phone", {
			getConversation: () => undefined,
			findConversationBySessionFile: () => undefined,
			conversationStreaming: () => false,
			sinkCount: () => 1,
		});

		const attached = service.tryAttachStreamingSession("viewer-phone", sessionFile, () => {});
		expect(attached).toBe(false);
	});

	it("switch_session 挂载只读观战时走 sendShared，不会被屏蔽本地帧的 send 吞掉快照", () => {
		const service = fakeAgentService();
		const clients = service.clients as Map<string, any>;

		const sessionFile = "/tmp/demo/session-live.jsonl";
		const ownerConv = makeFakeConv("c-live", sessionFile, true, "sid-live-1");
		let subscriber: ((msg: ServerMessage) => void) | null = null;

		clients.set("owner-pc", {
			getConversation: (id: string) => (id === "c-live" ? ownerConv : undefined),
			findConversationBySessionFile: (p: string) => (p === sessionFile ? ownerConv : undefined),
			streamingSummariesAll: () => [{ convId: "c-live", isStreaming: true, sessionFile }],
			conversationStreaming: () => true,
			sinkCount: () => 1,
			subscribeConversation: (_conv: any, cb: (msg: ServerMessage) => void) => {
				subscriber = cb;
				return vi.fn();
			},
		});
		const switchSession = vi.fn().mockResolvedValue(undefined);
		clients.set("viewer-tab", {
			getConversation: () => undefined,
			findConversationBySessionFile: () => undefined,
			streamingSummariesAll: () => [],
			conversationStreaming: () => false,
			sinkCount: () => 1,
			switchSession,
			flushSnapshot: vi.fn(),
		});

		const delivered: ServerMessage[] = [];
		// 复刻 server/index.ts 中的 send / sendShared 语义：共享态下本地 send 会丢弃 snapshot 帧
		const localSend = (msg: ServerMessage) => {
			if (
				service.sharedConversationTarget("viewer-tab") &&
				(msg.type === "snapshot" || msg.type === "snapshot_delta")
			) {
				return;
			}
			delivered.push(msg);
		};
		const sharedSend = (msg: ServerMessage) => {
			delivered.push(msg);
		};

		const handled = handleSessionLifecycleMessage(
			{ type: "switch_session", path: sessionFile },
			{ switchSession } as any,
			localSend,
			service,
			"viewer-tab",
			sharedSend,
		);
		expect(handled).toBe(true);
		expect(switchSession).not.toHaveBeenCalled();

		subscriber!({
			type: "snapshot",
			state: { clientId: "owner-pc", isStreaming: true, messages: [] } as any,
		});
		expect(delivered.some((m) => m.type === "transition_progress" && m.phase === "done")).toBe(true);
		expect(
			delivered.some(
				(m) =>
					m.type === "snapshot" &&
					m.state.sharedConversation?.owner === "owner-pc" &&
					m.state.sharedConversation?.readOnly === true,
			),
		).toBe(true);
	});

	it("空 path 仅带 sessionId（URL 直达）也可挂载正在流式运行的会话进入只读观战", () => {
		const service = fakeAgentService();
		const clients = service.clients as Map<string, any>;

		const sessionFile = "/tmp/demo/session-by-id.jsonl";
		const ownerConv = makeFakeConv("c-by-id", sessionFile, true, "01a24ce7-1cc3-7394-b694-f68368150061");
		let subscriber: ((msg: ServerMessage) => void) | null = null;

		clients.set("owner-pc", {
			getConversation: (id: string) => (id === "c-by-id" ? ownerConv : undefined),
			findConversationBySessionFile: () => undefined,
			streamingSummariesAll: () => [{ convId: "c-by-id", isStreaming: true, sessionFile }],
			conversationStreaming: () => true,
			sinkCount: () => 1,
			subscribeConversation: (_conv: any, cb: (msg: ServerMessage) => void) => {
				subscriber = cb;
				return vi.fn();
			},
		});
		const switchSession = vi.fn().mockResolvedValue(undefined);
		clients.set("viewer-url", {
			getConversation: () => undefined,
			findConversationBySessionFile: () => undefined,
			streamingSummariesAll: () => [],
			conversationStreaming: () => false,
			sinkCount: () => 1,
			switchSession,
			flushSnapshot: vi.fn(),
		});

		const delivered: ServerMessage[] = [];
		const handled = handleSessionLifecycleMessage(
			{ type: "switch_session", path: "", sessionId: "01a24ce7-1cc3-7394-b694-f68368150061" },
			{ switchSession } as any,
			() => {},
			service,
			"viewer-url",
			(m) => delivered.push(m),
		);
		expect(handled).toBe(true);
		expect(switchSession).not.toHaveBeenCalled();
		subscriber!({
			type: "snapshot",
			state: { clientId: "owner-pc", isStreaming: true, messages: [] } as any,
		});
		expect(
			delivered.some(
				(m) =>
					m.type === "transition_progress" && m.phase === "done" && m.target === "01a24ce7-1cc3-7394-b694-f68368150061",
			),
		).toBe(true);
		expect(
			delivered.some(
				(m) =>
					m.type === "snapshot" &&
					m.state.sharedConversation?.owner === "owner-pc" &&
					m.state.sharedConversation?.readOnly === true,
			),
		).toBe(true);
	});
});
