import type { ToolStatus, UiMessage } from "../types";

export const EMPTY_LIVE = new Map<string, { toolName: string; text: string }>();
export const EMPTY_TOOL_STATUSES: ReadonlyMap<string, ToolStatus> = new Map();

export function messageHasAnyToolId(m: UiMessage, map: ReadonlyMap<string, unknown>): boolean {
	if (map.size === 0 || !Array.isArray(m.content)) return false;
	for (const b of m.content) {
		if (b.type === "toolCall" && typeof (b as { id?: unknown }).id === "string" && map.has((b as { id: string }).id)) {
			return true;
		}
	}
	return false;
}
