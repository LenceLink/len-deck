import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readWebCss } from "../helpers/read-web-css.js";
import { describe, expect, it } from "vitest";
import { blankNonCode } from "../helpers/code-scan.js";

/**
 * 守卫：消息流内卡片在流式/工作状态边沿切换时，禁止在 useEffect 中二次调用展开/收起类 setter。
 * 原因：useEffect 晚于 DOM commit 与外层滚动 useLayoutEffect，先卸载再重挂会导致高度两帧跳变、
 * 内部 scrollTop 归零，在正文停留态下出现小窗单帧闪入视口后瞬消。
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const TARGET_FILES = [
	"web/src/components/MessageList.tsx",
	"web/src/components/MessageListStatusCards.tsx",
	"web/src/components/MessageListWidgets.tsx",
	"web/src/components/ThinkingBlock.tsx",
	"web/src/components/ToolCallBlock.tsx",
];

// 触发流式/工作态边沿跳变的典型依赖名
const STREAM_TRANSITION_DEP_RE = /\b(?:isWorking|isStreaming|activeStream|streaming|working)\b/;
// 直接影响卡片挂载或高度的展开/显示类 setter
const MOUNT_TOGGLE_SETTER_RE = /\bset(?:Manual)?(?:Open|Expanded|Collapsed|Show|Visible|Folded)\s*\(/g;

interface EffectViolation {
	line: number;
	deps: string;
	setter: string;
}

/** 从去注释/字符串的源码中提取所有 useEffect(callback, [deps]) 并检出违规 setter */
function findStreamEffectViolations(src: string): EffectViolation[] {
	const code = blankNonCode(src);
	const violations: EffectViolation[] = [];
	const callRe = /\buseEffect\s*\(/g;

	for (const match of code.matchAll(callRe)) {
		const openParen = match.index + match[0].length - 1;
		// 配对 useEffect(...) 的最外层圆括号
		let depth = 0;
		let closeParen = -1;
		for (let i = openParen; i < code.length; i++) {
			const ch = code[i];
			if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0) {
					closeParen = i;
					break;
				}
			}
		}
		if (closeParen < 0) continue;

		// 在顶层参数列表中找到分隔 callback 与 deps 数组的逗号
		const innerStart = openParen + 1;
		let argSplit = -1;
		let brace = 0;
		let paren = 0;
		let bracket = 0;
		for (let i = innerStart; i < closeParen; i++) {
			const ch = code[i];
			if (ch === "{") brace++;
			else if (ch === "}") brace--;
			else if (ch === "(") paren++;
			else if (ch === ")") paren--;
			else if (ch === "[") bracket++;
			else if (ch === "]") bracket--;
			else if (ch === "," && brace === 0 && paren === 0 && bracket === 0) {
				argSplit = i;
				break;
			}
		}
		if (argSplit < 0) continue;

		const body = code.slice(innerStart, argSplit);
		const deps = code.slice(argSplit + 1, closeParen).trim();
		if (!STREAM_TRANSITION_DEP_RE.test(deps)) continue;

		for (const setterMatch of body.matchAll(MOUNT_TOGGLE_SETTER_RE)) {
			const absPos = innerStart + setterMatch.index;
			const line = src.slice(0, absPos).split("\n").length;
			violations.push({
				line,
				deps: deps.replace(/\s+/g, " "),
				setter: setterMatch[0].replace(/\s*\($/, ""),
			});
		}
	}

	return violations;
}

describe("消息流卡片展开态迁移守卫（禁 useEffect 事后补救）", () => {
	it("核心消息流组件不在 isWorking/isStreaming 的 useEffect 中切换展开/挂载状态", () => {
		const hits: string[] = [];
		for (const rel of TARGET_FILES) {
			const abs = join(ROOT, rel);
			const src = readFileSync(abs, "utf8");
			for (const v of findStreamEffectViolations(src)) {
				hits.push(`${rel}:${v.line} deps=${v.deps} 调用了 ${v.setter}()`);
			}
		}
		expect(
			hits,
			`禁止在监听流式/工作态的 useEffect 中调用展开/挂载类 setter（请改用渲染期同步迁移）：\n${hits.join("\n")}`,
		).toEqual([]);
	});

	it("自检：扫描器能准确拦截反例并放行合法定时器 effect", () => {
		const badSample = `
			useEffect(() => {
				if (prevWorking && !isWorking && userInspectedRef.current) {
					setManualOpen(true);
				}
			}, [isWorking]);
		`;
		const goodSample = `
			useEffect(() => {
				if (!isWorking) return;
				setNowTick(Date.now());
				const id = setInterval(() => setNowTick(Date.now()), 1000);
				return () => clearInterval(id);
			}, [isWorking]);
		`;
		expect(findStreamEffectViolations(badSample)).toHaveLength(1);
		expect(findStreamEffectViolations(goodSample)).toEqual([]);
	});
});

/**
 * 守卫：工作小窗收起（is-collapsed）禁止使用布局高度过渡。
 * 原因：max-height / padding / border 过渡会逐帧改变滚动容器内容高度，而外层滚动补偿
 * （pinToBottom 由 ResizeObserver 在布局之后触发）天然滞后一帧；手机单帧塌陷可达 80~120px，
 * 滞后一帧即表现为流式收尾瞬间画面跳动（回复顶部停靠态实测 66~84px）。收起必须瞬时完成，
 * 让布局只变一次，同帧补偿一次到位（实测 0.0px）；展开方向保留过渡不影响收尾。
 */
function cssRuleBody(css: string, selector: string): string | null {
	const start = css.indexOf(selector + " {");
	if (start < 0) return null;
	const open = css.indexOf("{", start);
	let depth = 0;
	for (let i = open; i < css.length; i++) {
		if (css[i] === "{") depth++;
		else if (css[i] === "}") {
			depth--;
			if (depth === 0) return css.slice(open + 1, i);
		}
	}
	return null;
}

describe("工作小窗收起动画守卫（禁布局高度过渡）", () => {
	const css = readWebCss();
	const body = cssRuleBody(css, ".work-cluster-scroll.is-collapsed");

	it("折叠态必须显式 transition: none，且不声明任何布局属性过渡", () => {
		expect(body, "styles.css 缺少 .work-cluster-scroll.is-collapsed 规则").not.toBeNull();
		const transition = /transition\s*:\s*([^;]+);/.exec(body!)?.[1]?.trim() ?? "";
		expect(transition, "折叠态必须写 transition: none").toBe("none");
		expect(body!, "折叠态不得声明 max-height/height/padding/border 过渡").not.toMatch(
			/transition[^;]*\b(?:max-height|height|padding|border)\b/,
		);
	});
});
