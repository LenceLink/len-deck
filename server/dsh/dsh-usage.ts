import {
	computeNormalizedContextUsage,
	normalizeTurnUsage,
	type RawUsageInput,
} from "../domains/turn-normalizer.js";

export interface DshTokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface DshContextUsage {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

export function normalizeDshUsage(usage: unknown): DshTokens | null {
	if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
	const nu = normalizeTurnUsage(usage as RawUsageInput);
	if (!nu) return null;
	return {
		input: nu.input,
		output: nu.output,
		cacheRead: nu.cachedRead,
		cacheWrite: nu.cacheWrite,
	};
}

export function dshPromptTokens(tokens: DshTokens): number {
	return tokens.input + tokens.cacheRead + tokens.cacheWrite;
}

export function dshContextUsage(tokens: DshTokens | null, contextWindow: number): DshContextUsage {
	const used = tokens ? dshPromptTokens(tokens) + tokens.output : null;
	return computeNormalizedContextUsage(used, contextWindow, { roundPercent: false });
}

export function lastUsageFromEvents(
	events: readonly { type: string; data?: Record<string, unknown> }[],
): DshTokens | null {
	let found: DshTokens | null = null;
	for (const ev of events) {
		const data = ev.data ?? {};
		if (ev.type === "assistant/message") {
			const usage = normalizeDshUsage(data.usage);
			if (usage) found = usage;
		} else if (ev.type === "assistant/chunk") {
			const chunk = data.chunk as { type?: unknown; usage?: unknown } | undefined;
			if (chunk?.type === "usage") {
				const usage = normalizeDshUsage(chunk.usage);
				if (usage) found = usage;
			}
		}
	}
	return found;
}
