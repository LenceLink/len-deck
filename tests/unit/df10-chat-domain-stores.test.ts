import { afterEach, describe, expect, it } from "vitest";
import {
	chatCatalogStore,
	chatConnectionStore,
	chatOverlaysStore,
	chatSessionsStore,
	resetChatDomainStores,
	syncChatDomainStores,
} from "../../web/src/chat/chat-domain-stores";
import type { ChatState } from "../../web/src/chat/chat-types";
import { createInitialChatState } from "../../web/src/chat/initial-state";

/** 以真实初始状态为基底构造测试用 ChatState。 */
function baseChat(overrides: Partial<ChatState> = {}): ChatState {
	return { ...(createInitialChatState() as ChatState), ...overrides };
}

/** 同时订阅 4 个域，返回各域通知计数与取消订阅函数。 */
function subscribeAll() {
	const counts = { connection: 0, sessions: 0, overlays: 0, catalog: 0 };
	const offs = [
		chatConnectionStore.subscribe(() => {
			counts.connection++;
		}),
		chatSessionsStore.subscribe(() => {
			counts.sessions++;
		}),
		chatOverlaysStore.subscribe(() => {
			counts.overlays++;
		}),
		chatCatalogStore.subscribe(() => {
			counts.catalog++;
		}),
	];
	return { counts, unsubscribe: () => offs.forEach((off) => off()) };
}

afterEach(() => {
	resetChatDomainStores();
});

describe("DF-10 路 A：chat-domain-stores 四域隔离", () => {
	it("连接域更新只通知连接域订阅者，其余 3 域为 0", () => {
		const chat = baseChat();
		syncChatDomainStores(chat);
		const { counts, unsubscribe } = subscribeAll();
		try {
			syncChatDomainStores({ ...chat, status: "open", ready: true });
			expect(counts).toEqual({ connection: 1, sessions: 0, overlays: 0, catalog: 0 });
			expect(chatConnectionStore.getSnapshot().status).toBe("open");
		} finally {
			unsubscribe();
		}
	});

	it("会话域更新只通知会话域订阅者，其余 3 域为 0", () => {
		const chat = baseChat();
		syncChatDomainStores(chat);
		const { counts, unsubscribe } = subscribeAll();
		try {
			const conversations = [{ id: "c1" }] as ChatState["conversations"];
			syncChatDomainStores({ ...chat, conversations, activeConversationId: "c1" });
			expect(counts).toEqual({ connection: 0, sessions: 1, overlays: 0, catalog: 0 });
			expect(chatSessionsStore.getSnapshot().activeConversationId).toBe("c1");
			expect(chatSessionsStore.getSnapshot().conversations).toBe(conversations);
		} finally {
			unsubscribe();
		}
	});

	it("弹窗/通知域更新只通知弹窗域订阅者，其余 3 域为 0", () => {
		const chat = baseChat();
		syncChatDomainStores(chat);
		const { counts, unsubscribe } = subscribeAll();
		try {
			const notices = [{ id: 1, level: "info" as const, text: "hi" }];
			syncChatDomainStores({ ...chat, notices });
			expect(counts).toEqual({ connection: 0, sessions: 0, overlays: 1, catalog: 0 });
			expect(chatOverlaysStore.getSnapshot().notices).toBe(notices);
		} finally {
			unsubscribe();
		}
	});

	it("目录/配置域更新只通知目录域订阅者，其余 3 域为 0", () => {
		const chat = baseChat();
		syncChatDomainStores(chat);
		const { counts, unsubscribe } = subscribeAll();
		try {
			const models = [{ id: "m1" }] as unknown as ChatState["models"];
			syncChatDomainStores({ ...chat, models });
			expect(counts).toEqual({ connection: 0, sessions: 0, overlays: 0, catalog: 1 });
			expect(chatCatalogStore.getSnapshot().models).toBe(models);
		} finally {
			unsubscribe();
		}
	});

	it("相同引用重复 syncChatDomainStores 触发 0 次通知", () => {
		const chat = baseChat();
		syncChatDomainStores(chat);
		const { counts, unsubscribe } = subscribeAll();
		try {
			syncChatDomainStores(chat);
			syncChatDomainStores({ ...chat });
			syncChatDomainStores({ ...chat });
			expect(counts).toEqual({ connection: 0, sessions: 0, overlays: 0, catalog: 0 });
		} finally {
			unsubscribe();
		}
	});

	it("resetChatDomainStores() 把 4 个域恢复为初始态", () => {
		const chat = baseChat();
		const conversations = [{ id: "c9" }] as ChatState["conversations"];
		const notices = [{ id: 3, level: "warning" as const, text: "w" }];
		const models = [{ id: "m9" }] as unknown as ChatState["models"];
		syncChatDomainStores({ ...chat, status: "open", ready: true, conversations, notices, models });
		expect(chatConnectionStore.getSnapshot().status).toBe("open");
		expect(chatSessionsStore.getSnapshot().conversations).toBe(conversations);
		expect(chatOverlaysStore.getSnapshot().notices).toBe(notices);
		expect(chatCatalogStore.getSnapshot().models).toBe(models);

		const { counts, unsubscribe } = subscribeAll();
		try {
			resetChatDomainStores();
			expect(counts).toEqual({ connection: 1, sessions: 1, overlays: 1, catalog: 1 });
			expect(chatConnectionStore.getSnapshot().status).toBe("connecting");
			expect(chatConnectionStore.getSnapshot().ready).toBe(false);
			expect(chatSessionsStore.getSnapshot().conversations).toEqual([]);
			expect(chatSessionsStore.getSnapshot().activeConversationId).toBe("");
			expect(chatOverlaysStore.getSnapshot().notices).toEqual([]);
			expect(chatCatalogStore.getSnapshot().models).toEqual([]);
			// 已处于初始态时再次 reset 不产生多余通知
			resetChatDomainStores();
			expect(counts).toEqual({ connection: 1, sessions: 1, overlays: 1, catalog: 1 });
		} finally {
			unsubscribe();
		}
	});

	it("sessions 域覆盖 chat.state 低频会话元字段，且仅在元字段变化时通知", () => {
		const chat = baseChat();
		syncChatDomainStores(chat);
		const { counts, unsubscribe } = subscribeAll();
		try {
			const nextState = {
				...(chat.state ?? {}),
				cwd: "/repo",
				sessionFile: "/repo/s1.jsonl",
				isStreaming: true,
				thinkingLevel: "high",
				historyStart: 12,
			} as unknown as ChatState["state"];
			syncChatDomainStores({ ...chat, state: nextState });
			expect(counts).toEqual({ connection: 0, sessions: 1, overlays: 0, catalog: 0 });
			const snap = chatSessionsStore.getSnapshot();
			expect(snap.cwd).toBe("/repo");
			expect(snap.sessionFile).toBe("/repo/s1.jsonl");
			expect(snap.isStreaming).toBe(true);
			expect(snap.thinkingLevel).toBe("high");
			expect(snap.historyStart).toBe(12);
			// 仅 messages 引用变化而会话元字段未变，不应误触发 sessions 域通知
			syncChatDomainStores({
				...chat,
				state: { ...nextState!, messages: [{ id: "m1" }] } as unknown as ChatState["state"],
			});
			expect(counts).toEqual({ connection: 0, sessions: 1, overlays: 0, catalog: 0 });
		} finally {
			unsubscribe();
		}
	});
});
