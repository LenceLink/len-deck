import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCoordinator, evaluateToolApprovalGate } from "../../server/domains/approval-coordinator.js";
import type { ServerMessage, UiToolApproval } from "../../server/protocol.js";
import { resolveToolHeadline, resolveToolSemanticKind } from "../../web/src/tool-args.js";

describe("4.5b approval-coordinator & unified tool semantics", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("auto-denies immediately when no UI client is attached", () => {
		const responded: Array<{ decision: string; reason?: string }> = [];
		const notices: string[] = [];
		const coord = new ApprovalCoordinator({
			getClientId: () => "web-1",
			hasAttachedClients: () => false,
			send: () => {},
			flushSnapshot: () => {},
			emitNotice: (_lvl, _zh, en) => notices.push(en),
		});

		const enqueued = coord.enqueue({
			id: "ap-1",
			requestId: "req-1",
			toolName: "bash",
			approval: {
				id: "ap-1",
				toolCallId: "tc-1",
				toolName: "bash",
				params: { command: "ls" },
				reason: "",
				reasonEn: "",
			} as UiToolApproval,
			meta: undefined,
			onRespond: (decision, _p, reason) => responded.push({ decision, reason }),
		});

		expect(enqueued).toBe(false);
		expect(responded).toEqual([{ decision: "deny", reason: "no attached client" }]);
		expect(notices[0]).toContain("no attached client");
	});

	it("enforces unattended timeout on pseudo clients and clears timer on manual resolve", async () => {
		vi.useFakeTimers();
		const prevEnv = process.env.PI_WEB_UNATTENDED_APPROVAL_TIMEOUT;
		process.env.PI_WEB_UNATTENDED_APPROVAL_TIMEOUT = "2";
		try {
			const sent: ServerMessage[] = [];
			const responded: Array<{ id: string; decision: string; reason?: string }> = [];
			const coord = new ApprovalCoordinator({
				getClientId: () => "scheduler:job-1",
				hasAttachedClients: () => true,
				send: (m) => sent.push(m),
				flushSnapshot: () => {},
				emitNotice: () => {},
			});

			coord.enqueue({
				id: "ap-timeout",
				requestId: "req-t",
				toolName: "bash",
				approval: {
					id: "ap-timeout",
					toolCallId: "tc-t",
					toolName: "bash",
					params: {},
					reason: "",
					reasonEn: "",
					conversationId: "c1",
				} as UiToolApproval,
				meta: undefined,
				onRespond: (decision, _p, reason) => responded.push({ id: "ap-timeout", decision, reason }),
			});
			expect(coord.getFirstForConv("c1")?.id).toBe("ap-timeout");

			await vi.advanceTimersByTimeAsync(2100);
			expect(responded).toEqual([{ id: "ap-timeout", decision: "deny", reason: "unattended timeout" }]);
			expect(coord.size).toBe(0);
			expect(sent.some((m) => m.type === "tool_approval_resolved" && m.id === "ap-timeout")).toBe(true);

			// 手动审批后再推进时间，不重复触发超时
			coord.enqueue({
				id: "ap-manual",
				requestId: "req-m",
				toolName: "bash",
				approval: {
					id: "ap-manual",
					toolCallId: "tc-m",
					toolName: "bash",
					params: {},
					reason: "",
					reasonEn: "",
				} as UiToolApproval,
				meta: undefined,
				onRespond: (decision) => responded.push({ id: "ap-manual", decision }),
			});
			expect(coord.resolve("ap-manual", "approve")).toBe(true);
			await vi.advanceTimersByTimeAsync(3000);
			expect(responded).toHaveLength(2);
		} finally {
			if (prevEnv === undefined) delete process.env.PI_WEB_UNATTENDED_APPROVAL_TIMEOUT;
			else process.env.PI_WEB_UNATTENDED_APPROVAL_TIMEOUT = prevEnv;
		}
	});

	it("denies all pending approvals cleanly on denyAll", () => {
		const responded: string[] = [];
		const coord = new ApprovalCoordinator({
			getClientId: () => "web-1",
			hasAttachedClients: () => true,
			send: () => {},
			flushSnapshot: () => {},
			emitNotice: () => {},
		});
		coord.enqueue({
			id: "ap-a",
			requestId: "r-a",
			toolName: "bash",
			approval: {
				id: "ap-a",
				toolCallId: "tc-a",
				toolName: "bash",
				params: {},
				reason: "",
				reasonEn: "",
			} as UiToolApproval,
			meta: undefined,
			onRespond: (d) => responded.push(`a:${d}`),
		});
		coord.enqueue({
			id: "ap-b",
			requestId: "r-b",
			toolName: "write",
			approval: {
				id: "ap-b",
				toolCallId: "tc-b",
				toolName: "write",
				params: {},
				reason: "",
				reasonEn: "",
			} as UiToolApproval,
			meta: undefined,
			onRespond: (d) => responded.push(`b:${d}`),
		});

		coord.denyAll("turn aborted");
		expect(responded).toEqual(["a:deny", "b:deny"]);
		expect(coord.size).toBe(0);
	});

	it("evaluates tool approval policy with wide-scope safety guard", () => {
		const res = evaluateToolApprovalGate({
			toolName: "bash",
			params: { command: "rm -rf /" },
			cwd: "/work/app",
			enabled: true,
			policy: {
				allowAll: false,
				categories: new Map([["fs-delete", { id: "fs-delete", label: "删除", labelEn: "Delete" }]]),
			},
		});
		expect(res.danger.dangerous).toBe(true);
		expect(res.needsApproval).toBe(true);
	});

	it("normalizes semantic kinds and headlines across engines including dsh subagent/present", () => {
		expect(resolveToolSemanticKind("run_command")).toBe("shell");
		expect(resolveToolSemanticKind("tool-subagent")).toBe("delegate");
		expect(resolveToolSemanticKind("tool-subagent-fork")).toBe("delegate");
		expect(resolveToolSemanticKind("present_files")).toBe("present");
		expect(resolveToolSemanticKind("present")).toBe("present");
		expect(resolveToolSemanticKind("grep_search")).toBe("search");

		expect(resolveToolHeadline({ name: "tool-subagent", argumentsText: '{"agent":"coder"}' })).toEqual({
			text: "coder",
			title: "coder",
			prefix: "◈ ",
			className: "toolcall-agent",
		});
		expect(resolveToolHeadline({ name: "present", argumentsText: '{"path":"/tmp/report.pdf"}' })).toEqual({
			text: "report.pdf",
			title: "/tmp/report.pdf",
			className: "toolcall-path",
		});
	});
});
