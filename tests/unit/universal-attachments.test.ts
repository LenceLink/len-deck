import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAttachmentUiMessages,
	formatUnavailableCanvasReference,
	materializeUploads,
	scanAtMentions,
} from "../../server/domains/attachments.js";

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
