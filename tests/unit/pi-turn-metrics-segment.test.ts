import { describe, expect, it } from "vitest";
import { ClientSession } from "../../server/agent-service.js";
import { PI_TURN_METRICS_TYPE } from "../../server/pi-turn-metrics.js";
import { fakeClientSession, protoMethod } from "../helpers/fake-session.js";

const onEvent = protoMethod(ClientSession.prototype, "onEvent") as unknown as (
	this: unknown,
	conv: Record<string, unknown>,
	event: Record<string, unknown>,
) => void;

function makeConv(overrides: Record<string, unknown> = {}) {
	const appended: Array<{ type: string; data?: unknown }> = [];
	const conv: Record<string, unknown> = {
		id: "conv-segment",
		lastSdkEventAt: 0,
		stallNoticed: false,
		turnTiming: {
			startedAt: 1000,
			firstTokenAt: 1800,
			ttftMs: 800,
			tokensPerSec: 40,
			outputTokens: 100,
			genDurationMs: 2000,
		},
		turnUserMessageCount: 1,
		lastAssistantMessageTs: 2000,
		turnStartAt: 5000,
		turnFirstTokenSeen: true,
		session: {
			sessionManager: {
				appendCustomEntry: (type: string, data?: unknown) => {
					appended.push({ type, data });
				},
			},
		},
		...overrides,
	};
	const cs = fakeClientSession({
		conv,
		conversationViewers: new Map(),
		emitRun: () => {},
		bindOrStartWorkspaceSnapshotForUserMessage: () => {},
		flushSnapshot: () => {},
	});
	return { conv, appended, cs };
}

describe("PI 回合分段指标", () => {
	it("插队用户消息到达时，先把上一段指标封口到最后一条 assistant，再从本条消息重新计时", () => {
		const { conv, appended, cs } = makeConv();
		onEvent.call(cs, conv, {
			type: "message_end",
			message: { role: "user", content: [{ type: "text", text: "顺便重启服务" }], timestamp: 5000 },
		});

		expect(appended).toHaveLength(1);
		expect(appended[0].type).toBe(PI_TURN_METRICS_TYPE);
		expect(appended[0].data).toMatchObject({
			assistantTimestamp: 2000,
			ttftMs: 800,
			tokensPerSec: 40,
			genDurationMs: 2000,
			firstTokenAt: 1800,
		});
		expect(conv.turnTiming).toEqual({ startedAt: 5000, inToolWait: false });
		expect(conv.turnUserMessageCount).toBe(2);
		expect(conv.turnFirstTokenSeen).toBe(false);
	});

	it("首条用户消息只计数，不重置计时也不落盘", () => {
		const { conv, appended, cs } = makeConv({
			turnTiming: { startedAt: 5000 },
			turnUserMessageCount: 0,
			lastAssistantMessageTs: undefined,
			turnFirstTokenSeen: false,
		});
		onEvent.call(cs, conv, {
			type: "message_end",
			message: { role: "user", content: [{ type: "text", text: "开始吧" }], timestamp: 5000 },
		});

		expect(appended).toHaveLength(0);
		expect(conv.turnTiming).toEqual({ startedAt: 5000 });
		expect(conv.turnUserMessageCount).toBe(1);
	});
});
