import { useEffect, useMemo, useRef } from "react";
import { FiCopy, FiImage, FiTerminal } from "react-icons/fi";
import { renderHighlightedCommand } from "../../bash-danger";
import { openFilePreview } from "../../file-preview-bridge";
import { useT } from "../../i18n";
import { copyTextToClipboard } from "../../use-copy-feedback";
import { parsePresentArgs, presentCardItems, primaryPreviewItem } from "../../present-items";
import type { DelegateField } from "../../tool-args";
import type { ToolCallStatusClass } from "../../tool-call-state";
import { getToolInspectorState, updateToolInspectorLive } from "../../tool-inspector-state";
import { formatDuration } from "../../tool-time";
import type { ToolStatus, UiImageBlock, UiMessage } from "../../types";

export { formatDuration };

export interface ToolView {
	result?: UiMessage;
	liveOutput?: string;
	streaming: boolean;
	status?: ToolStatus;
}

/** 展示型工具（present_files）优先唤起文件预览；成功唤起返回 true。 */
export function tryOpenPresentPreview(argumentsText: string | undefined, details: unknown): boolean {
	const args = parsePresentArgs(argumentsText);
	if (!args) return false;
	const items = presentCardItems(args, details);
	const target = primaryPreviewItem(items);
	if (!target) return false;
	return openFilePreview({ path: target.target, name: target.name });
}

/** 当工具检查器正打开同一工具调用时，把最新参数/标题/输出/状态实时同步过去。 */
export function useToolInspectorLiveSync({
	blockId,
	view,
	title,
	args,
	hints,
	statusClass,
	statusLabel,
	duration,
	durationMs,
	startTimestamp,
	endTimestamp,
	exitHint,
	isError,
	isBash,
	onKillBash,
	t,
}: {
	blockId: string;
	view: ToolView;
	title?: string;
	args?: string;
	hints?: ReturnType<typeof import("../../tool-args").toolArgHints>;
	statusClass: ToolCallStatusClass;
	statusLabel: string;
	duration: string;
	durationMs?: number;
	startTimestamp?: number;
	endTimestamp?: number;
	exitHint: string;
	isError: boolean;
	isBash: boolean;
	onKillBash?: () => void;
	t: ReturnType<typeof useT>;
}) {
	const latestRef = useRef({
		blockId,
		myToolCallId: view.result?.toolCallId ?? blockId,
		isError,
		statusLabel,
	});
	latestRef.current = {
		blockId,
		myToolCallId: view.result?.toolCallId ?? blockId,
		isError,
		statusLabel,
	};

	useEffect(() => {
		const cur = getToolInspectorState();
		const myToolCallId = view.result?.toolCallId ?? blockId;
		if (!cur || cur.isThinking || (cur.toolCallId !== blockId && cur.toolCallId !== myToolCallId)) {
			return;
		}

		const currentRaw = view.result
			? view.result.content.map((b) => (b.type === "text" ? b.text : "")).join("")
			: (view.liveOutput ?? "");
		const currentOutput = currentRaw.replace(/…\[LIVE_OMIT:(\d+)\]…\n/, (_, n) => t("liveOutputOmitted", { n }));

		const currentImages = (view.result?.content ?? [])
			.filter(
				(b): b is UiImageBlock =>
					b.type === "image" &&
					typeof (b as UiImageBlock).dataUrl === "string" &&
					(((b as UiImageBlock).dataUrl as string).startsWith("data:") ||
						((b as UiImageBlock).dataUrl as string).startsWith("/")),
			)
			.map((b) => b.dataUrl as string);

		updateToolInspectorLive(cur.toolCallId!, {
			...(title !== undefined ? { title } : {}),
			...(args !== undefined ? { args } : {}),
			...(hints !== undefined ? { hints } : {}),
			status: statusLabel,
			statusClass,
			duration,
			durationMs,
			startTimestamp,
			endTimestamp,
			exitHint,
			rawOutput: currentRaw,
			output: currentOutput,
			details: view.result?.details,
			images: currentImages,
			isError,
			resultTimestamp: view.result?.timestamp,
			onKillBash: isBash ? onKillBash : undefined,
		});
	}, [
		blockId,
		title,
		args,
		hints,
		view.liveOutput,
		view.result,
		view.status,
		statusClass,
		statusLabel,
		duration,
		durationMs,
		startTimestamp,
		endTimestamp,
		exitHint,
		isError,
		isBash,
		onKillBash,
		t,
	]);

	// 折叠 / 虚拟化 / 换壳把本实例卸载时，别让弹窗永远停在「运行中」
	useEffect(() => {
		return () => {
			const cur = getToolInspectorState();
			if (!cur || cur.isThinking || cur.statusClass !== "run") return;
			const latest = latestRef.current;
			if (!cur.toolCallId) return;
			if (cur.toolCallId !== latest.blockId && cur.toolCallId !== latest.myToolCallId) return;
			updateToolInspectorLive(
				cur.toolCallId,
				{
					status: latest.statusLabel,
					statusClass: latest.isError ? "err" : "ok",
					isError: latest.isError,
				},
				"tool",
			);
		};
	}, []);
}

export function TerminalCommand({ command }: { command: string }) {
	const t = useT();
	return (
		<div className="termline">
			<FiTerminal className="termline-icon" />
			<code>{renderHighlightedCommand(command, t)}</code>
		</div>
	);
}

export function ToolSearchDetails({ details }: { details?: unknown }) {
	const t = useT();
	const loaded = Array.isArray((details as { loaded?: unknown })?.loaded)
		? (details as { loaded: string[] }).loaded
		: [];
	if (loaded.length === 0) return null;
	return (
		<div className="tool-search-loaded-box">
			<span className="tool-search-loaded-label">{t("toolSearchLoaded")}:</span>
			<div className="tool-search-tags">
				{loaded.map((toolName) => (
					<span key={toolName} className="tool-search-tag">
						{toolName}
					</span>
				))}
			</div>
		</div>
	);
}

export function DelegateBrief({ args }: { args: Partial<Record<DelegateField | "agent" | "model", string>> }) {
	const t = useT();
	const sections: { field: DelegateField; label: string }[] = [
		{ field: "task", label: t("delegateSecTask") },
		{ field: "expected_outcome", label: t("delegateSecExpected") },
		{ field: "required_tools", label: t("delegateSecTools") },
		{ field: "must_do", label: t("delegateSecMustDo") },
		{ field: "must_not_do", label: t("delegateSecMustNotDo") },
		{ field: "context", label: t("delegateSecContext") },
	];
	const shown = sections.filter(({ field }) => args[field]?.trim());
	if (shown.length === 0) return null;
	return (
		<div className="delegate-brief">
			{shown.map(({ field, label }) => (
				<div className="delegate-sec" key={field}>
					<div className="delegate-sec-label">{label}</div>
					<div className="delegate-sec-text">{args[field]}</div>
				</div>
			))}
		</div>
	);
}

interface CodemodeCallItem {
	id: string;
	name: string;
	args?: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	error?: string;
	cost?: number;
}

export function CodemodeCard({
	code,
	options,
	details,
	output,
}: {
	code: string;
	options?: Record<string, unknown>;
	details?: unknown;
	output?: string;
}) {
	const t = useT();
	const callDetails = details as { calls?: CodemodeCallItem[]; fullOutputPath?: string } | undefined;
	const calls = Array.isArray(callDetails?.calls) ? callDetails.calls : [];
	const fullOutputPath = typeof callDetails?.fullOutputPath === "string" ? callDetails.fullOutputPath : undefined;

	const savedImages = useMemo(() => {
		if (!output) return [];
		const regex = /\[Image saved to (.*?) \((.*?)\)\]/g;
		const list: { path: string; info: string }[] = [];
		let match: RegExpExecArray | null;
		while ((match = regex.exec(output)) !== null) {
			list.push({ path: match[1], info: match[2] });
		}
		return list;
	}, [output]);

	return (
		<div className="codemode-card">
			<div className="codemode-sec">
				<div className="codemode-sec-head">
					<span className="codemode-sec-title">{t("codemodeScript")}</span>
					{options && Object.keys(options).length > 0 && (
						<span className="codemode-options-badge">{JSON.stringify(options)}</span>
					)}
				</div>
				<pre className="codemode-code">
					<code>{code}</code>
				</pre>
			</div>

			{calls.length > 0 && (
				<div className="codemode-sec codemode-calls-sec">
					<div className="codemode-sec-head">
						<span className="codemode-sec-title">{t("codemodeNestedCalls")}</span>
						<span className="codemode-count-badge">{calls.length}</span>
					</div>
					<div className="codemode-calls-list">
						{calls.map((c, idx) => (
							<div key={c.id || idx} className={`codemode-call-item status-${c.status}`}>
								<span className="codemode-call-status">
									{c.status === "ok" ? "✓" : c.status === "error" ? "✗" : c.status === "running" ? "…" : "⊘"}
								</span>
								<span className="codemode-call-name">{c.name}</span>
								{c.args && <span className="codemode-call-args">{c.args}</span>}
								{typeof c.durationMs === "number" && (
									<span className="codemode-call-duration">{formatDuration(c.durationMs)}</span>
								)}
								{c.error && <div className="codemode-call-error">{c.error}</div>}
							</div>
						))}
					</div>
				</div>
			)}

			{savedImages.length > 0 && (
				<div className="codemode-sec codemode-images-sec">
					<div className="codemode-sec-head">
						<span className="codemode-sec-title">{t("codemodeSavedImages")}</span>
						<span className="codemode-count-badge">{savedImages.length}</span>
					</div>
					<div className="codemode-images-list">
						{savedImages.map((img, idx) => (
							<div key={idx} className="codemode-image-item">
								<FiImage className="codemode-image-icon" />
								<code className="codemode-image-path" title={img.path}>
									{img.path}
								</code>
								<span className="codemode-image-info">{img.info}</span>
								<button
									type="button"
									className="btn-ghost codemode-image-copy"
									title={t("copy")}
									onClick={(e) => {
										e.stopPropagation();
										void copyTextToClipboard(img.path);
									}}
								>
									<FiCopy />
								</button>
							</div>
						))}
					</div>
				</div>
			)}

			{fullOutputPath && (
				<div className="codemode-full-output">
					<span className="codemode-sec-title">{t("codemodeFullOutput")}:</span>
					<code>{fullOutputPath}</code>
				</div>
			)}
		</div>
	);
}
