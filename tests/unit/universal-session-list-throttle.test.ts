import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "../../server/protocol.js";
import { refreshSessions, type UniversalSessionListHost } from "../../server/universal/universal-session-list.js";

function makeConv(id: string, title: string, updatedAt: number) {
	return {
		id,
		title,
		createdAt: 1,
		updatedAt,
		messages: [{ id: `m-${id}`, role: "user", content: [{ type: "text", text: title }], timestamp: updatedAt }],
	};
}

function makeHost(convs: any[], sent: ServerMessage[]): UniversalSessionListHost {
	return {
		cwd: "/tmp/proj",
		lang: "zh",
		disposed: false,
		isStreaming: false,
		activeConvId: convs[0]?.id ?? "c1",
		conversations: new Map(convs.map((c) => [c.id, c])),
		unpersistedConvIds: new Set(),
		bgTurns: new Map(),
		sinks: new Set([() => {}]),
		sessionDrafts: { delete: () => {} },
		stateStore: { getSessionTitle: () => undefined },
		store: {
			listConversationSummaries: () => convs,
			loadConversation: () => null,
		},
		driver: {
			hasActiveSessionStream: () => false,
			resumeSession: async () => {},
		},
		isConvStreaming: () => false,
		isConvStreamingLocal: () => false,
		getFollowUpQueue: () => [],
		getPendingQuestionForConv: () => null,
		listLocalStreamingTurns: () => [],
		dismissConversation: async () => {},
		refreshSessions: async () => {},
		flushSnapshot: () => {},
		send: (msg: ServerMessage) => sent.push(msg),
		emitNotice: () => {},
		onLocalConversations: () => {},
	} as unknown as UniversalSessionListHost;
}

function countType(sent: ServerMessage[], type: string): number {
	return sent.filter((m) => m.type === type).length;
}

describe("refreshSessions 列表去重与节流", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("内容未变时重复刷新不重发 conversations / sessions", async () => {
		const convs = [makeConv("c1", "会话一", 1000)];
		const sent: ServerMessage[] = [];
		const host = makeHost(convs, sent);
		await refreshSessions(host);
		expect(countType(sent, "conversations")).toBe(1);
		expect(countType(sent, "sessions")).toBe(1);

		await refreshSessions(host);
		expect(countType(sent, "conversations")).toBe(1);
		expect(countType(sent, "sessions")).toBe(1);
	});

	it("sessions 帧在节流窗口内合并延迟补发，conversations 立即下发", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
		const convs = [makeConv("c1", "会话一", 1000)];
		const sent: ServerMessage[] = [];
		const host = makeHost(convs, sent);
		await refreshSessions(host);
		expect(countType(sent, "sessions")).toBe(1);

		// 5s 窗口内连续变化两次：conversations 每次立即发，sessions 只保留最新一份待补发
		convs[0].title = "会话二";
		convs[0].updatedAt = 2000;
		await refreshSessions(host);
		expect(countType(sent, "conversations")).toBe(2);
		expect(countType(sent, "sessions")).toBe(1);

		convs[0].title = "会话三";
		convs[0].updatedAt = 3000;
		await refreshSessions(host);
		expect(countType(sent, "conversations")).toBe(3);
		expect(countType(sent, "sessions")).toBe(1);

		await vi.advanceTimersByTimeAsync(5_000);
		expect(countType(sent, "sessions")).toBe(2);
		const lastSessions = sent.filter((m) => m.type === "sessions").at(-1) as any;
		expect(lastSessions.sessions[0].displayName).toBe("会话三");
	});
});
