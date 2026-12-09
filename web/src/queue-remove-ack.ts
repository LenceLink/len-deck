/**
 * `queue_remove` 服务端确认回执桥：
 * 前端点击撤回（↩︎）时注册一次性回调并随 `queue_remove` 发送 `reqId`，
 * 仅在服务端确认真正拦截/移除了排队消息（`ok: true`）后才把文本与附件回填回输入框，
 * 避免「前端已回填输入框，但消息其实已在服务端发出」的假撤回体验。
 */

interface PendingQueueRemoveAck {
	callback: (ok: boolean) => void;
	timer: ReturnType<typeof setTimeout>;
}

const ACK_TIMEOUT_MS = 10_000;
const pendingAcks = new Map<string, PendingQueueRemoveAck>();

export function registerQueueRemoveAck(reqId: string, callback: (ok: boolean) => void): void {
	const existing = pendingAcks.get(reqId);
	if (existing) clearTimeout(existing.timer);
	const timer = setTimeout(() => {
		pendingAcks.delete(reqId);
	}, ACK_TIMEOUT_MS);
	pendingAcks.set(reqId, { callback, timer });
}

export function resolveQueueRemoveAck(reqId: string, ok: boolean): void {
	const entry = pendingAcks.get(reqId);
	if (!entry) return;
	clearTimeout(entry.timer);
	pendingAcks.delete(reqId);
	entry.callback(ok);
}

export function clearQueueRemoveAcks(): void {
	for (const entry of pendingAcks.values()) {
		clearTimeout(entry.timer);
	}
	pendingAcks.clear();
}
