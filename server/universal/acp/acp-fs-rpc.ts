import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, sep } from "node:path";
import { isInsideRoots, realPathOrNearest } from "../../path-boundary.js";
import { AcpRpcError } from "./connection.js";
import { isMismatchedAcpSession } from "./acp-session-slot.js";
import type { AcpRequestContext } from "./acp-flavor.js";
import type { AcpServerRequest } from "./types.js";

/** 客户端文件 RPC 单次读写上限（10MB）。 */
const MAX_CLIENT_FS_BYTES = 10 * 1024 * 1024;

/** 不折叠 `..` 地拼接相对路径，与 `path-boundary.ts` 保持同一 OS 解析顺序。 */
function joinWithoutCollapse(root: string, rawPath: string): string {
	const normalized = sep === "\\" ? rawPath.replace(/\//g, "\\") : rawPath;
	if (isAbsolute(normalized)) return normalized;
	const trimmedRoot = root.length > 1 && root.endsWith(sep) ? root.slice(0, -1) : root;
	return trimmedRoot.endsWith(sep) ? `${trimmedRoot}${normalized}` : `${trimmedRoot}${sep}${normalized}`;
}

/**
 * 校验并解析目标真实路径（按 OS 解析顺序不折叠 `..`，与 `isInsideRoots` 完全一致），
 * 防止 symlink + `..` 组合在词法 `resolve()` 下绕过工作区边界。
 */
function resolveInsideWorkspace(rawPath: unknown, cwd: string): string {
	if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
		throw new AcpRpcError("fs request requires a valid non-empty path", -32602);
	}
	if (!isInsideRoots(rawPath, [cwd], cwd)) {
		throw new AcpRpcError(`Path is outside the session workspace: ${rawPath}`, -32602);
	}
	const realTarget = realPathOrNearest(joinWithoutCollapse(cwd, rawPath));
	if (!isInsideRoots(realTarget, [cwd], cwd)) {
		throw new AcpRpcError(`Resolved path is outside the session workspace: ${rawPath}`, -32602);
	}
	// 拒绝目标路径等于工作区根目录本身
	const realRoot = realPathOrNearest(cwd);
	if (realTarget === realRoot) {
		throw new AcpRpcError(`Path must not be the session workspace root: ${rawPath}`, -32602);
	}
	return realTarget;
}

async function readTextFile(
	params: Record<string, any>,
	ctx: AcpRequestContext,
	cwd: string,
): Promise<{ content: string }> {
	if (isMismatchedAcpSession(params.sessionId, ctx.sessionId)) {
		throw new AcpRpcError("fs/read_text_file sessionId mismatch", -32602);
	}
	const target = resolveInsideWorkspace(params.path, cwd);
	const info = await stat(target);
	if (!info.isFile()) {
		throw new AcpRpcError(`Path is not a regular file: ${params.path}`, -32602);
	}
	if (info.size > MAX_CLIENT_FS_BYTES) {
		throw new AcpRpcError(`File exceeds ${MAX_CLIENT_FS_BYTES} byte read limit`, -32602);
	}
	let line: number | undefined;
	if (params.line !== undefined) {
		if (typeof params.line !== "number" || !Number.isInteger(params.line) || params.line < 1) {
			throw new AcpRpcError("fs/read_text_file line must be a positive integer", -32602);
		}
		line = params.line;
	}
	let limit: number | undefined;
	if (params.limit !== undefined) {
		if (typeof params.limit !== "number" || !Number.isInteger(params.limit) || params.limit < 0) {
			throw new AcpRpcError("fs/read_text_file limit must be a non-negative integer", -32602);
		}
		limit = params.limit;
	}
	let content = await readFile(target, "utf8");
	if (line !== undefined || limit !== undefined) {
		const lines = content.split(/\r?\n/);
		const start = line !== undefined ? line - 1 : 0;
		content = (limit !== undefined ? lines.slice(start, start + limit) : lines.slice(start)).join("\n");
	}
	return { content };
}

async function writeTextFile(
	params: Record<string, any>,
	ctx: AcpRequestContext,
	cwd: string,
): Promise<Record<string, never>> {
	if (isMismatchedAcpSession(params.sessionId, ctx.sessionId)) {
		throw new AcpRpcError("fs/write_text_file sessionId mismatch", -32602);
	}
	const target = resolveInsideWorkspace(params.path, cwd);
	if (typeof params.content !== "string") {
		throw new AcpRpcError("fs/write_text_file requires string content", -32602);
	}
	if (Buffer.byteLength(params.content, "utf8") > MAX_CLIENT_FS_BYTES) {
		throw new AcpRpcError(`Content exceeds ${MAX_CLIENT_FS_BYTES} byte write limit`, -32602);
	}
	const parentDir = dirname(target);
	// 先校验父目录仍在工作区内，禁止校验前在区外创建目录
	if (!isInsideRoots(parentDir, [cwd], cwd)) {
		throw new AcpRpcError(`Target path escaped session workspace: ${params.path}`, -32602);
	}
	await mkdir(parentDir, { recursive: true });
	// 写入前再次校验真实父目录与目标，收窄 TOCTOU 窗口
	if (!isInsideRoots(parentDir, [cwd], cwd) || !isInsideRoots(target, [cwd], cwd)) {
		throw new AcpRpcError(`Target path escaped session workspace: ${params.path}`, -32602);
	}
	// 已存在的目标文件拒绝符号链接与非普通文件
	try {
		const st = await lstat(target);
		if (st.isSymbolicLink() || !st.isFile()) {
			throw new AcpRpcError(`Refusing to write non-regular file: ${params.path}`, -32602);
		}
	} catch (error) {
		if (error instanceof AcpRpcError) throw error;
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
	await writeFile(target, params.content, "utf8");
	return {};
}

/**
 * 处理 ACP 客户端文件 RPC（`fs/read_text_file` / `fs/write_text_file`），
 * 严格限制在会话工作区 `cwd` 内；非文件类请求返回 `{ handled: false }`。
 */
export async function handleAcpFsRequest(
	request: AcpServerRequest,
	ctx: AcpRequestContext,
	cwd: string,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
	if (request.method === "fs/read_text_file") {
		return { handled: true, result: await readTextFile(request.params ?? {}, ctx, cwd) };
	}
	if (request.method === "fs/write_text_file") {
		return { handled: true, result: await writeTextFile(request.params ?? {}, ctx, cwd) };
	}
	return { handled: false };
}
