import { describe, expect, it, vi } from "vitest";
import {
	dispatchSharedConversationMessage,
	PANEL_CONVERSATION_OPS,
} from "../../server/shared-conversation-dispatch.js";
import { CLIENT_ROOM_ACCESS, classifyRoomAccess } from "../../server/domains/command-routing.js";

function binding(overrides: Record<string, unknown> = {}) {
	const owner = {
		createConversationFiles: vi.fn(),
		terminals: { getTerminalManager: vi.fn() },
		prompt: vi.fn(),
		abortConversation: vi.fn(),
		setModel: vi.fn(),
		setThinking: vi.fn(),
		renameConversation: vi.fn(),
		setConversationPinned: vi.fn(),
		persistConversation: vi.fn(),
		dismissConversation: vi.fn(),
	};
	const send = vi.fn();
	return {
		owner,
		send,
		binding: {
			owner,
			conversation: { id: "conv-1", cwd: "/work" },
			ownerClientId: "owner-client",
			conversationId: "conv-1",
			readOnly: true,
			close: vi.fn(),
			send,
			...overrides,
		} as any,
	};
}

function ctx(bindingValue: any, viewerOwned?: unknown) {
	return {
		sharedConversationTarget: vi.fn(() => bindingValue),
		closeSharedConversation: vi.fn(),
		openSharedConversation: vi.fn(),
		viewerConversation: vi.fn(() => viewerOwned),
	};
}

describe("shared-conversation-dispatch", () => {
	it("只读门禁单源消费 CLIENT_ROOM_ACCESS：read 类可转发，global/attach 类交回 viewer", () => {
		// 共享分发不再手写白名单：关键写操作在单源表里必须都是 write，只读兼容项 scm_commit 仍是 read
		for (const op of [
			"prompt",
			"abort",
			"write_file",
			"terminal_input",
			"rename_conversation",
			"dismiss_conversation",
			"set_model",
			"apply_preset",
		] as const) {
			expect(classifyRoomAccess(op), op).toBe("write");
		}
		expect(CLIENT_ROOM_ACCESS.scm_commit).toBe("read");
		for (const op of PANEL_CONVERSATION_OPS) expect(CLIENT_ROOM_ACCESS[op]).toBe("write");
		const { binding: b } = binding();
		const c = ctx(b);
		expect(dispatchSharedConversationMessage(c, "viewer", { type: "list_sessions" } as any)).toBe(false);
	});

	it("没有共享绑定时直接交回 viewer", () => {
		const c = ctx(undefined);
		expect(dispatchSharedConversationMessage(c, "viewer", { type: "get_state" } as any)).toBe(false);
	});

	it("只读视图：get_state 重新挂载共享视图并保持 readOnly", () => {
		const { binding: b } = binding();
		const c = ctx(b);
		expect(dispatchSharedConversationMessage(c, "viewer", { type: "get_state" } as any)).toBe(true);
		expect(c.openSharedConversation).toHaveBeenCalledWith("viewer", "owner-client", "conv-1", b.send, {
			readOnly: true,
		});
	});

	it("只读视图：写操作被拒绝并回执，不调用 owner", () => {
		const { binding: b, owner, send } = binding();
		const c = ctx(b);
		expect(
			dispatchSharedConversationMessage(c, "viewer", { type: "write_file", path: "a.txt", text: "x" } as any),
		).toBe(true);
		expect(owner.createConversationFiles).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "error" }));
	});

	it("只读视图：panel 操作指向别的、自己持有的会话时交回 viewer", () => {
		const { binding: b } = binding();
		const c = ctx(b, { id: "other" });
		expect(
			dispatchSharedConversationMessage(c, "viewer", { type: "rename_conversation", id: "other", name: "x" } as any),
		).toBe(false);
	});

	it("只读视图：panel 操作指向别的、非自己持有的会话时拒绝", () => {
		const { binding: b, send } = binding();
		const c = ctx(b);
		expect(
			dispatchSharedConversationMessage(c, "viewer", { type: "rename_conversation", id: "other", name: "x" } as any),
		).toBe(true);
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "error" }));
	});

	it("可写共享视图：prompt 透传给 owner 的对话对象", () => {
		const { binding: b, owner } = binding({ readOnly: false });
		const c = ctx(b);
		expect(dispatchSharedConversationMessage(c, "viewer", { type: "prompt", text: "hello" } as any)).toBe(true);
		expect(owner.prompt).toHaveBeenCalledWith("hello", undefined, undefined, b.conversation);
	});

	it("ownerKind=client 的 terminal 操作直接交回客户端，不进入共享 owner", () => {
		const { binding: b } = binding({ readOnly: false });
		const c = ctx(b);
		expect(
			dispatchSharedConversationMessage(c, "viewer", {
				type: "terminal_input",
				ownerKind: "client",
				terminalId: "t1",
				data: "x",
			} as any),
		).toBe(false);
	});

	it("owner 字段不匹配时拒绝，避免跨 owner 写入", () => {
		const { binding: b, send } = binding();
		const c = ctx(b);
		expect(dispatchSharedConversationMessage(c, "viewer", { type: "abort", owner: "other-owner" } as any)).toBe(true);
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "error" }));
	});
});
