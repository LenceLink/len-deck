import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UiTurnDiff } from "../protocol.js";

const MAX_STORED_TURNS = 40;

function resolveStorePath(dataDir: string, sessionKey: string): string {
	const hash = createHash("sha1").update(sessionKey).digest("hex").slice(0, 20);
	return join(dataDir, "turn-diffs", `${hash}.json`);
}

/**
 * 读取指定会话持久化的轮次文件变更列表（不存在或损坏时返回空数组）
 */
export function loadTurnDiffs(dataDir: string, sessionKey: string): UiTurnDiff[] {
	if (!dataDir || !sessionKey) return [];
	const filePath = resolveStorePath(dataDir, sessionKey);
	if (!existsSync(filePath)) return [];
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(item): item is UiTurnDiff =>
				Boolean(item) &&
				typeof item === "object" &&
				typeof (item as UiTurnDiff).turnId === "string" &&
				Array.isArray((item as UiTurnDiff).files),
		);
	} catch {
		return [];
	}
}

/**
 * 原子写入指定会话的轮次文件变更列表（仅保留最近 40 轮，空列表则清理磁盘文件）
 */
export function saveTurnDiffs(dataDir: string, sessionKey: string, diffs: UiTurnDiff[]): void {
	if (!dataDir || !sessionKey) return;
	const filePath = resolveStorePath(dataDir, sessionKey);
	try {
		if (diffs.length === 0) {
			if (existsSync(filePath)) unlinkSync(filePath);
			return;
		}
		const dir = join(dataDir, "turn-diffs");
		mkdirSync(dir, { recursive: true });
		const trimmed = diffs.length > MAX_STORED_TURNS ? diffs.slice(-MAX_STORED_TURNS) : diffs;
		const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmpPath, JSON.stringify(trimmed), "utf8");
		renameSync(tmpPath, filePath);
	} catch {
		// 持久化失败不影响主对话运行
	}
}

/**
 * 按 turnId 原地合并或移除轮次 diff（保证同一轮内多次实时采样与最终结单始终合并在同一张卡片）
 */
export function upsertTurnDiff(
	list: UiTurnDiff[] | undefined,
	next: UiTurnDiff | null,
	turnId: string,
	maxItems = 40,
): UiTurnDiff[] {
	const prev = Array.isArray(list) ? list : [];
	const idx = prev.findIndex((d) => d.turnId === turnId);
	if (!next) {
		if (idx === -1) return prev;
		return [...prev.slice(0, idx), ...prev.slice(idx + 1)];
	}
	const out = idx === -1 ? [...prev, next] : [...prev.slice(0, idx), next, ...prev.slice(idx + 1)];
	while (out.length > maxItems) out.shift();
	return out;
}
