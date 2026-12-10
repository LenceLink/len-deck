/** Pi 认识的思考档位（从低到高）。 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/**
 * 将请求或当前的思考档位对齐到当前模型实际支持的枚举集合内：
 * - 已在集合内则原样返回；
 * - 否则优先向上对齐到最低不低于请求的可用档，无更高档则向下取最高可用档。
 */
export function clampThinkingLevelToAvailable(level: string, available: string[]): string {
	if (available.length === 0 || available.includes(level)) return level;
	const availSet = new Set(available);
	const reqIdx = THINKING_LEVELS.indexOf(level as ThinkingLevel);
	if (reqIdx === -1) return available[0];
	for (let i = reqIdx + 1; i < THINKING_LEVELS.length; i++) {
		if (availSet.has(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
	}
	for (let i = reqIdx - 1; i >= 0; i--) {
		if (availSet.has(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
	}
	return available[0];
}

/**
 * 根据模型元数据与可选 `thinkingLevelMap` 计算可用思考档位（供 Pi / Durable / ModelAdmin 多引擎共享）。
 */
export function calculateSupportedThinkingLevels(modelDef?: {
	reasoning?: boolean;
	thinkingLevelMap?: Record<string, string | null>;
}): string[] {
	if (!modelDef) {
		return ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	}
	if (modelDef.reasoning === false) {
		return ["off"];
	}
	const allLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	if (modelDef.thinkingLevelMap && typeof modelDef.thinkingLevelMap === "object") {
		return allLevels.filter((lvl) => {
			const mapped = modelDef.thinkingLevelMap?.[lvl];
			if (mapped === null) return false;
			if (lvl === "xhigh" || lvl === "max") return mapped !== undefined;
			return true;
		});
	}
	return ["off", "minimal", "low", "medium", "high"];
}
