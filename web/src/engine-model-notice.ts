/**
 * 切换引擎导致模型变更时的轻提示状态机（纯逻辑，便于单测）。
 *
 * 覆盖所有触发引擎切换的路径：
 * - 普通会话页切换引擎
 * - 新建会话页切换引擎（fromNewChat）
 * - 点击左侧历史会话/运行中对话跨引擎切换
 */

export interface EngineModelLike {
	provider?: string;
	id: string;
	name?: string;
}

export interface EngineModelStateLike {
	model?: EngineModelLike | null;
}

export interface PendingEngineModelSwitch {
	targetEngine: string;
	prevModelKey: string | null;
	prevModelLabel: string | null;
	/** 切引擎瞬间 `ready` 先于新 `snapshot` 到达时的旧 state 引用，用于跳过旧快照 */
	staleState: EngineModelStateLike | null;
}

import { translateForLocale } from "./i18n";

export interface EngineModelNoticeTracker {
	prevEngine?: string;
	lastModelKey: string | null;
	lastModelLabel: string | null;
	pending: PendingEngineModelSwitch | null;
}

export interface EngineModelChangeNotice {
	engine: string;
	prevModelLabel: string | null;
	nextModelLabel: string;
}

export function createEngineModelNoticeTracker(): EngineModelNoticeTracker {
	return {
		prevEngine: undefined,
		lastModelKey: null,
		lastModelLabel: null,
		pending: null,
	};
}

export function modelIdentity(model: EngineModelLike | null | undefined): string | null {
	if (!model?.id) return null;
	return model.provider && !model.id.includes("/") ? `${model.provider}/${model.id}` : model.id;
}

export function formatModelLabel(model: EngineModelLike | null | undefined): string | null {
	if (!model?.id) return null;
	return model.name?.trim() || model.id;
}

/**
 * 推进一步引擎/快照观察状态；仅当「引擎确实切换」且「新引擎生效模型与切换前不同」时返回提示载荷。
 */
export function stepEngineModelNotice(
	tracker: EngineModelNoticeTracker,
	engine: string | undefined,
	state: EngineModelStateLike | null,
): EngineModelChangeNotice | null {
	const currentEngine = engine?.trim() || undefined;
	const engineChanged = Boolean(tracker.prevEngine && currentEngine && tracker.prevEngine !== currentEngine);

	if (engineChanged && currentEngine) {
		// 切引擎时 ready 通常先于新 snapshot 到达，优先取当前 state 的模型作为切换前模型，兜底用最近记录的模型
		const prevKey = modelIdentity(state?.model) ?? tracker.lastModelKey;
		const prevLabel = formatModelLabel(state?.model) ?? tracker.lastModelLabel;
		tracker.prevEngine = currentEngine;
		tracker.pending = {
			targetEngine: currentEngine,
			prevModelKey: prevKey,
			prevModelLabel: prevLabel,
			staleState: state,
		};
		return null;
	}

	if (currentEngine) {
		tracker.prevEngine = currentEngine;
	}

	const nextKey = modelIdentity(state?.model);
	const nextLabel = formatModelLabel(state?.model);

	if (tracker.pending) {
		// 等到目标引擎的新 snapshot 到达且拿到实际生效的模型后再判定
		if (currentEngine !== tracker.pending.targetEngine) return null;
		if (state === tracker.pending.staleState) return null;
		if (!nextKey || !nextLabel) return null;

		const { prevModelKey, prevModelLabel, targetEngine } = tracker.pending;
		tracker.pending = null;
		tracker.lastModelKey = nextKey;
		tracker.lastModelLabel = nextLabel;

		if (prevModelKey && prevModelKey === nextKey) return null;
		return {
			engine: targetEngine,
			prevModelLabel,
			nextModelLabel: nextLabel,
		};
	}

	if (nextKey && nextLabel) {
		tracker.lastModelKey = nextKey;
		tracker.lastModelLabel = nextLabel;
	}
	return null;
}

/** 文案 key 用字面量常量列出：i18n 死 key 守卫按「裸 key 词」统计引用，点号属性访问会被漏计。 */
const ENGINE_MODEL_CHANGED_KEY = "engineModelChangedNotice";
const ENGINE_MODEL_CURRENT_KEY = "engineModelCurrentNotice";

/** 格式化顶部轻提示文案（从 i18n catalog 读取中英文模板）。 */
export function formatEngineModelChangeNotice(change: EngineModelChangeNotice, isEnglish: boolean): string {
	const eng = change.engine.toUpperCase();
	const template = translateForLocale(
		isEnglish ? "en" : "zh",
		change.prevModelLabel ? ENGINE_MODEL_CHANGED_KEY : ENGINE_MODEL_CURRENT_KEY,
	);
	return template
		.replace("${engine}", eng)
		.replace("${next}", change.nextModelLabel)
		.replace("${prev}", change.prevModelLabel ?? "");
}
