import { describe, expect, it } from "vitest";
import {
	canRunAutoBottomFollow,
	canRunFreeScrollAnchor,
	canRunPrependAnchor,
	createChatScrollFsmState,
	getScrollControllerPhase,
	reduceChatScrollFsm,
	type ChatScrollFsmState,
	type ChatScrollMode,
	type ScrollControllerPhase,
} from "../../web/src/components/chat-scroll-fsm";

const ALL_MODES: ChatScrollMode[] = ["switching", "stick-bottom", "pinned-reply-top", "anchored-prepend", "user-free"];

/** 构造指定模式的合法状态（经由真实转移器，避免手搓内部字段） */
function stateWithMode(mode: ChatScrollMode): ChatScrollFsmState {
	switch (mode) {
		case "switching":
			return createChatScrollFsmState(null, false, "conv:sess");
		case "stick-bottom":
			return createChatScrollFsmState(null);
		case "pinned-reply-top":
			return reduceChatScrollFsm(createChatScrollFsmState(null), { type: "PIN_SETTLED", atReplyStop: true });
		case "user-free":
			return reduceChatScrollFsm(createChatScrollFsmState(null), { type: "USER_ESCAPE" });
		case "anchored-prepend":
			return reduceChatScrollFsm(stateWithMode("user-free"), {
				type: "PREPEND_START",
				anchor: { id: "m1", top: 0, sh: 200, st: 10, msgLen: 3, firstId: "m1" },
			});
	}
}

describe("DF-10 路 B：统一聊天滚动状态机与视口控制器", () => {
	it("模式 → 互斥阶段映射与三个判定函数单源一致", () => {
		const expected: Record<ChatScrollMode, ScrollControllerPhase> = {
			switching: "switching",
			"stick-bottom": "pinned-bottom",
			"pinned-reply-top": "pinned-bottom",
			"anchored-prepend": "prepend-anchoring",
			"user-free": "free-scroll",
		};
		for (const mode of ALL_MODES) {
			expect(getScrollControllerPhase(mode)).toBe(expected[mode]);
			expect(canRunAutoBottomFollow(mode)).toBe(expected[mode] === "pinned-bottom");
			expect(canRunPrependAnchor(mode)).toBe(expected[mode] === "prepend-anchoring");
			expect(canRunFreeScrollAnchor(mode)).toBe(expected[mode] === "free-scroll");
		}
	});

	it("三态互斥不变量：任意模式下三个判定最多一个为 true，switching 下全为 false", () => {
		for (const mode of ALL_MODES) {
			const flags = [canRunAutoBottomFollow(mode), canRunPrependAnchor(mode), canRunFreeScrollAnchor(mode)];
			const trueCount = flags.filter(Boolean).length;
			expect(trueCount).toBeLessThanOrEqual(1);
			if (mode === "switching") {
				expect(flags).toEqual([false, false, false]);
			} else {
				// 非 switching 模式必须恰有一个控制能力激活，保证三态覆盖完整且互斥
				expect(trueCount).toBe(1);
			}
		}
	});

	it("pinned-bottom -> USER_ESCAPE -> free-scroll -> PREPEND_START -> prepend-anchoring -> PREPEND_SETTLED -> free-scroll -> USER_REACH_BOTTOM -> pinned-bottom 全链路", () => {
		let s = createChatScrollFsmState("a0");
		expect(getScrollControllerPhase(s.mode)).toBe("pinned-bottom");
		expect(canRunAutoBottomFollow(s.mode)).toBe(true);
		expect(canRunPrependAnchor(s.mode)).toBe(false);
		expect(canRunFreeScrollAnchor(s.mode)).toBe(false);

		s = reduceChatScrollFsm(s, { type: "USER_ESCAPE" });
		expect(getScrollControllerPhase(s.mode)).toBe("free-scroll");
		expect(canRunAutoBottomFollow(s.mode)).toBe(false);
		expect(canRunPrependAnchor(s.mode)).toBe(false);
		expect(canRunFreeScrollAnchor(s.mode)).toBe(true);

		s = reduceChatScrollFsm(s, {
			type: "PREPEND_START",
			anchor: { id: "m50", top: 12, sh: 2400, st: 120, msgLen: 50, firstId: "m50" },
		});
		expect(getScrollControllerPhase(s.mode)).toBe("prepend-anchoring");
		expect(canRunAutoBottomFollow(s.mode)).toBe(false);
		expect(canRunPrependAnchor(s.mode)).toBe(true);
		expect(canRunFreeScrollAnchor(s.mode)).toBe(false);

		s = reduceChatScrollFsm(s, { type: "PREPEND_SETTLED" });
		expect(getScrollControllerPhase(s.mode)).toBe("free-scroll");
		expect(s.anchor).toBeNull();
		expect(canRunAutoBottomFollow(s.mode)).toBe(false);
		expect(canRunPrependAnchor(s.mode)).toBe(false);
		expect(canRunFreeScrollAnchor(s.mode)).toBe(true);

		s = reduceChatScrollFsm(s, {
			type: "USER_REACH_BOTTOM",
			finalReplyId: "a1",
			explicitDownward: true,
		});
		expect(getScrollControllerPhase(s.mode)).toBe("pinned-bottom");
		expect(canRunAutoBottomFollow(s.mode)).toBe(true);
		expect(canRunPrependAnchor(s.mode)).toBe(false);
		expect(canRunFreeScrollAnchor(s.mode)).toBe(false);
	});

	it("VIEWPORT_GROW 在所有模式下均为严格 no-op（状态引用不变）", () => {
		for (const mode of ALL_MODES) {
			const before = stateWithMode(mode);
			const after = reduceChatScrollFsm(before, { type: "VIEWPORT_GROW" });
			expect(after).toBe(before);
			expect(after.mode).toBe(mode);
		}
	});
});
