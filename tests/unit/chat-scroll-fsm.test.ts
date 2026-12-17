import { describe, expect, it } from "vitest";
import {
	canFsmAutoPin,
	canFsmTriggerPreload,
	createChatScrollFsmState,
	isFsmAtReplyStop,
	isFsmAutoFollowing,
	isFsmEscaped,
	isFsmStickBottomUi,
	isReplyExemptFromStop,
	reduceChatScrollFsm,
	shouldPinOnLayoutGrowth,
	shouldPinOnViewportShrink,
} from "../../web/src/components/chat-scroll-fsm";

describe("chat-scroll-fsm — 聊天滚动单一互斥有限状态机", () => {
	it("初始态为 stick-bottom 且豁免初始已有回复；遇到新超长回复切入 pinned-reply-top", () => {
		const s0 = createChatScrollFsmState("a0");
		expect(s0.mode).toBe("stick-bottom");
		expect(isFsmAutoFollowing(s0)).toBe(true);
		expect(isFsmEscaped(s0)).toBe(false);
		expect(isFsmStickBottomUi(s0)).toBe(true);
		expect(isReplyExemptFromStop(s0, "a0")).toBe(true);
		expect(isReplyExemptFromStop(s0, "a1")).toBe(false);

		const s1 = reduceChatScrollFsm(s0, { type: "PIN_SETTLED", atReplyStop: true });
		expect(s1.mode).toBe("pinned-reply-top");
		expect(isFsmAtReplyStop(s1)).toBe(true);
		expect(isFsmAutoFollowing(s1)).toBe(true);
		expect(isFsmEscaped(s1)).toBe(false);
		expect(isFsmStickBottomUi(s1)).toBe(false);

		// 流式后续出现 toolCall 取消停靠 → 自动回 stick-bottom
		const s2 = reduceChatScrollFsm(s1, { type: "PIN_SETTLED", atReplyStop: false });
		expect(s2.mode).toBe("stick-bottom");
		expect(isFsmStickBottomUi(s2)).toBe(true);
	});

	it("pinned-reply-top 或 user-free 下用户主动向下滚到底 → 恢复 stick-bottom 并豁免当前最终回复", () => {
		const pinned = reduceChatScrollFsm(createChatScrollFsmState(null), {
			type: "PIN_SETTLED",
			atReplyStop: true,
		});
		// 停靠态用户向下浏览中间内容 → user-free
		const free = reduceChatScrollFsm(pinned, { type: "USER_LEAVE_REPLY_STOP" });
		expect(free.mode).toBe("user-free");
		expect(shouldPinOnLayoutGrowth(free)).toBe(false);
		expect(isReplyExemptFromStop(free, "a1")).toBe(false);

		// 继续向下惯性滑到底部 → 统一豁免 a1，避免后续布局变化又拉回 a1 顶部
		const back = reduceChatScrollFsm(free, {
			type: "USER_REACH_BOTTOM",
			finalReplyId: "a1",
			explicitDownward: true,
		});
		expect(back.mode).toBe("stick-bottom");
		expect(isReplyExemptFromStop(back, "a1")).toBe(true);
	});

	it("stick-bottom 态下轻微向下滚轮不提前豁免未超屏的当前回复（拖动滚动条除外）", () => {
		const s0 = createChatScrollFsmState(null);
		const s1 = reduceChatScrollFsm(s0, {
			type: "USER_REACH_BOTTOM",
			finalReplyId: "a1",
			explicitDownward: true,
			viaPointerScrollbar: false,
		});
		expect(s1.mode).toBe("stick-bottom");
		expect(isReplyExemptFromStop(s1, "a1")).toBe(false);

		const s2 = reduceChatScrollFsm(s0, {
			type: "USER_REACH_BOTTOM",
			finalReplyId: "a1",
			explicitDownward: true,
			viaPointerScrollbar: true,
		});
		expect(isReplyExemptFromStop(s2, "a1")).toBe(true);
	});

	it("VIEWPORT_GROW（键盘收起/输入框变矮）在任意模式下均为严格 no-op", () => {
		const states = [
			createChatScrollFsmState("a1"),
			reduceChatScrollFsm(createChatScrollFsmState(null), { type: "PIN_SETTLED", atReplyStop: true }),
			reduceChatScrollFsm(createChatScrollFsmState(null), { type: "USER_ESCAPE" }),
		];
		for (const st of states) {
			expect(reduceChatScrollFsm(st, { type: "VIEWPORT_GROW" })).toBe(st);
		}
	});

	it("视口变矮仅吸底态或变化前距底 ≤60px 时才同步贴底", () => {
		const stick = createChatScrollFsmState(null);
		const pinned = reduceChatScrollFsm(createChatScrollFsmState(null), { type: "PIN_SETTLED", atReplyStop: true });
		const free = reduceChatScrollFsm(createChatScrollFsmState(null), { type: "USER_ESCAPE" });
		const switching = createChatScrollFsmState(null, false, "conv:sess:0");

		// 吸底态：无论距底多远都跟随
		expect(shouldPinOnViewportShrink(stick, 0)).toBe(true);
		expect(shouldPinOnViewportShrink(stick, 500)).toBe(true);
		// 停靠态：仅变化前贴近底部（含 60px 边界）才跟随
		expect(shouldPinOnViewportShrink(pinned, 0)).toBe(true);
		expect(shouldPinOnViewportShrink(pinned, 60)).toBe(true);
		expect(shouldPinOnViewportShrink(pinned, 61)).toBe(false);
		expect(shouldPinOnViewportShrink(pinned, 203)).toBe(false);
		// 自由浏览/切会话首帧：绝不跟随
		expect(shouldPinOnViewportShrink(free, 0)).toBe(false);
		expect(shouldPinOnViewportShrink(switching, 0)).toBe(false);
	});

	it("user-free 态下 PIN_SETTLED 不得把状态拉回跟随态", () => {
		const free = reduceChatScrollFsm(createChatScrollFsmState(null), { type: "USER_ESCAPE" });
		expect(reduceChatScrollFsm(free, { type: "PIN_SETTLED", atReplyStop: false })).toBe(free);
		expect(reduceChatScrollFsm(free, { type: "PIN_SETTLED", atReplyStop: true })).toBe(free);
	});

	it("SCROLL_TO_BOTTOM：user-free 态下系统滚底不打断自由浏览；pinned-reply-top 下系统滚底保留原豁免；用户主动滚底恢复并豁免当前回复", () => {
		const free = reduceChatScrollFsm(createChatScrollFsmState("a0"), { type: "USER_ESCAPE" });
		const autoIgnored = reduceChatScrollFsm(free, {
			type: "SCROLL_TO_BOTTOM",
			userInitiated: false,
			finalReplyId: "a1",
		});
		expect(autoIgnored).toBe(free);

		const pinned = reduceChatScrollFsm(createChatScrollFsmState("a0"), {
			type: "PIN_SETTLED",
			atReplyStop: true,
		});
		const autoBack = reduceChatScrollFsm(pinned, {
			type: "SCROLL_TO_BOTTOM",
			userInitiated: false,
			finalReplyId: "a1",
		});
		expect(autoBack.mode).toBe("stick-bottom");
		expect(isReplyExemptFromStop(autoBack, "a1")).toBe(false);
		expect(isReplyExemptFromStop(autoBack, "a0")).toBe(true);

		const userBack = reduceChatScrollFsm(free, {
			type: "SCROLL_TO_BOTTOM",
			userInitiated: true,
			finalReplyId: "a1",
		});
		expect(userBack.mode).toBe("stick-bottom");
		expect(isReplyExemptFromStop(userBack, "a1")).toBe(true);
	});

	it("CONV_CHANGE 无跳转目标时恢复 stick-bottom 并豁免新会话已有末尾回复", () => {
		const free = reduceChatScrollFsm(createChatScrollFsmState("old"), { type: "USER_ESCAPE" });
		const switched = reduceChatScrollFsm(free, {
			type: "CONV_CHANGE",
			hasJumpTarget: false,
			finalReplyId: "new-last",
		});
		expect(switched.mode).toBe("stick-bottom");
		expect(isReplyExemptFromStop(switched, "new-last")).toBe(true);

		const switchedJump = reduceChatScrollFsm(free, {
			type: "CONV_CHANGE",
			hasJumpTarget: true,
			finalReplyId: "jump-last",
		});
		expect(switchedJump.mode).toBe("user-free");
		expect(isReplyExemptFromStop(switchedJump, "jump-last")).toBe(true);

		const streamingInit = createChatScrollFsmState("stream-1", true);
		expect(isReplyExemptFromStop(streamingInit, "stream-1")).toBe(false);

		const switchedStreaming = reduceChatScrollFsm(free, {
			type: "CONV_CHANGE",
			hasJumpTarget: false,
			finalReplyId: "stream-2",
			isStreaming: true,
		});
		expect(switchedStreaming).toMatchObject({ mode: "stick-bottom", exemptReplyId: null });
	});

	it("switching 切会话首帧期冻结自动贴底与预加载，SWITCH_SETTLED 后按是否跳转进入 stick-bottom / user-free", () => {
		let s = createChatScrollFsmState(null, false, "c1:s1");
		expect(s.mode).toBe("switching");
		expect(canFsmAutoPin(s)).toBe(false);
		expect(canFsmTriggerPreload(s)).toBe(false);
		expect(isFsmStickBottomUi(s)).toBe(true);

		// switching 期间忽略 PREPEND_START
		s = reduceChatScrollFsm(s, {
			type: "PREPEND_START",
			anchor: { id: "m1", top: 0, sh: 100, st: 0, msgLen: 10, firstId: "m1" },
		});
		expect(s.mode).toBe("switching");

		// 无跳转 settle → stick-bottom
		s = reduceChatScrollFsm(s, { type: "SWITCH_SETTLED" });
		expect(s.mode).toBe("stick-bottom");
		expect(canFsmAutoPin(s)).toBe(true);
		expect(canFsmTriggerPreload(s)).toBe(false);

		// 带跳转 settle → user-free
		let sJump = createChatScrollFsmState(null, false, "c2:s2");
		sJump = reduceChatScrollFsm(sJump, { type: "SWITCH_SETTLED", jumpToMessage: true });
		expect(sJump.mode).toBe("user-free");
		expect(canFsmAutoPin(sJump)).toBe(false);
		expect(canFsmTriggerPreload(sJump)).toBe(true);
	});

	it("anchored-prepend 锁锚期间屏蔽粘底抢占与预加载重入，PREPEND_SETTLED 后回归 user-free", () => {
		let s = createChatScrollFsmState(null, false, "c1:s1");
		s = reduceChatScrollFsm(s, { type: "SWITCH_SETTLED" });
		s = reduceChatScrollFsm(s, { type: "USER_ESCAPE" });
		expect(s.mode).toBe("user-free");
		expect(canFsmTriggerPreload(s)).toBe(true);

		s = reduceChatScrollFsm(s, {
			type: "PREPEND_START",
			anchor: { id: "m50", top: 12, sh: 2400, st: 120, msgLen: 50, firstId: "m50" },
		});
		expect(s.mode).toBe("anchored-prepend");
		expect(canFsmAutoPin(s)).toBe(false);
		expect(canFsmTriggerPreload(s)).toBe(false);

		// 锁锚期间收到 USER_REACH_BOTTOM / SCROLL_TO_BOTTOM 均不得抢占
		s = reduceChatScrollFsm(s, { type: "USER_REACH_BOTTOM", finalReplyId: "a1", explicitDownward: true });
		expect(s.mode).toBe("anchored-prepend");
		s = reduceChatScrollFsm(s, { type: "SCROLL_TO_BOTTOM", userInitiated: true, finalReplyId: "a1" });
		expect(s.mode).toBe("anchored-prepend");

		s = reduceChatScrollFsm(s, { type: "PREPEND_SETTLED" });
		expect(s.mode).toBe("user-free");
		expect(s.anchor).toBeNull();
		expect(canFsmTriggerPreload(s)).toBe(true);
	});

	it("流式未超屏（canExempt=false）时滑到底/点回底不提前豁免，超屏后（canExempt=true）才允许豁免", () => {
		let s = createChatScrollFsmState(null, true);
		s = reduceChatScrollFsm(s, {
			type: "SCROLL_TO_BOTTOM",
			userInitiated: true,
			finalReplyId: "a2",
			canExempt: false,
		});
		expect(isReplyExemptFromStop(s, "a2")).toBe(false);

		s = reduceChatScrollFsm(s, { type: "USER_ESCAPE" });
		s = reduceChatScrollFsm(s, {
			type: "USER_REACH_BOTTOM",
			finalReplyId: "a2",
			explicitDownward: true,
			canExempt: false,
		});
		expect(s.mode).toBe("stick-bottom");
		expect(isReplyExemptFromStop(s, "a2")).toBe(false);

		s = reduceChatScrollFsm(s, { type: "PIN_SETTLED", atReplyStop: true });
		s = reduceChatScrollFsm(s, {
			type: "USER_REACH_BOTTOM",
			finalReplyId: "a2",
			explicitDownward: true,
			canExempt: true,
		});
		expect(s.mode).toBe("stick-bottom");
		expect(isReplyExemptFromStop(s, "a2")).toBe(true);
	});
});
