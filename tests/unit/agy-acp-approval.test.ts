import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";

function createMockProc() {
	const written: string[] = [];
	const proc = {
		stdin: {
			writable: true,
			write: vi.fn((chunk: string) => {
				written.push(chunk);
				return true;
			}),
		},
	} as unknown as ChildProcess;
	return { proc, written };
}

function createTurnSink(withApproval: boolean) {
	const onApprovalRequest = vi.fn();
	const sink: AgentEventSink = {
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolUpdate: vi.fn(),
		onToolEnd: vi.fn(),
		onTurnComplete: vi.fn(),
		onError: vi.fn(),
		...(withApproval ? { supportsApproval: true, onApprovalRequest } : {}),
	};
	return { sink, onApprovalRequest };
}

describe("agy-acp 工具审批交互（session/request_permission）", () => {
	it("默认（bypassPermissions）下收到 request_permission 不静默放行，而是弹出审批卡并按用户答复回写", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-approval-test");
		const { proc, written } = createMockProc();
		const { sink, onApprovalRequest } = createTurnSink(true);
		driver.activeSessionId = "sid-1";
		driver.activeTurns.set("sid-1", {
			sessionId: "sid-1",
			sink,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
		});

		const options = [
			{ optionId: "opt-allow-once", kind: "allow_once", name: "Allow once" },
			{ optionId: "opt-reject-once", kind: "reject_once", name: "Reject" },
		];
		(driver as unknown as { handleAcpMessage: (p: ChildProcess, m: unknown) => void }).handleAcpMessage(proc, {
			id: 77,
			method: "session/request_permission",
			params: {
				sessionId: "sid-1",
				toolCall: {
					toolCallId: "tc-1",
					title: "run_command",
					rawInput: { command: "rm -rf /tmp/demo" },
				},
				options,
			},
		});

		// 不应自动写入 allow
		expect(written).toHaveLength(0);
		expect(onApprovalRequest).toHaveBeenCalledTimes(1);
		const [requestId, toolName, params, extra] = onApprovalRequest.mock.calls[0];
		expect(requestId).toMatch(/^agyperm:/);
		expect(toolName).toBe("run_command");
		expect(params).toEqual({ command: "rm -rf /tmp/demo" });
		expect(extra).toEqual({ suggestions: options, disableEdit: true });

		// 用户点击允许
		const ok = await driver.respondApproval(requestId, "approve");
		expect(ok).toBe(true);
		expect(written).toHaveLength(1);
		expect(JSON.parse(written[0])).toEqual({
			jsonrpc: "2.0",
			id: 77,
			result: { outcome: { outcome: "selected", optionId: "opt-allow-once" } },
		});
		// 重复应答返回 false
		expect(await driver.respondApproval(requestId, "approve")).toBe(false);
	});

	it("用户点击拒绝时优先回写 reject 选项，无 reject 选项时回写 cancelled", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-approval-test");
		const { proc, written } = createMockProc();
		const { sink, onApprovalRequest } = createTurnSink(true);
		driver.activeSessionId = "sid-2";
		driver.activeTurns.set("sid-2", {
			sessionId: "sid-2",
			sink,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
		});

		const handle = (driver as unknown as { handleAcpMessage: (p: ChildProcess, m: unknown) => void }).handleAcpMessage.bind(
			driver,
		);
		handle(proc, {
			id: 88,
			method: "session/request_permission",
			params: {
				sessionId: "sid-2",
				toolCall: { title: "edit_file", rawInput: { path: "a.ts" } },
				options: [
					{ optionId: "opt-allow", kind: "allow_once" },
					{ optionId: "opt-deny", kind: "reject_once" },
				],
			},
		});
		const req1 = onApprovalRequest.mock.calls[0][0];
		expect(await driver.respondApproval(req1, "deny")).toBe(true);
		expect(JSON.parse(written[0])).toEqual({
			jsonrpc: "2.0",
			id: 88,
			result: { outcome: { outcome: "selected", optionId: "opt-deny" } },
		});

		handle(proc, {
			id: 89,
			method: "session/request_permission",
			params: {
				sessionId: "sid-2",
				toolCall: { title: "edit_file" },
				options: [{ optionId: "opt-allow", kind: "allow_once" }],
			},
		});
		const req2 = onApprovalRequest.mock.calls[1][0];
		expect(await driver.respondApproval(req2, "deny")).toBe(true);
		expect(JSON.parse(written[1])).toEqual({
			jsonrpc: "2.0",
			id: 89,
			result: { outcome: { outcome: "cancelled" } },
		});
	});

	it("无审批通道时不偷偷放行，而是回写 cancelled 防挂起", () => {
		const driver = new AgyAcpDriver("/tmp/agy-approval-test");
		const { proc, written } = createMockProc();
		const { sink } = createTurnSink(false);
		driver.activeSessionId = "sid-3";
		driver.activeTurns.set("sid-3", {
			sessionId: "sid-3",
			sink,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
		});

		(driver as unknown as { handleAcpMessage: (p: ChildProcess, m: unknown) => void }).handleAcpMessage(proc, {
			id: 90,
			method: "session/request_permission",
			params: {
				sessionId: "sid-3",
				toolCall: { title: "run_command" },
				options: [{ optionId: "opt-allow-always", kind: "allow_always" }],
			},
		});

		expect(written).toHaveLength(1);
		expect(JSON.parse(written[0])).toEqual({
			jsonrpc: "2.0",
			id: 90,
			result: { outcome: { outcome: "cancelled" } },
		});
	});

	it("显式开启 reviewAutoApprove 时仍保留自动批准行为", () => {
		const driver = new AgyAcpDriver("/tmp/agy-approval-test");
		driver.activeReviewAutoApprove = true;
		const { proc, written } = createMockProc();
		const { sink, onApprovalRequest } = createTurnSink(true);
		driver.activeSessionId = "sid-4";
		driver.activeTurns.set("sid-4", {
			sessionId: "sid-4",
			sink,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
		});

		(driver as unknown as { handleAcpMessage: (p: ChildProcess, m: unknown) => void }).handleAcpMessage(proc, {
			id: 91,
			method: "session/request_permission",
			params: {
				sessionId: "sid-4",
				options: [{ optionId: "opt-allow-always", kind: "allow_always" }],
			},
		});

		expect(onApprovalRequest).not.toHaveBeenCalled();
		expect(written).toHaveLength(1);
		expect(JSON.parse(written[0])).toEqual({
			jsonrpc: "2.0",
			id: 91,
			result: { outcome: { outcome: "selected", optionId: "opt-allow-always" } },
		});
	});
});
