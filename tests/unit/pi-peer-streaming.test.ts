import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { listPeerStreamingConversations } from "../../server/external-running-index.js";
import { handleSessionLifecycleMessage } from "../../server/dispatch-domain-handlers.js";
import { fakeAgentService, fakeClientSession } from "../helpers/fake-session.js";

function makeClient(opts: {
	summaries: any[];
	convs?: Record<string, any>;
	streamingIds?: string[];
	sinkCount?: number;
}) {
	const convMap = new Map<string, any>(Object.entries(opts.convs ?? {}));
	const streamingSet = new Set(opts.streamingIds ?? []);
	return {
		streamingSummariesAll: vi.fn().mockReturnValue(opts.summaries),
		getConversation: vi.fn((id: string) => convMap.get(id)),
		findConversationBySessionFile: vi.fn((targetPath: string) => {
			const abs = resolve(targetPath);
			for (const c of convMap.values()) {
				const sf = c.session?.sessionFile;
				if (sf && resolve(sf) === abs) return c;
			}
			return undefined;
		}),
		conversationStreaming: vi.fn((c: any) => streamingSet.has(c?.id)),
		sinkCount: vi.fn().mockReturnValue(opts.sinkCount ?? 1),
		activeConversations: vi.fn().mockReturnValue(streamingSet.size),
		streamingInCwd: vi.fn().mockReturnValue([]),
		takeoverBriefs: vi.fn().mockReturnValue([]),
		latestActivity: vi.fn().mockReturnValue(Date.now()),
		steerOwnConversation: vi.fn(),
		conversationIdOfSession: vi.fn(),
		resolveExecutionAddress: vi.fn(),
		dismissConversation: vi.fn(),
		dispose: vi.fn(),
		sharedPendingMessages: vi.fn().mockReturnValue([]),
	} as any;
}

describe("Pi 跨客户端非独占流式转圈同步（piElsewhereEnabled=false）", () => {
	it("elsewhereEnabled=false 时返回其他普通客户端流式会话，跳过空闲、delegate 与 scheduler", () => {
		const runningFile = resolve("/work/p1/sessions/s-run.jsonl");
		const clients = new Map<string, any>();

		clients.set(
			"client-a",
			makeClient({
				summaries: [{ convId: "c1", title: "自己跑的", cwd: "/work/p1", isStreaming: true }],
			}),
		);
		clients.set(
			"client-b",
			makeClient({
				summaries: [
					{
						convId: "c1",
						title: "对端正在跑",
						cwd: "/work/p1",
						isStreaming: true,
						sessionFile: runningFile,
						activity: 1700000001000,
					},
					{
						convId: "c2",
						title: "对端空闲会话",
						cwd: "/work/p1",
						isStreaming: false,
						sessionFile: resolve("/work/p1/sessions/s-idle.jsonl"),
					},
					{
						convId: "c3",
						title: "无 sessionId 新会话",
						cwd: "/work/p2",
						isStreaming: true,
					},
				],
				convs: {
					c1: {
						id: "c1",
						title: "对端正在跑",
						cwd: "/work/p1",
						session: {
							sessionId: "sid-running-1",
							sessionFile: runningFile,
							getSessionStats: () => ({ totalMessages: 4 }),
							model: { provider: "openai", id: "gpt-5" },
							thinkingLevel: "medium",
						},
					},
					c3: {
						id: "c3",
						title: "无 sessionId 新会话",
						cwd: "/work/p2",
						session: {},
					},
				},
				streamingIds: ["c1", "c3"],
			}),
		);
		clients.set(
			"pi-delegate-1",
			makeClient({
				summaries: [{ convId: "d1", title: "委派任务", cwd: "/work/p1", isStreaming: true }],
			}),
		);
		clients.set(
			"scheduler:nightly",
			makeClient({
				summaries: [{ convId: "s1", title: "定时任务", cwd: "/work/p1", isStreaming: true }],
			}),
		);

		const res = listPeerStreamingConversations(clients, false, "client-a");
		expect(res).toHaveLength(2);
		expect(res[0]).toMatchObject({
			id: "sid-running-1",
			sessionId: "sid-running-1",
			sessionFile: runningFile,
			title: "对端正在跑",
			cwd: "/work/p1",
			isStreaming: true,
			rowKind: "open",
			messageCount: 4,
			model: "openai/gpt-5",
			thinkingLevel: "medium",
		});
		// 无 sessionId 时用 peer:<clientId>:<convId>，避免与本端 c3 撞 ID
		expect(res[1]).toMatchObject({
			id: "peer:client-b:c3",
			title: "无 sessionId 新会话",
			cwd: "/work/p2",
			isStreaming: true,
			rowKind: "open",
		});

		// piElsewhereEnabled=true 时沿用原 elsewhere，返回空数组
		expect(listPeerStreamingConversations(clients, true, "client-a")).toEqual([]);
	});

	it("ClientSession.emitConversations：本端空闲会话与对端流式会话同文件时自动标 isStreaming=true 且不重复", () => {
		const sharedFile = resolve("/work/p1/sessions/shared.jsonl");
		const otherFile = resolve("/work/p2/sessions/other.jsonl");
		const cs = fakeClientSession() as any;
		cs.convs = new Map([
			[
				"c1",
				{
					id: "c1",
					title: "本端已打开但空闲",
					cwd: "/work/p1",
					isSubagent: false,
					independent: true,
					pinned: false,
					terminals: { countUserBlockingLive: () => 0 },
					session: {
						isStreaming: false,
						sessionId: "sid-shared",
						sessionFile: sharedFile,
						getSessionStats: () => ({ totalMessages: 2 }),
					},
				},
			],
		]);
		cs.activeId = "c1";
		cs.shownInRunningList = vi.fn().mockReturnValue(true);
		cs.conversationStreaming = vi.fn().mockReturnValue(false);
		cs.completionPending = vi.fn().mockReturnValue(false);
		cs.localParentId = vi.fn().mockReturnValue(undefined);
		cs.getPendingQuestionForConv = vi.fn().mockReturnValue(undefined);
		cs.subagentRunOutcome = vi.fn().mockReturnValue({});
		cs.isWaitingOnUser = vi.fn().mockReturnValue(false);
		cs.emitQuestionQueue = vi.fn();
		cs.listExternalRunning = vi.fn().mockReturnValue([]);
		cs.listPeerStreamingConversations = vi.fn().mockReturnValue([
			{
				id: "sid-shared",
				rowKind: "open",
				title: "本端已打开但空闲",
				cwd: "/work/p1",
				messageCount: 3,
				isStreaming: true,
				isSubagent: false,
				sessionId: "sid-shared",
				sessionFile: sharedFile,
			},
			{
				id: "sid-other",
				rowKind: "open",
				title: "对端另一项目正在跑",
				cwd: "/work/p2",
				messageCount: 1,
				isStreaming: true,
				isSubagent: false,
				sessionId: "sid-other",
				sessionFile: otherFile,
			},
		]);
		const emitted: any[] = [];
		cs.emit = vi.fn((m: any) => emitted.push(m));

		cs.emitConversations();

		const convMsg = emitted.find((m) => m.type === "conversations");
		expect(convMsg).toBeDefined();
		expect(convMsg.conversations).toHaveLength(2);
		const localRow = convMsg.conversations.find((c: any) => c.id === "c1");
		const remoteRow = convMsg.conversations.find((c: any) => c.id === "sid-other");
		expect(localRow).toMatchObject({ id: "c1", isStreaming: true, rowKind: "open" });
		expect(remoteRow).toMatchObject({ id: "sid-other", isStreaming: true, rowKind: "open", cwd: "/work/p2" });
	});

	it("tryAttachStreamingSession 与 switch_conversation 支持通过 peerId、sessionId 及本端空闲 convId 挂载共享流式视图", () => {
		const sharedFile = resolve("/work/p1/sessions/shared.jsonl");
		const svc = fakeAgentService() as any;
		svc.clients = new Map();
		svc.openSharedConversation = vi.fn().mockReturnValue(true);

		const viewer = makeClient({
			summaries: [],
			convs: {
				c_local_idle: {
					id: "c_local_idle",
					title: "本地空闲",
					cwd: "/work/p1",
					session: { sessionId: "sid-shared", sessionFile: sharedFile },
				},
				c_local_busy: {
					id: "c_local_busy",
					title: "本地正在跑",
					cwd: "/work/p1",
					session: { sessionId: "sid-shared", sessionFile: sharedFile },
				},
			},
			streamingIds: ["c_local_busy"],
		});
		const owner = makeClient({
			summaries: [
				{ convId: "c_owner_1", title: "对端流式", cwd: "/work/p1", isStreaming: true, sessionFile: sharedFile },
				{ convId: "c_owner_no_sid", title: "对端无sid", cwd: "/work/p2", isStreaming: true },
			],
			convs: {
				c_owner_1: {
					id: "c_owner_1",
					title: "对端流式",
					cwd: "/work/p1",
					session: { sessionId: "sid-shared", sessionFile: sharedFile },
				},
				c_owner_no_sid: {
					id: "c_owner_no_sid",
					title: "对端无sid",
					cwd: "/work/p2",
					session: {},
				},
			},
			streamingIds: ["c_owner_1", "c_owner_no_sid"],
		});
		svc.clients.set("viewer", viewer);
		svc.clients.set("owner", owner);

		const send = vi.fn();

		// 1. 通过 peer:<owner>:<convId> 命中（阶段 1 起不再因流式结束自动踢人）
		expect(svc.tryAttachStreamingSession("viewer", "", send, "peer:owner:c_owner_no_sid")).toBe(true);
		expect(svc.openSharedConversation).toHaveBeenLastCalledWith("viewer", "owner", "c_owner_no_sid", send, {
			readOnly: false,
			autoReleaseOnIdle: false,
		});

		// 2. 通过本端空闲 convId 命中对端同文件流式宿主
		expect(svc.tryAttachStreamingSession("viewer", "", send, "c_local_idle")).toBe(true);
		expect(svc.openSharedConversation).toHaveBeenLastCalledWith("viewer", "owner", "c_owner_1", send, {
			readOnly: false,
			autoReleaseOnIdle: false,
		});

		// 3. 本端自己就在流式跑时不抢占，返回 false 走本端 switchConversation
		expect(svc.tryAttachStreamingSession("viewer", "", send, "c_local_busy")).toBe(false);

		// 4. dispatch switch_conversation 优先触发 tryAttachStreamingSession，命中后不再调 cs.switchConversation
		const cs = { switchConversation: vi.fn() } as any;
		const daemon = { tryAttachStreamingSession: vi.fn().mockReturnValue(true) };
		const handled = handleSessionLifecycleMessage(
			{ type: "switch_conversation", id: "peer:owner:c_owner_no_sid" } as any,
			cs,
			send,
			daemon,
			"viewer",
			send,
		);
		expect(handled).toBe(true);
		expect(daemon.tryAttachStreamingSession).toHaveBeenCalledWith("viewer", "", send, "peer:owner:c_owner_no_sid");
		expect(cs.switchConversation).not.toHaveBeenCalled();
	});
});
