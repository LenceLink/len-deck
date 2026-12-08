import { describe, expect, it } from "vitest";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	appendUnpersistedTail,
	buildFullHistoryMessages,
	clearFullHistoryCache,
	getFullHistoryMessages,
} from "../../server/full-history.js";
import type { AgentMessage } from "../../server/serialize.js";
import { isMessageBeforeCompaction } from "../../web/src/rollback-state.js";
import { fakeClientSession } from "../helpers/fake-session.js";

function user(text: string, ts: number): SessionEntry {
	return {
		id: `u-${ts}`,
		parentId: null,
		type: "message",
		timestamp: new Date(ts).toISOString(),
		message: { role: "user", content: [{ type: "text", text }], timestamp: ts } as unknown as AgentMessage,
	} as unknown as SessionEntry;
}

function assistant(text: string, ts: number): SessionEntry {
	return {
		id: `a-${ts}`,
		parentId: null,
		type: "message",
		timestamp: new Date(ts).toISOString(),
		message: { role: "assistant", content: [{ type: "text", text }], timestamp: ts } as unknown as AgentMessage,
	} as unknown as SessionEntry;
}

function compaction(id: string, summary: string, ts: number): SessionEntry {
	return {
		id,
		parentId: null,
		type: "compaction",
		timestamp: new Date(ts).toISOString(),
		summary,
		firstKeptEntryId: id,
		tokensBefore: 1000,
	} as unknown as SessionEntry;
}

function textOf(message: AgentMessage): string {
	const summary = (message as { summary?: unknown }).summary;
	if (typeof summary === "string" && summary.length > 0) return summary;
	const content = (message as { content?: unknown }).content;
	if (Array.isArray(content)) {
		return content
			.map((block) => {
				const text = (block as { text?: unknown }).text;
				return typeof text === "string" ? text : "";
			})
			.join("");
	}
	return typeof content === "string" ? content : "";
}

describe("full-history", () => {
	it("多次压缩：旧消息全部保留，压缩卡按真实位置内联", () => {
		const branch = [
			user("第一问", 1),
			assistant("第一答", 2),
			compaction("c1", "第一次压缩", 3),
			user("第二问", 4),
			assistant("第二答", 5),
			compaction("c2", "第二次压缩", 6),
			user("第三问", 7),
		];
		const messages = buildFullHistoryMessages(branch);
		expect(messages.map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"compactionSummary",
			"user",
			"assistant",
			"compactionSummary",
			"user",
		]);
		expect(messages.filter((m) => m.role === "compactionSummary").map((m) => m.summary)).toEqual([
			"第一次压缩",
			"第二次压缩",
		]);
		expect(messages.map(textOf)).toEqual([
			"第一问",
			"第一答",
			"第一次压缩",
			"第二问",
			"第二答",
			"第二次压缩",
			"第三问",
		]);
	});

	it("context_edit：删除（replacement=null）隐藏目标，替换内容生效", () => {
		const branch = [
			user("保留", 1),
			user("删除我", 2),
			user("旧内容", 3),
			{
				id: "e-del",
				parentId: null,
				type: "context_edit",
				timestamp: new Date(4).toISOString(),
				targetId: "u-2",
				replacement: null,
			} as unknown as SessionEntry,
			{
				id: "e-replace",
				parentId: null,
				type: "context_edit",
				timestamp: new Date(5).toISOString(),
				targetId: "u-3",
				replacement: { content: [{ type: "text", text: "新内容" }] },
			} as unknown as SessionEntry,
		];
		const messages = buildFullHistoryMessages(branch);
		expect(messages.map(textOf)).toEqual(["保留", "新内容"]);
	});

	it("branch_summary 与 custom_message 参与展示，普通 custom 状态条目不参与", () => {
		const branch = [
			user("问题", 1),
			{
				id: "bs-1",
				parentId: null,
				type: "branch_summary",
				timestamp: new Date(2).toISOString(),
				fromId: "u-1",
				summary: "分支摘要",
			} as unknown as SessionEntry,
			{
				id: "cm-1",
				parentId: null,
				type: "custom_message",
				customType: "file",
				content: [{ type: "text", text: "附件卡片" }],
				display: true,
				timestamp: new Date(3).toISOString(),
			} as unknown as SessionEntry,
			{
				id: "custom-state",
				parentId: null,
				type: "custom",
				customType: "pi-web-ui/turn-metrics",
				data: { durationMs: 1 },
				timestamp: new Date(4).toISOString(),
			} as unknown as SessionEntry,
		];
		const messages = buildFullHistoryMessages(branch);
		expect(messages.map((m) => m.role)).toEqual(["user", "branchSummary", "custom"]);
		expect(messages.map(textOf)).toEqual(["问题", "分支摘要", "附件卡片"]);
	});

	it("真实 SessionManager：全量展示保留旧消息，模型上下文仍只含最新摘要与保留段", () => {
		const manager = SessionManager.inMemory();
		const first = manager.appendMessage({ role: "user", content: "第一问", timestamp: 1 });
		manager.appendCompaction("第一次压缩", first, 1000);
		const second = manager.appendMessage({ role: "user", content: "第二问", timestamp: 2 });
		manager.appendCompaction("第二次压缩", second, 2000);

		const full = buildFullHistoryMessages(manager.getBranch());
		expect(full.map(textOf)).toEqual(["第一问", "第一次压缩", "第二问", "第二次压缩"]);

		// 模型上下文只剩最新压缩摘要 + firstKeptEntryId 之后的保留段。
		const context = manager.buildSessionContext().messages;
		expect(context.map(textOf)).toEqual(["第二次压缩", "第二问"]);
	});

	it("ClientSession.messagesOf 输出全量历史：压缩卡内联且旧消息不丢", () => {
		const manager = SessionManager.inMemory();
		const first = manager.appendMessage({ role: "user", content: "第一问", timestamp: 1 });
		manager.appendCompaction("第一次压缩", first, 1000);
		const second = manager.appendMessage({ role: "user", content: "第二问", timestamp: 2 });
		manager.appendCompaction("第二次压缩", second, 2000);

		const cs = fakeClientSession() as any;
		const conv = {
			msgIds: new Map(),
			nextMsgId: 1,
			userSeqByTs: new Map(),
			uiMessageCache: new Map(),
			lastMessagesSig: "",
			lastMessagesArray: [],
			session: {
				agent: { state: { messages: manager.buildSessionContext().messages } },
				sessionManager: manager,
			},
		};
		const messages = cs.messagesOf(conv) as { role: string; content: { text?: string }[] }[];
		expect(messages.map((m) => m.role)).toEqual(["user", "compactionSummary", "user", "compactionSummary"]);
		expect(
			messages
				.filter((m) => m.role === "compactionSummary")
				.map((m) => m.content.map((block) => block.text ?? "").join("")),
		).toEqual(["第一次压缩", "第二次压缩"]);
		// 压缩前的旧消息仍能按 UI id 定位到转录条目（编辑 / 删除 / 分叉依赖）。
		expect(cs.resolveUserMessageEntryId("u-1-1", conv)).toBe(first);
		expect(cs.resolveMessageEntry(conv, "u-1-1")?.id).toBe(first);
	});

	it("ClientSession.messagesOf 不重复追加同一 custom_message（内存 timestamp 与落盘差几毫秒）", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "看图", timestamp: 1 });
		manager.appendCustomMessageEntry("file", [{ type: "text", text: '<file path="x.png" />' }], true, {
			name: "x.png",
			path: "x.png",
			mode: "reference",
			size: 3,
		});
		const entries = manager.getEntries();
		const customEntry = entries[entries.length - 1] as { timestamp: string };
		const persistedTs = new Date(customEntry.timestamp).getTime();
		const context = manager.buildSessionContext().messages;
		const persistedCustom = context.find((m) => m.role === "custom")!;

		const cs = fakeClientSession() as any;
		const conv = {
			msgIds: new Map(),
			nextMsgId: 1,
			userSeqByTs: new Map(),
			uiMessageCache: new Map(),
			lastMessagesSig: "",
			lastMessagesArray: [],
			session: {
				agent: {
					state: {
						messages: [context.find((m) => m.role === "user")!, { ...persistedCustom, timestamp: persistedTs - 51 }],
					},
				},
				sessionManager: manager,
			},
		};
		const messages = cs.messagesOf(conv) as { role: string }[];
		expect(messages.filter((m) => m.role === "custom")).toHaveLength(1);
	});

	it("ClientSession.messagesOf 保留真正重复发送的同一 custom_message", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "看图", timestamp: 1 });
		manager.appendCustomMessageEntry("file", [{ type: "text", text: '<file path="x.png" />' }], true, {
			name: "x.png",
			path: "x.png",
			mode: "reference",
			size: 3,
		});
		const entries = manager.getEntries();
		const customEntry = entries[entries.length - 1] as { timestamp: string };
		const persistedTs = new Date(customEntry.timestamp).getTime();
		const context = manager.buildSessionContext().messages;
		const persistedCustom = context.find((m) => m.role === "custom")!;

		const cs = fakeClientSession() as any;
		const conv = {
			msgIds: new Map(),
			nextMsgId: 1,
			userSeqByTs: new Map(),
			uiMessageCache: new Map(),
			lastMessagesSig: "",
			lastMessagesArray: [],
			session: {
				agent: {
					state: {
						messages: [context.find((m) => m.role === "user")!, { ...persistedCustom, timestamp: persistedTs + 5000 }],
					},
				},
				sessionManager: manager,
			},
		};
		const messages = cs.messagesOf(conv) as { role: string }[];
		expect(messages.filter((m) => m.role === "custom")).toHaveLength(2);
	});

	it("getFullHistoryMessages 按叶链长度缓存，叶链变化后重建", () => {
		let branch: SessionEntry[] = [user("一", 1)];
		const manager = {
			getBranch: () => branch,
			getLeafId: () => "u-1",
		};
		const first = getFullHistoryMessages(manager);
		expect(getFullHistoryMessages(manager)).toBe(first);
		branch = [...branch, user("二", 2)];
		const second = getFullHistoryMessages(manager);
		expect(second).not.toBe(first);
		expect(second.map(textOf)).toEqual(["一", "二"]);

		clearFullHistoryCache(manager);
		const third = getFullHistoryMessages(manager);
		expect(third).not.toBe(second);
		expect(third.map(textOf)).toEqual(["一", "二"]);
	});

	it("appendUnpersistedTail 锚点截尾不幽灵追加中间被删旧消息，且正常补齐真实尾消息", () => {
		const u1 = { role: "user", content: [{ type: "text", text: "旧1" }], timestamp: 1000 } as unknown as AgentMessage;
		const deletedMid = {
			role: "assistant",
			content: [{ type: "text", text: "被删回复" }],
			timestamp: 2000,
		} as unknown as AgentMessage;
		const u2 = { role: "user", content: [{ type: "text", text: "新2" }], timestamp: 3000 } as unknown as AgentMessage;
		const unpersisted = {
			role: "assistant",
			content: [{ type: "text", text: "刚生成未落盘" }],
			timestamp: 4000,
		} as unknown as AgentMessage;

		const merged = appendUnpersistedTail([u1, u2], [u1, deletedMid, u2, unpersisted]);
		expect(merged.map(textOf)).toEqual(["旧1", "新2", "刚生成未落盘"]);
	});

	it("appendUnpersistedTail 容忍 compactionSummary 毫秒漂移，不重复追加压缩卡", () => {
		const cmpPersisted = {
			role: "compactionSummary",
			summary: "压缩摘要",
			tokensBefore: 1000,
			timestamp: 5000,
		} as unknown as AgentMessage;
		const cmpMemory = {
			role: "compactionSummary",
			summary: "压缩摘要",
			tokensBefore: 1000,
			timestamp: 4940,
		} as unknown as AgentMessage;
		const u2 = { role: "user", content: [{ type: "text", text: "继续" }], timestamp: 6000 } as unknown as AgentMessage;

		const merged = appendUnpersistedTail([cmpPersisted, u2], [cmpMemory, u2]);
		expect(merged.filter((m) => m.role === "compactionSummary")).toHaveLength(1);
		expect(merged).toHaveLength(2);
	});

	it("isMessageBeforeCompaction 准确识别压缩前消息（通用覆盖 Pi 与 agy-acp）", () => {
		const list = [
			{ id: "m1", role: "user" },
			{ id: "m2", role: "assistant" },
			{ id: "cmp-1", role: "compactionSummary" },
			{ id: "m3", role: "user" },
		];
		expect(isMessageBeforeCompaction(list, "m1")).toBe(true);
		expect(isMessageBeforeCompaction(list, "m2")).toBe(true);
		expect(isMessageBeforeCompaction(list, "cmp-1")).toBe(false);
		expect(isMessageBeforeCompaction(list, "m3")).toBe(false);
		expect(isMessageBeforeCompaction(list.slice(0, 2), "m1")).toBe(false);
	});
});
