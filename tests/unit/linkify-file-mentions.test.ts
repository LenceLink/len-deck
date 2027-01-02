import { describe, expect, it } from "vitest";
import { escapeNonMathDollars, isOpenablePathText, linkifyFileMentions } from "../../web/src/components/Markdown";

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

	it("converts absolute Windows and POSIX file mentions to pi-file links", () => {
		const win = "@C:/Users/CL/lbrain/.lbrain/rules/delayed-service-restart.md 这个需要这么长吗";
		expect(linkifyFileMentions(win)).toBe(
			"[@C:/Users/CL/lbrain/.lbrain/rules/delayed-service-restart.md](pi-file://C%3A%2FUsers%2FCL%2Flbrain%2F.lbrain%2Frules%2Fdelayed-service-restart.md) 这个需要这么长吗",
		);
		const winBackslash = "查看 @E:\\Project\\ts\\len-deck\\README.md。";
		expect(linkifyFileMentions(winBackslash)).toBe(
			"查看 [@E:\\Project\\ts\\len-deck\\README.md](pi-file://E%3A%5CProject%5Cts%5Clen-deck%5CREADME.md)。",
		);
		const posix = "请看 @/projects/len-deck/server/index.ts 和 @/Users/foo/My Docs/a.md 后继续";
		expect(linkifyFileMentions(posix)).toBe(
			"请看 [@/projects/len-deck/server/index.ts](pi-file://%2Fprojects%2Flen-deck%2Fserver%2Findex.ts) 和 [@/Users/foo/My Docs/a.md](pi-file://%2FUsers%2Ffoo%2FMy%20Docs%2Fa.md) 后继续",
		);
		expect(linkifyFileMentions("跳过 @/2 和 @//comment")).toBe("跳过 @/2 和 @//comment");
	});
});

describe("isOpenablePathText", () => {
	it("accepts explicit and compact relative file/dir paths", () => {
		expect(isOpenablePathText("/root/lbrain/doc/pi-vs-claude-hy4flash/sandboxes/pi-t1-bugfix/")).toBe(true);
		expect(isOpenablePathText("/Users/foo/My Docs/a.md")).toBe(true);
		expect(isOpenablePathText("./My Docs/a.md")).toBe(true);
		expect(isOpenablePathText("C:\\Program Files\\My App\\a.md")).toBe(true);
		expect(isOpenablePathText("web/src/components/Markdown.tsx")).toBe(true);
		expect(isOpenablePathText("foo/bar/")).toBe(true);
	});

	it("rejects shell commands containing path arguments", () => {
		expect(isOpenablePathText("ls -l /root/lbrain/doc/pi-vs-claude-hy4flash/sandboxes/pi-t1-bugfix/")).toBe(false);
		expect(isOpenablePathText("cat /etc/hosts")).toBe(false);
		expect(isOpenablePathText("tail -f /var/log/syslog")).toBe(false);
		expect(isOpenablePathText("node scripts/build.mjs")).toBe(false);
		expect(isOpenablePathText("/bin/sh -c echo")).toBe(false);
		expect(
			isOpenablePathText("/root/.local/share/ast-grep-mcp/bin/python /root/lbrain/cus-tools/ast-grep-mcp/server.py"),
		).toBe(false);
		expect(isOpenablePathText("/usr/bin/python ./server.py")).toBe(false);
		expect(isOpenablePathText("/usr/bin/python ../server.py")).toBe(false);
		expect(isOpenablePathText("C:/Program Files/python C:/tools/server.py")).toBe(false);
	});
});

describe("裸文本路径边界（中文紧随其后）", () => {
	it("全角括号里的说明不并入路径", () => {
		expect(linkifyFileMentions("| /root/.pi/agent/AGENTS.md（全局规范） | 10,444 B |")).toBe(
			"| [/root/.pi/agent/AGENTS.md](pi-path://%2Froot%2F.pi%2Fagent%2FAGENTS.md)（全局规范） | 10,444 B |",
		);
		expect(linkifyFileMentions("见 /root/a.md:12（备注）")).toBe(
			"见 [/root/a.md:12](pi-path://%2Froot%2Fa.md%3A12)（备注）",
		);
	});

	it("扩展名后紧跟的中文属于正文", () => {
		expect(linkifyFileMentions("见 /root/a.md中文说明")).toBe("见 [/root/a.md](pi-path://%2Froot%2Fa.md)中文说明");
		expect(linkifyFileMentions("见 /root/a.md后继续，下一步")).toBe(
			"见 [/root/a.md](pi-path://%2Froot%2Fa.md)后继续，下一步",
		);
	});

	it("中文文件名与中文目录仍完整链接", () => {
		expect(linkifyFileMentions("见 ~/文档/报告.md")).toBe(
			"见 [~/文档/报告.md](pi-path://~%2F%E6%96%87%E6%A1%A3%2F%E6%8A%A5%E5%91%8A.md)",
		);
		expect(linkifyFileMentions("见 /projects/中文目录/a.md 后")).toBe(
			"见 [/projects/中文目录/a.md](pi-path://%2Fprojects%2F%E4%B8%AD%E6%96%87%E7%9B%AE%E5%BD%95%2Fa.md) 后",
		);
	});

	it("含空格的中文目录与 行:列-行:列 行号完整链接", () => {
		const target = "e:\\knowledge\\notebook\\1 工作\\简历\\美团后的简历\\简历.md:40:1-41:230";
		expect(linkifyFileMentions(target)).toBe(`[${target}](pi-path://${encodeURIComponent(target)})`);
	});

	it("空格后无分隔符的中文正文不被吞入路径", () => {
		expect(linkifyFileMentions("见 /root/a.md 后继续，下一步")).toBe(
			"见 [/root/a.md](pi-path://%2Froot%2Fa.md) 后继续，下一步",
		);
		expect(linkifyFileMentions("见 /root/a.md 后继续 说明.md")).toBe(
			"见 [/root/a.md](pi-path://%2Froot%2Fa.md) 后继续 说明.md",
		);
	});
});

describe("误触发防护（review 派生用例）", () => {
	it("中文破折号/省略号/间隔号/全角波浪与全角数字不并入路径", () => {
		expect(linkifyFileMentions("见 /root/a.md——说明")).toBe("见 [/root/a.md](pi-path://%2Froot%2Fa.md)——说明");
		expect(linkifyFileMentions("见 /root/a.md…省略")).toBe("见 [/root/a.md](pi-path://%2Froot%2Fa.md)…省略");
		expect(linkifyFileMentions("见 /root/a.md·注")).toBe("见 [/root/a.md](pi-path://%2Froot%2Fa.md)·注");
		expect(linkifyFileMentions("见 /root/a.md～后")).toBe("见 [/root/a.md](pi-path://%2Froot%2Fa.md)～后");
		expect(linkifyFileMentions("见 /root/a.md２全角数字")).toBe("见 [/root/a.md](pi-path://%2Froot%2Fa.md)２全角数字");
	});

	it("`#` 锚点与 `?` 查询串留在链接外", () => {
		expect(linkifyFileMentions("文档 /docs/a.md#L12 这段")).toBe(
			"文档 [/docs/a.md](pi-path://%2Fdocs%2Fa.md)#L12 这段",
		);
		expect(linkifyFileMentions("见 /api/health?x=1 接口")).toBe("见 [/api/health](pi-path://%2Fapi%2Fhealth)?x=1 接口");
	});

	it("Windows 盘符路径整段链接（含反斜杠）", () => {
		expect(linkifyFileMentions("Windows 下 C:/Users/foo/a.md 打开")).toBe(
			"Windows 下 [C:/Users/foo/a.md](pi-path://C%3A%2FUsers%2Ffoo%2Fa.md) 打开",
		);
		expect(linkifyFileMentions("见 E:\\Project\\a.md 后")).toBe(
			"见 [E:\\Project\\a.md](pi-path://E%3A%5CProject%5Ca.md) 后",
		);
	});

	it("过短的绝对片段不建链接", () => {
		expect(linkifyFileMentions("计算 x /2 的值")).toBe("计算 x /2 的值");
		expect(linkifyFileMentions("见 A /B 段")).toBe("见 A /B 段");
	});

	it("文件提及后紧跟全角括号仍可链接", () => {
		expect(linkifyFileMentions("见 @a.md（说明）")).toBe("见 [@a.md](pi-file://a.md)（说明）");
	});

	it("空格分隔的两个路径不合并成单个链接", () => {
		expect(linkifyFileMentions("/root/a.py /root/b.py")).toBe(
			"[/root/a.py](pi-path://%2Froot%2Fa.py) [/root/b.py](pi-path://%2Froot%2Fb.py)",
		);
		expect(linkifyFileMentions("/root/bin ../b.md")).toBe(
			"[/root/bin](pi-path://%2Froot%2Fbin) [../b.md](pi-path://..%2Fb.md)",
		);
		expect(linkifyFileMentions("/root/bin C:/b.md")).toBe(
			"[/root/bin](pi-path://%2Froot%2Fbin) [C:/b.md](pi-path://C%3A%2Fb.md)",
		);
		expect(linkifyFileMentions("/Users/foo/My Docs/a.md")).toBe(
			"[/Users/foo/My Docs/a.md](pi-path://%2FUsers%2Ffoo%2FMy%20Docs%2Fa.md)",
		);
	});

	it("URL、分数与注释不被误判", () => {
		expect(linkifyFileMentions("URL https://a.com/b.md 保留")).toBe("URL https://a.com/b.md 保留");
		expect(linkifyFileMentions("分数 3/4 与 1/2")).toBe("分数 3/4 与 1/2");
		expect(linkifyFileMentions("见 //comment 说明")).toBe("见 //comment 说明");
		expect(linkifyFileMentions("见 …/a.md 省略号")).toBe("见 …/a.md 省略号");
	});
});

describe("代码、HTML 与嵌套链接保护区间", () => {
	it("~~~ 围栏内路径与 $ 不被改写", () => {
		const input = "~~~bash\nsee /tmp/a.ts and $1 and $2\n~~~\n见 /tmp/b.ts";
		expect(linkifyFileMentions(input)).toBe(
			"~~~bash\nsee /tmp/a.ts and $1 and $2\n~~~\n见 [/tmp/b.ts](pi-path://%2Ftmp%2Fb.ts)",
		);
		expect(escapeNonMathDollars(input)).toBe(input);
	});

	it("4 反引号围栏内嵌 3 反引号时内层代码不被提前闭合改写", () => {
		const input = "````md\n```ts\nconst p = '/tmp/a.ts';\n```\n````\n外部 /tmp/b.ts";
		expect(linkifyFileMentions(input)).toBe(
			"````md\n```ts\nconst p = '/tmp/a.ts';\n```\n````\n外部 [/tmp/b.ts](pi-path://%2Ftmp%2Fb.ts)",
		);
	});

	it("未闭合围栏延伸到文末不被改写", () => {
		const input = "前文 /tmp/a.ts\n```sh\necho /tmp/b.ts $1 $2";
		expect(linkifyFileMentions(input)).toBe("前文 [/tmp/a.ts](pi-path://%2Ftmp%2Fa.ts)\n```sh\necho /tmp/b.ts $1 $2");
		expect(escapeNonMathDollars(input)).toBe(input);
	});

	it("4 空格缩进代码块不被改写，但列表续行 4 空格仍正常链接化", () => {
		const indentedBlock = "说明：\n\n    echo /tmp/a.ts $1 $2\n\n后文 /tmp/b.ts";
		expect(linkifyFileMentions(indentedBlock)).toBe(
			"说明：\n\n    echo /tmp/a.ts $1 $2\n\n后文 [/tmp/b.ts](pi-path://%2Ftmp%2Fb.ts)",
		);
		expect(escapeNonMathDollars(indentedBlock)).toBe(indentedBlock);

		const listContinuation = "- 第一项\n    续行见 /tmp/c.ts";
		expect(linkifyFileMentions(listContinuation)).toBe("- 第一项\n    续行见 [/tmp/c.ts](pi-path://%2Ftmp%2Fc.ts)");
	});

	it("多反引号行内代码不被改写", () => {
		const input = "行内 ``/tmp/a.ts`` 与外部 /tmp/b.ts";
		expect(linkifyFileMentions(input)).toBe("行内 ``/tmp/a.ts`` 与外部 [/tmp/b.ts](pi-path://%2Ftmp%2Fb.ts)");
	});

	it("HTML 标签属性不被改写，且普通比较表达式不误吞正文", () => {
		expect(linkifyFileMentions('<a href="/tmp/b.ts">链接</a> 与 /tmp/c.ts')).toBe(
			'<a href="/tmp/b.ts">链接</a> 与 [/tmp/c.ts](pi-path://%2Ftmp%2Fc.ts)',
		);
		expect(escapeNonMathDollars('<span title="$5 和 $10">价</span>')).toBe('<span title="$5 和 $10">价</span>');
		expect(linkifyFileMentions("当 a < b 时见 /tmp/a.ts 且 c > d")).toBe(
			"当 a < b 时见 [/tmp/a.ts](pi-path://%2Ftmp%2Fa.ts) 且 c > d",
		);
	});

	it("链接内嵌图片时外链目标不被拆坏", () => {
		const input = "[![alt](/tmp/a.png)](/tmp/b.ts) 和 /tmp/c.ts";
		expect(linkifyFileMentions(input)).toBe("[![alt](/tmp/a.png)](/tmp/b.ts) 和 [/tmp/c.ts](pi-path://%2Ftmp%2Fc.ts)");
	});

	it("吸收 file:// 与本地文件链接括号外的行号后缀以支持跳转", () => {
		const javaInput =
			"[ClusterAbstractTask.java](file:///E:/Project/Java/meituan/qnh/reco_store_saas_product_biz/reco_store_saas_task-framework/src/main/java/com/sankuai/meituan/shangou/empower/task/template/ClusterAbstractTask.java):508-516";
		expect(linkifyFileMentions(javaInput)).toBe(
			"[ClusterAbstractTask.java:508-516](file:///E:/Project/Java/meituan/qnh/reco_store_saas_product_biz/reco_store_saas_task-framework/src/main/java/com/sankuai/meituan/shangou/empower/task/template/ClusterAbstractTask.java#L508-L516)",
		);
		expect(linkifyFileMentions("见 [a.ts](file:///root/a.ts):42 说明")).toBe(
			"见 [a.ts:42](file:///root/a.ts#L42) 说明",
		);
		expect(linkifyFileMentions("见 [a.ts](a.ts):12:5 和 [b.ts](./b.ts)#L10-L20")).toBe(
			"见 [a.ts:12:5](a.ts#L12) 和 [b.ts#L10-L20](./b.ts#L10-L20)",
		);
		expect(linkifyFileMentions("见 [a.ts](a.ts):40:1-41:230")).toBe("见 [a.ts:40:1-41:230](a.ts#L40-L41)");
		expect(linkifyFileMentions("[`code.ts`](file:///tmp/code.ts):18-25")).toBe(
			"[`code.ts`:18-25](file:///tmp/code.ts#L18-L25)",
		);
		// 外部链接、图片、已有行号后缀与行号为 0 的情况不改写
		expect(linkifyFileMentions("[site](https://example.com):8080")).toBe("[site](https://example.com):8080");
		expect(linkifyFileMentions("![img](file:///tmp/a.png):12")).toBe("![img](file:///tmp/a.png):12");
		expect(linkifyFileMentions("[a.ts](file:///tmp/a.ts#L1):20")).toBe("[a.ts](file:///tmp/a.ts#L1):20");
		expect(linkifyFileMentions("[a.ts](file:///tmp/a.ts):0")).toBe("[a.ts](file:///tmp/a.ts):0");
	});
});
