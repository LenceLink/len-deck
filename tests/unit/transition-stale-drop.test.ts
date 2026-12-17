import { describe, expect, it } from "vitest";
import { shouldDropMessageDuringTransition } from "../../web/src/use-chat.js";
import type { WorkspaceTransitionState } from "../../web/src/chat/chat-types.js";

function transition(patch: Partial<WorkspaceTransitionState>): WorkspaceTransitionState {
	return {
		kind: "session",
		target: "",
		phase: "fs",
		progress: 28,
		text: "",
		textEn: "",
		startedAt: 1,
		...patch,
	};
}

function snapshot(state: { conversationId?: string; sessionId?: string; sessionFile?: string }) {
	return {
		type: "snapshot",
		state: {
			conversationId: state.conversationId ?? "",
			sessionId: state.sessionId ?? "",
			sessionFile: state.sessionFile ?? "",
			messages: [],
		},
	} as any;
}

function delta(conversationId: string, type = "snapshot_delta") {
	return { type, conversationId, rev: 1, baseRev: 0, appended: [], state: {} } as any;
}

describe("切换过渡期丢弃旧会话在途帧", () => {
	it("conversation 过渡：丢弃非目标会话快照与增量，保留目标会话", () => {
		const tr = transition({ kind: "conversation", target: "conv-target", phase: "fs" });
		expect(shouldDropMessageDuringTransition(tr, snapshot({ conversationId: "conv-old" }))).toBe(true);
		expect(shouldDropMessageDuringTransition(tr, snapshot({ conversationId: "conv-target" }))).toBe(false);
		expect(shouldDropMessageDuringTransition(tr, delta("conv-old"))).toBe(true);
		expect(shouldDropMessageDuringTransition(tr, delta("conv-target"))).toBe(false);
	});

	it("共享会话 conversation 过渡按 owner + conversationId 匹配，避免不同 owner 同局部 id 误判", () => {
		const tr = transition({ kind: "conversation", target: "c1", targetOwner: "owner-b", phase: "fs" });
		const sharedSnapshot = (owner: string, conversationId = "c1") =>
			({
				type: "snapshot",
				state: {
					conversationId,
					sharedConversation: { owner, conversationId },
					messages: [],
				},
			}) as any;
		const sharedDelta = (owner: string, conversationId = "c1", type = "snapshot_delta") =>
			({
				type,
				conversationId,
				rev: 1,
				baseRev: 0,
				appended: [],
				state: { sharedConversation: { owner, conversationId } },
			}) as any;
		// 不同 owner 但同局部 id：旧 owner 的快照/增量必须丢弃
		expect(shouldDropMessageDuringTransition(tr, sharedSnapshot("owner-a"))).toBe(true);
		expect(shouldDropMessageDuringTransition(tr, sharedDelta("owner-a"))).toBe(true);
		// 目标 owner 快照保留
		expect(shouldDropMessageDuringTransition(tr, sharedSnapshot("owner-b"))).toBe(false);
		// 目标快照到达后 state 已切到 owner-b：无 owner 的流帧放行，旧 owner 的增量仍丢弃
		expect(
			shouldDropMessageDuringTransition(
				tr,
				sharedDelta("owner-b", "c1", "message_delta"),
				sharedSnapshot("owner-b").state,
			),
		).toBe(false);
		expect(
			shouldDropMessageDuringTransition(
				tr,
				sharedDelta("owner-a", "c1", "snapshot_delta"),
				sharedSnapshot("owner-b").state,
			),
		).toBe(true);
	});

	it("session 过渡 target 为文件路径时，不误丢目标会话首帧快照", () => {
		const targetPath = "/data/sessions/2026/project/abc-123.jsonl";
		const tr = transition({ kind: "session", target: targetPath });
		expect(
			shouldDropMessageDuringTransition(
				tr,
				snapshot({
					conversationId: "conv-new",
					sessionId: "sess-new",
					sessionFile: targetPath,
				}),
			),
		).toBe(false);
		// 旧会话在途快照仍应被丢弃
		expect(
			shouldDropMessageDuringTransition(
				tr,
				snapshot({
					conversationId: "conv-old",
					sessionId: "sess-old",
					sessionFile: "/data/sessions/2026/project/old-999.jsonl",
				}),
			),
		).toBe(true);
	});

	it("session 过渡 target 为 sessionId 时按 sessionId 匹配目标快照", () => {
		const tr = transition({ kind: "session", target: "sess-abc-123" });
		expect(
			shouldDropMessageDuringTransition(
				tr,
				snapshot({
					conversationId: "conv-new",
					sessionId: "sess-abc-123",
					sessionFile: "/data/sessions/2026/project/x_sess-abc-123.jsonl",
				}),
			),
		).toBe(false);
		expect(shouldDropMessageDuringTransition(tr, snapshot({ conversationId: "conv-old", sessionId: "sess-old" }))).toBe(
			true,
		);
	});

	it("session 过渡预览已带 conversationId/sessionFile 时保留目标快照与增量", () => {
		const tr = transition({
			kind: "session",
			target: "/data/sessions/2026/project/abc.jsonl",
			phase: "transcript",
			previewConversationId: "conv-preview",
			previewSessionFile: "/data/sessions/2026/project/abc.jsonl",
		});
		expect(shouldDropMessageDuringTransition(tr, snapshot({ conversationId: "conv-preview" }))).toBe(false);
		expect(shouldDropMessageDuringTransition(tr, delta("conv-preview", "message_delta"))).toBe(false);
		expect(shouldDropMessageDuringTransition(tr, delta("conv-old", "message_delta"))).toBe(true);
		// 目标首帧到达后当前 state 已切到目标会话，其后增量不被误丢
		expect(
			shouldDropMessageDuringTransition(tr, delta("conv-preview", "tool_delta"), {
				conversationId: "conv-preview",
				sessionFile: "/data/sessions/2026/project/abc.jsonl",
			}),
		).toBe(false);
	});

	it("done/error 阶段或非会话过渡不丢帧", () => {
		expect(
			shouldDropMessageDuringTransition(
				transition({ kind: "session", target: "/tmp/a.jsonl", phase: "done" }),
				snapshot({ conversationId: "conv-old" }),
			),
		).toBe(false);
		expect(
			shouldDropMessageDuringTransition(
				transition({ kind: "session", target: "/tmp/a.jsonl", phase: "error" }),
				delta("conv-old"),
			),
		).toBe(false);
		expect(
			shouldDropMessageDuringTransition(
				transition({ kind: "cwd", target: "/tmp/a" }),
				snapshot({ conversationId: "x" }),
			),
		).toBe(false);
	});
});
