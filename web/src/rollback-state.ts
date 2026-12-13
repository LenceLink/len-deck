import { useSyncExternalStore } from "react";
import { appSend } from "./app-globals";

interface RollbackRequest {
	messageId: string;
	conversationId?: string;
	beforeCompaction?: boolean;
}

/** 判断目标消息是否位于最近一次历史压缩之前（任一引擎通用）。 */
export function isMessageBeforeCompaction(
	messages: ReadonlyArray<{ id: string; role?: string }> | undefined,
	messageId: string,
): boolean {
	if (!messages || messages.length === 0) return false;
	let lastCompactionIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "compactionSummary") {
			lastCompactionIdx = i;
			break;
		}
	}
	if (lastCompactionIdx <= 0) return false;
	const targetIdx = messages.findIndex((m) => m.id === messageId);
	return targetIdx >= 0 && targetIdx < lastCompactionIdx;
}

let currentRequest: RollbackRequest | null = null;
const listeners = new Set<() => void>();

function emitChange(): void {
	for (const l of listeners) l();
}

export function openRollbackDialog(req: RollbackRequest): void {
	currentRequest = req;
	emitChange();
}

export function closeRollbackDialog(): void {
	currentRequest = null;
	emitChange();
}

export function confirmRollback(restoreWorkspace: boolean): boolean {
	if (!currentRequest) return false;
	const sent = appSend({
		type: "rollback_session",
		messageId: currentRequest.messageId,
		conversationId: currentRequest.conversationId,
		restoreWorkspace,
	});
	if (!sent) return false;
	currentRequest = null;
	emitChange();
	return true;
}

export function useRollbackState(): RollbackRequest | null {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => currentRequest,
	);
}
