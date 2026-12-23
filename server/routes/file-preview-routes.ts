import { open as fsOpen, readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, resolve, sep } from "node:path";
import type { Express } from "express";
import { findAttachment } from "../attachment-store.js";
import { isAbsoluteWirePath, wireToAbs } from "../files-service.js";
import { isOfficeFile, OFFICE_MAX_FILE_BYTES, unzipFiles } from "../office-parse.js";
import { isRemoteWorkspaceUri, serveRemoteWorkspaceFile, type RemoteSshService } from "../remote-ssh-service.js";
import { getAgyCliDataDirs } from "../domains/agy-magpie-route.js";
import { createLogger } from "../logger.js";

const previewLog = createLogger("file-preview");

export interface FilePreviewRouteDeps {
	defaultCwd: string;
	getClientRoot: (clientId: string) => string | undefined;
	getRemoteSshService: () => RemoteSshService;
	resolveWorkspacePath: (root: string, rel: string) => { abs: string } | null;
}

function splatParam(req: { params: unknown }): string {
	const v = (req.params as unknown as Record<string, string | string[] | undefined>).splat;
	if (Array.isArray(v)) return v.join("/");
	return String(v ?? "");
}

/**
 * 注册文件下载、附件读取、后台任务日志只读查看、Office 内嵌媒体与沙箱预览路由。
 */
export function registerFilePreviewRoutes(app: Express, deps: FilePreviewRouteDeps): void {
	const { defaultCwd, getClientRoot, getRemoteSshService, resolveWorkspacePath } = deps;

	app.use(["/api/file", "/api/attachment/:hash", "/api/preview"], (req, res, next) => {
		// 沙箱 CSP 只给最小权限：允许脚本时也只是 sandbox allow-scripts，绝不追加 allow-same-origin（见 docs/architecture-attachments.md）。
		res.setHeader("Content-Security-Policy", req.query.allowJs === "1" ? "sandbox allow-scripts" : "sandbox");
		res.setHeader("X-Content-Type-Options", "nosniff");
		next();
	});

	app.get("/api/attachment/:hash", async (req, res) => {
		try {
			const hash = String(req.params.hash ?? "").trim();
			const hit = await findAttachment(hash);
			if (!hit) {
				res.status(404).end("attachment not found");
				return;
			}
			res.setHeader("Content-Type", hit.mimeType);
			res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
			res.sendFile(hit.filePath, { dotfiles: "allow" }, (err) => {
				if (!err) return;
				if (!res.headersSent) res.status((err as { statusCode?: number }).statusCode ?? 500).end();
				else res.destroy(err);
			});
		} catch (err) {
			previewLog.warn("attachment_preview_failed", {
				hash: String(req.params.hash ?? "").slice(0, 128),
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
			res.status(500).end((err as Error).message);
		}
	});

	app.get("/api/file", async (req, res) => {
		try {
			const raw = typeof req.query.path === "string" ? req.query.path : "";
			const cid = typeof req.query.clientId === "string" ? req.query.clientId : "";
			const root = (cid ? getClientRoot(cid) : undefined) ?? defaultCwd;
			if (isRemoteWorkspaceUri(root)) {
				await serveRemoteWorkspaceFile(
					req,
					res,
					root,
					raw,
					{ isDownload: req.query.download === "1", allowAllTypes: true },
					getRemoteSshService(),
				);
				return;
			}
			const absWire = isAbsoluteWirePath(raw);
			let abs: string;
			if (absWire) {
				abs = wireToAbs(raw);
			} else {
				const wp = resolveWorkspacePath(root, raw);
				if (!wp) {
					res.status(400).end("path outside workspace");
					return;
				}
				abs = wp.abs;
			}
			const name = basename(abs);
			const isDownload = req.query.download === "1";
			const st = await stat(abs);
			if (!st.isFile()) {
				res.status(400).end("not a file");
				return;
			}
			if (isDownload) {
				res.download(abs, name, { dotfiles: "allow" });
			} else {
				res.sendFile(abs, { dotfiles: "allow" });
			}
		} catch {
			res.status(404).end("not found");
		}
	});

	// 只读读取后台任务日志尾部（严格限制在 agy tasks 目录或临时目录的 task/pi-bg 日志文件内）
	app.get("/api/bg-task-log", async (req, res) => {
		try {
			const rawPath = typeof req.query.path === "string" ? req.query.path.trim() : "";
			const rawTaskId = typeof req.query.taskId === "string" ? req.query.taskId.trim() : "";
			const maxLines = Math.min(200, Math.max(10, Number(req.query.lines) || 60));

			// 官方目录与 Magpie 隔离目录（.gemini-magpie）的 brain 均需放行，否则双路路由模型的任务日志会被误拒
			const brainRoots = [
				...getAgyCliDataDirs(homedir()).map((dir) => resolve(dir, "brain")),
				resolve(homedir(), ".gemini", "antigravity", "brain"),
			];
			let targetPath = "";
			if (rawPath && /\.log$/i.test(rawPath)) {
				targetPath = resolve(rawPath);
			} else if (/^[a-zA-Z0-9_-]+\/task-[a-zA-Z0-9_-]+$/.test(rawTaskId)) {
				const [sid, tid] = rawTaskId.split("/");
				const candidates = brainRoots.map((root) => resolve(root, sid, ".system_generated", "tasks", `${tid}.log`));
				targetPath = candidates[0]!;
				for (const candidate of candidates) {
					const ok = await stat(candidate)
						.then((s) => s.isFile())
						.catch(() => false);
					if (ok) {
						targetPath = candidate;
						break;
					}
				}
			} else if (rawPath) {
				targetPath = resolve(rawPath);
			} else {
				res.status(400).json({ error: "missing path or valid taskId" });
				return;
			}

			const realTarget = await realpath(targetPath).catch(() => "");
			if (!realTarget) {
				res.json({ exists: false, lines: [], totalBytes: 0, updatedAt: 0 });
				return;
			}
			const realBrains = await Promise.all(brainRoots.map((root) => realpath(root).catch(() => root)));
			const realTmp = await realpath(tmpdir()).catch(() => tmpdir());
			const fileName = basename(realTarget);
			const inBrain =
				realBrains.some((root) => realTarget.startsWith(root + sep)) && /^task-[a-zA-Z0-9._-]+\.log$/i.test(fileName);
			const inSafeExecJobs = realTarget.includes(`${sep}.safe-exec${sep}jobs${sep}`) && /\.log$/i.test(fileName);
			const inTmp = realTarget.startsWith(realTmp + sep) && /\.log$/i.test(fileName);
			if (!inBrain && !inSafeExecJobs && !inTmp) {
				console.warn(`[bg-task-log] blocked path: ${realTarget}`);
				res.status(403).json({ error: `path not allowed (${fileName})` });
				return;
			}

			const st = await stat(realTarget);
			if (!st.isFile()) {
				res.status(400).json({ error: "not a file" });
				return;
			}
			const maxBytes = 32 * 1024;
			const readBytes = Math.min(st.size, maxBytes);
			const offset = Math.max(0, st.size - readBytes);
			let text = "";
			if (readBytes > 0) {
				const fh = await fsOpen(realTarget, "r");
				try {
					const buf = Buffer.allocUnsafe(readBytes);
					await fh.read(buf, 0, readBytes, offset);
					text = buf.toString("utf8");
				} finally {
					await fh.close();
				}
			}
			const rawLines = text.replace(/\r\n/g, "\n").split("\n");
			if (offset > 0 && rawLines.length > 1) rawLines.shift();
			while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
			const lines = rawLines.slice(-maxLines);
			res.json({ exists: true, lines, totalBytes: st.size, updatedAt: st.mtimeMs });
		} catch (err) {
			previewLog.warn("bg_task_log_failed", {
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
			res.status(500).json({ error: (err as Error).message });
		}
	});

	app.get("/api/office-media", async (req, res) => {
		try {
			const rawPath = typeof req.query.path === "string" ? req.query.path : "";
			const media = typeof req.query.media === "string" ? req.query.media : "";
			if (!rawPath || !media) {
				res.status(400).end("missing path or media");
				return;
			}
			if (!/^image\d+\.(png|jpe?g|webp|gif|svg|bmp)$/i.test(media)) {
				res.status(400).end("invalid media name");
				return;
			}
			const cid = typeof req.query.clientId === "string" ? req.query.clientId : "";
			const root = (cid ? getClientRoot(cid) : undefined) ?? defaultCwd;
			const absWire = isAbsoluteWirePath(rawPath);
			let abs: string;
			if (absWire) {
				abs = wireToAbs(rawPath);
			} else {
				const wp = resolveWorkspacePath(root, rawPath);
				if (!wp) {
					res.status(400).end("path outside workspace");
					return;
				}
				abs = wp.abs;
			}
			if (!isOfficeFile(abs)) {
				res.status(400).end("not an office file");
				return;
			}
			const st = await stat(abs);
			if (!st.isFile() || st.size > OFFICE_MAX_FILE_BYTES) {
				res.status(400).end("file not found or too large");
				return;
			}
			const data = await readFile(abs);
			const zipFiles = unzipFiles(data, [`ppt/media/${media}`]);
			const imgBuf = zipFiles.get(`ppt/media/${media}`);
			if (!imgBuf) {
				res.status(404).end("media not found");
				return;
			}
			const ext = media.split(".").pop()?.toLowerCase() ?? "";
			const mimeMap: Record<string, string> = {
				png: "image/png",
				jpg: "image/jpeg",
				jpeg: "image/jpeg",
				webp: "image/webp",
				gif: "image/gif",
				svg: "image/svg+xml",
				bmp: "image/bmp",
			};
			res.setHeader("Content-Type", mimeMap[ext] || "application/octet-stream");
			res.setHeader("Cache-Control", "public, max-age=86400, immutable");
			if (ext === "svg") {
				res.setHeader("Content-Security-Policy", "sandbox");
				res.setHeader("X-Content-Type-Options", "nosniff");
			}
			res.send(imgBuf);
		} catch {
			res.status(404).end("not found");
		}
	});

	app.get("/api/preview/*splat", async (req, res) => {
		try {
			const captured = splatParam(req);
			const ABS_MARKER = "__abs__/";
			const cid = typeof req.query.clientId === "string" ? req.query.clientId : "";
			const root = (cid ? getClientRoot(cid) : undefined) ?? defaultCwd;
			if (isRemoteWorkspaceUri(root)) {
				if (captured === "__abs__") {
					res.status(400).end("bad absolute preview path");
					return;
				}
				const remoteTarget = captured.startsWith(ABS_MARKER) ? captured.slice(ABS_MARKER.length) : captured;
				if (captured.startsWith(ABS_MARKER) && !remoteTarget.startsWith("/")) {
					res.status(400).end("bad absolute preview path");
					return;
				}
				await serveRemoteWorkspaceFile(
					req,
					res,
					root,
					remoteTarget,
					{ isDownload: false, allowAllTypes: true },
					getRemoteSshService(),
				);
				return;
			}
			let abs: string;
			if (captured === "__abs__" || captured.startsWith(ABS_MARKER)) {
				const wire = captured.slice(ABS_MARKER.length);
				if (!isAbsoluteWirePath(wire)) {
					res.status(400).end("bad absolute preview path");
					return;
				}
				abs = wireToAbs(wire);
			} else {
				const wp = resolveWorkspacePath(root, captured);
				if (!wp) {
					res.status(400).end("path outside workspace");
					return;
				}
				abs = wp.abs;
			}
			const st = await stat(abs);
			if (!st.isFile()) {
				res.status(400).end("not a file");
				return;
			}
			res.sendFile(abs, { dotfiles: "allow" });
		} catch {
			res.status(404).end("not found");
		}
	});
}
