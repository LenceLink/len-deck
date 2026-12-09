import { describe, expect, it } from "vitest";
import { buildAttachmentUiMessage } from "../../shared/attachment-ui";
import { createAttachmentUiMessages } from "../../server/domains/attachments";
import {
	clearPendingQueueRemoves,
	createOptimisticQueueTracker,
	recordOptimisticQueueRemove,
} from "../../web/src/optimistic-queue";
import type { UiState } from "../../web/src/types";

describe("shared/attachment-ui — 前后端同构附件展示卡片构造", () => {
	it("服务端 createAttachmentUiMessages 与共享 buildAttachmentUiMessage 对 image/quote/page/lines/file 产出严格同构", () => {
		const ts = 1700000000000;
		const inputs = [
			{ path: "", name: "shot.png", imageData: "aGVsbG8=", mimeType: "image/png" },
			{
				path: "",
				name: "",
				mode: "quote" as const,
				quote: { messageId: "m-1", role: "assistant" as const, text: "quoted snippet" },
			},
			{ path: "https://example.com", name: "Example", mode: "page" as const },
			{ path: "src/app.ts", name: "app.ts", mode: "lines" as const, lines: { start: 10, end: 20 } },
			{ path: "src/index.ts", name: "index.ts", mode: "reference" as const },
		];

		const serverCards = createAttachmentUiMessages(inputs, ts);
		const sharedCards = inputs.map((att, idx) =>
			buildAttachmentUiMessage(att, {
				id: `echo-1-att-${idx}`,
				timestamp: ts,
				estimateBase64Bytes: (raw) => Buffer.byteLength(raw, "base64"),
			}),
		);

		expect(serverCards).toHaveLength(5);
		for (let i = 0; i < inputs.length; i++) {
			expect(sharedCards[i]).not.toBeNull();
			expect({ ...serverCards[i], id: "X" }).toEqual({ ...sharedCards[i]!, id: "X" });
		}
	});
});

describe("clearPendingQueueRemoves — 服务端拒绝 queue_remove 时立即清除乐观删除墓碑", () => {
	it("仅清除被拒绝方向（steer/followUp）的墓碑，不影响另一方向", () => {
		const baseState = {
			conversationId: "c1",
			isStreaming: true,
			messages: [],
			queue: { steering: ["s1"], followUp: ["f1"] },
		} as unknown as UiState;

		let tracker = createOptimisticQueueTracker();
		tracker = recordOptimisticQueueRemove(tracker, baseState, { kind: "steer", text: "s1", index: 0 }).tracker;
		tracker = recordOptimisticQueueRemove(tracker, baseState, { kind: "followUp", text: "f1", index: 0 }).tracker;
		expect(tracker.removes).toHaveLength(2);

		const afterSteerRejected = clearPendingQueueRemoves(tracker, "steer");
		expect(afterSteerRejected.removes).toHaveLength(1);
		expect(afterSteerRejected.removes[0].kind).toBe("followUp");

		const afterAllCleared = clearPendingQueueRemoves(afterSteerRejected);
		expect(afterAllCleared.removes).toHaveLength(0);
	});
});
