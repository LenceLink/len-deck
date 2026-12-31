import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationViewerHub } from "../../server/conversation-viewer-hub.js";
import type { ServerMessage, UiMessage, UiState } from "../../server/protocol.js";

function makeUiState(rev: number, sessionId: string, messages: UiMessage[]): UiState {
	return {
		conversationId: "conv-shared-1",
		sessionId,
		rev,
		isStreaming: false,
		messages,
	} as unknown as UiState;
}

describe("DF-06 ConversationViewerHub 多 viewer 快照共享", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("3 个并发 viewer 订阅同一会话并触发广播时，基础 snapshotForConversation 仅调用 1 次，且各 viewer 保持独立 SnapshotEmitter", () => {
		vi.useFakeTimers();
		const hub = new ConversationViewerHub<{ id: string }, UiState>();
		const conv = { id: "conv-shared-1" };

		let rev = 1;
		let sessionId = "sess-a";
		let messages: UiMessage[] = [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }] }];
		const buildSnapshot = vi.fn(() => makeUiState(rev, sessionId, messages));

		const received1: ServerMessage[] = [];
		const received2: ServerMessage[] = [];
		const received3: ServerMessage[] = [];

		// 1) 同一 epoch 内连续接入 3 个 viewer：仅首次构建 1 次基础快照
		const unsub1 = hub.subscribe(conv, {
			conversationId: conv.id,
			isAlive: () => true,
			buildSnapshot,
			send: (m) => received1.push(m),
		});
		const unsub2 = hub.subscribe(conv, {
			conversationId: conv.id,
			isAlive: () => true,
			buildSnapshot,
			send: (m) => received2.push(m),
		});
		const unsub3 = hub.subscribe(conv, {
			conversationId: conv.id,
			isAlive: () => true,
			buildSnapshot,
			send: (m) => received3.push(m),
		});

		expect(buildSnapshot).toHaveBeenCalledTimes(1);
		expect(received1).toHaveLength(1);
		expect(received2).toHaveLength(1);
		expect(received3).toHaveLength(1);
		expect(received1[0].type).toBe("snapshot");
		expect(received2[0].type).toBe("snapshot");
		expect(received3[0].type).toBe("snapshot");

		// 2) 会话新增消息并触发 notify：60ms 防抖到期后 3 个 viewer 共用 1 次构建，各自收到增量帧
		rev = 2;
		messages = [...messages, { id: "m2", role: "assistant", content: [{ type: "text", text: "hello" }] }];
		hub.notify(conv);
		vi.advanceTimersByTime(60);

		expect(buildSnapshot).toHaveBeenCalledTimes(2);
		expect(received1).toHaveLength(2);
		expect(received2).toHaveLength(2);
		expect(received3).toHaveLength(2);
		expect(received1[1].type).toBe("snapshot_delta");
		expect(received2[1].type).toBe("snapshot_delta");
		expect(received3[1].type).toBe("snapshot_delta");

		// 3) 同会话切换底层 sessionId：所有 viewer 各自 forceFull 为全量 snapshot，但基础快照依然只构建 1 次
		rev = 3;
		sessionId = "sess-b";
		messages = [{ id: "m3", role: "user", content: [{ type: "text", text: "new session" }] }];
		hub.notify(conv);
		vi.advanceTimersByTime(60);

		expect(buildSnapshot).toHaveBeenCalledTimes(3);
		expect(received1[2].type).toBe("snapshot");
		expect(received2[2].type).toBe("snapshot");
		expect(received3[2].type).toBe("snapshot");

		// 4) 全部退订后自动释放会话条目
		unsub1();
		unsub2();
		expect(hub.has(conv)).toBe(true);
		unsub3();
		expect(hub.has(conv)).toBe(false);
	});

	it("invalidate 仅失效共享缓存不触发推送，新接入 viewer 会拿到最新快照且 delete 后旧退订不误删新条目", () => {
		vi.useFakeTimers();
		const hub = new ConversationViewerHub<{ id: string }, UiState>();
		const conv = { id: "conv-shared-2" };

		let rev = 1;
		const buildSnapshot = vi.fn(() => makeUiState(rev, "sess-a", []));
		const received1: ServerMessage[] = [];
		const received2: ServerMessage[] = [];

		const unsub1 = hub.subscribe(conv, {
			conversationId: conv.id,
			isAlive: () => true,
			buildSnapshot,
			send: (m) => received1.push(m),
		});
		expect(buildSnapshot).toHaveBeenCalledTimes(1);

		// 静默草稿更新：只失效缓存，不推送给已有 viewer
		rev = 2;
		hub.invalidate(conv);
		vi.advanceTimersByTime(100);
		expect(received1).toHaveLength(1);
		expect(buildSnapshot).toHaveBeenCalledTimes(1);

		// 新接入 viewer 必须重建拿到 rev=2 最新快照
		const unsub2 = hub.subscribe(conv, {
			conversationId: conv.id,
			isAlive: () => true,
			buildSnapshot,
			send: (m) => received2.push(m),
		});
		expect(buildSnapshot).toHaveBeenCalledTimes(2);
		expect(received2).toHaveLength(1);
		expect((received2[0] as { state?: { rev?: number } }).state?.rev).toBe(2);

		// delete 后重新订阅，旧退订不能误删新条目
		hub.delete(conv);
		const unsub3 = hub.subscribe(conv, {
			conversationId: conv.id,
			isAlive: () => true,
			buildSnapshot,
			send: () => {},
		});
		unsub1();
		unsub2();
		expect(hub.has(conv)).toBe(true);
		hub.clear();
		expect(hub.has(conv)).toBe(false);
		unsub3();
	});
});
