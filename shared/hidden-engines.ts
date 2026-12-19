/**
 * 前后端共用的默认隐藏引擎列表（唯一事实源）。
 * 放在 shared/ 是为了避免服务端持久化、默认值兜底与前端界面各写一份而产生漂移。
 */

/** 默认隐藏的引擎 ID 列表；需要调整默认显隐时只改这里。 */
export const DEFAULT_HIDDEN_ENGINES: readonly string[] = Object.freeze(["agy-acp", "agy-quick"]);

/** 返回默认隐藏引擎的可变副本，避免调用方误改共享常量。 */
export function defaultHiddenEngines(): string[] {
	return [...DEFAULT_HIDDEN_ENGINES];
}
