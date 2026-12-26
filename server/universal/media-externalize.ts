import { saveAttachmentSync } from "../attachment-store.js";
import type { UiContentBlock, UiImageBlock, UiMessage } from "../protocol.js";
import { createLogger } from "../logger.js";

const mediaLog = createLogger("media-externalize");
/** 外置失败按 30s 限频，避免批量消息逐条刷屏。 */
const EXTERNALIZE_FAILED_WARN_INTERVAL_MS = 30_000;
let lastExternalizeFailedWarnAt = 0;

const DATA_URL_RE = /^data:([^;]+);base64,(.+)$/s;
const DEFAULT_MIN_BYTES = 32 * 1024;

interface ExternalizeCacheEntry {
	len: number;
	lastBlock: unknown;
	minBytes: number;
	out: UiMessage;
}

/**
 * 缓存已外置的浅拷贝消息：同一原消息对象重复投影必须返回同一外置对象引用，
 * 否则 `emitSnapshotNow` 的 `snapshot_delta` 引用比较会退化成全量快照。
 */
const externalizedMessages = new WeakMap<UiMessage, ExternalizeCacheEntry>();

function estimateBase64Bytes(payload: string): number {
	if (payload.length === 0) return 0;
	let padding = 0;
	if (payload.endsWith("==")) padding = 2;
	else if (payload.endsWith("=")) padding = 1;
	return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

function externalizeBlock(block: UiContentBlock, minBytes: number): UiContentBlock {
	if (block?.type !== "image") return block;
	const dataUrl = (block as UiImageBlock).dataUrl;
	if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return block;
	const match = DATA_URL_RE.exec(dataUrl);
	if (!match) return block;
	const mimeType = match[1];
	const payload = match[2];
	if (estimateBase64Bytes(payload) < minBytes) return block;
	let buf: Buffer;
	try {
		buf = Buffer.from(payload, "base64");
	} catch {
		return block;
	}
	if (buf.length < minBytes) return block;
	try {
		const rec = saveAttachmentSync(buf, mimeType);
		if (!rec?.url) return block;
		return { ...block, dataUrl: rec.url };
	} catch (err) {
		const now = Date.now();
		if (now - lastExternalizeFailedWarnAt >= EXTERNALIZE_FAILED_WARN_INTERVAL_MS) {
			lastExternalizeFailedWarnAt = now;
			mediaLog.warn("media_externalize_failed", { mime: mimeType, bytes: buf.length, err });
		}
		return block;
	}
}

export function externalizeMessageImages(msg: UiMessage, minBytes = DEFAULT_MIN_BYTES): UiMessage {
	const content = msg?.content;
	if (!Array.isArray(content)) return msg;
	const len = content.length;
	const lastBlock = len > 0 ? content[len - 1] : undefined;
	const cached = externalizedMessages.get(msg);
	if (cached && cached.len === len && cached.lastBlock === lastBlock && cached.minBytes === minBytes) {
		return cached.out;
	}
	const nextContent = content.map((block) => externalizeBlock(block, minBytes));
	const changed = nextContent.some((block, i) => block !== content[i]);
	if (!changed) {
		externalizedMessages.delete(msg);
		return msg;
	}
	const out: UiMessage = { ...msg, content: nextContent };
	externalizedMessages.set(msg, { len, lastBlock, minBytes, out });
	return out;
}

export function externalizeUiMessageImagesDetailed(
	messages: readonly UiMessage[],
	minBytes = DEFAULT_MIN_BYTES,
): { messages: UiMessage[]; changed: boolean } {
	let changed = false;
	const out = messages.map((msg) => {
		const next = externalizeMessageImages(msg, minBytes);
		if (next !== msg) changed = true;
		return next;
	});
	return { messages: out, changed };
}

export function externalizeUiMessageImages(messages: readonly UiMessage[], minBytes = DEFAULT_MIN_BYTES): UiMessage[] {
	return externalizeUiMessageImagesDetailed(messages, minBytes).messages;
}
