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
