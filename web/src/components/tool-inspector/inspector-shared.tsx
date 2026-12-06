import type { ReactNode } from "react";
import { useT } from "../../i18n";
import type { ToolInspectorState } from "../../tool-inspector-state";
import { formatDuration, formatTimeFull } from "../../tool-time";
export function InspectorTimeText({ state }: { state: ToolInspectorState }): ReactNode {
	const t = useT();
	const start =
		state.startTimestamp ??
		(state.resultTimestamp !== undefined && state.durationMs !== undefined
			? state.resultTimestamp - state.durationMs
			: undefined);
	const end = state.endTimestamp ?? state.resultTimestamp;
	const dur = state.durationMs;
	let text = "";
	if (start !== undefined && end !== undefined && dur !== undefined) {
		try {
			text = t("toolTimeRange", {
				start: formatTimeFull(start),
				end: formatTimeFull(end),
				duration: formatDuration(dur),
			});
		} catch {
			text = "";
		}
	} else if (end !== undefined) {
		text = formatTimeFull(end);
	} else if (start !== undefined) {
		text = formatTimeFull(start);
	}
	if (!text) return null;
	return (
		<>
			<span className="inspector-time" title={text}>
				{text}
			</span>
			<span className="meta-sep">|</span>
		</>
	);
}

export function resolveInspectorStatus(
	state: ToolInspectorState,
	t: ReturnType<typeof useT>,
): {
	isRunning: boolean;
	badgeClass: "run" | "err" | "ok";
	statusIcon: string;
	badgeText: string;
	footerText: string;
} {
	const isError = state.isError ?? false;
	const isRunning = state.statusClass === "run" && !isError;
	const badgeClass: "run" | "err" | "ok" = isError ? "err" : isRunning ? "run" : "ok";
	const statusIcon = isError ? "✕" : isRunning ? "⟳" : "✓";

	let badgeText: string;
	if (isError) {
		badgeText = state.duration ? `${t("error")} (${state.duration})` : t("error");
	} else if (isRunning) {
		badgeText = state.status || t("running");
	} else if (state.duration) {
		badgeText = `${t("done")} (${state.duration})`;
	} else {
		badgeText = state.status || t("done");
	}

	let footerText: string;
	if (isError) {
		footerText = state.exitHint || t("toolInspectorExecutionFailed");
	} else if (isRunning) {
		footerText = state.exitHint || t("running");
	} else {
		footerText = state.exitHint || t("toolInspectorExecutionDone");
	}

	return { isRunning, badgeClass, statusIcon, badgeText, footerText };
}
