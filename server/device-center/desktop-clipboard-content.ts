/**
 * 剪贴板内容模型与摘要计算的纯叶子模块。
 *
 * `desktop-clipboard-native.ts` 与 `desktop-clipboard-transfer.ts` 都需要这份定义；
 * 放在独立叶子中可避免两者互相 import 形成运行时循环。
 */
import { createHash } from "node:crypto";
import type { ClipboardKind } from "./desktop-clipboard-protocol.js";

export type ClipboardContent = { kind: ClipboardKind; items: { name: string; data: Buffer }[] };

export function clipboardDigest(content: ClipboardContent): string {
	const hash = createHash("sha256").update(content.kind);
	for (const item of content.items) hash.update(JSON.stringify([item.name, item.data.length])).update(item.data);
	return hash.digest("hex");
}
