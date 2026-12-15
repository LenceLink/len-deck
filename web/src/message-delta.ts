interface DeltaTextBlock {
	type: "text";
	text?: string;
	_contentIndex?: number;
}
interface DeltaThinkingBlock {
	type: "thinking";
	thinking?: string;
	_contentIndex?: number;
}
type DeltaContentBlock = DeltaTextBlock | DeltaThinkingBlock | { type: string; _contentIndex?: number };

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
		return typeof index === "number" ? { ...block, _contentIndex: index } : block;
	};
	const appendDelta = (index: number) => {
		const existing = content[index];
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
	};
	if (typeof ame.contentIndex === "number") {
		const idx = ame.contentIndex;
		let target = content.findIndex((b) => (b as { _contentIndex?: number })._contentIndex === idx);
		if (target < 0 && idx >= 0 && idx < content.length) {
			const legacy = content[idx] as { _contentIndex?: number };
			if (typeof legacy._contentIndex !== "number") target = idx;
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
