import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAtomic } from "../../atomic-file.js";
import { createLogger } from "../../logger.js";

export interface ClaudeRevertOptions {
	userTurnIndex: number;
	messageText?: string;
	inclusive?: boolean;
	/** 允许测试注入自定义 projects 根目录（默认为 ~/.claude/projects） */
	projectsDir?: string;
}

export interface ClaudeRevertResult {
	ok: boolean;
	reason?: string;
	filePath?: string;
	keptLines?: number;
	removedLines?: number;
}

/** 文本兜底匹配的邻近窗口：只允许在目标轮次索引 ±该值内找同名文本，避免跨很远的重复文本误删早期历史。 */
const NEARBY_MATCH_WINDOW = 3;

const claudeJsonlLog = createLogger("driver-claude-jsonl");

/**
 * 将工作目录编码为 Claude Code 本地项目目录名（非字母数字字符替换为 `-`）。
 */
export function encodeClaudeProjectDir(cwd: string): string {
	const resolved = path.resolve(cwd);
	return resolved.replace(/[^a-zA-Z0-9-]/g, "-");
}

/**
 * 定位指定 sessionId 对应的 Claude Code 会话 .jsonl 文件。
 * 优先匹配 cwd 编码后的目录；找不到时扫描所有项目目录按唯一 sessionId 兜底。
 */
export function findClaudeSessionJsonlPath(
	sessionId: string,
	cwd: string,
	projectsDir = path.join(os.homedir(), ".claude", "projects"),
): string | null {
	if (!sessionId || /[/\\]/.test(sessionId)) return null;
	const fileName = `${sessionId}.jsonl`;

	const candidates = [
		path.join(projectsDir, encodeClaudeProjectDir(cwd), fileName),
		path.join(projectsDir, path.resolve(cwd).replace(/[/.\\:_ ]/g, "-"), fileName),
	];
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}

	if (!fs.existsSync(projectsDir)) return null;
	try {
		for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const p = path.join(projectsDir, entry.name, fileName);
			if (fs.existsSync(p)) {
				return p;
			}
		}
	} catch (error) {
		claudeJsonlLog.debug("claude_jsonl.scan_failed", {
			projectsDir,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
	return null;
}

/**
 * 提取 Claude user 记录中的纯文本内容（用于和 UI 传入的 messageText 交叉校验）。
 */
function extractUserRecordText(record: Record<string, unknown>): string {
	const msg = record.message as Record<string, unknown> | undefined;
	if (!msg) return "";
	const content = msg.content;
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n").trim();
}

/**
 * 判断一条 .jsonl 记录是否代表真实的用户输入轮次（排除 meta 记录和 tool_result 自动回传）。
 */
function isRealUserTurnRecord(record: Record<string, unknown>): boolean {
	if (record.type !== "user") return false;
	if (record.isMeta === true) return false;
	const msg = record.message as Record<string, unknown> | undefined;
	if (!msg || msg.role !== "user") return false;
	const content = msg.content;
	if (Array.isArray(content)) {
		const hasToolResult = content.some(
			(b) => b && typeof b === "object" && (b as { type?: unknown }).type === "tool_result",
		);
		if (hasToolResult) return false;
	}
	return true;
}

/**
 * 裁剪 Claude Code 会话 .jsonl 文件至指定用户轮次。
 * - inclusive=false: 截断到第 userTurnIndex 条真实用户消息之前（不含该条）。
 * - inclusive=true:  保留第 userTurnIndex 条真实用户消息（含该条），截断其后的助手回复与工具记录。
 */
export async function revertClaudeSessionJsonl(
	sessionId: string,
	cwd: string,
	options: ClaudeRevertOptions,
): Promise<ClaudeRevertResult> {
	if (!sessionId) {
		return { ok: false, reason: "缺少 Claude sessionId" };
	}
	const filePath = findClaudeSessionJsonlPath(sessionId, cwd, options.projectsDir);
	if (!filePath) {
		return { ok: false, reason: `找不到 Claude 会话文件 (${sessionId}.jsonl)` };
	}

	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf8");
	} catch (err) {
		return { ok: false, reason: `读取 Claude 会话文件失败: ${err instanceof Error ? err.message : String(err)}` };
	}

	const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
	const userLineIndices: Array<{ lineIdx: number; text: string }> = [];

	for (let i = 0; i < lines.length; i++) {
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(lines[i]!) as Record<string, unknown>;
		} catch {
			claudeJsonlLog.debug("claude_jsonl.line_parse_skipped", { lineIdx: i });
			continue;
		}
		if (isRealUserTurnRecord(parsed)) {
			userLineIndices.push({ lineIdx: i, text: extractUserRecordText(parsed) });
		}
	}

	if (options.userTurnIndex < 0 || options.userTurnIndex >= userLineIndices.length) {
		return {
			ok: false,
			reason: `Claude 会话轮次越界（目标=${options.userTurnIndex}，总用户轮次=${userLineIndices.length}）`,
		};
	}

	let targetEntry = userLineIndices[options.userTurnIndex]!;
	// 文本不匹配时在邻近轮次兜底（防止历史中存在系统注入 user 记录导致偏移）。
	// 只在目标索引附近的小窗口内按距离就近匹配，距离相同时取靠后的候选：
	// 多轮出现同一句（如“继续”）时，全局最早匹配会把很久以前的真历史误删。
	const expectedText = options.messageText?.trim();
	if (expectedText && targetEntry.text !== expectedText) {
		let bestIdx = -1;
		let bestDistance = Number.POSITIVE_INFINITY;
		for (let i = 0; i < userLineIndices.length; i++) {
			if (userLineIndices[i]!.text !== expectedText) continue;
			const distance = Math.abs(i - options.userTurnIndex);
			if (distance > NEARBY_MATCH_WINDOW) continue;
			// `<=` 让后出现的等距候选覆盖前一个，即距离相同时优先取索引较大者
			if (distance <= bestDistance) {
				bestDistance = distance;
				bestIdx = i;
			}
		}
		// 窗口内无匹配时保留原 targetEntry（按轮次索引截断）
		if (bestIdx >= 0) {
			targetEntry = userLineIndices[bestIdx]!;
		}
	}

	const keepCount = options.inclusive ? targetEntry.lineIdx + 1 : targetEntry.lineIdx;
	const keptLines = lines.slice(0, keepCount);
	const removedLines = lines.length - keptLines.length;

	// 原子写回，避免截断过程中断电或并发导致会话损坏；统一走 atomic-file 的重试与临时文件清理。
	// 异步写入：会话文件是真值存储，必须等真正落盘才回报成功，但退避等待不能停事件循环（issue #966）。
	try {
		const output = keptLines.length > 0 ? `${keptLines.join("\n")}\n` : "";
		await writeAtomic(filePath, output);
	} catch (err) {
		return { ok: false, reason: `写入 Claude 会话文件失败: ${err instanceof Error ? err.message : String(err)}` };
	}

	return {
		ok: true,
		filePath,
		keptLines: keptLines.length,
		removedLines,
	};
}
