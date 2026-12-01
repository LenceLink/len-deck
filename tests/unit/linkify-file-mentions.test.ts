import { describe, expect, it } from "vitest";
import { isOpenablePathText, linkifyFileMentions } from "../../web/src/components/Markdown";

describe("linkifyFileMentions", () => {
	it("converts simple file mentions to pi-file links", () => {
		const input = "请分析一下 @src/App.tsx 的性能";
		expect(linkifyFileMentions(input)).toBe("请分析一下 [@src/App.tsx](pi-file://src%2FApp.tsx) 的性能");
	});

	it("converts multiple file mentions in one line", () => {
		const input = "把 @auth.ts 的逻辑合并到 @login.ts";
		expect(linkifyFileMentions(input)).toBe(
			"把 [@auth.ts](pi-file://auth.ts) 的逻辑合并到 [@login.ts](pi-file://login.ts)",
		);
	});

	it("does NOT convert email addresses", () => {
		const input = "联系邮箱是 admin@example.com 和 support@pi.dev";
		expect(linkifyFileMentions(input)).toBe(input);
	});

	it("does NOT convert twitter/user handles without extension", () => {
		const input = "感谢 @alice 和 @bob 的贡献";
		expect(linkifyFileMentions(input)).toBe(input);
	});

	it("does NOT convert file mentions inside fenced code blocks", () => {
		const fence = String.fromCharCode(96, 96, 96);
		const input = ["前文", fence + "ts", 'const file = "@test.ts";', fence, "后文 @real.ts"].join(
			String.fromCharCode(10),
		);
		const expected = [
			"前文",
			fence + "ts",
			'const file = "@test.ts";',
			fence,
			"后文 [@real.ts](pi-file://real.ts)",
		].join(String.fromCharCode(10));
		expect(linkifyFileMentions(input)).toBe(expected);
	});

	it("does NOT convert file mentions inside inline code", () => {
		const tick = String.fromCharCode(96);
		const input = "运行 " + tick + "node script.js" + tick + " 命令，或查看 @main.py";
		expect(linkifyFileMentions(input)).toBe(
			"运行 " + tick + "node script.js" + tick + " 命令，或查看 [@main.py](pi-file://main.py)",
		);
	});

	it("handles parentheses and punctuation around mentions", () => {
		const input = "参考 (@config.json)，或者 (@data.csv)。";
		expect(linkifyFileMentions(input)).toBe(
			"参考 ([@config.json](pi-file://config.json))，或者 ([@data.csv](pi-file://data.csv))。",
		);
	});
});

describe("isOpenablePathText", () => {
	it("accepts explicit and compact relative file/dir paths", () => {
		expect(isOpenablePathText("/root/lbrain/doc/pi-vs-claude-hy4flash/sandboxes/pi-t1-bugfix/")).toBe(true);
		expect(isOpenablePathText("/Users/foo/My Docs/a.md")).toBe(true);
		expect(isOpenablePathText("./My Docs/a.md")).toBe(true);
		expect(isOpenablePathText("web/src/components/Markdown.tsx")).toBe(true);
		expect(isOpenablePathText("foo/bar/")).toBe(true);
	});

	it("rejects shell commands containing path arguments", () => {
		expect(isOpenablePathText("ls -l /root/lbrain/doc/pi-vs-claude-hy4flash/sandboxes/pi-t1-bugfix/")).toBe(false);
		expect(isOpenablePathText("cat /etc/hosts")).toBe(false);
		expect(isOpenablePathText("tail -f /var/log/syslog")).toBe(false);
		expect(isOpenablePathText("node scripts/build.mjs")).toBe(false);
		expect(isOpenablePathText("/bin/sh -c echo")).toBe(false);
	});
});
