/**
 * Universal 引擎级会话单源内存态仓库。
 *
 * 同一引擎服务实例内的多个 `UniversalSession` 共享同一份按 `convId` 隔离的会话级非落盘内存态：
 * - `convPlans`：`update_steps` / plan 看板，配合 `planVersions` 防止多端更新被另一端回合收尾误删；
 * - `convPlanClearTimers`：全部 done 后 1.5s 自动清空的定时器（生命周期归仓库，不随单个会话销毁）；
 * - `markerStates` / `markerChains` / `markerEpochs`：供各会话 `MarkerService` 共享的标记状态、串行链与版本号（防双写覆盖与删除后复活）。
 *
 * 单个 `UniversalSession.dispose()` 不得清空这些共享状态；仅在服务 `disposeAll()` 或显式删除会话时清理。
 */
import type { PlanState, UiMessage, UiPendingQuestion, UiState, UiToolApproval } from "../protocol.js";
import type { UniversalConversation } from "./universal-types.js";

/** 会话级单源状态切片：本地快照与对端 viewer 投影共用同一构造结果。 */
export interface UniversalConversationStateSlice {
	messages: UiMessage[];
	streamingMessage: UiMessage | null;
	isStreaming: boolean;
	turnTiming: UniversalConversation["turnTiming"] | null;
	turnDiffs: UniversalConversation["turnDiffs"];
	pendingQuestion: UiPendingQuestion | null;
	pendingApproval: UiToolApproval | null;
	pendingApprovals: UiToolApproval[];
	queue: UiState["queue"];
	actionSuggestions: UiState["actionSuggestions"];
	plan: PlanState | null;
	modelId: string;
	lastTurnClientId?: string;
	stats: UiState["stats"];
	contextUsage: UiState["stats"]["contextUsage"];
}

export interface UniversalConversationStateStoreOptions {
	/**
	 * 计划全部 done 后延迟清空时的广播回调。
	 * 由 `UniversalAgentService` 注入，负责通知所有正在查看该 convId 的在线会话；
	 * 不绑定发起端 session，避免发起端提前关闭页签导致其他端计划卡死。
	 */
	onPlanAutoCleared?: (convId: string, cwd?: string) => void;
}

export class UniversalConversationStateStore {
	/** 按会话隔离保存 update_steps 同步过来的 PlanState，供 PlanBoard 展示 */
	readonly convPlans = new Map<string, PlanState>();
	/** 按会话记录计划写入版本号，用于区分本轮开始前遗留计划与期间其他端新写入的计划 */
	private readonly planVersions = new Map<string, number>();
	/** 按会话隔离管理「全部 done 后延迟清空看板」的定时器，防止旧定时器误删新计划 */
	readonly convPlanClearTimers = new Map<string, NodeJS.Timeout>();
	/** 按 convId 隔离的标记状态存储（与 MarkerService 的 memStore 结构一致，共享后无双源漂移） */
	readonly markerStates = new Map<string, Map<string, unknown>>();
	/** 按 convId 共享的标记处理串行链，避免多会话并发读写同一会话标记态 */
	readonly markerChains = new Map<string, Promise<void>>();
	/** 按 convId 共享的标记版本纪元（清空/删除时递增），防止在途异步解析写回已删除/已清空的旧状态 */
	readonly markerEpochs = new Map<string, number>();
	private onPlanAutoCleared?: (convId: string, cwd?: string) => void;

	constructor(opts?: UniversalConversationStateStoreOptions) {
		this.onPlanAutoCleared = opts?.onPlanAutoCleared;
	}

	/** 替换自动清空广播回调（本地 fallback 仓库由单个会话设置，共享仓库由服务设置） */
	setPlanAutoClearedHandler(handler: ((convId: string, cwd?: string) => void) | undefined): void {
		this.onPlanAutoCleared = handler;
	}

	/** 读取指定会话当前计划版本号（未写入过为 0） */
	getPlanVersion(convId: string): number {
		return this.planVersions.get(convId) ?? 0;
	}

	/** 写入共享计划并递增版本号 */
	setPlan(convId: string, plan: PlanState): number {
		const next = (this.planVersions.get(convId) ?? 0) + 1;
		this.planVersions.set(convId, next);
		this.convPlans.set(convId, plan);
		return next;
	}

	/** 删除共享计划并递增版本号 */
	deletePlan(convId: string): void {
		this.convPlans.delete(convId);
		this.planVersions.set(convId, (this.planVersions.get(convId) ?? 0) + 1);
	}

	clearPlanClearTimer(convId: string): void {
		const timer = this.convPlanClearTimers.get(convId);
		if (timer) {
			clearTimeout(timer);
			this.convPlanClearTimers.delete(convId);
		}
	}

	/**
	 * 计划全部完成后延迟清空看板。
	 * 定时器生命周期归仓库所有，回调通过注入的 `onPlanAutoCleared` 广播，绝不检查某个 session 的 disposed。
	 */
	schedulePlanClear(convId: string, cwd: string | undefined, delayMs = 1500): void {
		this.clearPlanClearTimer(convId);
		const timer = setTimeout(() => {
			this.convPlanClearTimers.delete(convId);
			const cur = this.convPlans.get(convId);
			if (cur && cur.steps.length > 0 && cur.steps.every((s) => s.status === "done")) {
				this.deletePlan(convId);
				this.onPlanAutoCleared?.(convId, cwd);
			}
		}, delayMs);
		timer.unref?.();
		this.convPlanClearTimers.set(convId, timer);
	}

	/** 显式删除会话时清理其全部单源内存态（单个 session.dispose() 不调用） */
	deleteConversation(convId: string): void {
		this.clearPlanClearTimer(convId);
		this.convPlans.delete(convId);
		this.planVersions.delete(convId);
		// 有在途异步标记解析时递增纪元使其放弃写回，并在链结束后自动清理纪元条目避免长跑泄漏
		const inflight = this.markerChains.get(convId);
		if (inflight) {
			const nextEpoch = (this.markerEpochs.get(convId) ?? 0) + 1;
			this.markerEpochs.set(convId, nextEpoch);
			void inflight.finally(() => {
				if (this.markerEpochs.get(convId) === nextEpoch && !this.markerChains.has(convId)) {
					this.markerEpochs.delete(convId);
				}
			});
		} else {
			this.markerEpochs.delete(convId);
		}
		this.markerStates.delete(convId);
		this.markerChains.delete(convId);
	}

	/** 服务销毁时清理全部定时器与内存态 */
	dispose(): void {
		for (const timer of this.convPlanClearTimers.values()) {
			clearTimeout(timer);
		}
		this.convPlanClearTimers.clear();
		this.convPlans.clear();
		this.planVersions.clear();
		this.markerStates.clear();
		this.markerChains.clear();
		this.markerEpochs.clear();
	}
}
