import { describe, expect, it } from "vitest";
import { splitStableMarkdownBlocks } from "../../web/src/markdown-blocks";

/** 生成足够长（>= 800）的填充段落 */
function filler(seed: string): string {
	return `${seed} `.repeat(450).trim();
}

describe("splitStableMarkdownBlocks", () => {
	it("短文本直接返回单元素数组（逐字一致）", () => {
		const short = "a\n\nb";
		expect(splitStableMarkdownBlocks(short)).toEqual([short]);
	});

	it("不含双换行时返回整段", () => {
		const text = `${filler("行")}\n${filler("内容")}`;
		expect(splitStableMarkdownBlocks(text)).toEqual([text]);
	});

	it("长文本按顶层空行切分为多块且不丢内容", () => {
		const p1 = filler("第一段");
		const p2 = filler("第二段");
		const p3 = filler("第三段");
		const blocks = splitStableMarkdownBlocks(`${p1}\n\n${p2}\n\n${p3}`);
		expect(blocks).toEqual([p1, p2, p3]);
		expect(blocks.join("\n\n")).toBe(`${p1}\n\n${p2}\n\n${p3}`);
	});

	it("嵌套围栏代码块不被切断（内含更短围栏与空行）", () => {
		const before = filler("前文");
		const after = filler("后文");
		const code = ["````md", "```js", "const a = 1;", "", "const b = 2;", "```", "````"].join("\n");
		const blocks = splitStableMarkdownBlocks(`${before}\n\n${code}\n\n${after}`);
		expect(blocks).toEqual([before, code, after]);
	});

	it("$$ 数学块内的空行不被切断", () => {
		const before = filler("前文");
		const after = filler("后文");
		const math = ["$$", "a = b", "", "c = d", "$$"].join("\n");
		const blocks = splitStableMarkdownBlocks(`${before}\n\n${math}\n\n${after}`);
		expect(blocks).toEqual([before, math, after]);
	});

	it("含链接引用定义时保守回退整段", () => {
		const text = `${filler("第一段")}\n\n[ref]: https://example.com/a\n\n${filler("第二段")}`;
		expect(splitStableMarkdownBlocks(text)).toEqual([text]);
	});

	it("松散列表与引用块不被空行切断", () => {
		const list = ["- 第一项", "", "- 第二项", "  续行缩进"].join("\n");
		const quote = ["> 引用一", "", "> 引用二"].join("\n");
		const tail = filler("尾部");
		const blocks = splitStableMarkdownBlocks(`${list}\n\n${quote}\n\n${tail}`);
		expect(blocks).toEqual([list, quote, tail]);
	});

	it("表格块连续行不被切断", () => {
		const before = filler("前文");
		const table = ["| a | b |", "| - | - |", "", "| 1 | 2 |"].join("\n");
		const after = filler("后文");
		const blocks = splitStableMarkdownBlocks(`${before}\n\n${table}\n\n${after}`);
		expect(blocks).toEqual([before, table, after]);
	});

	it("流式逐步追加时前 N-1 块字符串保持完全稳定", () => {
		const p1 = filler("稳定一");
		const p2 = filler("稳定二");
		const head = `${p1}\n\n${p2}\n\n`;
		let prev = splitStableMarkdownBlocks(head);
		for (const tail of ["片段一", "片段二 更多内容", "片段三".repeat(200)]) {
			const next = splitStableMarkdownBlocks(head + tail);
			expect(next.slice(0, prev.length - 1)).toEqual(prev.slice(0, prev.length - 1));
			prev = next;
		}
	});

	it("空块被安全丢弃（多余空行不产生空字符串块）", () => {
		const p1 = filler("甲");
		const p2 = filler("乙");
		const blocks = splitStableMarkdownBlocks(`${p1}\n\n\n\n\n${p2}`);
		expect(blocks).toEqual([p1, p2]);
		expect(blocks.some((b) => b.trim() === "")).toBe(false);
	});
});
