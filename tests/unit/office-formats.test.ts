import { describe, expect, it } from "vitest";
import { parseCsv, serializeCsv } from "../../browser/renderer/office-formats.js";

describe("office-formats CSV", () => {
	it("解析普通 CSV、引号、转义双引号与 CRLF", () => {
		expect(parseCsv('a,b\r\n1,"x,y"\r\n2,"he said ""hi"""')).toEqual([
			["a", "b"],
			["1", "x,y"],
			["2", 'he said "hi"'],
		]);
	});

	it("支持自定义分隔符与空输入", () => {
		expect(parseCsv("a;b;c", ";")).toEqual([["a", "b", "c"]]);
		expect(parseCsv("")).toEqual([[""]]);
	});

	it("serializeCsv 对逗号、引号、换行做转义并可往返", () => {
		const rows = [
			["a", "b"],
			["1", "x,y"],
			["2", 'he said "hi"'],
		];
		const text = serializeCsv(rows);
		expect(text).toContain('"x,y"');
		expect(text).toContain('"he said ""hi"""');
		expect(parseCsv(text)).toEqual(rows);
	});
});
