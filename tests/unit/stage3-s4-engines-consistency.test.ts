import { describe, expect, it } from "vitest";
import { repairSessionTranscript } from "../../server/compaction-markers.js";
import { ConversationDelivery, type DeliveryHost, type DeliveryMode } from "../../server/conversation-delivery.js";

describe("Stage3-S4 多引擎、转录与投递一致性修复", () => {
	it("repairSessionTranscript 触发重排时不把空行或坏行提前到 session header 之前", () => {
		const header = JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2027-01-01T00:00:00Z" });
		const m1 = JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2027-01-01T00:00:01Z",
			message: { role: "user", content: "hi" },
		});
		const m2 = JSON.stringify({
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: "2027-01-01T00:00:02Z",
			message: { role: "assistant", content: "ok" },
		});
		// 末尾陈旧元数据侧枝（parentId 指向 m1 而非 m2）触发重排，夹带坏行和空行
		const staleMeta = JSON.stringify({
			type: "model_change",
			id: "meta1",
			parentId: "m1",
			timestamp: "2027-01-01T00:00:03Z",
			provider: "p",
			modelId: "m",
		});
		const raw = `${header}\n{bad-json\n\n${m1}\n${m2}\n${staleMeta}\n`;

		const res = repairSessionTranscript(raw);
		expect(res.changed).toBe(true);
		const lines = res.text.split(/\r?\n/);
		// 第 1 行必须是合法 session header，绝不能被空行或坏行顶掉
		expect(JSON.parse(lines[0]).type).toBe("session");
		expect(lines.some((l) => l === "{bad-json")).toBe(true);
	});

	it("ConversationDelivery.active 暴露正在投递的意图，便于调用方过滤在飞意图避免误删", async () => {
		const delivery = new ConversationDelivery();
		let currentMode: DeliveryMode = "idle";
		let resolveDeliver!: () => void;
		const deliverStarted = new Promise<void>((resolve) => {
			const host: DeliveryHost = {
				mode: () => currentMode,
				deliver: async () => {
					resolve();
					await new Promise<void>((r) => {
						resolveDeliver = r;
					});
					return "delivered";
				},
				onDelivered: () => {},
				onDropped: () => {},
				onRetryable: () => {},
			};
			delivery.park({ tag: "t1", kind: "user-prompt", text: "first", createdAt: 1 });
			delivery.park({ tag: "t2", kind: "user-prompt", text: "second", createdAt: 2 });
			void delivery.drain(host);
		});

		await deliverStarted;
		expect(delivery.active?.tag).toBe("t1");
		// pending 中仍在首位的 t1 等于 delivery.active，调用方据此跳过在飞意图
		expect(delivery.pending.filter((i) => i !== delivery.active).map((i) => i.tag)).toEqual(["t2"]);

		currentMode = "gated";
		resolveDeliver();
		await new Promise((r) => setTimeout(r, 10));
		expect(delivery.active).toBeNull();
		expect(delivery.pending.map((i) => i.tag)).toEqual(["t2"]);
	});
});
