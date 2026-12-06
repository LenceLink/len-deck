import { describe, expect, it } from "vitest";
import {
	deriveToolCallState,
	formatToolCallStatusLabel,
	type ToolCallStatusLabelKey,
} from "../../web/src/tool-call-state";
import type { UiMessage } from "../../web/src/types";

const mockT = (key: ToolCallStatusLabelKey) => `t:${key}`;

function makeResult(overrides: Partial<UiMessage> & { durationMs?: number } = {}): UiMessage {
	return {
		role: "toolResult",
		toolCallId: "tc-1",
		toolName: "bash",
		content: [],
		isError: false,
		timestamp: 10_000,
		...overrides,
	} as UiMessage;
}

describe("deriveToolCallState (5.6 pure state machine)", () => {
	it("derives queued phase when neither result, status, nor streaming is active", () => {
		const state = deriveToolCallState({ streaming: false });
		expect(state.phase).toBe("queued");
		expect(state.statusClass).toBe("idle");
		expect(state.isRunning).toBe(false);
		expect(state.isWaitingModel).toBe(false);
		expect(state.isActive).toBe(false);
		expect(state.isDone).toBe(false);
		expect(state.isError).toBe(false);
		expect(state.duration).toBe("");
		expect(state.exitHint).toBe("");
		expect(formatToolCallStatusLabel(state, mockT)).toBe("t:toolQueued");
	});

	it("derives running phase when streaming without status or result", () => {
		const state = deriveToolCallState({ streaming: true });
		expect(state.phase).toBe("running");
		expect(state.statusClass).toBe("run");
		expect(state.isRunning).toBe(true);
		expect(state.isWaitingModel).toBe(false);
		expect(state.isActive).toBe(true);
		expect(formatToolCallStatusLabel(state, mockT)).toBe("t:running");
	});

	it("derives done phase when status carries duration before final result arrives", () => {
		const state = deriveToolCallState({
			streaming: true,
			status: { toolCallId: "tc-1", toolName: "bash", durationMs: 1200, isError: false, exitCode: 0 },
		});
		expect(state.phase).toBe("done");
		expect(state.statusClass).toBe("ok");
		expect(state.isRunning).toBe(false);
		expect(state.isWaitingModel).toBe(false);
		expect(state.isActive).toBe(false);
		expect(state.isDone).toBe(true);
		expect(state.exitHint).toBe("exit 0");
		expect(state.duration).toBeTruthy();
		expect(formatToolCallStatusLabel(state, mockT)).toBe(`t:done · ${state.duration}`);
	});

	it("derives running phase when status reports running before end", () => {
		const state = deriveToolCallState({
			streaming: false,
			status: { toolCallId: "tc-1", toolName: "bash", isError: false, running: true },
		});
		expect(state.phase).toBe("running");
		expect(state.statusClass).toBe("run");
		expect(state.isRunning).toBe(true);
		expect(state.isWaitingModel).toBe(false);
		expect(state.isActive).toBe(true);
		expect(formatToolCallStatusLabel(state, mockT)).toBe("t:running");
	});

	it("derives done phase when status reports running false without duration", () => {
		const state = deriveToolCallState({
			streaming: false,
			status: { toolCallId: "tc-1", toolName: "bash", isError: false, running: false },
		});
		expect(state.phase).toBe("done");
		expect(state.statusClass).toBe("ok");
		expect(state.isActive).toBe(false);
	});

	it("falls back to waiting_model when status has no duration and result has not arrived", () => {
		const state = deriveToolCallState({
			streaming: true,
			status: { toolCallId: "tc-1", toolName: "bash", isError: false },
		});
		expect(state.phase).toBe("waiting_model");
		expect(state.statusClass).toBe("run");
		expect(state.isWaitingModel).toBe(true);
		expect(state.isActive).toBe(true);
		expect(formatToolCallStatusLabel(state, mockT)).toBe("t:toolDoneWaitingModel");
	});

	it("derives error phase (not waiting_model/active) when status reports isError before result arrives", () => {
		const state = deriveToolCallState({
			streaming: true,
			status: { toolCallId: "tc-1", toolName: "bash", durationMs: 850, isError: true, exitCode: 1 },
		});
		expect(state.phase).toBe("error");
		expect(state.statusClass).toBe("err");
		expect(state.isError).toBe(true);
		expect(state.isRunning).toBe(false);
		expect(state.isWaitingModel).toBe(false);
		expect(state.isActive).toBe(false);
		expect(state.hasTerminalDuration).toBe(true);
		expect(state.exitHint).toBe("exit 1");
		expect(formatToolCallStatusLabel(state, mockT)).toBe(`t:error · ${state.duration}`);
	});

	it("derives done phase when result succeeds and overrides stale error status", () => {
		const state = deriveToolCallState({
			streaming: false,
			status: { toolCallId: "tc-1", toolName: "bash", durationMs: 500, isError: true, exitCode: 2 },
			result: makeResult({ isError: false, durationMs: 1500 }),
		});
		expect(state.phase).toBe("done");
		expect(state.statusClass).toBe("ok");
		expect(state.isDone).toBe(true);
		expect(state.isError).toBe(false);
		expect(state.isActive).toBe(false);
		expect(state.durationMs).toBe(1500);
		expect(state.exitHint).toBe("");
		expect(formatToolCallStatusLabel(state, mockT)).toBe(`t:done · ${state.duration}`);
	});

	it("derives error phase when result reports isError and preserves fallbackDurationMs", () => {
		const state = deriveToolCallState(
			{
				streaming: false,
				result: makeResult({ isError: true }),
			},
			2400,
		);
		expect(state.phase).toBe("error");
		expect(state.statusClass).toBe("err");
		expect(state.isError).toBe(true);
		expect(state.isDone).toBe(false);
		expect(state.isActive).toBe(false);
		expect(state.durationMs).toBe(2400);
		expect(formatToolCallStatusLabel(state, mockT)).toBe(`t:error · ${state.duration}`);
	});
});
