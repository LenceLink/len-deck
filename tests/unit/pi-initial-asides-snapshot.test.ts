/**
 * 验证 Pi 引擎 `clientTurnId` 公开事件边界透传：
 * - `message_start(user)` 在内存 WeakMap 绑定 `activeClientTurnId` 并消费清空；
 * - `serializeMessage` 将 `user` 的 `clientTurnId` 与 `custom/file` 附件的 `clientTurnId` / `clientAttachmentIndex` 原样投影到 `UiMessage`；
 * - `message_start(user)` 不触发空帧 `flushSnapshot()`，`message_end(user)` 与 `message_end(custom)` 均立即 `flushSnapshot()`。
 */
import { describe, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service";
import { serializeMessage } from "../../server/serialize";
import { fakeClientSession } from "../helpers/fake-session";

function makeHarness(activeClientTurnId?: string) {
	const flushSnapshot = vi.fn();
	const scheduleSnapshot = vi.fn();
	const conv: any = {
		id: "conv-1",
		session: { messages: [] },
		activeClientTurnId,
	};
	const cs = fakeClientSession({
		conv,
		flushSnapshot,
		scheduleSnapshot,
		emit: vi.fn(),
		emitDelta: vi.fn(),
		conversationViewers: new Map(),
	}) as any;
	const onEvent = (ClientSession.prototype as unknown as { onEvent: (conv: any, ev: any) => void }).onEvent.bind(cs);
	return { conv, flushSnapshot, scheduleSnapshot, onEvent };
}

describe("pi 引擎 clientTurnId 透传与首帧刷新", () => {
	it("message_start(user) 绑定并消费 activeClientTurnId，serializeMessage 正确投影 user 与 custom/file", () => {
		const { conv, flushSnapshot, onEvent } = makeHarness("ct-turn-1");
		const userMsg: any = { role: "user", content: [{ type: "text", text: "测试" }], timestamp: 1000 };
		const attMsg: any = {
			role: "custom",
			customType: "file",
			content: [{ type: "text", text: "<quote>恢复为</quote>" }],
			details: { mode: "quote", clientTurnId: "ct-turn-1", clientAttachmentIndex: 0 },
			timestamp: 1001,
		};

		// message_start(user) 只绑定 ID，不触发无意义的前置 flushSnapshot
		onEvent(conv, { type: "message_start", message: userMsg });
		expect(conv.activeClientTurnId).toBeUndefined();
		expect(conv.messageClientTurnIds?.get(userMsg)).toBe("ct-turn-1");
		expect(flushSnapshot).toHaveBeenCalledTimes(0);

		// 序列化 user 时从 WeakMap 带出 clientTurnId
		const uiUser = serializeMessage(userMsg, 1, conv.messageClientTurnIds?.get(userMsg));
		expect(uiUser?.clientTurnId).toBe("ct-turn-1");

		// 序列化 custom/file 时从 details 自动投影 clientTurnId 与 clientAttachmentIndex
		const uiAtt = serializeMessage(attMsg, 2);
		expect(uiAtt?.clientTurnId).toBe("ct-turn-1");
		expect(uiAtt?.clientAttachmentIndex).toBe(0);

		// message_end(user) 与 message_end(custom) 均立即 flushSnapshot
		onEvent(conv, { type: "message_end", message: userMsg });
		expect(flushSnapshot).toHaveBeenCalledTimes(1);
		onEvent(conv, { type: "message_end", message: attMsg });
		expect(flushSnapshot).toHaveBeenCalledTimes(2);
	});

	it("消费后的 activeClientTurnId 不会误绑定到后续 user 消息", () => {
		const { conv, onEvent } = makeHarness("ct-only-first");
		const firstUser: any = { role: "user", content: [{ type: "text", text: "第一条" }], timestamp: 1000 };
		const secondUser: any = { role: "user", content: [{ type: "text", text: "第二条" }], timestamp: 2000 };

		onEvent(conv, { type: "message_start", message: firstUser });
		onEvent(conv, { type: "message_start", message: secondUser });

		expect(conv.messageClientTurnIds?.get(firstUser)).toBe("ct-only-first");
		expect(conv.messageClientTurnIds?.get(secondUser)).toBeUndefined();
	});
});
