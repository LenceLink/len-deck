import { describe, it, expect } from "vitest";
import { toolArgHints, resolveToolHeadline } from "../../web/src/tool-args";
import { isFileMutationTool, isFileReadTool, parseFileMutationArgs } from "../../web/src/file-diff";
import {
	buildReviewHunks,
	computeTrailingGap,
	findHunkStartLines,
	findSnippetStartLine,
} from "../../web/src/components/ToolDiffDrawer";

describe("跨引擎文件读取与编辑工具卡片解析", () => {
	it("read_file 正确提取 Path 与 StartLine/EndLine 并生成带行号范围的标题", () => {
		const args = JSON.stringify({
			Path: "/root/lbrain/.lbrain/AGENTS.md",
			StartLine: 20,
			EndLine: 32,
		});
		const hints = toolArgHints(args);
		expect(hints.path).toBe("/root/lbrain/.lbrain/AGENTS.md");
		expect(hints.startLine).toBe(20);
		expect(hints.endLine).toBe(32);

		const headline = resolveToolHeadline({ name: "read_file", argumentsText: args, hints });
		expect(headline?.text).toBe("AGENTS.md #L20-32");
		expect(headline?.title).toBe("/root/lbrain/.lbrain/AGENTS.md #L20-32");
		expect(isFileReadTool("read_file")).toBe(true);
		expect(isFileReadTool("read")).toBe(true);
	});

	it("read 工具通过 offset/limit 计算读取行号区间", () => {
		const args = JSON.stringify({
			path: "/projects/demo/src/app.ts",
			offset: 10,
			limit: 25,
		});
		const hints = toolArgHints(args);
		expect(hints.startLine).toBe(10);
		expect(hints.endLine).toBe(34);
		const headline = resolveToolHeadline({ name: "read", argumentsText: args, hints });
		expect(headline?.text).toBe("app.ts #L10-34");
	});

	it("edit_file 正确解析 Path/Target/Replacement 为 Git Diff hunks 与增删统计", () => {
		const args = JSON.stringify({
			Path: "/projects/pi-web-ui-src/server/universal/drivers/agy.ts",
			Target: "const a = 1;\nconst b = 2;",
			Replacement: "const a = 1;\nconst b = 3;\nconst c = 4;",
		});
		expect(isFileMutationTool("edit_file")).toBe(true);
		const diff = parseFileMutationArgs("edit_file", args);
		expect(diff).not.toBeNull();
		expect(diff?.isWrite).toBe(false);
		expect(diff?.filePath).toBe("/projects/pi-web-ui-src/server/universal/drivers/agy.ts");
		expect(diff?.stats.additions).toBe(2);
		expect(diff?.stats.deletions).toBe(1);
		expect(diff?.hunks.length).toBeGreaterThan(0);
	});

	it("write_file 正确解析 Path/Content 为新建文件视图数据", () => {
		const args = JSON.stringify({
			Path: "/tmp/demo.ts",
			Content: "line1\nline2\nline3",
		});
		expect(isFileMutationTool("write_file")).toBe(true);
		const diff = parseFileMutationArgs("write_file", args);
		expect(diff).not.toBeNull();
		expect(diff?.isWrite).toBe(true);
		expect(diff?.filePath).toBe("/tmp/demo.ts");
		expect(diff?.content).toBe("line1\nline2\nline3");
		expect(diff?.stats.additions).toBe(3);
		expect(diff?.stats.deletions).toBe(0);

		const writeHunks = buildReviewHunks(diff!);
		expect(writeHunks.length).toBe(1);
		expect(writeHunks[0].lines.map((l) => [l.type, l.newNum, l.text])).toEqual([
			["add", 1, "line1"],
			["add", 2, "line2"],
			["add", 3, "line3"],
		]);
	});

	it("ToolDiffDrawer 正确转换 edit_file FileDiffData 为审查抽屉 hunks 并定位真实文件行号", () => {
		const args = JSON.stringify({
			Path: "/tmp/sample.ts",
			Target: "const a = 1;\nconst b = 2;",
			Replacement: "const a = 1;\nconst b = 3;\nconst c = 4;",
		});
		const diff = parseFileMutationArgs("edit_file", args)!;
		const fullFile = "header1\nheader2\nconst a = 1;\nconst b = 3;\nconst c = 4;\nfooter\n";
		const startLine = findSnippetStartLine(fullFile, diff);
		expect(startLine).toBe(3);

		const hunks = buildReviewHunks(diff, (startLine ?? 1) - 1);
		expect(hunks.length).toBe(1);
		expect(hunks[0].lines.some((l) => l.type === "del" && l.text === "const b = 2;" && l.oldNum === 4)).toBe(true);
		expect(hunks[0].lines.some((l) => l.type === "add" && l.text === "const b = 3;" && l.newNum === 4)).toBe(true);
		expect(hunks[0].lines.some((l) => l.type === "add" && l.text === "const c = 4;" && l.newNum === 5)).toBe(true);
	});

	it("多段 Edits 逐 hunk 定位真实行号并正确计算旧行号偏移，未定位时留空不伪造 1", () => {
		const args = JSON.stringify({
			Path: "/root/lbrain/.lbrain/skills/demo/SKILL.md",
			Edits: [
				{
					Target: "description: 旧描述",
					Replacement: "description: 新描述\nextra: 补充行",
				},
				{
					Target: "- **旧标题**",
					Replacement: "- **新标题**",
				},
			],
		});
		const diff = parseFileMutationArgs("edit_file", args)!;
		expect(diff.hunks.length).toBe(2);

		// 定位失败（或未传文件内容）时不应伪造行号 1
		const unresolved = buildReviewHunks(diff, null);
		expect(unresolved[0].lines.every((l) => l.oldNum === undefined && l.newNum === undefined)).toBe(true);
		expect(unresolved[1].lines.every((l) => l.oldNum === undefined && l.newNum === undefined)).toBe(true);

		// 传入当前文件内容时，逐 hunk 定位到真实行号
		const fullFile = [
			"---",
			"name: demo",
			"description: 新描述",
			"extra: 补充行",
			"---",
			"",
			"正文第一段",
			"- **新标题**",
		].join("\n");
		const starts = findHunkStartLines(fullFile, diff);
		expect(starts).toEqual([3, 8]);

		const resolved = buildReviewHunks(diff, starts);
		expect(resolved[0].lines).toEqual([
			expect.objectContaining({ type: "del", oldNum: 3, text: "description: 旧描述" }),
			expect.objectContaining({ type: "add", newNum: 3, text: "description: 新描述" }),
			expect.objectContaining({ type: "add", newNum: 4, text: "extra: 补充行" }),
		]);
		// 第 1 个 hunk 净增 1 行，第 2 个 hunk 新行号为 8，对应旧行号应为 7
		expect(resolved[1].lines).toEqual([
			expect.objectContaining({ type: "del", oldNum: 7, text: "- **旧标题**" }),
			expect.objectContaining({ type: "add", newNum: 8, text: "- **新标题**" }),
		]);
		// 应正确计算各 hunk 前的省略行数（首段之前 2 行；两段之间为 8 - 5 = 3 行）
		expect(resolved[0].gapBefore).toBe(2);
		expect(resolved[0].gapOldStart).toBe(1);
		expect(resolved[0].gapNewStart).toBe(1);
		expect(resolved[1].gapBefore).toBe(3);
		expect(resolved[1].gapOldStart).toBe(4);
		expect(resolved[1].gapNewStart).toBe(5);
	});

	it("纯新增 hunk 后接下一个不连续 hunk 时仍能按新行号计算 gapBefore", () => {
		const diff = {
			toolName: "edit_file",
			language: "javascript",
			isWrite: false,
			filePath: "/tmp/demo.mjs",
			stats: { additions: 2, deletions: 0 },
			hunks: [
				{
					header: "@@ -395,0 +245,2 @@",
					lines: [
						{ type: "add" as const, newLineNum: 245, content: "function a() {}" },
						{ type: "add" as const, newLineNum: 246, content: "function b() {}" },
					],
				},
				{
					header: "@@ -395,1 +409,1 @@",
					lines: [{ type: "context" as const, oldLineNum: 395, newLineNum: 409, content: "function cleanup() {}" }],
				},
			],
		};
		const hunks = buildReviewHunks(diff);
		expect(hunks[0].gapBefore).toBe(244);
		expect(hunks[1].gapBefore).toBe(162);
		expect(hunks[1].gapNewStart).toBe(247);
	});
});

describe("工具名大小写不敏感", () => {
	it("Read/Write 首字母大写时也只显示文件名", () => {
		const args = '{"file_path":"/root/lbrain/sub/test.txt"}';
		for (const name of ["Read", "Write", "Edit"]) {
			const h = resolveToolHeadline({ name, argumentsText: args });
			expect(h?.text).toBe("test.txt");
			expect(h?.title).toBe("/root/lbrain/sub/test.txt");
		}
	});
});

describe("agy run_command 命令预览", () => {
	it("折叠时展示 CommandLine 首行", () => {
		const h = resolveToolHeadline({
			name: "run_command",
			argumentsText: JSON.stringify({ CommandLine: "sed -n 1,40p /a/b\nls", WaitMsBeforeAsync: 3000 }),
			isCollapsed: true,
		});
		expect(h?.text).toBe("sed -n 1,40p /a/b +1");
		expect(h?.prefix).toBe("$ ");
	});
});

describe("ToolDiffDrawer 尾部省略行计算", () => {
	it("已加载 fileLines 且末尾仍有未改动代码时返回精确剩余行数（忽略尾换行空串）", () => {
		const lastHunk = {
			lines: [
				{ type: "ctx" as const, oldNum: 41, newNum: 43, text: "manager.setSessionFile(path);" },
				{ type: "ctx" as const, oldNum: 42, newNum: 44, text: "}" },
			],
		};
		const fileLines = [...Array.from({ length: 247 }, (_, i) => `line ${i + 1}`), ""];
		expect(computeTrailingGap(lastHunk, fileLines)).toEqual({
			oldStart: 43,
			newStart: 45,
			count: 203,
		});
	});

	it("最后一个 hunk 已到文件末尾时返回 null", () => {
		const lastHunk = {
			lines: [{ type: "add" as const, oldNum: 9, newNum: 10, text: "end" }],
		};
		const fileLines = [...Array.from({ length: 10 }, (_, i) => `line ${i + 1}`), ""];
		expect(computeTrailingGap(lastHunk, fileLines)).toBeNull();
	});

	it("尚未加载 fileLines 时返回 count=null 以便点击按需展开", () => {
		const lastHunk = {
			lines: [{ type: "ctx" as const, oldNum: 42, newNum: 44, text: "}" }],
		};
		expect(computeTrailingGap(lastHunk, undefined)).toEqual({
			oldStart: 43,
			newStart: 45,
			count: null,
		});
	});

	it("无真实新文件行号时返回 null", () => {
		const lastHunk = {
			lines: [{ type: "add" as const, text: "no line numbers" }],
		};
		expect(computeTrailingGap(lastHunk, undefined)).toBeNull();
	});
});
