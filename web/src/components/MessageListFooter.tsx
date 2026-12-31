import { memo } from "react";
import type { PromptAttachment, UiState } from "../types";
import { useT } from "../i18n";
import { appSend } from "../app-globals";
import { StreamingWaitLine } from "./MessageListStatusCards";
import { CompactionBanner, QueuedMessage } from "./MessageListWidgets";

export interface MessageListFooterProps {
	state: Pick<UiState, "retry" | "isStreaming" | "compaction" | "queue" | "actionSuggestions">;
	showStreamingWaitLine: boolean;
	streamingWaitStartedAt?: number;
	fallbackModelDisplay?: string | null;
	readOnly: boolean;
	onRemoveQueued?: (kind: "steer" | "followUp", text: string, index: number, id?: string) => void;
	onRecallQueued?: (
		kind: "steer" | "followUp",
		text: string,
		index: number,
		id?: string,
		attachments?: PromptAttachment[],
	) => void;
	onSendQueuedNow?: (kind: "steer" | "followUp", text: string, index: number, id?: string) => void;
	scrollToBottom: () => void;
}

/** 消息列表尾部状态区：重试提示、压缩横幅、流式等待行、排队消息与快捷动作建议。 */
export const MessageListFooter = memo(function MessageListFooter({
	state,
	showStreamingWaitLine,
	streamingWaitStartedAt,
	fallbackModelDisplay,
	readOnly,
	onRemoveQueued,
	onRecallQueued,
	onSendQueuedNow,
	scrollToBottom,
}: MessageListFooterProps) {
	const t = useT();
	const renderQueue = (
		kind: "steer" | "followUp",
		items: readonly (string | { text: string; id?: string; committed?: boolean; attachments?: PromptAttachment[] })[],
	) =>
		items.map((item, i) => {
			const isObj = typeof item !== "string";
			const text = isObj ? item.text : item;
			const id = isObj ? item.id : undefined;
			const committed = isObj ? item.committed : undefined;
			const attachments = isObj ? item.attachments : undefined;
			return (
				<QueuedMessage
					key={id || `q-${kind}-${i}`}
					kind={kind}
					text={text}
					index={i}
					id={id}
					committed={committed}
					attachments={attachments}
					onRemoveQueued={readOnly ? undefined : onRemoveQueued}
					onRecallQueued={readOnly ? undefined : onRecallQueued}
					onSendQueuedNow={readOnly ? undefined : onSendQueuedNow}
				/>
			);
		});

	return (
		<>
			{state.retry && state.isStreaming && (
				<div className="retry-notice" role="status" title={state.retry.errorMessage || undefined}>
					<span className="retry-pulse" />
					<span className="retry-text">
						{state.retry.maxAttempts > 0
							? t("retryingApi", {
									attempt: Math.max(1, state.retry.attempt),
									max: state.retry.maxAttempts,
									error: state.retry.errorMessage,
								})
							: t("retryingApiSoon", { error: state.retry.errorMessage })}
					</span>
				</div>
			)}
			{state.compaction && <CompactionBanner compaction={state.compaction} />}
			{showStreamingWaitLine && <StreamingWaitLine startedAt={streamingWaitStartedAt} model={fallbackModelDisplay} />}
			{renderQueue("steer", state.queue.entries?.steering ?? state.queue.steering)}
			{renderQueue("followUp", state.queue.entries?.followUp ?? state.queue.followUp)}
			{!readOnly && state.actionSuggestions && state.actionSuggestions.length > 0 && (
				<div className="action-suggestions" aria-label={t("actionSuggestions")}>
					<div className="action-suggestions-list">
						{state.actionSuggestions.map((action) => (
							<button
								key={action.id}
								type="button"
								className="action-suggestion-chip"
								title={
									action.prompt !== action.label ? t("actionSuggestionsTip", { prompt: action.prompt }) : action.label
								}
								disabled={state.isStreaming}
								onClick={() => {
									scrollToBottom();
									appSend({ type: "prompt", text: action.prompt });
								}}
							>
								<span className="action-suggestion-label">{action.label}</span>
								<span className="action-suggestion-icon" aria-hidden="true">
									↵
								</span>
							</button>
						))}
					</div>
				</div>
			)}
		</>
	);
});
