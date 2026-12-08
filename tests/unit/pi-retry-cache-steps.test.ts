import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeClientSession } from "../helpers/fake-session.js";

const tempDirs: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const cwd = mkdtempSync(join(tmpdir(), "pi-retry-steps-"));
	tempDirs.push(cwd);
	const conversation: any = {
		id: "c-retry",
		cwd,
		isEphemeral: true,
		promptInFlight: true,
		retryState: null,
		queueSteering: [],
		queueFollowUp: [],
		session: {
			sessionId: "s-retry",
			isStreaming: false,
			isIdle: true,
			agent: { state: { messages: [] } },
			getSessionStats: () => ({ tokens: { total: 0 }, cost: { total: 0 } }),
		},
		msgIds: new Map(),
		nextMsgId: 0,
		userSeqByTs: new Map(),
		uiMessageCache: new Map(),
	};
	conversation.runtime = { session: conversation.session, dispose: vi.fn(async () => {}) };
	const owner = fakeClientSession({
		activeId: conversation.id,
		convs: new Map([[conversation.id, conversation]]),
		emitConversations: vi.fn(),
		emit: vi.fn(),
		flushSnapshot: vi.fn(),
		scheduleSnapshot: vi.fn(),
		resolveLatestUserMessageMeta: () => ({}),
		turnDiffDataDir: () => cwd,
		emitRun: vi.fn(),
	});
	return { owner, conversation };
}

describe("Pi 自动重试保留本轮缓存步骤", () => {
	it("自动重试触发的 agent_start 不清空已累积的 stepUsages/turnUsage", () => {
		const { owner, conversation } = setup();
		// 初次 prompt：promptInFlight=true，正常开启新轮
		owner.onEvent(conversation, { type: "agent_start" });
		expect(conversation.promptInFlight).toBe(false);

		const steps = [
			{ label: "edit + bash", inputTokens: 100, outputTokens: 611, cacheReadTokens: 451584, cacheWriteTokens: 0 },
			{ label: "bash + bash", inputTokens: 2078, outputTokens: 242, cacheReadTokens: 451840, cacheWriteTokens: 0 },
		];
		const turnUsage = { inputTokens: 2178, outputTokens: 853, cacheReadTokens: 903424, cacheWriteTokens: 0 };
		conversation.turnTiming.stepUsages = steps;
		conversation.turnTiming.turnUsage = turnUsage;
		conversation.turnTiming.outputTokens = 853;

		// 429 失败后 SDK 自动重试：auto_retry_start → agent.continue() → 再次 agent_start
		owner.onEvent(conversation, {
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 100,
			errorMessage: "rate_limit_exceeded",
		});
		owner.onEvent(conversation, { type: "agent_start" });

		expect(conversation.turnTiming.stepUsages).toEqual(steps);
		expect(conversation.turnTiming.turnUsage).toEqual(turnUsage);
		expect(conversation.turnTiming.outputTokens).toBe(853);
	});

	it("初次 prompt 的 agent_start 仍会重置上一轮 turnTiming", () => {
		const { owner, conversation } = setup();
		conversation.turnTiming = {
			startedAt: 1,
			finishedAt: 2,
			stepUsages: [{ label: "回复", inputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 0 }],
			turnUsage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 0 },
			outputTokens: 5,
		};

		owner.onEvent(conversation, { type: "agent_start" });

		expect(conversation.turnTiming.stepUsages).toBeUndefined();
		expect(conversation.turnTiming.turnUsage).toBeUndefined();
		expect(conversation.turnTiming.finishedAt).toBeUndefined();
	});
});
