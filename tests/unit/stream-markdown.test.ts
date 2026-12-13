import { describe, expect, it } from "vitest";
import { maskIncompleteMarkdownTail, segmentStream, stepSmoothStream } from "../../web/src/stream-markdown.js";

describe("segmentStream", () => {
	it("空文本 → 无 frozen、无 active", () => {
		const s = segmentStream("");
		expect(s.frozen).toEqual([]);
		expect(s.active).toBe("");
		expect(s.inFence).toBe(false);
	});

	it("单个未完结段落全部留在 active", () => {
		const s = segmentStream("这是第一行\n第二行还在写");
		expect(s.frozen).toEqual([]);
		expect(s.active).toBe("这是第一行\n第二行还在写");
	});

	it("空行分隔的完整段落冻结，尾部留 active", () => {
		const text = "第一段。\n\n第二段完整了。\n\n第三段写到一半";
		const s = segmentStream(text);
		expect(s.frozen).toEqual(["第一段。", "第二段完整了。"]);
		expect(s.active).toBe("第三段写到一半");
	});

	it("frozen 段落在追加后保持不变（append-only 稳定性）", () => {
		const before = segmentStream("段落一。\n\n段落二。");
		const after = segmentStream("段落一。\n\n段落二。\n\n段落三。");
		expect(after.frozen.slice(0, before.frozen.length)).toEqual(before.frozen);
		expect(before.active).toBe("段落二。");
		expect(after.frozen).toContain("段落二。");
	});

	it("未闭合代码围栏：围栏及之后内容留在 active 且 inFence=true", () => {
		const text = "看这个：\n\n```python\ndef foo():\n    return 1";
		const s = segmentStream(text);
		expect(s.frozen).toEqual(["看这个："]);
		expect(s.active).toBe("```python\ndef foo():\n    return 1");
		expect(s.inFence).toBe(true);
	});

	it("闭合代码围栏正常冻结（含代码块整体）", () => {
		const text = "说明。\n\n```js\nconsole.log(1);\n```\n\n下一段";
		const s = segmentStream(text);
		expect(s.frozen).toEqual(["说明。", "```js\nconsole.log(1);\n```"]);
		expect(s.active).toBe("下一段");
		expect(s.inFence).toBe(false);
	});

	it("波浪线围栏同样识别；短闭合线不结束长开线", () => {
		let s = segmentStream("~~~js\nx = `~~`;\n~");
		expect(s.inFence).toBe(true);
		s = segmentStream("~~~js\nx = 1;\n~~~\n\n后文");
		expect(s.inFence).toBe(false);
		expect(s.frozen[0]).toContain("x = 1;");
	});

	it("围栏内以 ``` 开头但带信息串的行不算闭围栏", () => {
		const text = "```js\nconst a = 1;\n```python\nstill code\n```\n\n后文";
		const s = segmentStream(text);
		expect(s.frozen).toEqual(["```js\nconst a = 1;\n```python\nstill code\n```"]);
		expect(s.active).toBe("后文");
		expect(s.inFence).toBe(false);
	});

	it("$$ 数学块内空行不切分", () => {
		const s = segmentStream("$$\nA\n\nB\n$$\n\n尾");
		expect(s.frozen).toEqual(["$$\nA\n\nB\n$$"]);
		expect(s.active).toBe("尾");
	});

	it("缩进代码块内空行不切分", () => {
		const s = segmentStream("    line1\n\n    line2\n\n后文");
		expect(s.frozen).toEqual(["    line1\n\n    line2"]);
		expect(s.active).toBe("后文");
	});

	it("同一引用块内空行不切分", () => {
		const s = segmentStream("> 第一段\n\n> 第二段\n\n后文");
		expect(s.frozen).toEqual(["> 第一段\n\n> 第二段"]);
		expect(s.active).toBe("后文");
	});

	it("空行 + 列表标记不切分（loose list 保持编号连续）", () => {
		const text = "1. 第一项\n\n2. 第二项\n\n3. 第三项";
		const s = segmentStream(text);
		expect(s.frozen).toEqual([]);
		expect(s.active).toBe(text);
	});

	it("无序列表同理不切分", () => {
		const text = "- a\n\n- b";
		const s = segmentStream(text);
		expect(s.frozen).toEqual([]);
		expect(s.active).toBe(text);
	});

	it("列表结束后继续普通段落可正常冻结", () => {
		const text = "1. a\n\n2. b\n\n总结：完了。\n\n新的开头";
		const s = segmentStream(text);
		expect(s.frozen).toEqual(["1. a\n\n2. b", "总结：完了。"]);
		expect(s.active).toBe("新的开头");
	});

	it("围栏内出现类似 ``` 的内容不会误判为边界", () => {
		const text = '```bash\necho "```"\nmore\n```\n\n后文';
		const s = segmentStream(text);
		expect(s.frozen[0]).toContain('echo "```"');
		expect(s.inFence).toBe(false);
	});

	it("尾随空行与半截列表/缩进前缀不提前冻结，避免后续撤回合并导致 key 错位", () => {
		const s1 = segmentStream("- 第一项\n\n");
		expect(s1.frozen).toEqual([]);
		expect(s1.active).toBe("- 第一项\n\n");

		const s2 = segmentStream("- 第一项\n\n-");
		expect(s2.frozen).toEqual([]);
		expect(s2.active).toBe("- 第一项\n\n-");

		const s3 = segmentStream("- 第一项\n\n- 第二项");
		expect(s3.frozen).toEqual([]);
		expect(s3.active).toBe("- 第一项\n\n- 第二项");

		const s4 = segmentStream("1. 第一项\n\n2.");
		expect(s4.frozen).toEqual([]);
		expect(s4.active).toBe("1. 第一项\n\n2.");

		const s5 = segmentStream("    code1\n\n ");
		expect(s5.frozen).toEqual([]);
		expect(s5.active).toBe("    code1\n\n ");
	});

	it("单行三反引号行内代码不会误触发未闭合代码围栏", () => {
		const text = "```inline```\n\n后续普通段落";
		const s = segmentStream(text);
		expect(s.inFence).toBe(false);
		expect(s.frozen).toEqual(["```inline```"]);
		expect(s.active).toBe("后续普通段落");
	});
});

describe("maskIncompleteMarkdownTail — 流式半成品语法保护", () => {
	it("纯标题标记先隐藏，避免空 h1/h2 的大字号与 margin", () => {
		expect(maskIncompleteMarkdownTail("#")).toBe("");
		expect(maskIncompleteMarkdownTail("## ")).toBe("");
		expect(maskIncompleteMarkdownTail("######\t")).toBe("");
		expect(maskIncompleteMarkdownTail("前文\n##")).toBe("前文");
	});

	it("完整标题或标题正文不动", () => {
		expect(maskIncompleteMarkdownTail("# 标题")).toBe("# 标题");
		expect(maskIncompleteMarkdownTail("## 标题\n正文")).toBe("## 标题\n正文");
	});

	it("末尾纯 -/= 行按普通文本转义，避免 setext 标题瞬态", () => {
		expect(maskIncompleteMarkdownTail("结论如下：\n-")).toBe("结论如下：\n\\-");
		expect(maskIncompleteMarkdownTail("结论如下：\n- ")).toBe("结论如下：\n\\- ");
		expect(maskIncompleteMarkdownTail("标题\n==")).toBe("标题\n\\==");
	});

	it("已有空白分隔或首行分隔线不转义", () => {
		expect(maskIncompleteMarkdownTail("---")).toBe("---");
		expect(maskIncompleteMarkdownTail("前文\n\n---")).toBe("前文\n\n---");
	});

	it("列表/正文继续到达后恢复正常", () => {
		expect(maskIncompleteMarkdownTail("结论如下：\n- 第一项")).toBe("结论如下：\n- 第一项");
		expect(maskIncompleteMarkdownTail("结论如下：\n- 第一项\n- 第二项")).toBe("结论如下：\n- 第一项\n- 第二项");
	});

	it("CRLF 换行同样拦截纯标题标记与末尾 setext 前缀", () => {
		expect(maskIncompleteMarkdownTail("前文\r\n##\r\n")).toBe("前文\r");
		expect(maskIncompleteMarkdownTail("结论如下：\r\n-")).toBe("结论如下：\r\n\\-");
	});

	it("未闭合 Markdown 链接与图片遮蔽 URL，闭合后与行内代码内保持原样", () => {
		expect(maskIncompleteMarkdownTail("请查看 [详细文档](https://example.com/very/long/path")).toBe("请查看 详细文档");
		expect(maskIncompleteMarkdownTail("配图：![架构图](https://example.com/img.png")).toBe("配图：");
		expect(maskIncompleteMarkdownTail("请查看 [详细文档](https://example.com/ok)")).toBe(
			"请查看 [详细文档](https://example.com/ok)",
		);
		expect(maskIncompleteMarkdownTail("行内代码 `[foo](https://bar` 保持原样")).toBe(
			"行内代码 `[foo](https://bar` 保持原样",
		);
	});
});

describe("stepSmoothStream — 自适应平滑流式步进（大段接收、逐字细腻丝滑渲染）", () => {
	it("中小积压（backlog <= 32）时每步严格推进 1 个字符（逐字打字机感）", () => {
		const target = "你好世界，这是一段测试文本，用来验证单字细腻吐出区间";
		expect(stepSmoothStream(target, 5)).toBe(6);
		expect(stepSmoothStream(target, 12)).toBe(13);
	});

	it("大段脉冲到达（如一次收到 140 字符）时拆分为细腻多步平滑推进，绝不一次性蹦出整段", () => {
		const target = "A".repeat(140);
		const next = stepSmoothStream(target, 0);
		expect(next).toBe(5);
		let cur = 0;
		let frames = 0;
		while (cur < target.length) {
			cur = stepSmoothStream(target, cur);
			frames++;
		}
		expect(cur).toBe(140);
		expect(frames).toBeGreaterThan(45);
	});

	it("UTF-16 代理对（Emoji）边界安全：绝不把双码元字符劈成两半", () => {
		const target = "Hi🚀!后续文字";
		expect(stepSmoothStream(target, 2)).toBe(4);
		expect(target.slice(0, stepSmoothStream(target, 2))).toBe("Hi🚀");
	});
});
