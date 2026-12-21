/**
 * 聊天大附件 HTTP 二进制上传端点。
 *
 * 解决大文件（如视频/压缩包）经由 WebSocket 单帧 base64 传输在弱网或代理下容易断连的问题：
 * 前端点击发送前先通过 `POST /api/chat-upload?clientId=...&name=...` 上传二进制流，
 * 服务端流式落盘到 `<dataDir>/uploads/<clientId>/` 并返回 `uploadPath`，再走轻量 WS `prompt` 帧。
 */
import type { Express, Request, Response } from "express";
import { createWriteStream } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { publishFileExclusiveSync } from "../atomic-file.js";
import { resolveDataDir } from "../data-dir.js";
import { CLIENT_ID_PATTERN, resolveClientUploadPath, uploadsRoot } from "../uploads.js";
import { createLogger } from "../logger.js";

export { resolveClientUploadPath };

const MAX_CONCURRENT_CHAT_UPLOADS = 4;
const MAX_INFLIGHT_CHAT_UPLOAD_BYTES = 200 * 1024 * 1024;

const uploadLog = createLogger("chat-upload");

export interface ChatUploadRouteOptions {
	dataDir?: string;
	getChatUploadMaxBytes: (clientId: string) => number;
}

function sanitizeUploadName(name: string): string | null {
	const base = name.split(/[\\/]/).pop() ?? "";
	if (!base || base === "." || base === "..") return null;
	return base.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 80) || "file";
}

export function registerChatUploadRoutes(app: Express, opts: ChatUploadRouteOptions): void {
	let activeUploads = 0;
	let inflightBytes = 0;

	app.post("/api/chat-upload", async (req: Request, res: Response) => {
		// 强制二进制 Content-Type + 自定义头，阻断浏览器 CORS 简单请求 CSRF
		if (req.header("x-chat-upload") !== "1") {
			res.status(400).json({ error: "Missing X-Chat-Upload header", code: "MISSING_UPLOAD_HEADER" });
			return;
		}
		if (!req.is("application/octet-stream")) {
			res.status(415).json({ error: "Expected application/octet-stream", code: "UNSUPPORTED_MEDIA_TYPE" });
			return;
		}

		const clientId = typeof req.query.clientId === "string" ? req.query.clientId.trim() : "";
		if (!CLIENT_ID_PATTERN.test(clientId)) {
			res.status(400).json({ error: "Invalid clientId", code: "INVALID_CLIENT_ID" });
			return;
		}
		const rawName = typeof req.query.name === "string" ? req.query.name.trim() : "";
		const displayName = sanitizeUploadName(rawName || "file");
		if (!displayName) {
			res.status(400).json({ error: "Invalid file name", code: "INVALID_FILE_NAME" });
			return;
		}

		const maxBytes = Math.max(1, opts.getChatUploadMaxBytes(clientId));
		const contentLengthHeader = req.header("content-length");
		const declaredLen = contentLengthHeader ? Number(contentLengthHeader) : Number.NaN;
		if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
			const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
			res.status(413).json({
				error: `File too large (${(declaredLen / (1024 * 1024)).toFixed(1)} MB > ${limitMb} MB limit)`,
				code: "FILE_TOO_LARGE",
			});
			return;
		}

		if (activeUploads >= MAX_CONCURRENT_CHAT_UPLOADS) {
			res.status(429).json({ error: "Too many concurrent uploads, please retry", code: "UPLOAD_BUSY" });
			return;
		}

		const dataDir = opts.dataDir ?? resolveDataDir();
		const dir = join(uploadsRoot(dataDir), clientId);
		const dest = join(dir, `${Date.now()}-${randomUUID()}-${displayName}`);
		const temp = `${dest}.${randomUUID()}.upload`;

		activeUploads += 1;
		let trackedBytes = 0;
		let totalBytes = 0;
		let streamClosed = false;
		let ws: ReturnType<typeof createWriteStream> | null = null;

		const releaseBudget = () => {
			if (streamClosed) return;
			streamClosed = true;
			activeUploads = Math.max(0, activeUploads - 1);
			inflightBytes = Math.max(0, inflightBytes - trackedBytes);
			trackedBytes = 0;
		};

		const cleanupTemp = async () => {
			try {
				await unlink(temp);
			} catch {
				// 临时文件可能尚未创建或已发布，忽略
			}
		};

		try {
			await mkdir(dir, { recursive: true });
			ws = createWriteStream(temp, { flags: "wx", mode: 0o600 });

			for await (const rawChunk of req) {
				const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
				totalBytes += chunk.length;
				if (totalBytes > maxBytes) {
					ws.destroy();
					await cleanupTemp();
					const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
					res.status(413).json({
						error: `File too large (> ${limitMb} MB limit)`,
						code: "FILE_TOO_LARGE",
					});
					return;
				}
				if (inflightBytes + chunk.length > MAX_INFLIGHT_CHAT_UPLOAD_BYTES) {
					ws.destroy();
					await cleanupTemp();
					res.status(429).json({ error: "Server upload bandwidth busy, please retry", code: "UPLOAD_BUSY" });
					return;
				}
				inflightBytes += chunk.length;
				trackedBytes += chunk.length;
				if (!ws.write(chunk)) {
					await new Promise<void>((resolveWrite, rejectWrite) => {
						ws!.once("drain", resolveWrite);
						ws!.once("error", rejectWrite);
					});
				}
			}

			await new Promise<void>((resolveEnd, rejectEnd) => {
				ws!.once("finish", resolveEnd);
				ws!.once("error", rejectEnd);
				ws!.end();
			});

			if (totalBytes === 0) {
				await cleanupTemp();
				res.status(400).json({ error: "Empty upload payload", code: "EMPTY_FILE" });
				return;
			}

			publishFileExclusiveSync(temp, dest);
			await cleanupTemp();

			res.json({
				uploadPath: dest,
				name: displayName,
				size: totalBytes,
			});
		} catch (err) {
			if (ws && !ws.destroyed) ws.destroy();
			await cleanupTemp();
			console.error("[chat-upload] failed to save uploaded file:", err);
			uploadLog.error("chat_upload_failed", {
				clientId,
				name: displayName,
				bytes: totalBytes,
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
			if (!res.headersSent) {
				res.status(500).json({ error: "Upload failed on server", code: "UPLOAD_FAILED" });
			}
		} finally {
			releaseBudget();
		}
	});
}
