import { describe, expect, it, afterEach } from "vitest";
import express from "express";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { registerChatUploadRoutes } from "../../server/routes/chat-upload-routes";
import { resolveClientUploadPath } from "../../server/uploads";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

async function startTestServer(dataDir: string, maxBytes = 1024 * 1024) {
	const app = express();
	registerChatUploadRoutes(app, {
		dataDir,
		getChatUploadMaxBytes: () => maxBytes,
	});
	const server = await new Promise<import("node:http").Server>((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const port = (server.address() as AddressInfo).port;
	return {
		baseUrl: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

describe("chat-upload-routes", () => {
	it("uploads binary payload and saves under uploads/<clientId>/", async () => {
		const dataDir = makeTempDir("chat-upload-ok-");
		const srv = await startTestServer(dataDir, 1024 * 1024);
		try {
			const payload = Buffer.from("fake-mp4-video-bytes-0123456789");
			const res = await fetch(
				`${srv.baseUrl}/api/chat-upload?clientId=client-abc&name=${encodeURIComponent("demo video.mp4")}`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/octet-stream",
						"X-Chat-Upload": "1",
					},
					body: payload,
				},
			);
			expect(res.status).toBe(200);
			const json = (await res.json()) as { uploadPath: string; name: string; size: number };
			expect(json.size).toBe(payload.length);
			expect(json.name).toBe("demo video.mp4");
			expect(json.uploadPath).toContain(join(dataDir, "uploads", "client-abc"));
			expect(readFileSync(json.uploadPath)).toEqual(payload);

			// 同 clientId 可合法解析，跨 clientId 或超 maxBytes 被拒
			expect(resolveClientUploadPath("client-abc", json.uploadPath, dataDir)).toEqual({
				ok: true,
				abs: json.uploadPath,
				size: payload.length,
			});
			expect(resolveClientUploadPath("client-abc", json.uploadPath, dataDir, 8)).toEqual({
				ok: false,
				reason: "too_large",
				size: payload.length,
			});
			expect(resolveClientUploadPath("client-other", json.uploadPath, dataDir).ok).toBe(false);
		} finally {
			await srv.close();
		}
	});

	it("rejects missing header, wrong content-type, missing clientId, empty payload, and oversized payload", async () => {
		const dataDir = makeTempDir("chat-upload-err-");
		const srv = await startTestServer(dataDir, 16);
		try {
			const missingHeader = await fetch(`${srv.baseUrl}/api/chat-upload?clientId=c1&name=a.bin`, {
				method: "POST",
				headers: { "Content-Type": "application/octet-stream" },
				body: Buffer.from("1234"),
			});
			expect(missingHeader.status).toBe(400);

			const wrongType = await fetch(`${srv.baseUrl}/api/chat-upload?clientId=c1&name=a.bin`, {
				method: "POST",
				headers: { "Content-Type": "text/plain", "X-Chat-Upload": "1" },
				body: Buffer.from("1234"),
			});
			expect(wrongType.status).toBe(415);

			const missingClient = await fetch(`${srv.baseUrl}/api/chat-upload?name=a.bin`, {
				method: "POST",
				headers: { "Content-Type": "application/octet-stream", "X-Chat-Upload": "1" },
				body: Buffer.from("1234"),
			});
			expect(missingClient.status).toBe(400);

			const emptyBody = await fetch(`${srv.baseUrl}/api/chat-upload?clientId=c1&name=a.bin`, {
				method: "POST",
				headers: { "Content-Type": "application/octet-stream", "X-Chat-Upload": "1" },
				body: Buffer.alloc(0),
			});
			expect(emptyBody.status).toBe(400);

			const tooLarge = await fetch(`${srv.baseUrl}/api/chat-upload?clientId=c1&name=big.mp4`, {
				method: "POST",
				headers: { "Content-Type": "application/octet-stream", "X-Chat-Upload": "1" },
				body: Buffer.alloc(32, 0x41),
			});
			expect(tooLarge.status).toBe(413);
		} finally {
			await srv.close();
		}
	});

	it("rejects path traversal, file symlink escape, and clientDir symlink escape", () => {
		const dataDir = makeTempDir("chat-upload-sec-");
		const outsideDir = makeTempDir("chat-upload-outside-");
		const secretFile = join(outsideDir, "secret.txt");
		writeFileSync(secretFile, "top-secret");

		const uploadsDir = join(dataDir, "uploads");
		const clientUploadDir = join(uploadsDir, "c1");
		mkdirSync(clientUploadDir, { recursive: true });

		expect(resolveClientUploadPath("c1", join(clientUploadDir, "../other/a.txt"), dataDir).ok).toBe(false);
		expect(resolveClientUploadPath("c1", secretFile, dataDir).ok).toBe(false);

		// 1) client 目录内指向外部文件的 symlink
		const linkPath = join(clientUploadDir, "escape.bin");
		symlinkSync(secretFile, linkPath);
		expect(resolveClientUploadPath("c1", linkPath, dataDir).ok).toBe(false);

		// 2) <uploadsRoot>/<clientId> 目录本身是指向外部目录的 symlink
		const symlinkClientDir = join(uploadsDir, "c-sym");
		symlinkSync(outsideDir, symlinkClientDir);
		expect(resolveClientUploadPath("c-sym", join(symlinkClientDir, "secret.txt"), dataDir).ok).toBe(false);
	});
});
