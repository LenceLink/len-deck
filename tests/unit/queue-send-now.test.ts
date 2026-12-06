import { describe, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service.js";
import { createQueuedEntry, type QueuedMessageEntry } from "../../server/queue-utils.js";
import { fakeClientSession } from "../helpers/fake-session.js";

type Image = { type: "image"; data: string; mimeType: string };

function image(data: string): Image {
	return { type: "image", data, mimeType: "image/png" };
}

function fixture(options: { streaming?: boolean; promptInFlight?: boolean } = {}) {
	const session = {
		isStreaming: options.streaming ?? true,
		clearQueue: vi.fn(),
		steer: vi.fn().mockResolvedValue(undefined),
		followUp: vi.fn().mockResolvedValue(undefined),
		sendUserMessage: vi.fn().mockResolvedValue(undefined),
	};
	const conv: any = {
		id: "conv-A",
		cwd: "/tmp/queue-send-now",
		runtime: { session },
		get session() {
			return this.runtime.session;
		},
		queueSteering: [] as string[],
		queueFollowUp: [] as string[],
		queuedSteeringEntries: [] as QueuedMessageEntry[],
		queuedFollowUpEntries: [] as QueuedMessageEntry[],
		promptInFlight: options.promptInFlight ?? false,
	};
	const cs = fakeClientSession() as any;
	cs.convs = new Map([[conv.id, conv]]);
	cs.activeId = conv.id;
	cs.emit = vi.fn();
	cs.flushSnapshot = vi.fn();
	return { cs, conv, session };
}

function sendNow(cs: any, ...args: Parameters<ClientSession["sendQueuedNow"]>) {
	return ClientSession.prototype.sendQueuedNow.call(cs, ...args);
}

describe("ClientSession.sendQueuedNow（pi 引擎立即发送）", () => {
	it("followUp 转 steer 优先注入，其余条目按原顺序重入且保留图片", async () => {
		const { cs, conv, session } = fixture();
		const imgA = image("A");
		const imgB = image("B");
		const imgS = image("S");
		const target = createQueuedEntry("任务A", { id: "q-a", images: [imgA] });
		const other = createQueuedEntry("任务B", { id: "q-b", images: [imgB] });
		const steerEntry = createQueuedEntry("已有插队", { id: "q-s", images: [imgS] });
		conv.queueSteering = ["已有插队"];
		conv.queueFollowUp = ["任务A", "任务B"];
		conv.queuedSteeringEntries = [steerEntry];
		conv.queuedFollowUpEntries = [target, other];
		session.clearQueue.mockReturnValue({ steering: ["已有插队"], followUp: ["任务A", "任务B"] });

		await sendNow(cs, "followUp", "任务A", 0, "q-a");

		expect(session.steer).toHaveBeenNthCalledWith(1, "任务A", [imgA]);
		expect(session.steer).toHaveBeenNthCalledWith(2, "已有插队", [imgS]);
		expect(session.followUp).toHaveBeenCalledExactlyOnceWith("任务B", [imgB]);
		expect(conv.queuedSteeringEntries.map((e: QueuedMessageEntry) => e.id)).toEqual(["q-a", "q-s"]);
		expect(conv.queuedFollowUpEntries.map((e: QueuedMessageEntry) => e.id)).toEqual(["q-b"]);
	});

	it("会话已空闲时 followUp 直接开新一轮并带回图片", async () => {
		const { cs, conv, session } = fixture({ streaming: false });
		const imgA = image("A");
		const target = createQueuedEntry("任务A", { id: "q-a", images: [imgA] });
		conv.queueFollowUp = ["任务A"];
		conv.queuedFollowUpEntries = [target];
		session.clearQueue.mockReturnValue({ steering: [], followUp: ["任务A"] });

		await sendNow(cs, "followUp", "任务A", 0, "q-a");

		expect(session.sendUserMessage).toHaveBeenCalledExactlyOnceWith([{ type: "text", text: "任务A" }, imgA]);
		expect(session.steer).not.toHaveBeenCalled();
		expect(conv.queuedFollowUpEntries).toEqual([]);
	});

	it("steer 目标被提升到队首，其他 steer 保持原顺序", async () => {
		const { cs, conv, session } = fixture();
		const first = createQueuedEntry("后发", { id: "q-1" });
		const target = createQueuedEntry("目标", { id: "q-2" });
		const last = createQueuedEntry("尾巴", { id: "q-3" });
		conv.queueSteering = ["后发", "目标", "尾巴"];
		conv.queuedSteeringEntries = [first, target, last];
		session.clearQueue.mockReturnValue({ steering: ["后发", "目标", "尾巴"], followUp: [] });

		await sendNow(cs, "steer", "目标", 1, "q-2");

		expect(session.steer.mock.calls.map((call) => call[0])).toEqual(["目标", "后发", "尾巴"]);
		expect(conv.queuedSteeringEntries.map((e: QueuedMessageEntry) => e.id)).toEqual(["q-2", "q-1", "q-3"]);
	});

	it("目标不在队列时保持队列原样，不清空 SDK 队列", async () => {
		const { cs, conv, session } = fixture();
		conv.queueFollowUp = ["别的消息"];
		conv.queuedFollowUpEntries = [createQueuedEntry("别的消息")];

		await sendNow(cs, "followUp", "不存在的消息", 0);

		expect(session.clearQueue).not.toHaveBeenCalled();
		expect(cs.flushSnapshot).toHaveBeenCalled();
	});

	it("目标发送失败时放回 followUp 队尾，不静默丢消息", async () => {
		const { cs, conv, session } = fixture();
		const imgA = image("A");
		const target = createQueuedEntry("任务A", { id: "q-a", images: [imgA] });
		conv.queueFollowUp = ["任务A"];
		conv.queuedFollowUpEntries = [target];
		session.clearQueue.mockReturnValue({ steering: [], followUp: ["任务A"] });
		session.steer.mockRejectedValueOnce(new Error("boom"));

		await sendNow(cs, "followUp", "任务A", 0, "q-a");

		expect(cs.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "error" }));
		expect(session.followUp).toHaveBeenCalledWith("任务A", [imgA]);
		expect(conv.queuedFollowUpEntries.map((e: QueuedMessageEntry) => e.id)).toEqual(["q-a"]);
	});
});

describe("ClientSession.removeQueued（图片保留回归）", () => {
	it("删除同文本不同图的一条时，幸存条目重入仍携带自己的图片", async () => {
		const { cs, conv, session } = fixture();
		const imgA = image("A");
		const imgB = image("B");
		conv.queueFollowUp = ["继续处理", "继续处理"];
		conv.queuedFollowUpEntries = [
			createQueuedEntry("继续处理", { id: "q-a", images: [imgA] }),
			createQueuedEntry("继续处理", { id: "q-b", images: [imgB] }),
		];
		session.clearQueue.mockReturnValue({ steering: [], followUp: ["继续处理", "继续处理"] });

		await cs.removeQueued("followUp", "继续处理", 1, "q-b");

		expect(session.followUp).toHaveBeenCalledExactlyOnceWith("继续处理", [imgA]);
		expect(conv.queuedFollowUpEntries.map((e: QueuedMessageEntry) => e.id)).toEqual(["q-a"]);
	});
});
