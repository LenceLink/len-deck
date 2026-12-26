import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushAttachmentWrites, initAttachmentStore } from "../../server/attachment-store.js";
import type { UiMessage } from "../../server/protocol.js";
import { externalizeMessageImages, externalizeUiMessageImages } from "../../server/universal/media-externalize.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";

function makeImageBytes(size: number): Buffer {
	const buf = Buffer.alloc(size);
	for (let i = 0; i < size; i++) buf[i] = (i * 31 + 7) & 0xff;
	return buf;
}

function makeDataUrl(bytes: Buffer, mime = "image/png"): string {
	return `data:${mime};base64,${bytes.toString("base64")}`;
}

function makeUserImageMessage(dataUrl: string, mimeType = "image/png"): UiMessage {
	return {
		id: "msg-user-image",
		role: "user",
		content: [
			{ type: "text", text: "看看这张图" },
			{ type: "image", dataUrl, mimeType },
		],
	};
}

describe("universal 会话图片外置", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-universal-media-"));
		initAttachmentStore(tempDir);
	});

	afterEach(async () => {
		await flushAttachmentWrites();
		vi.doUnmock("../../server/attachment-store.js");
		vi.resetModules();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("大于等于 32KB 的图片（user 与 custom/file 卡片）外置为 /api/attachment/<hash> 且落盘一致", async () => {
		const bytes = makeImageBytes(40 * 1024);
		const dataUrl = makeDataUrl(bytes);
		const expectedHash = createHash("sha256").update(bytes).digest("hex");

		const userMsg = makeUserImageMessage(dataUrl);
		const userOut = externalizeMessageImages(userMsg);
		expect(userOut).not.toBe(userMsg);
		expect(userMsg.content[1]).toMatchObject({ dataUrl, mimeType: "image/png" });
		const userImage = userOut.content[1] as { type: string; dataUrl?: string; mimeType?: string };
		expect(userImage.dataUrl).toBe(`/api/attachment/${expectedHash}`);
		expect(userImage.mimeType).toBe("image/png");

		const customMsg: UiMessage = {
			id: "msg-custom-file",
			role: "custom",
			customType: "file",
			content: [
				{ type: "text", text: "附件卡片" },
				{ type: "image", dataUrl, mimeType: "image/png" },
			],
		};
		const customOut = externalizeMessageImages(customMsg);
		expect(customOut).not.toBe(customMsg);
		const customImage = customOut.content[1] as { type: string; dataUrl?: string; mimeType?: string };
		expect(customImage.dataUrl).toMatch(/^\/api\/attachment\/[a-f0-9]{64}$/);
		expect(customImage.dataUrl).toBe(`/api/attachment/${expectedHash}`);
		expect(customImage.mimeType).toBe("image/png");

		await flushAttachmentWrites();
		const filePath = join(tempDir, "attachments", `${expectedHash}.png`);
		expect(existsSync(filePath)).toBe(true);
		expect(readFileSync(filePath).equals(bytes)).toBe(true);
	});

	it("小图与已是 /api/attachment 的图片原样保留并返回原消息引用", () => {
		const smallBytes = makeImageBytes(1024);
		const smallMsg = makeUserImageMessage(makeDataUrl(smallBytes));
		const smallOut = externalizeUiMessageImages([smallMsg]);
		expect(smallOut[0]).toBe(smallMsg);
		expect((smallOut[0].content[1] as { dataUrl?: string }).dataUrl).toBe(makeDataUrl(smallBytes));

		const externalUrl = `/api/attachment/${createHash("sha256")
			.update(makeImageBytes(64 * 1024))
			.digest("hex")}`;
		const alreadyMsg = makeUserImageMessage(externalUrl);
		const alreadyOut = externalizeMessageImages(alreadyMsg);
		expect(alreadyOut).toBe(alreadyMsg);
		expect((alreadyOut.content[1] as { dataUrl?: string }).dataUrl).toBe(externalUrl);
	});

	it("同一未变 UiMessage 连续调用返回相同外置对象引用", () => {
		const bytes = makeImageBytes(48 * 1024);
		const msg = makeUserImageMessage(makeDataUrl(bytes));

		const first = externalizeUiMessageImages([msg]);
		const second = externalizeUiMessageImages([msg]);
		expect(first[0]).toBe(second[0]);
		expect(first[0]).not.toBe(msg);
		expect(first[0].content).toBe(second[0].content);
	});

	it("流式消息 content 追加新块后更新外置结果，不被旧缓存遮蔽", () => {
		const firstBytes = makeImageBytes(36 * 1024);
		const secondBytes = makeImageBytes(40 * 1024);
		const msg = makeUserImageMessage(makeDataUrl(firstBytes));

		const before = externalizeMessageImages(msg);
		expect(before.content).toHaveLength(2);

		const secondDataUrl = makeDataUrl(secondBytes);
		msg.content.push({ type: "image", dataUrl: secondDataUrl, mimeType: "image/png" });
		const after = externalizeMessageImages(msg);
		expect(after).not.toBe(before);
		expect(after.content).toHaveLength(3);
		const appended = after.content[2] as { dataUrl?: string; mimeType?: string };
		expect(appended.dataUrl).toMatch(/^\/api\/attachment\/[a-f0-9]{64}$/);
		expect(appended.mimeType).toBe("image/png");
		expect(appended.dataUrl).not.toBe(secondDataUrl);
		expect((msg.content[2] as { dataUrl?: string }).dataUrl).toBe(secondDataUrl);
	});

	it("AttachmentStore 未初始化或写入异常时安全降级回原 dataUrl", async () => {
		const bytes = makeImageBytes(40 * 1024);
		const dataUrl = makeDataUrl(bytes);

		vi.resetModules();
		const freshUninitialized = await import("../../server/universal/media-externalize.js");
		const uninitMsg = makeUserImageMessage(dataUrl);
		const uninitOut = freshUninitialized.externalizeMessageImages(uninitMsg);
		expect(uninitOut).toBe(uninitMsg);
		expect((uninitOut.content[1] as { dataUrl?: string }).dataUrl).toBe(dataUrl);

		vi.resetModules();
		vi.doMock("../../server/attachment-store.js", () => ({
			saveAttachmentSync: () => {
				throw new Error("disk full");
			},
		}));
		const freshFailing = await import("../../server/universal/media-externalize.js");
		const failMsg = makeUserImageMessage(dataUrl);
		expect(() => freshFailing.externalizeMessageImages(failMsg)).not.toThrow();
		const failOut = freshFailing.externalizeMessageImages(failMsg);
		expect(failOut).toBe(failMsg);
		expect((failOut.content[1] as { dataUrl?: string }).dataUrl).toBe(dataUrl);
	});

	it("UniversalSessionStore 落盘前自动外置大图，且加载旧内联文件时异步回写瘦身", async () => {
		const bytes = makeImageBytes(48 * 1024);
		const dataUrl = makeDataUrl(bytes);
		const expectedHash = createHash("sha256").update(bytes).digest("hex");
		const expectedUrl = `/api/attachment/${expectedHash}`;
		const store = new UniversalSessionStore(join(tempDir, "universal-sessions"), "agy");
		const cwd = join(tempDir, "proj");
		mkdirSync(cwd, { recursive: true });

		// 1. 新保存会话：落盘 JSON 内不再残留 base64 dataUrl
		await store.saveConversation(cwd, {
			id: "uconv-save-ext",
			engine: "agy",
			cwd,
			title: "保存外置测试",
			createdAt: 1000,
			updatedAt: 2000,
			messages: [makeUserImageMessage(dataUrl)],
		});
		await store.flush();
		await flushAttachmentWrites();
		const savedFile = (store as any).convPath(cwd, "uconv-save-ext") as string;
		const savedRaw = readFileSync(savedFile, "utf-8");
		expect(savedRaw).not.toContain("data:image/png;base64,");
		expect(savedRaw).toContain(expectedUrl);

		// 2. 旧版历史 JSON（仍含内联 base64）：loadConversationAsync 返回已外置数据并异步写回磁盘瘦身
		const legacyFile = (store as any).convPath(cwd, "uconv-legacy-inline") as string;
		writeFileSync(
			legacyFile,
			JSON.stringify({
				id: "uconv-legacy-inline",
				engine: "agy",
				cwd,
				title: "旧内联文件",
				createdAt: 1000,
				updatedAt: 2000,
				messages: [makeUserImageMessage(dataUrl)],
			}),
			"utf-8",
		);
		const loaded = await store.loadConversationAsync(cwd, "uconv-legacy-inline");
		expect(loaded).not.toBeNull();
		expect((loaded!.messages[0].content[1] as { dataUrl?: string }).dataUrl).toBe(expectedUrl);
		await store.flush();
		await flushAttachmentWrites();
		const rewrittenRaw = readFileSync(legacyFile, "utf-8");
		expect(rewrittenRaw).not.toContain("data:image/png;base64,");
		expect(rewrittenRaw).toContain(expectedUrl);
	});
});
