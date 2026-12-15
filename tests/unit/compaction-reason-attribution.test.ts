/**
 * 压缩 reason 归因（compaction_start / compaction_end）：
 *
 * - LenDeck 自己开的门（软上限 threshold、/compact manual）先写好了真实触发来源；
 * - SDK 的 `session.compact()` 是唯一手动入口，一律 emit `reason: "manual"`；
 * - `compaction_start` 不许拿 SDK 的 manual 覆盖门上的 reason，`compaction-done` 必须落真实来源；
 * - 门为空时（SDK 自动 threshold / overflow 压缩）才采用 SDK 事件的 reason。
 */
import { describe, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service.js";
import { queuedCompaction, runningCompaction } from "../../server/conversation-delivery.js";
import { fakeClientSession } from "../helpers/fake-session.js";

function harness(compaction: unknown) {
	const appendCustomEntry = vi.fn();
	const conv: any = {
		id: "conv-1",
		compaction,
		session: {
			sessionFile: undefined,
			sessionManager: { isPersisted: () => false, appendCustomEntry },
		},
	};
	const cs = fakeClientSession({
		conv,
		disposed: false,
		emit: vi.fn(),
		emitConversations: vi.fn(),
		flushSnapshot: vi.fn(),
		peekActive: () => null,
		drainDeliveries: vi.fn(),
	}) as any;
	const onEvent = (ClientSession.prototype as unknown as { onEvent: (conv: any, ev: any) => void }).onEvent.bind(cs);
	return { conv, appendCustomEntry, onEvent };
}

describe("压缩 reason 归因", () => {
	it("软上限自动压缩（门为 threshold）不被 SDK compaction_start 的 manual 覆盖，compaction-done 落 threshold", () => {
		const { conv, appendCustomEntry, onEvent } = harness(runningCompaction("threshold", 1000));
		onEvent(conv, { type: "compaction_start", reason: "manual" });
		expect(conv.compaction).toMatchObject({ phase: "running", reason: "threshold", startedAt: 1000 });
		onEvent(conv, {
			type: "compaction_end",
			reason: "manual",
			result: { tokensBefore: 781327, estimatedTokensAfter: 33380 },
		});
		expect(appendCustomEntry).toHaveBeenCalledExactlyOnceWith("pi-web-ui/compaction-done", {
			reason: "threshold",
			status: "completed",
			tokensBefore: 781327,
			tokensAfter: 33380,
		});
		expect(conv.compaction).toBeNull();
	});

	it("手动 /compact（门为 manual）保持 manual", () => {
		const { conv, appendCustomEntry, onEvent } = harness(runningCompaction("manual", 1000));
		onEvent(conv, { type: "compaction_start", reason: "manual" });
		expect(conv.compaction).toMatchObject({ reason: "manual" });
		onEvent(conv, { type: "compaction_end", reason: "manual", result: { tokensBefore: 10, estimatedTokensAfter: 5 } });
		expect(appendCustomEntry).toHaveBeenCalledExactlyOnceWith(
			"pi-web-ui/compaction-done",
			expect.objectContaining({ reason: "manual" }),
		);
	});

	it("门为空（SDK 自动 threshold / overflow）时采用 SDK 事件的 reason", () => {
		for (const sdkReason of ["threshold", "overflow"]) {
			const { conv, appendCustomEntry, onEvent } = harness(null);
			onEvent(conv, { type: "compaction_start", reason: sdkReason });
			expect(conv.compaction).toMatchObject({ phase: "running", reason: sdkReason });
			onEvent(conv, {
				type: "compaction_end",
				reason: sdkReason,
				result: { tokensBefore: 10, estimatedTokensAfter: 5 },
			});
			expect(appendCustomEntry).toHaveBeenCalledExactlyOnceWith(
				"pi-web-ui/compaction-done",
				expect.objectContaining({ reason: sdkReason }),
			);
		}
	});

	it("queued（工具请求尚未开始）不被 SDK compaction_start 冒领，仍采用 SDK 事件的 reason", () => {
		const { conv, onEvent } = harness(queuedCompaction({ focus: "", requestedAt: 1 }, 1000));
		onEvent(conv, { type: "compaction_start", reason: "threshold" });
		expect(conv.compaction).toMatchObject({ phase: "running", reason: "threshold" });
	});
});
