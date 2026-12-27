import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildAttachmentUiMessagesWithIds,
	createAttachmentUiMessages,
	describeCliAttachment,
	formatUnavailableCanvasReference,
	materializeUploads,
	normalizeCliPromptAttachmentMessages,
	parseCliPromptAttachments,
	scanAtMentions,
} from "../../server/domains/attachments.js";
import type { PromptAttachment, UiMessage } from "../../server/protocol.js";
import { resetUniversalStoreCacheForTests, UniversalSessionStore } from "../../server/universal/session-store.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

describe("uploads for native CLI engines", () => {
	it("persists browser uploads under the client upload dir and shows a file card", () => {
		const dataDir = fs.mkdtempSync(join(tmpdir(), "pi-univ-uploads-"));
		dirs.push(dataDir);
		const [att] = materializeUploads(
			[{ path: "", name: "notes.txt", fileData: Buffer.from("hello").toString("base64"), mimeType: "text/plain" }],
			{ clientId: "c1", dataDir },
		);
		expect(att.fileData).toBeUndefined();
		expect(att.uploadPath).toContain(join(dataDir, "uploads", "c1"));
		expect(fs.readFileSync(att.uploadPath!, "utf8")).toBe("hello");
		const [card] = createAttachmentUiMessages([att], 1);
		expect(card.details).toMatchObject({ name: "notes.txt", path: att.uploadPath, mode: "reference" });
	});

	it("keeps small supported images inline, turns oversized/unsupported ones into files", () => {
		const dataDir = fs.mkdtempSync(join(tmpdir(), "pi-univ-uploads-"));
		dirs.push(dataDir);
		const small = {
			path: "",
			name: "s.png",
			imageData: `data:image/png;base64,${Buffer.alloc(10).toString("base64")}`,
		};
		const big = { path: "", name: "b.png", imageData: `data:image/png;base64,${Buffer.alloc(100).toString("base64")}` };
		const bmp = { path: "", name: "x.bmp", imageData: `data:image/bmp;base64,${Buffer.alloc(10).toString("base64")}` };
		const out = materializeUploads([small, big, bmp], { clientId: "c1", dataDir, maxInlineImageBytes: 50 });
		expect(out[0]).toEqual(small);
		expect(out[1].imageData).toBeUndefined();
		expect(fs.statSync(out[1].uploadPath!).size).toBe(100);
		expect(out[2].uploadPath).toMatch(/x\.bmp$/);
	});

	it("resolves relative upload paths and drops ones escaping the uploads root", () => {
		const dataDir = fs.mkdtempSync(join(tmpdir(), "pi-univ-uploads-"));
		dirs.push(dataDir);
		const out = materializeUploads(
			[
				{ path: "", uploadPath: "c1/1-a.txt", name: "a.txt" },
				{ path: "", uploadPath: "../../etc/passwd", name: "p" },
			],
			{ clientId: "c1", dataDir },
		);
		expect(out[0].uploadPath).toBe(join(dataDir, "uploads", "c1", "1-a.txt"));
		expect(out[1].uploadPath).toBeUndefined();
	});

	it("drops upload paths belonging to another client even inside the uploads root", () => {
		const dataDir = fs.mkdtempSync(join(tmpdir(), "pi-univ-uploads-"));
		dirs.push(dataDir);
		const out = materializeUploads(
			[
				{ path: "", uploadPath: "c1/1-a.txt", name: "a.txt" },
				{ path: "", uploadPath: "c2/1-b.txt", name: "b.txt" },
				{ path: "", uploadPath: "c1-other/1-c.txt", name: "c.txt" },
			],
			{ clientId: "c1", dataDir },
		);
		expect(out[0].uploadPath).toBe(join(dataDir, "uploads", "c1", "1-a.txt"));
		expect(out[1].uploadPath).toBeUndefined();
		expect(out[2].uploadPath).toBeUndefined();
	});
});

const dirs: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("canvas attachments in other engines", () => {
	it("preserves canvas identity and reports unavailable tooling without probing a file", () => {
		const exists = vi.spyOn(fs, "existsSync");
		const stat = vi.spyOn(fs, "statSync");
		const att = { mode: "canvas" as const, path: "build.png", name: 'Build "UI" & <test>' };
		const messages = createAttachmentUiMessages([att], 123);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatchObject({
			timestamp: 123,
			customType: "file",
			details: { mode: "canvas", path: att.path, name: att.name, title: att.name },
		});
		expect(messages[0].content).toEqual([{ type: "text", text: formatUnavailableCanvasReference(att) }]);
		expect(formatUnavailableCanvasReference(att)).toContain("Canvas tooling is unavailable");
		expect(formatUnavailableCanvasReference(att)).toContain("&quot;UI&quot; &amp; &lt;test&gt;");
		expect(exists).not.toHaveBeenCalled();
		expect(stat).not.toHaveBeenCalled();
	});

	it.each(["Plan", "Plan with spaces", "Plan.v2+test"])(
		"skips the canvas display mention %s but still detects other files",
		(name) => {
			const cwd = fs.mkdtempSync(join(tmpdir(), "pi-canvas-mention-"));
			dirs.push(cwd);
			fs.writeFileSync(join(cwd, name), "secret");
			fs.writeFileSync(join(cwd, name.split(" ")[0]), "secret");
			fs.writeFileSync(join(cwd, "other.txt"), "other");
			const result = scanAtMentions(`@${name} @other.txt`, cwd, [], [{ mode: "canvas", path: "graph-1", name }]);
			expect(result.detectedAttachments).toEqual([{ path: "other.txt", name: "other.txt", mode: "reference" }]);
		},
	);

	it("resolves relative folder and file attachments against cwd with folder type and file size", () => {
		const cwd = fs.mkdtempSync(join(tmpdir(), "pi-att-cwd-"));
		dirs.push(cwd);
		fs.mkdirSync(join(cwd, "doc"));
		fs.writeFileSync(join(cwd, "notes.md"), "hello world");

		const cards = createAttachmentUiMessages(
			[
				{ path: "doc", name: "doc", mode: "reference" },
				{ path: "notes.md", name: "notes.md", mode: "reference" },
			],
			456,
			cwd,
		);
		expect(cards).toHaveLength(2);
		expect(cards[0]).toMatchObject({
			content: [{ type: "text", text: '<folder path="doc" />' }],
			details: { name: "doc", path: "doc", mode: "reference", isDir: true, type: "folder" },
		});
		expect((cards[0].details as { size?: number }).size).toBeUndefined();
		expect(cards[1]).toMatchObject({
			content: [{ type: "text", text: '<file path="notes.md" />' }],
			details: { name: "notes.md", path: "notes.md", mode: "reference", isDir: false, size: 11 },
		});
	});
});

describe("parseCliPromptAttachments", () => {
	it("拆解 [Attachments] 区块并还原 quote / 文件引用 / 上传文件 / 画布 / 终端 / 网页", () => {
		const attachments: PromptAttachment[] = [
			{
				path: "",
				mode: "quote",
				quote: { text: "被引用的话\n第二行", messageId: "m1", role: "assistant" },
			},
			{ path: "src/app.ts", name: "app.ts", mode: "lines", lines: { start: 3, end: 9 } },
			{ path: "src/util.ts", name: "util.ts", mode: "reference" },
			{ path: "", uploadPath: "/tmp/a.txt", name: "a.txt", mode: "reference" },
			{ path: "graph-1", name: 'Build "UI" & <test>', mode: "canvas" },
			{ path: "", name: "zsh", mode: "terminal" },
			{ path: "https://example.com/a", mode: "page" },
		];
		const notes = attachments
			.map((att) => describeCliAttachment(att))
			.filter((line): line is string => typeof line === "string" && line.length > 0);
		const raw = `这个效果是啥\n\n[Attachments]\n${notes.join("\n")}`;
		const parsed = parseCliPromptAttachments(raw);
		expect(parsed.text).toBe("这个效果是啥");
		expect(parsed.attachments).toHaveLength(attachments.length);
		expect(parsed.attachments[0]).toMatchObject({
			mode: "quote",
			quote: { text: "被引用的话\n第二行", messageId: "", role: "" },
		});
		expect(parsed.attachments[1]).toMatchObject({
			path: "src/app.ts",
			mode: "lines",
			lines: { start: 3, end: 9 },
		});
		expect(parsed.attachments[2]).toMatchObject({ path: "src/util.ts", mode: "reference" });
		expect(parsed.attachments[3]).toMatchObject({
			uploadPath: "/tmp/a.txt",
			name: "a.txt",
			mode: "reference",
		});
		expect(parsed.attachments[4]).toMatchObject({
			path: "graph-1",
			name: 'Build "UI" & <test>',
			mode: "canvas",
		});
		expect(parsed.attachments[5]).toMatchObject({ name: "zsh", mode: "terminal" });
		expect(parsed.attachments[6]).toMatchObject({ path: "https://example.com/a", mode: "page" });
	});

	it("用户正文里的 [Attachments] 非合法说明段不拆分", () => {
		const raw = "看下这个\n\n[Attachments]\n随便写点什么";
		expect(parseCliPromptAttachments(raw)).toEqual({ text: raw, attachments: [] });
	});

	it("空正文纯附件也能拆出附件卡片", () => {
		const raw = "[Attachments]\n<quote>\n只有引用\n</quote>";
		const parsed = parseCliPromptAttachments(raw);
		expect(parsed.text).toBe("");
		expect(parsed.attachments[0]).toMatchObject({ mode: "quote", quote: { text: "只有引用" } });
	});
});

describe("normalizeCliPromptAttachmentMessages", () => {
	it("把旧版写进用户正文的 [Attachments] 拆回纯正文 + 确定性附件卡片，重复执行幂等", () => {
		const messages: UiMessage[] = [
			{
				id: "agy-wakeup-u-88",
				role: "user",
				content: [{ type: "text", text: "这个效果是啥\n\n[Attachments]\n<quote>\n现在能校验\n</quote>" }],
				timestamp: 1000,
			},
			{ id: "agy-wakeup-a-89", role: "assistant", content: [{ type: "text", text: "回复" }], timestamp: 2000 },
		];
		const first = normalizeCliPromptAttachmentMessages(messages);
		expect(first.changed).toBe(true);
		expect(first.messages.map((m) => m.id)).toEqual(["agy-wakeup-u-88", "agy-wakeup-u-88-att-0", "agy-wakeup-a-89"]);
		expect(first.messages[0].content).toEqual([{ type: "text", text: "这个效果是啥" }]);
		expect(first.messages[1]).toMatchObject({
			role: "custom",
			customType: "file",
			details: { mode: "quote", quote: { text: "现在能校验", messageId: "", role: "" } },
		});
		const second = normalizeCliPromptAttachmentMessages(first.messages);
		expect(second.changed).toBe(false);
		expect(second.messages).toHaveLength(first.messages.length);
	});

	it("buildAttachmentUiMessagesWithIds 产出稳定 ID 的卡片", () => {
		const cards = buildAttachmentUiMessagesWithIds([{ path: "src/a.ts", name: "a.ts", mode: "reference" }], {
			timestamp: 123,
			idPrefix: "agy-u-5-att",
		});
		expect(cards).toHaveLength(1);
		expect(cards[0]).toMatchObject({
			id: "agy-u-5-att-0",
			role: "custom",
			customType: "file",
			timestamp: 123,
			details: { name: "a.ts", path: "src/a.ts", mode: "reference" },
		});
	});
});

describe("UniversalSessionStore 历史消息归一化", () => {
	it("冷读旧会话时把正文里的 [Attachments] 拆成纯正文 + 附件卡片并回写磁盘", async () => {
		const dataDir = fs.mkdtempSync(join(tmpdir(), "pi-store-att-"));
		dirs.push(dataDir);
		const cwd = join(dataDir, "proj");
		const conv = {
			id: "uconv-1798310040171-b82a2345",
			title: "历史会话",
			engine: "agy-q",
			createdAt: 1,
			updatedAt: 1,
			isEphemeral: false,
			messages: [
				{
					id: "agy-wakeup-u-88",
					role: "user",
					content: [{ type: "text", text: "这个效果是啥\n\n[Attachments]\n<quote>\n现在能校验\n</quote>" }],
					timestamp: 1000,
				},
			],
		};
		const writer = new UniversalSessionStore(dataDir, "agy-q");
		await writer.saveConversation(cwd, conv as unknown as UniversalConversation);
		// 模拟服务重启后的冷读：清掉进程内缓存，强制从磁盘解析
		resetUniversalStoreCacheForTests();

		const store = new UniversalSessionStore(dataDir, "agy-q");
		const loaded = store.loadConversation(cwd, conv.id);
		expect(loaded?.messages.map((m) => m.id)).toEqual(["agy-wakeup-u-88", "agy-wakeup-u-88-att-0"]);
		expect(loaded?.messages[0].content).toEqual([{ type: "text", text: "这个效果是啥" }]);
		expect(loaded?.messages[1]).toMatchObject({
			role: "custom",
			customType: "file",
			details: { mode: "quote", quote: { text: "现在能校验", messageId: "", role: "" } },
		});

		await store.flush();
		resetUniversalStoreCacheForTests();
		const reloaded = new UniversalSessionStore(dataDir, "agy-q").loadConversation(cwd, conv.id);
		expect(reloaded?.messages.map((m) => m.id)).toEqual(["agy-wakeup-u-88", "agy-wakeup-u-88-att-0"]);
		expect(reloaded?.messages[0].content).toEqual([{ type: "text", text: "这个效果是啥" }]);
	});
});

describe("scanAtMentions ignores markdown code spans and fences", () => {
	it("skips @file and @skill inside inline code and fenced code blocks while keeping plain mentions", () => {
		const cwd = fs.mkdtempSync(join(tmpdir(), "pi-mention-code-"));
		dirs.push(cwd);
		fs.writeFileSync(join(cwd, "README.md"), "# readme");
		fs.writeFileSync(join(cwd, "real.txt"), "real");
		const skills = [
			{ name: "skill:demo", description: "demo", filePath: join(cwd, "SKILL.md"), dirPath: cwd },
			{ name: "skill:active", description: "active", filePath: join(cwd, "ACTIVE.md"), dirPath: cwd },
		];

		const text = [
			"- `看 @README.md 与 @skill:demo`",
			"``嵌套 `@README.md` 文本``",
			"```md",
			"示例 @README.md 和 @skill:demo",
			"```",
			"~~~txt",
			"另一个 @README.md",
			"~~~",
			"真正引用 @real.txt 与 @skill:active",
		].join("\n");

		const result = scanAtMentions(text, cwd, skills, []);
		expect(result.detectedAttachments).toEqual([{ path: "real.txt", name: "real.txt", mode: "reference" }]);
		expect(result.detectedSkills.map((s) => s.name)).toEqual(["skill:active"]);
	});
});
