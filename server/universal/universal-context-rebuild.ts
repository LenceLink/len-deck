import type { UiMessage } from "../protocol.js";
import { messageTextWithQuotes } from "../text-quote.js";

/** 将本地历史消息压缩格式化为有界的上下文前缀，供回滚或部分分叉后新建引擎会话时重建语境。 */
export function buildRebuiltContext(messages: readonly UiMessage[]): string {
	const MAX_TOOL_RESULT_CHARS = 1200;
	const MAX_REBUILT_CONTEXT_CHARS = 120_000;
	const lines: string[] = [];
	for (const m of messages) {
		if (m.role === "custom" && m.customType === "agy-usage") continue;
		const roleLabel =
			m.role === "user"
				? "User"
				: m.role === "assistant"
					? "Assistant"
					: m.role === "toolResult"
						? "ToolResult"
						: "Context";
		let body = messageTextWithQuotes(m).trim();
		if (m.role === "assistant" && Array.isArray(m.content)) {
			const toolNames = m.content
				.filter(
					(b): b is { type: "toolCall"; id: string; name: string } =>
						b.type === "toolCall" && typeof b.name === "string",
				)
				.map((b) => b.name);
			if (toolNames.length > 0) {
				const toolTag = `[Tools called: ${toolNames.join(", ")}]`;
				body = body ? `${body}\n${toolTag}` : toolTag;
			}
		}
		if (m.role === "toolResult" && body.length > MAX_TOOL_RESULT_CHARS) {
			body = `${body.slice(0, 800)}\n...(tool output truncated, ${body.length} chars total)...\n${body.slice(-300)}`;
		}
		if (!body) continue;
		lines.push(`[${roleLabel}] ${body}`);
	}
	if (lines.length === 0) return "";
	let totalChars = 0;
	const kept: string[] = [];
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (kept.length > 0 && totalChars + line.length + 1 > MAX_REBUILT_CONTEXT_CHARS) {
			kept.push("...(earlier turns omitted due to length)...");
			break;
		}
		kept.push(line);
		totalChars += line.length + 1;
	}
	kept.reverse();
	return kept.join("\n");
}

export function clampThinkingLevelToSupported(supported: string[], current: string): string {
	if (supported.includes(current)) return current;
	const order = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	const curIdx = order.indexOf(current);
	if (curIdx === -1) return supported[0] ?? "off";
	for (let i = curIdx; i < order.length; i++) {
		if (supported.includes(order[i])) return order[i];
	}
	for (let i = curIdx - 1; i >= 0; i--) {
		if (supported.includes(order[i])) return order[i];
	}
	return supported[0] ?? "off";
}
