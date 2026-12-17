import { describe, expect, it } from "vitest";
import {
	classifyQuestionAddedScroll,
	classifyScroll,
	classifyTouchStep,
	classifyTouchStepAxis,
	shouldEscapeOnScroll,
	shouldPinOnDomMutation,
	shouldPreloadEarlier,
	shouldRenewTouchUpwardIntent,
	shouldScrollToBottomOnStreamChange,
	shouldTouchRepin,
} from "../../web/src/components/scroll-classify.js";

const base = {
	escaped: false,
	graceActive: false,
	stuck: true,
};

function run(over: Partial<Parameters<typeof classifyScroll>[0]>) {
	return classifyScroll({ ...base, ...over } as Parameters<typeof classifyScroll>[0]);
}

describe("classifyScroll — layout-shift discriminator decision table", () => {
	it("[MUTATION-KILL] dSt in (-500,-4), dSh < 0, escaped=false, stuck → NO flipEscape, reassert=true (layout collapse while stuck: follow the bottom)", () => {
		const d = run({ dSt: -120, dSh: -300 });
		expect(d.flipEscape).toBe(false);
		expect(d.reassert).toBe(true);
	});

	it("[MUTATION-KILL] dSt in (-500,-4), dSh < 0, escaped=true → stays escaped (collapsed while reading: no drag, no reassert)", () => {
		const d = run({ dSt: -120, dSh: -300, escaped: true });
		expect(d.flipEscape).toBe(false);
		expect(d.reassert).toBe(false);
	});

	it("[MUTATION-KILL] dSt in (-500,-4), dSh >= 0 (true user wheel-up) → flipEscape=true", () => {
		const d = run({ dSt: -120, dSh: 0 });
		expect(d.flipEscape).toBe(true);
		expect(d.reassert).toBe(false);

		const growing = run({ dSt: -120, dSh: 50 });
		expect(growing.flipEscape).toBe(true);
	});

	it("dSt <= -500 且 dSh < 0（布局塌陷导致浏览器原生钳位）→ 忽略；dSh >= 0（如点击滚动条轨道大跳）→ flipEscape=true", () => {
		const collapse = run({ dSt: -800, dSh: -600 });
		expect(collapse.flipEscape).toBe(false);
		expect(collapse.reassert).toBe(false);

		const largeUser = run({ dSt: -800, dSh: 0 });
		expect(largeUser.flipEscape).toBe(true);
		expect(largeUser.reassert).toBe(false);
	});

	it("dSt >= -4 无向上意图时为 no-op；存在明确向上意图且 -4 <= dSt < 0、dSh >= 0 时允许脱离", () => {
		for (const dSt of [0, 5, -4]) {
			const d = run({ dSt, dSh: 0 });
			expect(d.flipEscape).toBe(false);
			expect(d.reassert).toBe(false);
		}
		const slowDrag = run({ dSt: -2, dSh: 0, hasUserUpwardIntent: true });
		expect(slowDrag.flipEscape).toBe(true);
		expect(slowDrag.reassert).toBe(false);
	});

	it("graceActive=true + negative dSt → no flip, no reassert (programmatic jumps are never user intent)", () => {
		const d = run({ dSt: -120, dSh: -300, graceActive: true });
		expect(d.flipEscape).toBe(false);
		expect(d.reassert).toBe(false);
	});

	it("not stuck → no reassert even on layout collapse", () => {
		const d = run({ dSt: -120, dSh: -300, stuck: false });
		expect(d.reassert).toBe(false);
		expect(d.flipEscape).toBe(false);
	});
});

describe("shouldEscapeOnScroll — 用户物理手势门禁与布局突变重吸底", () => {
	it("用户真实向上滚轮/手势（hasUserUpwardIntent=true）且 flipEscape=true → 准许逃逸，不吸底", () => {
		const res = shouldEscapeOnScroll({
			decisionFlipEscape: true,
			hasUserUpwardIntent: true,
			stuck: true,
			escaped: false,
		});
		expect(res.shouldEscape).toBe(true);
		expect(res.shouldReassert).toBe(false);
	});

	it("长输出工具/正文流式排版导致负向抖动但无用户手势（hasUserUpwardIntent=false）且处于吸底态 → 拒绝逃逸，强制重新吸底", () => {
		const res = shouldEscapeOnScroll({
			decisionFlipEscape: true,
			hasUserUpwardIntent: false,
			stuck: true,
			escaped: false,
		});
		expect(res.shouldEscape).toBe(false);
		expect(res.shouldReassert).toBe(true);
	});

	it("用户已处于逃逸状态（escaped=true）时发生布局突变 → 不逃逸，也不强行拉回底部（不打扰用户看历史）", () => {
		const res = shouldEscapeOnScroll({
			decisionFlipEscape: true,
			hasUserUpwardIntent: false,
			stuck: false,
			escaped: true,
		});
		expect(res.shouldEscape).toBe(false);
		expect(res.shouldReassert).toBe(false);
	});

	it("decisionFlipEscape=false → 既不逃逸也不再吸底", () => {
		const res = shouldEscapeOnScroll({
			decisionFlipEscape: false,
			hasUserUpwardIntent: false,
			stuck: true,
			escaped: false,
		});
		expect(res.shouldEscape).toBe(false);
		expect(res.shouldReassert).toBe(false);
	});
});

describe("shouldScrollToBottomOnStreamChange — 流式启闭对吸底与逃逸保护的决策", () => {
	it("流式从未启动到启动（wasStreaming=false, isStreaming=true），用户未逃逸 → 允许吸底跟随", () => {
		expect(
			shouldScrollToBottomOnStreamChange({
				wasStreaming: false,
				isStreaming: true,
				escaped: false,
				hasJumpTarget: false,
			}),
		).toBe(true);
	});

	it("[核心防护] 流式从停止到启动（例如工具调用完毕下一轮，或刷新后流式连接），用户已逃逸向上翻阅 → 坚决拒绝吸底，保护阅读视口", () => {
		expect(
			shouldScrollToBottomOnStreamChange({
				wasStreaming: false,
				isStreaming: true,
				escaped: true,
				hasJumpTarget: false,
			}),
		).toBe(false);
	});

	it("流式持续中（wasStreaming=true, isStreaming=true） → 不触发额外的 scrollToBottom", () => {
		expect(
			shouldScrollToBottomOnStreamChange({
				wasStreaming: true,
				isStreaming: true,
				escaped: false,
				hasJumpTarget: false,
			}),
		).toBe(false);
	});

	it("存在跳转目标（hasJumpTarget=true） → 任何情况下都不因流式启闭强行吸底", () => {
		expect(
			shouldScrollToBottomOnStreamChange({
				wasStreaming: false,
				isStreaming: true,
				escaped: false,
				hasJumpTarget: true,
			}),
		).toBe(false);
	});
});

describe("classifyQuestionAddedScroll — 提问到达与首次载入吸底决策", () => {
	it("切换会话（convChanged=true） → 无条件吸底对齐", () => {
		const res = classifyQuestionAddedScroll({
			convChanged: true,
			lastQuestionId: "q-1",
			prevLastQuestionId: "q-0",
			escaped: true,
			hasJumpTarget: false,
		});
		expect(res.shouldScroll).toBe(true);
		expect(res.reason).toBe("conv_changed");
	});

	it("用户在当前会话发送新提问且视口未逃逸 → 恢复吸底跟随", () => {
		const res = classifyQuestionAddedScroll({
			convChanged: false,
			lastQuestionId: "q-2",
			prevLastQuestionId: "q-1",
			escaped: false,
			nearBottom: true,
			hasJumpTarget: false,
		});
		expect(res.shouldScroll).toBe(true);
		expect(res.reason).toBe("question_added");
	});

	it("[修复] 用户发出的新消息较长导致 DOM 渲染后视口暂未在底部（nearBottom=false），只要未逃逸就必须吸底跟随", () => {
		const res = classifyQuestionAddedScroll({
			convChanged: false,
			lastQuestionId: "q-2",
			prevLastQuestionId: "q-1",
			escaped: false,
			nearBottom: false,
			hasJumpTarget: false,
		});
		expect(res.shouldScroll).toBe(true);
		expect(res.reason).toBe("question_added");
	});

	it("[核心防护] 会话完整数据后置加载到位导致提问ID变更，用户已在部分消息阶段向上滚动逃逸 → 坚决不拉回底部", () => {
		const res = classifyQuestionAddedScroll({
			convChanged: false,
			lastQuestionId: "q-2",
			prevLastQuestionId: "q-1",
			escaped: true,
			nearBottom: false,
			hasJumpTarget: false,
		});
		expect(res.shouldScroll).toBe(false);
		expect(res.reason).toBe("question_added");
	});

	it("[核心防护] 页面刷新后首批提问后置到达（prevLastQuestionId === null），用户已向上逃逸 → 坚决不拉回底部", () => {
		const res = classifyQuestionAddedScroll({
			convChanged: false,
			lastQuestionId: "q-1",
			prevLastQuestionId: null,
			escaped: true,
			hasJumpTarget: false,
		});
		expect(res.shouldScroll).toBe(false);
		expect(res.reason).toBe("initial_load");
	});

	it("页面刷新后首批提问后置到达（prevLastQuestionId === null），用户未逃逸 → 正常对齐底部", () => {
		const res = classifyQuestionAddedScroll({
			convChanged: false,
			lastQuestionId: "q-1",
			prevLastQuestionId: null,
			escaped: false,
			hasJumpTarget: false,
		});
		expect(res.shouldScroll).toBe(true);
		expect(res.reason).toBe("initial_load");
	});

	it("[修复] 首次载入或刷新时首批提问内容较多超过首屏高度（nearBottom=false），只要未逃逸就正常吸底", () => {
		const res = classifyQuestionAddedScroll({
			convChanged: false,
			lastQuestionId: "q-1",
			prevLastQuestionId: null,
			escaped: false,
			nearBottom: false,
			hasJumpTarget: false,
		});
		expect(res.shouldScroll).toBe(true);
		expect(res.reason).toBe("initial_load");
	});

	it("提问未变动（lastQuestionId === prevLastQuestionId） → 不触发吸底", () => {
		const res = classifyQuestionAddedScroll({
			convChanged: false,
			lastQuestionId: "q-1",
			prevLastQuestionId: "q-1",
			escaped: false,
			hasJumpTarget: false,
		});
		expect(res.shouldScroll).toBe(false);
		expect(res.reason).toBe("none");
	});
});

describe("shouldPreloadEarlier — 动态水位线预加载决策", () => {
	const defaultParams = {
		scrollTop: 1000,
		scrollHeight: 4000,
		clientHeight: 800,
		hasEarlier: true,
		isMovingUp: true,
	};

	it("用户向上滚动，视口离开底部进入倒数第二页（scrollTop <= 2屏/50%水位线）且有更早历史 → 提前触发后台拉取", () => {
		expect(shouldPreloadEarlier(defaultParams)).toBe(true);
	});

	it("用户仍在底部第一页区域（scrollTop 远大于预警水位线） → 不提前触发翻页", () => {
		expect(shouldPreloadEarlier({ ...defaultParams, scrollTop: 3000 })).toBe(false);
	});

	it("已经没有更早历史（hasEarlier=false） → 绝不触发翻页", () => {
		expect(shouldPreloadEarlier({ ...defaultParams, hasEarlier: false })).toBe(false);
	});

	it("用户静止不动未向上操作（isMovingUp=false） → 不无端触发翻页（避免停驻阅读时过度请求）", () => {
		expect(shouldPreloadEarlier({ ...defaultParams, isMovingUp: false })).toBe(false);
	});
});

describe("shouldPinOnDomMutation — user-opened disclosures must not yank the viewport", () => {
	const base = { now: 10_000, holdUntil: 9_000, stuck: true, escaped: false };

	it("[MUTATION-KILL] disclosure hold active → no pin, even while stuck", () => {
		expect(shouldPinOnDomMutation({ ...base, holdUntil: 10_500 })).toBe(false);
	});

	it("hold expired, stuck, not escaped → pin (streaming content keeps following)", () => {
		expect(shouldPinOnDomMutation(base)).toBe(true);
	});

	it("hold expires exactly at holdUntil → pin resumes", () => {
		expect(shouldPinOnDomMutation({ ...base, holdUntil: 10_000 })).toBe(true);
	});

	it("escaped user and detached viewport never pin, hold or not", () => {
		expect(shouldPinOnDomMutation({ ...base, escaped: true })).toBe(false);
		expect(shouldPinOnDomMutation({ ...base, stuck: false })).toBe(false);
	});
});

describe("classifyTouchStep — 触摸步进增量方向判定", () => {
	it("stepY >= 4（手指下滑 → 视口向上看历史）返回 up；stepY <= -4（手指上滑 → 看底部）返回 down", () => {
		expect(classifyTouchStep(4)).toBe("up");
		expect(classifyTouchStep(60)).toBe("up");
		expect(classifyTouchStep(-4)).toBe("down");
		expect(classifyTouchStep(-60)).toBe("down");
	});

	it("[修复] |stepY| < 4 视为微颤返回 none，不切换方向（防往返抖动横跳）", () => {
		for (const stepY of [0, 3, -3, 0.5, -0.5]) {
			expect(classifyTouchStep(stepY)).toBe("none");
		}
	});
});

describe("classifyTouchStepAxis — 横向手势豁免纵向判向", () => {
	it("纯纵向滑动保持原 classifyTouchStep 行为：>=4px 判 up/down，<4px 为 none", () => {
		expect(classifyTouchStepAxis({ stepX: 0, stepY: 5, totalDx: 0, totalDy: 5, horizontalLocked: false })).toEqual({
			horizontalLocked: false,
			suppressed: false,
			direction: "up",
		});
		expect(classifyTouchStepAxis({ stepX: 0, stepY: -5, totalDx: 0, totalDy: -5, horizontalLocked: false })).toEqual({
			horizontalLocked: false,
			suppressed: false,
			direction: "down",
		});
		expect(classifyTouchStepAxis({ stepX: 0, stepY: 3, totalDx: 0, totalDy: 3, horizontalLocked: false })).toEqual({
			horizontalLocked: false,
			suppressed: false,
			direction: "none",
		});
	});

	it("横向累计位移 >= 12px 且 > 纵向 2 倍 → 锁定横向，锁定后纵向位移也忽略", () => {
		const locked = classifyTouchStepAxis({
			stepX: 10,
			stepY: 3,
			totalDx: 20,
			totalDy: 4,
			horizontalLocked: false,
		});
		expect(locked.horizontalLocked).toBe(true);
		expect(locked.direction).toBe("none");

		const after = classifyTouchStepAxis({
			stepX: 0,
			stepY: 30,
			totalDx: 30,
			totalDy: 10,
			horizontalLocked: true,
		});
		expect(after.horizontalLocked).toBe(true);
		expect(after.direction).toBe("none");
	});

	it("横向占优（累计横向 >= 4 且不小于纵向，或单步横向占优）→ 抑制纵向判向", () => {
		const total = classifyTouchStepAxis({
			stepX: 5,
			stepY: 4,
			totalDx: 6,
			totalDy: 4,
			horizontalLocked: false,
		});
		expect(total.suppressed).toBe(true);
		expect(total.direction).toBe("none");

		const singleStep = classifyTouchStepAxis({
			stepX: 6,
			stepY: 5,
			totalDx: 2,
			totalDy: 1,
			horizontalLocked: false,
		});
		expect(singleStep.suppressed).toBe(true);
		expect(singleStep.direction).toBe("none");
	});

	it("纵向明显占优的斜向滑动仍正常判向", () => {
		const res = classifyTouchStepAxis({
			stepX: 1,
			stepY: 6,
			totalDx: 1,
			totalDy: 6,
			horizontalLocked: false,
		});
		expect(res.suppressed).toBe(false);
		expect(res.direction).toBe("up");
	});
});

describe("shouldTouchRepin — 触摸向下看底部时重新吸底距离", () => {
	it("[修复] 距底 60px（原阈值 96 内会提前吸底）→ 不吸底", () => {
		expect(shouldTouchRepin(60)).toBe(false);
		expect(shouldTouchRepin(80)).toBe(false);
	});

	it("距底 < 36px（与 onScroll nearBottom 一致）→ 允许吸底；恰好 36 不吸", () => {
		expect(shouldTouchRepin(0)).toBe(true);
		expect(shouldTouchRepin(35)).toBe(true);
		expect(shouldTouchRepin(36)).toBe(false);
	});
});

describe("shouldRenewTouchUpwardIntent — 长惯性滚动向上意图续期", () => {
	const base = {
		dSt: -30,
		programmatic: false,
		now: 10_000,
		touchEndUpwardAt: 9_000,
		isTouching: false,
		touchMovedUpward: false,
	};

	it("保护窗内（<1800ms）且仍在向上滚 → 续期", () => {
		expect(shouldRenewTouchUpwardIntent(base)).toBe(true);
		expect(shouldRenewTouchUpwardIntent({ ...base, touchEndUpwardAt: 10_000 - 1799 })).toBe(true);
	});

	it("[修复] 保护窗已过（>=1800ms）或无触摸记录 → 不续期，保护窗自然失效", () => {
		expect(shouldRenewTouchUpwardIntent({ ...base, touchEndUpwardAt: 10_000 - 1800 })).toBe(false);
		expect(shouldRenewTouchUpwardIntent({ ...base, touchEndUpwardAt: 0 })).toBe(false);
	});

	it("手指仍按住且已向上滑时，即便 touchend 时间为 0 也续期（拖动中持续保护）", () => {
		expect(
			shouldRenewTouchUpwardIntent({ ...base, touchEndUpwardAt: 0, isTouching: true, touchMovedUpward: true }),
		).toBe(true);
	});

	it("程序化滚动或非向上滚动（dSt >= 0）→ 不续期", () => {
		expect(shouldRenewTouchUpwardIntent({ ...base, programmatic: true })).toBe(false);
		expect(shouldRenewTouchUpwardIntent({ ...base, dSt: 0 })).toBe(false);
		expect(shouldRenewTouchUpwardIntent({ ...base, dSt: 50 })).toBe(false);
	});
});
