interface DeltaTextBlock {
	type: "text";
	text?: string;
}
interface DeltaThinkingBlock {
	type: "thinking";
	thinking?: string;
}
type DeltaContentBlock = DeltaTextBlock | DeltaThinkingBlock | { type: string };

/**
 * 块 → 上游 contentIndex 的映射：`contentIndex` 跳号/乱序到达时靠它把增量归位到正确块。
 * 用模块级 WeakMap 而不是在块对象上挂 `_contentIndex` 字段——后者会污染对外投影的 UiMessage 内容块
 * （快照/导出都会带上内部簿记字段），块对象被替换时随旧块一起回收，不会泄漏。
 */
const blockContentIndex = new WeakMap<object, number>();

export interface MessageDeltaUiState {
	streamingMessage?: { id: string; role?: string; content: DeltaContentBlock[] } | null;
	stats: { tokens: object };
}

export interface MessageDeltaMsg {
	type: "message_delta";
	conversationId: string;
	seq: number;
	messageId: string;
	usage: { input: number; output: number; total: number } | null;
	assistantMessageEvent: { type: string; contentIndex?: number; delta?: string };
}

export function applyMessageDelta<S extends MessageDeltaUiState>(ui: S, msg: MessageDeltaMsg): S {
	const ame = msg.assistantMessageEvent;
	const prevTokens = ui.stats.tokens as Record<string, number>;
	const tokens = msg.usage !== null ? { ...prevTokens, ...msg.usage } : prevTokens;
	const stats = tokens === prevTokens ? ui.stats : { ...ui.stats, tokens };
	if (ame.type !== "text_delta" && ame.type !== "thinking_delta") {
		return stats === ui.stats ? ui : { ...ui, stats };
	}
	const deltaText = ame.delta ?? "";
	if (!deltaText) return stats === ui.stats ? ui : { ...ui, stats };

	const prev = ui.streamingMessage ?? null;
	const base: { id: string; role: string; content: DeltaContentBlock[] } =
		prev && prev.id === msg.messageId
			? { ...prev, role: prev.role ?? "assistant" }
			: { id: msg.messageId, role: "assistant", content: [] };
	const content = [...base.content];
	const blockType = ame.type === "thinking_delta" ? "thinking" : "text";
	const buildBlock = (index?: number): DeltaContentBlock => {
		const block: DeltaTextBlock | DeltaThinkingBlock =
			blockType === "thinking" ? { type: "thinking", thinking: deltaText } : { type: "text", text: deltaText };
		if (typeof index === "number") blockContentIndex.set(block, index);
		return block;
	};
	const appendDelta = (index: number) => {
		const existing = content[index];
		const prevIndex = blockContentIndex.get(existing as object);
		if (blockType === "thinking") {
			content[index] = {
				...(existing as DeltaThinkingBlock),
				type: "thinking",
				thinking: ((existing as DeltaThinkingBlock).thinking ?? "") + deltaText,
			};
		} else {
			content[index] = {
				...(existing as DeltaTextBlock),
				type: "text",
				text: ((existing as DeltaTextBlock).text ?? "") + deltaText,
			};
		}
		if (prevIndex !== undefined) blockContentIndex.set(content[index] as object, prevIndex);
	};
	if (typeof ame.contentIndex === "number") {
		const idx = ame.contentIndex;
		let target = content.findIndex((b) => blockContentIndex.get(b as object) === idx);
		if (target < 0 && idx >= 0 && idx < content.length) {
			// 兼容旧快照里没有索引映射的块：同位置未被别的 contentIndex 占用时才按位置命中
			if (blockContentIndex.get(content[idx] as object) === undefined) target = idx;
		}
		if (target >= 0) {
			if (content[target].type === blockType) appendDelta(target);
			else content[target] = buildBlock(idx);
		} else {
			content.push(buildBlock(idx));
		}
	} else {
		const lastIdx = content.length - 1;
		if (lastIdx >= 0 && content[lastIdx].type === blockType) appendDelta(lastIdx);
		else content.push(buildBlock());
	}
	return { ...ui, stats, streamingMessage: { ...base, id: msg.messageId, role: "assistant", content } } as S;
}
