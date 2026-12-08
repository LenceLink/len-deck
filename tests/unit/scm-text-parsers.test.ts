import { describe, expect, it } from "vitest";
import {
	parseBlamePorcelainText,
	parseStashListText,
	stripAnsiForScm,
} from "../../web/src/components/scm/scm-text-parsers.js";

describe("scm-text-parsers", () => {
	it("stripAnsiForScm 去掉 CSI/OSC/readline 控制序列与 CR", () => {
		const raw = "\x1b[31mred\x1b[0m\r\n\x1b]0;title\x07ok\x1b>done";
		expect(stripAnsiForScm(raw)).toBe("red\nokdone");
	});

	it("parseStashListText 解析 stash 引用与消息，忽略脏行", () => {
		const text = ["stash@{0}: WIP on main: 1234 msg", "noise", "stash@{2}: second", ""].join("\n");
		expect(parseStashListText(text)).toEqual([
			{ ref: "stash@{0}", message: "WIP on main: 1234 msg" },
			{ ref: "stash@{2}", message: "second" },
		]);
	});

	it("parseBlamePorcelainText 解析多行 block 与行号", () => {
		const text = [
			"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 1 1 2",
			"author Alice",
			"author-time 1700000000",
			"filename a.txt",
			"\tfirst",
			"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 2 2",
			"author Bob",
			"author-time 1700000000",
			"filename a.txt",
			"\tsecond",
			"0000000000000000000000000000000000000000 3 3 1",
			"author ?",
			"filename a.txt",
			"\tuncommitted",
		].join("\n");
		const lines = parseBlamePorcelainText(text);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toMatchObject({ author: "Alice", lineNo: 1, content: "first", shortHash: "aaaaaaa" });
		expect(lines[1]).toMatchObject({ author: "Bob", lineNo: 2, content: "second" });
		expect(lines[2]).toMatchObject({ shortHash: "0000000", lineNo: 3, content: "uncommitted" });
	});

	it("空输入返回空数组", () => {
		expect(parseStashListText("")).toEqual([]);
		expect(parseBlamePorcelainText("")).toEqual([]);
	});
});
