/**
 * Universal 会话模型控制协作者（从 universal-session.ts 拆出）。
 *
 * 负责模型种子、模型恢复、模型列表刷新、默认模型与思考强度切换；
 * 所有模型/思考状态仍归属 UniversalSession，本模块只通过 host 活引用读写，
 * 纯计算统一复用 universal-model-stats.ts，不重复实现。
 */
import { clampThinkingLevelToAvailable, resolveCatalogThinkingLevels } from "../model-admin.js";
import {
	assertProviderEnabled,
	filterEnabledModels,
	getModelThinkingLevelFromSettings,
	saveModelThinkingLevelToSettings,
} from "../model-resolver.js";
import type { SettingsPluginPort } from "../contracts/session-slices.js";
import type { ClientStateStore } from "../client-state.js";
import type { ModelInfo, ServerMessage } from "../protocol.js";
import { createLogger } from "../logger.js";
import { normalizeClaudeModelId, CLAUDE_CODE_MODELS } from "./drivers/claude-code.js";
import type { BaseAgentDriver } from "./driver-base.js";
import { restoreConversationPermissionMode, type PermissionModeStateContext } from "./permission-mode-state.js";
import type { UniversalSessionStore } from "./session-store.js";
import { clampThinkingLevelToSupported } from "./universal-context-rebuild.js";
import {
	applyContextUsageUpdate as applyContextUsageUpdatePure,
	normalizeModelForDriver,
	recalculateStatsFromMessages as recalculateStatsFromMessagesPure,
	resolveConversationModelId as resolveConversationModelIdPure,
	resolveCurrentModelContextWindow as resolveCurrentModelContextWindowPure,
	resolveModelInfoById as resolveModelInfoByIdPure,
	type UniversalModelInfo,
} from "./universal-model-stats.js";
import type { UniversalConversation } from "./universal-types.js";

const sessionLog = createLogger("universal-model-controller");

/** 模型控制协作者所需的最小宿主视图（全部成员均为 UniversalSession 实时读写） */
export interface UniversalModelControllerHost {
	readonly clientId: string;
	readonly engine: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly store: UniversalSessionStore;
	readonly stateStore?: ClientStateStore;
	readonly activeConv: UniversalConversation;
	readonly activeConvId: string;
	readonly disposed: boolean;
	readonly switchingProject: boolean;
	readonly unpersistedConvIds: Set<string>;
	readonly modelsMap: Map<string, UniversalModelInfo>;
	readonly driver: BaseAgentDriver;
	currentModel: string;
	thinkingLevel: string;
	lastAnnouncedModel: string | null;
	dynamicModelsLoaded: boolean;
	refreshingModels: boolean;
	pendingModelRestoreConvId: string | null;
	isConvStreaming(convId: string): boolean;
	send(msg: ServerMessage): void;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	flushSnapshot(forceFull?: boolean): void;
	pushSettings(): void;
	readonly settings: Pick<SettingsPluginPort, "pushClaudePermission">;
}

/** 构造权限模式上下文（仅读取宿主实时字段） */
function permModeCtx(
	host: UniversalModelControllerHost,
	driver: BaseAgentDriver = host.driver,
): PermissionModeStateContext {
	return { engine: host.engine, clientId: host.clientId, driver, stateStore: host.stateStore };
}

/** 写入 claude-code 静态默认模型种子表 */
export function seedDefaultClaudeModels(host: {
	readonly driver: BaseAgentDriver;
	readonly modelsMap: Map<string, UniversalModelInfo>;
}): void {
	for (const d of CLAUDE_CODE_MODELS) {
		const canonicalId = `${host.driver.id}/${d.id}`;
		const entry = { id: d.id, name: d.name, provider: host.driver.id, vision: true };
		host.modelsMap.set(canonicalId, entry);
		host.modelsMap.set(d.id, entry);
	}
}

/** 写入 dsh 静态默认模型种子表 */
export function seedDefaultDshModels(host: { readonly modelsMap: Map<string, UniversalModelInfo> }): void {
	const defaults = [
		{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", vision: false },
		{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", vision: false },
		{ id: "deepseek-v4-flash-vision-exp", name: "DeepSeek V4 Flash Vision (exp)", vision: true },
	];
	for (const d of defaults) {
		const canonicalId = `deepseek/${d.id}`;
		const entry = { id: d.id, name: d.name, provider: "deepseek", vision: d.vision };
		host.modelsMap.set(canonicalId, entry);
		host.modelsMap.set(d.id, entry);
	}
}

/** 将内存 currentModel 与底层 driver.setModel 收口到唯一同步出口，避免前后端模型状态分裂 */
export async function applyCurrentModel(
	host: UniversalModelControllerHost,
	modelId: string,
	driver: BaseAgentDriver = host.driver,
): Promise<void> {
	if (!modelId) return;
	if (driver === host.driver) {
		host.currentModel = modelId;
	}
	if (driver.setModel) {
		await driver.setModel(modelId).catch((err) => {
			sessionLog.warn("model_set_failed", { modelId, err: err instanceof Error ? err.message : String(err) });
		});
	}
}

/** 将内存 thinkingLevel 与底层 driver.setThinkingLevel 收口到唯一同步出口，避免前后端思考强度分裂 */
export function applyCurrentThinking(
	host: UniversalModelControllerHost,
	level: string,
	driver: BaseAgentDriver = host.driver,
): void {
	if (!level) return;
	if (driver === host.driver) {
		host.thinkingLevel = level;
	}
	if (typeof driver.setThinkingLevel === "function") {
		driver.setThinkingLevel(level);
	}
}

/** 提取指定会话最后一次使用的模型 ID（优先 conv.lastModel，缺省回溯最后一条 assistant 消息） */
export function resolveConversationModelId(conv: UniversalConversation | null | undefined): string {
	return resolveConversationModelIdPure(conv);
}

/** 将模型 ID 归一化为当前 driver 的规范标识（纯计算实现见 universal-model-stats） */
export function normalizeModelForCurrentDriver(host: UniversalModelControllerHost, rawModel: string): string {
	return normalizeModelForDriver(rawModel, host.driver.id, host.modelsMap, normalizeClaudeModelId);
}

/** 获取当前项目/引擎的默认模型（用于空白新对话回退，避免沿用上一个浏览过的旧会话模型） */
export function resolveProjectDefaultModel(host: UniversalModelControllerHost): string {
	const saved =
		host.stateStore?.getProjectModel(host.clientId, host.cwd, host.engine) ??
		host.stateStore?.getDefaultModel(host.engine);
	if (saved && saved.trim()) {
		return normalizeModelForCurrentDriver(host, saved);
	}
	if (host.driver.id === "dsh") return "deepseek/deepseek-v4-flash";
	return "default";
}

/** 获取全局按引擎记忆的「上次新建会话模型」，未记录时回退到项目/全局默认模型 */
export function resolveNewChatModel(host: UniversalModelControllerHost): string {
	const saved = host.stateStore?.getNewChatModel(host.engine);
	if (saved && saved.trim()) {
		return normalizeModelForCurrentDriver(host, saved);
	}
	return resolveProjectDefaultModel(host);
}

export function resolveModelInfoById(host: UniversalModelControllerHost, modelId: string): UniversalModelInfo {
	return resolveModelInfoByIdPure(
		modelId,
		(rawModel) => normalizeModelForCurrentDriver(host, rawModel),
		host.modelsMap,
		host.driver.id,
	);
}

export function resolveCurrentModelInfo(host: UniversalModelControllerHost): UniversalModelInfo {
	return resolveModelInfoById(host, host.currentModel);
}

/** 流式期间收到上下文占用更新时立即写入会话 stats */
export function applyContextUsageUpdate(
	host: UniversalModelControllerHost,
	conv: UniversalConversation,
	usage: { contextTokens?: number; contextWindow?: number },
	fallbackWin?: number,
): void {
	applyContextUsageUpdatePure(conv, usage, fallbackWin, () => resolveCurrentModelContextWindow(host));
}

/** 截断、回滚或分叉消息列表后，按剩余消息重算会话累计 token、费用与上下文占用 */
export function recalculateStatsFromMessages(host: UniversalModelControllerHost, conv: UniversalConversation): void {
	recalculateStatsFromMessagesPure(conv, resolveCurrentModelContextWindow(host));
}

export function resolveCurrentModelContextWindow(
	host: Pick<UniversalModelControllerHost, "agentDir" | "currentModel" | "driver">,
): number {
	return resolveCurrentModelContextWindowPure(host.agentDir, host.currentModel, host.driver);
}

/** 按目标会话恢复模型与思考强度（兼容切会话、新建会话、外部原生模型变更等路径） */
export async function restoreConversationModel(
	host: UniversalModelControllerHost,
	conv: UniversalConversation,
	opts?: { silent?: boolean; flushAfter?: boolean },
): Promise<void> {
	if (!conv) return;
	if (restoreConversationPermissionMode(permModeCtx(host), conv)) host.settings.pushClaudePermission?.();
	const restoreThinkingForConv = (stateChangedSoFar: boolean): void => {
		// 思考强度跟会话走：优先该会话上一次实际使用的档位（用户手动改过就以改后的为准），
		// 老会话没记录时回落全局记忆（按模型 → 全局默认），最后统一 clamp 到当前模型支持的档位。
		const desiredThinking =
			conv.lastThinking ??
			(host.currentModel ? getModelThinkingLevelFromSettings(host.currentModel, host.agentDir) : undefined) ??
			host.thinkingLevel;
		const supportedThinking = getAvailableThinkingLevels(host, host.currentModel);
		const nextThinking =
			supportedThinking.length > 0
				? clampThinkingLevelToAvailable(desiredThinking, supportedThinking)
				: desiredThinking;
		let changed = stateChangedSoFar;
		if (nextThinking !== host.thinkingLevel) {
			applyCurrentThinking(host, nextThinking);
			changed = true;
		}
		if (changed && opts?.flushAfter && !host.switchingProject && !host.disposed && host.activeConvId === conv.id) {
			host.flushSnapshot();
		}
	};
	const rawConvModel = resolveConversationModelId(conv);
	const rawTarget =
		rawConvModel || (conv.messages.length === 0 ? resolveNewChatModel(host) : resolveProjectDefaultModel(host));
	if (!rawTarget) {
		restoreThinkingForConv(false);
		return;
	}
	const targetModel = normalizeModelForCurrentDriver(host, rawTarget);
	if (!targetModel) {
		restoreThinkingForConv(false);
		return;
	}
	// 仅当已拉取过完整动态模型列表且目标是会话历史模型时才按 modelsMap 过滤；
	// 静态种子列表可能缺少新模型，禁止在 listModels 完成前静默丢弃。
	if (
		rawConvModel &&
		host.dynamicModelsLoaded &&
		host.modelsMap &&
		host.modelsMap.size > 0 &&
		!host.modelsMap.has(targetModel)
	) {
		restoreThinkingForConv(false);
		return;
	}
	const prevModel = host.currentModel;
	const prevAnnounced = host.lastAnnouncedModel ?? prevModel;
	let stateChanged = false;
	if (prevModel !== targetModel) {
		await applyCurrentModel(host, targetModel);
		stateChanged = true;
	}
	restoreThinkingForConv(stateChanged);
	if (!opts?.silent) {
		host.lastAnnouncedModel = targetModel;
		if (prevAnnounced !== targetModel) {
			const info = resolveCurrentModelInfo(host);
			host.emitNotice("info", `已切换到模型：${info.name}`, `Switched to model: ${info.name}`);
		}
	}
}

/** 拉取并推送当前驱动的动态模型列表（兼容 builtin 兜底表不误标 dynamicModelsLoaded） */
export async function listModels(host: UniversalModelControllerHost): Promise<void> {
	if (!host.driver.listModels) return;
	host.refreshingModels = true;
	try {
		const hadModels = host.modelsMap.size > 0;
		const models = filterEnabledModels(await host.driver.listModels(), host.agentDir);
		if (host.disposed) return;
		const modelInfos: ModelInfo[] = models.map((m) => {
			const hasSlash = m.id.includes("/");
			const provider = hasSlash ? m.id.split("/")[0] : host.driver.id;
			const bareId = hasSlash ? m.id.slice(m.id.indexOf("/") + 1) : m.id;
			const canonicalId = hasSlash ? m.id : `${host.driver.id}/${m.id}`;
			const entry = {
				id: bareId,
				name: m.name,
				provider,
				vision: true,
				credits: m.credits,
			};
			host.modelsMap.set(canonicalId, entry);
			host.modelsMap.set(bareId, entry);
			return {
				id: canonicalId,
				name: m.name,
				provider,
				reasoning: true,
				vision: true,
				credits: m.credits,
			};
		});
		// 仅当本次拉取结果不含 builtin 静态兜底项时才标记已拿到权威在线列表；
		// 防止服务刚重启、底层 cli-server 尚未启动时回退兜底表（或混入 Magpie 模型）误标为全量表，导致历史会话模型被静默丢弃。
		if (models.length > 0 && models.every((m) => m.discoverySource !== "builtin")) {
			host.dynamicModelsLoaded = true;
		}
		host.send({ type: "models", models: modelInfos });
		if (!hadModels && host.modelsMap.size > 0) {
			host.pushSettings();
		}
		host.flushSnapshot();
	} finally {
		host.refreshingModels = false;
	}
}

/** 手动或静默切换当前模型，并同步思考强度、会话基线与持久化 */
export async function setModel(
	host: UniversalModelControllerHost,
	modelId: string,
	opts?: { silent?: boolean },
): Promise<void> {
	if (host.driver.id === "claude-code") modelId = normalizeClaudeModelId(modelId);
	const slash = modelId.indexOf("/");
	if (slash > 0) assertProviderEnabled(modelId.slice(0, slash), host.agentDir);
	host.pendingModelRestoreConvId = null;
	host.currentModel = modelId;
	if (host.stateStore && !opts?.silent) {
		host.stateStore.saveProjectModel(host.clientId, host.cwd, modelId, host.engine);
		// 仅在用户主动操作且当前处于尚未发消息的新建空白会话时，才更新「上次新建会话模型」
		if (!host.activeConv || (host.activeConv.messages.length === 0 && !host.isConvStreaming(host.activeConv.id))) {
			host.stateStore.saveNewChatModel(modelId, host.engine);
		}
	}
	if (host.driver.setModel) {
		await host.driver.setModel(modelId);
	}
	const remembered = getModelThinkingLevelFromSettings(modelId, host.agentDir);
	if (remembered) {
		host.thinkingLevel = remembered;
	}
	if (typeof host.driver.getSupportedThinkingLevels === "function") {
		const supported = host.driver.getSupportedThinkingLevels(modelId);
		if (supported.length > 0 && !supported.includes(host.thinkingLevel)) {
			host.thinkingLevel = clampThinkingLevelToSupported(supported, host.thinkingLevel);
		}
	}
	applyCurrentThinking(host, host.thinkingLevel);
	if (!opts?.silent) {
		// 手动切换模型（及随之调整的思考强度）即成为当前会话的新基线，避免未发完一轮就切走/刷新时被旧值盖回
		const conv = host.activeConv;
		if (conv) {
			conv.lastModel = modelId;
			conv.lastThinking = host.thinkingLevel;
			if (!conv.isEphemeral && !host.unpersistedConvIds.has(conv.id)) {
				conv.updatedAt = Date.now();
				host.store.queueWrite(host.cwd, conv);
			}
		}
		host.lastAnnouncedModel = modelId;
		const info = resolveCurrentModelInfo(host);
		host.emitNotice("info", `已切换到模型：${info.name}`, `Switched to model: ${info.name}`);
	}
	host.flushSnapshot();
}

/** 保存全局默认模型并推送 */
export async function setDefaultModel(host: UniversalModelControllerHost, modelId: string): Promise<void> {
	if (host.stateStore) {
		host.stateStore.saveDefaultModel(modelId, host.engine);
	}
	host.send({ type: "default_model", modelId });
	host.emitNotice(
		"info",
		`🌍 已设全局默认模型 ${modelId}（新项目自动使用，项目记忆优先）`,
		`🌍 Global default model set to ${modelId}`,
	);
	host.flushSnapshot();
}

/** 清除全局默认模型并推送 */
export function clearDefaultModel(host: UniversalModelControllerHost): void {
	if (host.stateStore) {
		host.stateStore.saveDefaultModel("", host.engine);
	}
	host.send({ type: "default_model", modelId: null });
	host.emitNotice("info", "🌍 已清除全局默认模型", "🌍 Global default model cleared");
	host.flushSnapshot();
}

/** 解析指定模型可用的思考档位（目录配置与驱动支持取交集） */
export function getAvailableThinkingLevels(
	host: Pick<UniversalModelControllerHost, "driver" | "agentDir">,
	modelId: string,
): string[] {
	const driverSupported =
		typeof host.driver.getSupportedThinkingLevels === "function"
			? host.driver.getSupportedThinkingLevels(modelId)
			: ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	return resolveCatalogThinkingLevels(modelId, driverSupported, host.agentDir);
}

/** 手动切换思考档位，持久化全局记忆并更新当前会话基线 */
export function setThinking(host: UniversalModelControllerHost, level: string): void {
	const supported = getAvailableThinkingLevels(host, host.currentModel);
	const next = supported.length > 0 ? clampThinkingLevelToAvailable(level, supported) : level;
	host.thinkingLevel = next;
	if (typeof host.driver.setThinkingLevel === "function") {
		host.driver.setThinkingLevel(next);
	}
	if (host.currentModel) {
		const warnSaveFailed = (err: unknown) => {
			const msg = err instanceof Error ? err.message : String(err);
			host.emitNotice(
				"warning",
				`思考档位已生效，但写入 settings.json 失败：${msg}`,
				`Thinking level applied, but saving settings.json failed: ${msg}`,
			);
		};
		try {
			void saveModelThinkingLevelToSettings(host.currentModel, next, host.agentDir).catch(warnSaveFailed);
		} catch (err) {
			// 同步校验失败（settings.json 损坏）：仍按旧行为只告警，不影响已生效的档位
			warnSaveFailed(err);
		}
	}
	// 手动改档位就是这条会话的新基线：不写回去的话，切走再切回会被旧的 lastThinking 盖掉
	const conv = host.activeConv;
	if (conv) {
		conv.lastThinking = next;
		if (!conv.isEphemeral && !host.unpersistedConvIds.has(conv.id)) {
			conv.updatedAt = Date.now();
			host.store.queueWrite(host.cwd, conv);
		}
	}
	host.flushSnapshot();
}

/**
 * 新建会话应使用的思考强度：按模型的全局记忆优先，其次全局默认档位。
 * 刻意不读会话自己的 lastThinking——新建会话继承上一条会话的档位，会让思考强度随工作目录/会话漂移。
 */
export function applyNewChatThinkingLevel(host: UniversalModelControllerHost): void {
	const remembered = host.currentModel
		? getModelThinkingLevelFromSettings(host.currentModel, host.agentDir)
		: undefined;
	if (!remembered) return;
	const supported = getAvailableThinkingLevels(host, host.currentModel);
	const next = supported.length > 0 ? clampThinkingLevelToAvailable(remembered, supported) : remembered;
	if (next === host.thinkingLevel) return;
	host.thinkingLevel = next;
	if (typeof host.driver.setThinkingLevel === "function") host.driver.setThinkingLevel(next);
}
