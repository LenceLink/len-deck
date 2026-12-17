import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, existsSync } from "node:fs";
import { readFile, readdir, rename, rm, writeFile, stat } from "node:fs/promises";
import { join, extname } from "node:path";
import { writeAtomic } from "./atomic-file.js";

interface AttachmentStore {
	dir: string;
	files: Map<string, Set<string>>;
	ready?: Promise<void>;
}

let store: AttachmentStore | undefined;
/**
 * 按目标文件路径串行化的异步落盘队列（同 hash 同路径按入队顺序执行，前一笔失败不阻断后一笔）。
 * saveAttachmentSync 保持同步返回 CAS 记录，但实际写盘异步完成，避免阻塞事件循环。
 */
const inFlight = new Map<string, Promise<void>>();

function indexFile(target: AttachmentStore, fileName: string): void {
	const match = /^([a-f0-9]{64})\..+$/i.exec(fileName);
	if (!match || fileName.endsWith(".tmp")) return;
	let files = target.files.get(match[1]);
	if (!files) target.files.set(match[1], (files = new Set()));
	files.add(fileName);
}

function ensureIndex(target: AttachmentStore): Promise<void> {
	return (target.ready ??= readdir(target.dir, { withFileTypes: true })
		.then((entries) => {
			for (const entry of entries) {
				if (entry.isFile()) indexFile(target, entry.name);
			}
		})
		.catch((error) => {
			target.ready = undefined;
			throw error;
		}));
}

export function initAttachmentStore(dataDir: string): string {
	const dir = join(dataDir, "attachments");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	store = { dir, files: new Map() };
	return dir;
}

/** 等待所有排队中的附件写入完成（关停与需要「已落盘」事实的单测用）。 */
export async function flushAttachmentWrites(): Promise<void> {
	for (let pending = [...inFlight.values()]; pending.length > 0; pending = [...inFlight.values()]) {
		await Promise.all(pending);
	}
}

export interface AttachmentRecord {
	hash: string;
	size: number;
	mimeType: string;
	ext: string;
	url: string;
	filePath: string;
}

const MIME_EXT_MAP: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/jpg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"image/svg+xml": ".svg",
	"image/bmp": ".bmp",
	"application/pdf": ".pdf",
};

const EXT_MIME_MAP: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".bmp": "image/bmp",
	".pdf": "application/pdf",
};

export async function saveAttachment(
	buffer: Buffer,
	mimeType = "application/octet-stream",
	preferredExt?: string,
): Promise<AttachmentRecord> {
	if (!store) {
		throw new Error("AttachmentStore has not been initialized with initAttachmentStore(dataDir)");
	}
	const hash = createHash("sha256").update(buffer).digest("hex");
	const ext = preferredExt || MIME_EXT_MAP[mimeType] || ".bin";
	const fileName = `${hash}${ext}`;
	const target = store;
	const filePath = join(target.dir, fileName);

	if (!existsSync(filePath)) {
		const tmpPath = `${filePath}.${randomUUID()}.tmp`;
		try {
			await writeFile(tmpPath, buffer);
			await rename(tmpPath, filePath);
		} catch (err) {
			await rm(tmpPath, { force: true }).catch(() => {});
			const code = (err as NodeJS.ErrnoException).code;
			if ((code !== "EEXIST" && code !== "EPERM") || !existsSync(filePath)) throw err;
		}
	}

	indexFile(target, fileName);
	return {
		hash,
		size: buffer.length,
		mimeType,
		ext,
		url: `/api/attachment/${hash}`,
		filePath,
	};
}

/** 异步落盘失败记录（按路径），供调用方与诊断可观测，避免落盘失败静默不可见。 */
const failedWrites = new Map<string, unknown>();

export function getLastAttachmentWriteError(filePath: string): unknown {
	return failedWrites.get(filePath);
}

export function saveAttachmentSync(
	buffer: Buffer,
	mimeType = "application/octet-stream",
	preferredExt?: string,
): AttachmentRecord {
	if (!store) {
		throw new Error("AttachmentStore has not been initialized with initAttachmentStore(dataDir)");
	}
	const hash = createHash("sha256").update(buffer).digest("hex");
	const ext = preferredExt || MIME_EXT_MAP[mimeType] || ".bin";
	const fileName = `${hash}${ext}`;
	const target = store;
	const filePath = join(target.dir, fileName);

	// 落盘改为按路径串行的异步队列：CAS 同 hash 内容一致，已有目标直接跳过不覆盖。
	if (!existsSync(filePath)) {
		const previous = inFlight.get(filePath) ?? Promise.resolve();
		const next = previous
			.catch(() => {})
			.then(async () => {
				// 前一笔同路径写入可能已经把文件落好，这里再次检查避免重复覆盖
				if (existsSync(filePath)) return;
				try {
					await writeAtomic(filePath, buffer);
					failedWrites.delete(filePath);
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					// 目标已存在视为成功（并发方已写入同一内容）；其余失败记录错误并清理未落盘的索引项
					if ((code === "EEXIST" || code === "EPERM") && existsSync(filePath)) {
						failedWrites.delete(filePath);
						return;
					}
					failedWrites.set(filePath, err);
					target.files.get(hash)?.delete(fileName);
					console.error("[attachment-store] 附件异步落盘失败：", filePath, err);
				}
			});
		const tail = next.catch(() => {});
		inFlight.set(filePath, tail);
		void tail.then(() => {
			if (inFlight.get(filePath) === tail) inFlight.delete(filePath);
		});
	}

	indexFile(target, fileName);
	return {
		hash,
		size: buffer.length,
		mimeType,
		ext,
		url: `/api/attachment/${hash}`,
		filePath,
	};
}

export async function findAttachment(hash: string): Promise<AttachmentRecord | null> {
	const target = store;
	if (!target || !/^[a-f0-9]{64}$/i.test(hash)) return null;
	try {
		await ensureIndex(target);
		const files = target.files.get(hash);
		if (!files) return null;
		for (const fileName of [...files].sort()) {
			const filePath = join(target.dir, fileName);
			// 同路径可能仍在异步落盘，stat 前先等在飞写入完成，避免刚返回的 /api/attachment 链接读不到
			const pending = inFlight.get(filePath);
			if (pending) await pending;
			try {
				const st = await stat(filePath);
				if (!st.isFile()) continue;
				const ext = extname(fileName).toLowerCase();
				return {
					hash,
					size: st.size,
					mimeType: EXT_MIME_MAP[ext] || "application/octet-stream",
					ext,
					url: `/api/attachment/${hash}`,
					filePath,
				};
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT" || code === "ENOTDIR") files.delete(fileName);
			}
		}
	} catch {
		return null;
	}
	return null;
}

export async function readAttachment(hash: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
	const record = await findAttachment(hash);
	if (!record) return null;
	try {
		const buffer = await readFile(record.filePath);
		return { buffer, mimeType: record.mimeType };
	} catch {
		return null;
	}
}
