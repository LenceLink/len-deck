import type { Bot, HubTask } from "./store.js";

/** 在途任务冻结的 Bot 精简元数据（不含 enabled 等实时状态，禁用/撤销必须实时校验）。 */
export interface TaskBotConfigSnapshot {
	botId: string;
	revision: number;
	name: string;
	description: string;
	tools?: string[];
}

type BotSnapshotSource = Pick<Bot, "id" | "revision" | "name" | "description" | "tools">;

/** 从 Hub Bot 注册信息构建不可变精简快照（tools 复制数组，避免后续原地修改污染在途任务）。 */
export function buildTaskBotConfigSnapshot(bot: BotSnapshotSource): TaskBotConfigSnapshot;
export function buildTaskBotConfigSnapshot(
	bot: BotSnapshotSource | null | undefined,
): TaskBotConfigSnapshot | undefined;
export function buildTaskBotConfigSnapshot(
	bot: BotSnapshotSource | null | undefined,
): TaskBotConfigSnapshot | undefined {
	if (!bot) return undefined;
	return Object.freeze({
		botId: bot.id,
		revision: bot.revision,
		name: bot.name,
		description: bot.description,
		...(bot.tools ? { tools: Object.freeze([...bot.tools]) as string[] } : {}),
	});
}

/** 创建任务时一并写入 botRevision 与 botConfigSnapshot，保持既有任务字段行数不膨胀。 */
export function taskBotIdentity(bot: BotSnapshotSource): {
	botRevision: number;
	botConfigSnapshot: TaskBotConfigSnapshot;
} {
	return {
		botRevision: bot.revision,
		botConfigSnapshot: buildTaskBotConfigSnapshot(bot),
	};
}

/**
 * 解析任务使用的 Bot 配置：优先冻结快照，老任务无快照时回退当前 Bot（100% 向后兼容）。
 */
export function resolveTaskBotConfig(
	task: Pick<HubTask, "botConfigSnapshot">,
	currentBot?: BotSnapshotSource | null,
): TaskBotConfigSnapshot | undefined {
	if (task.botConfigSnapshot) return task.botConfigSnapshot;
	return currentBot ? buildTaskBotConfigSnapshot(currentBot) : undefined;
}

/**
 * 任务执行准入统一判定：
 * - Bot 被删除/禁用时无条件实时拒绝（安全硬红线，快照不能绕过）；
 * - Bot 仍启用且仅有配置修订变更时，携带快照的在途任务可继续执行；
 * - 老任务无快照时维持旧语义（revision 不一致即拒绝）。
 */
export function isTaskBotExecutionAllowed(
	task: Pick<HubTask, "botRevision" | "botConfigSnapshot"> & Partial<Pick<HubTask, "botId">>,
	bot: (Pick<Bot, "enabled" | "revision"> & Partial<Pick<Bot, "id">>) | null | undefined,
): boolean {
	if (!bot || !bot.enabled) return false;
	if (task.botId && bot.id && bot.id !== task.botId) return false;
	if (bot.revision === task.botRevision) return true;
	const snap = task.botConfigSnapshot;
	if (!snap) return false;
	if (task.botId && snap.botId !== task.botId) return false;
	return snap.revision === task.botRevision;
}
