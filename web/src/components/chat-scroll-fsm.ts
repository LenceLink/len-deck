/**
 * 聊天消息列表滚动有限状态机（纯函数，零 DOM / React 依赖）
 *
 * 将原本散落在 use-chat-scroll.ts 中的 stickRef / escapedRef / atReplyStopRef / userPinnedReplyIdRef
 * 四个隐式耦合标志位收拢为单一互斥 3 态 + 显式事件转移表：
 * - "stick-bottom"     : 粘底跟随态（自动追底，遇到未豁免的超长最终回复时切入 pinned-reply-top）
 * - "pinned-reply-top" : 超长最终回复顶部停靠态（仍属跟随链路：若后续出现 toolCall 取消停靠则自动回 stick-bottom；
 *                        用户向下浏览未到底部则交还控制权进入 user-free）
 * - "user-free"        : 用户自由浏览态（主动上滑、选区暂停、跳消息等；绝不自动抢 scrollTop）
 */

export type ChatScrollMode = "stick-bottom" | "pinned-reply-top" | "user-free";

export interface ChatScrollFsmState {
	mode: ChatScrollMode;
	/** 已被用户明确豁免“超长最终回复顶部停靠”的回复 ID */
	exemptReplyId: string | null;
}

export type ChatScrollFsmEvent =
	/** 用户主动向上脱离、选区暂停、快捷键上翻或外部跳消息 */
	| { type: "USER_ESCAPE" }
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
	/** 切换会话：仅非流式历史会话豁免当前旧最终回复；流式进行中保持未豁免以允许超屏停靠 */
	| { type: "CONV_CHANGE"; hasJumpTarget: boolean; finalReplyId: string | null; isStreaming?: boolean }
	/** 视口变高（如移动端软键盘收起/输入框变矮）：显式 no-op，绝不切换模式或触发追底 */
	| { type: "VIEWPORT_GROW" }
	/** 流式刚结束时的尾帧补齐：仅非 user-free 态允许维持跟随 */
	| { type: "STREAM_END_SNAP" };

export function createChatScrollFsmState(
	initialFinalReplyId: string | null = null,
	isStreaming = false,
): ChatScrollFsmState {
	return {
		mode: "stick-bottom",
		// 仅非流式（已结束）会话首次挂载/刷新时默认豁免当前旧最终回复；流式进行中不豁免，确保超屏仍停在回复开头
		exemptReplyId: isStreaming ? null : initialFinalReplyId,
	};
}

/**
 * 纯函数状态转移器：所有模式与豁免 ID 的变更必须经由此函数，禁止在事件回调中零散改写布尔位。
 */
export function reduceChatScrollFsm(state: ChatScrollFsmState, event: ChatScrollFsmEvent): ChatScrollFsmState {
	switch (event.type) {
		case "USER_ESCAPE":
		case "USER_LEAVE_REPLY_STOP": {
			if (state.mode === "user-free") return state;
			return { ...state, mode: "user-free" };
		}

		case "USER_REACH_BOTTOM": {
			const shouldExempt =
				event.explicitDownward &&
				(event.canExempt ?? true) &&
				(state.mode !== "stick-bottom" || Boolean(event.viaPointerScrollbar));
			const nextExempt = shouldExempt ? event.finalReplyId : state.exemptReplyId;
			if (state.mode === "stick-bottom" && nextExempt === state.exemptReplyId) return state;
			return {
				mode: "stick-bottom",
				exemptReplyId: nextExempt,
			};
		}

		case "SCROLL_TO_BOTTOM": {
			// 非用户主动触发的系统滚底（如后台队列入队）不得打断用户自由浏览态
			if (!event.userInitiated && state.mode === "user-free") return state;
			const nextExempt = event.userInitiated && (event.canExempt ?? true) ? event.finalReplyId : state.exemptReplyId;
			if (state.mode === "stick-bottom" && nextExempt === state.exemptReplyId) return state;
			return {
				mode: "stick-bottom",
				exemptReplyId: nextExempt,
			};
		}

		case "PIN_SETTLED": {
			if (state.mode === "user-free") return state;
			const nextMode: ChatScrollMode = event.atReplyStop ? "pinned-reply-top" : "stick-bottom";
			if (state.mode === nextMode) return state;
			return { ...state, mode: nextMode };
		}

		case "CONV_CHANGE": {
			const nextMode: ChatScrollMode = event.hasJumpTarget ? state.mode : "stick-bottom";
			const nextExempt = event.isStreaming ? null : event.finalReplyId;
			if (state.mode === nextMode && state.exemptReplyId === nextExempt) return state;
			return {
				mode: nextMode,
				exemptReplyId: nextExempt,
			};
		}

		case "VIEWPORT_GROW":
		case "STREAM_END_SNAP": {
			return state;
		}
	}
}

/** 投影：是否处于自动跟随链路（stick-bottom 或 pinned-reply-top），兼容外部 stickRef / !escapedRef */
export function isFsmAutoFollowing(state: ChatScrollFsmState): boolean {
	return state.mode !== "user-free";
}

/** 投影：是否已脱离跟随（user-free），兼容外部 escapedRef */
export function isFsmEscaped(state: ChatScrollFsmState): boolean {
	return state.mode === "user-free";
}

/** 投影：是否停靠在超长最终回复顶部 */
export function isFsmAtReplyStop(state: ChatScrollFsmState): boolean {
	return state.mode === "pinned-reply-top";
}

/** 投影：UI 上是否应视为“已贴底”（隐藏“回到底部”悬浮按钮） */
export function isFsmStickBottomUi(state: ChatScrollFsmState): boolean {
	return state.mode === "stick-bottom";
}

/** 判断指定最终回复是否已被用户豁免顶部停靠 */
export function isReplyExemptFromStop(state: ChatScrollFsmState, finalReplyId: string | null): boolean {
	return finalReplyId !== null && state.exemptReplyId === finalReplyId;
}

/** 视口变矮或内容增长时是否允许自动调用 pinToBottom */
export function shouldPinOnLayoutGrowth(state: ChatScrollFsmState): boolean {
	return state.mode !== "user-free";
}
