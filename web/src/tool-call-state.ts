import type { ToolStatus, UiMessage } from "./types";
import { formatDuration as formatDurationShared, resolveToolTimeRange } from "./tool-time";

/** 工具调用卡片的互斥生命周期阶段枚举 */
export type ToolCallPhase = "queued" | "running" | "waiting_model" | "done" | "error";

/** 工具调用状态样式类（与 ToolInspectorModal / CSS 保持一致） */
export type ToolCallStatusClass = "ok" | "run" | "err" | "idle";

/** 工具调用状态对应的 i18n 文案键 */
export type ToolCallStatusLabelKey = "error" | "done" | "running" | "toolDoneWaitingModel" | "toolQueued";

/** 推导工具调用状态所需的最小视图输入 */
export interface ToolCallViewInput {
	result?: UiMessage;
	liveOutput?: string;
	streaming: boolean;
	status?: ToolStatus;
}

/** 单一事实源派生出的工具调用展示状态 */
export interface DerivedToolCallState {
	phase: ToolCallPhase;
	statusClass: ToolCallStatusClass;
	labelKey: ToolCallStatusLabelKey;
	isError: boolean;
	isRunning: boolean;
	isWaitingModel: boolean;
	/** running 或 waiting_model：需要展示 spinner、自动滚底与等待态光标 */
	isActive: boolean;
	isDone: boolean;
	/** 工具已产生终态或执行结束状态（result 或 status 存在），可展示耗时 */
	hasTerminalDuration: boolean;
	durationMs: number | undefined;
	duration: string;
	timeRange: ReturnType<typeof resolveToolTimeRange>;
	exitHint: string;
}

/**
 * 纯函数推导工具调用阶段与衍生展示属性。
 * 优先级（严格互斥）：
 * 1. view.result 存在 → result.isError ? "error" : "done"
 * 2. view.status 存在 → status.isError ? "error" : status.running === true ? "running" : status.running === false || status.durationMs !== undefined ? "done" : "waiting_model"
 * 3. view.streaming 为真 → "running"
 * 4. 其余 → "queued"
 *
 * status.running === true 表示工具已开始执行；带 durationMs 或 running === false 说明工具执行已结束：
 * 即使 toolResult 尚未落盘，也应按完成态展示，避免「已显示耗时却仍在转圈」；
 * 无 running / durationMs 的旧式状态才退回 waiting_model。
 */
export function deriveToolCallState(view: ToolCallViewInput, fallbackDurationMs?: number): DerivedToolCallState {
	let phase: ToolCallPhase;
	if (view.result !== undefined) {
		phase = view.result.isError ? "error" : "done";
	} else if (view.status !== undefined) {
		phase = view.status.isError
			? "error"
			: view.status.running === true
				? "running"
				: view.status.running === false || view.status.durationMs !== undefined
					? "done"
					: "waiting_model";
	} else if (view.streaming) {
		phase = "running";
	} else {
		phase = "queued";
	}

	const isError = phase === "error";
	const isDone = phase === "done";
	const isRunning = phase === "running";
	const isWaitingModel = phase === "waiting_model";
	const isActive = isRunning || isWaitingModel;

	const statusClass: ToolCallStatusClass = isError ? "err" : isDone ? "ok" : isActive ? "run" : "idle";
	const labelKey: ToolCallStatusLabelKey =
		phase === "error"
			? "error"
			: phase === "done"
				? "done"
				: phase === "running"
					? "running"
					: phase === "waiting_model"
						? "toolDoneWaitingModel"
						: "toolQueued";

	const statusDuration = view.status?.durationMs;
	const resultDuration = (view.result as unknown as { durationMs?: number } | undefined)?.durationMs;
	const effectiveStatusDuration = statusDuration ?? fallbackDurationMs;
	const durationMs = typeof resultDuration === "number" ? resultDuration : effectiveStatusDuration;
	const timeRange = resolveToolTimeRange(view.result?.timestamp, resultDuration, effectiveStatusDuration);

	const hasTerminalDuration = view.result !== undefined || view.status !== undefined;
	const duration = hasTerminalDuration && durationMs !== undefined ? formatDurationShared(durationMs) : "";
	const exitHint =
		view.result === undefined && view.status?.exitCode !== undefined ? `exit ${view.status.exitCode}` : "";

	return {
		phase,
		statusClass,
		labelKey,
		isError,
		isRunning,
		isWaitingModel,
		isActive,
		isDone,
		hasTerminalDuration,
		durationMs,
		duration,
		timeRange,
		exitHint,
	};
}

/** 结合 i18n 翻译函数生成最终状态标签（含耗时后缀） */
export function formatToolCallStatusLabel(
	state: Pick<DerivedToolCallState, "labelKey" | "hasTerminalDuration" | "duration">,
	t: (key: ToolCallStatusLabelKey) => string,
): string {
	const base = t(state.labelKey);
	return state.hasTerminalDuration && state.duration ? `${base} · ${state.duration}` : base;
}
