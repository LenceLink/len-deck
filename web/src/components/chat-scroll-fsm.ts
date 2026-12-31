/**
 * 聊天消息列表统一滚动有限状态机（纯函数，零 DOM / React 依赖）
 *
 * 将原本分属两处的状态机（use-chat-scroll 的 3 态 FSM + scroll-viewport-controller 的 4 态视口状态机）
 * 合一为单一互斥 5 态 + 显式事件转移表：
 * - "switching"        : 切会话首帧期，静默冻结自动贴底与上拉预加载，防止切换抖动与首帧跳顶
 * - "stick-bottom"     : 粘底跟随态（自动追底，遇到未豁免的超长最终回复时切入 pinned-reply-top）
 * - "pinned-reply-top" : 超长最终回复顶部停靠态（仍属跟随链路：若后续出现 toolCall 取消停靠则自动回 stick-bottom；
 *                        用户向下浏览未到底部则交还控制权进入 user-free）
 * - "anchored-prepend" : 上拉加载更早消息锁锚态，屏蔽粘底抢占与预加载重入，settle 后回 user-free
 * - "user-free"        : 用户自由浏览态（主动上滑、选区暂停、跳消息等；绝不自动抢 scrollTop，允许触顶预加载）
 */

import type { PrependAnchorSnapshot } from "./scroll-viewport-controller";

/** 布局变化时视为“仍在底部”的最大距底距离（px）：输入区增高补偿与键盘弹起贴底共用 */
export const NEAR_BOTTOM_SYNC_PX = 60;

export type ChatScrollMode = "switching" | "stick-bottom" | "pinned-reply-top" | "anchored-prepend" | "user-free";

/**
 * 视口控制器互斥阶段（OPT-B3 单源）：
 * 将 5 态折叠为 4 个互斥控制阶段，`pinned-bottom` / `free-scroll` / `prepend-anchoring` 三态
 * 在任意时刻严格互斥，`switching` 为首帧冻结期（三态能力全部关闭）。
 */
export type ScrollControllerPhase = "switching" | "pinned-bottom" | "free-scroll" | "prepend-anchoring";

/** 模式 → 控制器互斥阶段唯一映射（纯函数，零 DOM / React 依赖） */
export function getScrollControllerPhase(mode: ChatScrollMode): ScrollControllerPhase {
	switch (mode) {
		case "stick-bottom":
		case "pinned-reply-top":
			return "pinned-bottom";
		case "user-free":
			return "free-scroll";
		case "anchored-prepend":
			return "prepend-anchoring";
		case "switching":
			return "switching";
	}
}

/** 互斥判定单源：是否允许自动贴底（含超长回复顶部停靠），仅 pinned-bottom 阶段 */
export function canRunAutoBottomFollow(mode: ChatScrollMode): boolean {
	return getScrollControllerPhase(mode) === "pinned-bottom";
}

/** 互斥判定单源：是否允许上拉前插锁锚，仅 prepend-anchoring 阶段 */
export function canRunPrependAnchor(mode: ChatScrollMode): boolean {
	return getScrollControllerPhase(mode) === "prepend-anchoring";
}

/** 互斥判定单源：是否允许自由浏览阅读锚点补偿，仅 free-scroll 阶段（switching / 锁锚 / 跟随一律 false） */
export function canRunFreeScrollAnchor(mode: ChatScrollMode): boolean {
	return getScrollControllerPhase(mode) === "free-scroll";
}

export interface ChatScrollFsmState {
	mode: ChatScrollMode;
	/** 当前会话/预览重置键（用于识别切会话） */
	convKey: string;
	/** 已被用户明确豁免“超长最终回复顶部停靠”的回复 ID */
	exemptReplyId: string | null;
	/** 仅在 anchored-prepend 态持有的前插锚点快照 */
	anchor: PrependAnchorSnapshot | null;
}

export type ChatScrollFsmEvent =
	/** 切换会话：空会话等待异步首屏时进入 switching 保护态；已有消息或带跳转时直接落定 */
	| {
			type: "CONV_CHANGE";
			convKey?: string;
			awaitingInitialMessages?: boolean;
			hasJumpTarget: boolean;
			finalReplyId: string | null;
			isStreaming?: boolean;
	  }
	/** 切会话首帧稳定，退出 switching 进入 stick-bottom 或 user-free（带跳转目标） */
	| { type: "SWITCH_SETTLED"; jumpToMessage?: boolean }
	/** 上拉加载更早历史开始，进入 anchored-prepend 锁锚态 */
	| { type: "PREPEND_START"; anchor: PrependAnchorSnapshot }
	/** 上拉加载补偿完成，释放锁锚态回到 user-free */
	| { type: "PREPEND_SETTLED" }
	/** 用户主动向上脱离、选区暂停或快捷键上翻 */
	| { type: "USER_ESCAPE" }
	/** 外部跳转到指定历史消息 */
	| { type: "JUMP_TO_MESSAGE" }
	/** 停靠在超长回复开头时，用户向下滚动/滑动但尚未到底部：交还控制权避免被拉回开头 */
	| { type: "USER_LEAVE_REPLY_STOP" }
	/**
	 * 用户滚动/滑动到达底部附近（滚轮、触摸拖动、触摸惯性、拖动滚动条、侧轨滚轮统一入口）：
	 * 当 explicitDownward 为真且允许豁免（流式态仅在已超屏时允许），且此前不在 stick-bottom（或来自滚动条拖动）时，自动豁免当前最终回复。
	 */
	| {
			type: "USER_REACH_BOTTOM";
			finalReplyId: string | null;
			explicitDownward: boolean;
			viaPointerScrollbar?: boolean;
			canExempt?: boolean;
	  }
	/** 主动点击回底按钮或系统自动触发滚底 */
	| {
			type: "SCROLL_TO_BOTTOM";
			userInitiated: boolean;
			finalReplyId: string | null;
			canExempt?: boolean;
	  }
	/** pinToBottom 写完 scrollTop 后回报本次是否落在超长回复顶部停靠点 */
	| { type: "PIN_SETTLED"; atReplyStop: boolean }
	/** 视口变高（如移动端软键盘收起/输入框变矮）：显式 no-op，绝不切换模式或触发追底 */
	| { type: "VIEWPORT_GROW" }
	/** 流式刚结束时的尾帧补齐：仅非 user-free 态允许维持跟随 */
	| { type: "STREAM_END_SNAP" };

export function createChatScrollFsmState(
	initialFinalReplyId: string | null = null,
	isStreaming = false,
	convKey = "",
): ChatScrollFsmState {
	return {
		mode: convKey ? "switching" : "stick-bottom",
		convKey,
		// 仅非流式（已结束）会话首次挂载/刷新时默认豁免当前旧最终回复；流式进行中不豁免，确保超屏仍停在回复开头
		exemptReplyId: isStreaming ? null : initialFinalReplyId,
		anchor: null,
	};
}

/**
 * 纯函数状态转移器：所有模式、锚点与豁免 ID 的变更必须经由此函数，禁止在事件回调中零散改写布尔位。
 */
export function reduceChatScrollFsm(state: ChatScrollFsmState, event: ChatScrollFsmEvent): ChatScrollFsmState {
	switch (event.type) {
		case "CONV_CHANGE": {
			const nextExempt = event.isStreaming ? null : event.finalReplyId;
			const nextConvKey = event.convKey !== undefined ? event.convKey : state.convKey;
			// 切到空会话（等待异步历史首屏）时进入 switching 保护态，冻结预加载且不闪烁回底浮标；
			// 已有消息或带跳转目标时直接落定 stick-bottom / user-free，避免首帧被 switching 挡住。
			const nextMode: ChatScrollMode = event.hasJumpTarget
				? "user-free"
				: event.convKey !== undefined && event.awaitingInitialMessages
					? "switching"
					: "stick-bottom";
			if (
				state.mode === nextMode &&
				state.convKey === nextConvKey &&
				state.exemptReplyId === nextExempt &&
				state.anchor === null
			) {
				return state;
			}
			return {
				mode: nextMode,
				convKey: nextConvKey,
				exemptReplyId: nextExempt,
				anchor: null,
			};
		}

		case "SWITCH_SETTLED": {
			if (state.mode !== "switching") return state;
			return {
				...state,
				mode: event.jumpToMessage ? "user-free" : "stick-bottom",
				anchor: null,
			};
		}

		case "PREPEND_START": {
			if (state.mode === "switching") return state;
			return {
				...state,
				mode: "anchored-prepend",
				anchor: event.anchor,
			};
		}

		case "PREPEND_SETTLED": {
			if (state.mode !== "anchored-prepend") return state;
			return {
				...state,
				mode: "user-free",
				anchor: null,
			};
		}

		case "USER_ESCAPE":
		case "USER_LEAVE_REPLY_STOP":
		case "JUMP_TO_MESSAGE": {
			if (state.mode === "anchored-prepend" || state.mode === "user-free") return state;
			return { ...state, mode: "user-free", anchor: null };
		}

		case "USER_REACH_BOTTOM": {
			if (state.mode === "anchored-prepend" || state.mode === "switching") return state;
			const shouldExempt =
				event.explicitDownward &&
				(event.canExempt ?? true) &&
				(state.mode !== "stick-bottom" || Boolean(event.viaPointerScrollbar));
			const nextExempt = shouldExempt ? event.finalReplyId : state.exemptReplyId;
			if (state.mode === "stick-bottom" && nextExempt === state.exemptReplyId) return state;
			return {
				...state,
				mode: "stick-bottom",
				exemptReplyId: nextExempt,
				anchor: null,
			};
		}

		case "SCROLL_TO_BOTTOM": {
			if (state.mode === "anchored-prepend") return state;
			// 非用户主动触发的系统滚底（如后台队列入队）不得打断用户自由浏览态或切会话首帧期
			if (!event.userInitiated && (state.mode === "user-free" || state.mode === "switching")) return state;
			const nextExempt = event.userInitiated && (event.canExempt ?? true) ? event.finalReplyId : state.exemptReplyId;
			if (state.mode === "stick-bottom" && nextExempt === state.exemptReplyId) return state;
			return {
				...state,
				mode: "stick-bottom",
				exemptReplyId: nextExempt,
				anchor: null,
			};
		}

		case "PIN_SETTLED": {
			if (state.mode !== "stick-bottom" && state.mode !== "pinned-reply-top") return state;
			const nextMode: ChatScrollMode = event.atReplyStop ? "pinned-reply-top" : "stick-bottom";
			if (state.mode === nextMode) return state;
			return { ...state, mode: nextMode };
		}

		case "VIEWPORT_GROW":
		case "STREAM_END_SNAP": {
			return state;
		}
	}
}

/** 投影：是否处于自动跟随链路（stick-bottom 或 pinned-reply-top），兼容外部 stickRef */
export function isFsmAutoFollowing(state: ChatScrollFsmState): boolean {
	return canRunAutoBottomFollow(state.mode);
}

/** 投影：是否已脱离跟随（user-free 或 anchored-prepend），兼容外部 escapedRef */
export function isFsmEscaped(state: ChatScrollFsmState): boolean {
	return canRunFreeScrollAnchor(state.mode) || canRunPrependAnchor(state.mode);
}

/** 投影：是否停靠在超长最终回复顶部 */
export function isFsmAtReplyStop(state: ChatScrollFsmState): boolean {
	return state.mode === "pinned-reply-top";
}

/** 投影：UI 上是否应视为“已贴底”（隐藏“回到底部”悬浮按钮；switching 首帧期不闪烁浮标） */
export function isFsmStickBottomUi(state: ChatScrollFsmState): boolean {
	return state.mode === "stick-bottom" || state.mode === "switching";
}

/** 仅 stick-bottom / pinned-reply-top 允许自动贴底（user-free / switching / anchored-prepend 绝不抢 scrollTop） */
export function canFsmAutoPin(state: ChatScrollFsmState): boolean {
	return canRunAutoBottomFollow(state.mode);
}

/** 仅 user-free 允许触发上拉预加载，防止切会话首帧或锁锚恢复期间重入 */
export function canFsmTriggerPreload(state: ChatScrollFsmState): boolean {
	return canRunFreeScrollAnchor(state.mode);
}

/** 判断指定最终回复是否已被用户豁免顶部停靠 */
export function isReplyExemptFromStop(state: ChatScrollFsmState, finalReplyId: string | null): boolean {
	return finalReplyId !== null && state.exemptReplyId === finalReplyId;
}

/** 视口变矮或内容增长时是否允许自动调用 pinToBottom */
export function shouldPinOnLayoutGrowth(state: ChatScrollFsmState): boolean {
	return canFsmAutoPin(state);
}

/**
 * 视口变矮（如移动端软键盘弹起）时是否同步贴底：
 * 仅在吸底 UI 态，或变化前距底 ≤ NEAR_BOTTOM_SYNC_PX 时才跟随；
 * 非底部阅读（如 pinned-reply-top 停在长回复顶部）保持 scrollTop 不动，避免消息区被顶走。
 */
export function shouldPinOnViewportShrink(state: ChatScrollFsmState, distanceBefore: number): boolean {
	if (!shouldPinOnLayoutGrowth(state)) return false;
	return isFsmStickBottomUi(state) || distanceBefore <= NEAR_BOTTOM_SYNC_PX;
}
