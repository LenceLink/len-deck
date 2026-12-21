import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createSerializedJsonWriter, type SerializedJsonWriter } from "../serialized-json-writer.js";
import type { UiTurnDiff } from "../protocol.js";
import { createLogger } from "../logger.js";

const turnDiffLog = createLogger("turn-diff");

const MAX_STORED_TURNS = 40;

/**
 * 每个会话文件一个串行落盘器：同一文件的写入/删除按提交顺序排队，不在调用线程上退避。
 *
 * 轮次 diff 是可重建缓存（真值在磁盘文件本身与 git 工作树里），所以用 `write()` 排队即可；
 * 同步原子写会在 Windows 杀毒占用时阻塞整个事件循环最坏 630ms（issue #966）。
 */
const writers = new Map<string, SerializedJsonWriter>();

function writerFor(filePath: string): SerializedJsonWriter {
	let writer = writers.get(filePath);
	if (!writer) {
		writer = createSerializedJsonWriter(filePath, { label: `turn-diffs:${filePath}` });
		writers.set(filePath, writer);
	}
	return writer;
}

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
	} catch (err) {
		turnDiffLog.warn("turn_diff_load_failed", {
			filePath,
			error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
		});
		return [];
	}
}

/**
 * 原子写入指定会话的轮次文件变更列表（仅保留最近 40 轮，空列表则清理磁盘文件）。
 *
 * 落盘排队进行，调用返回不代表已写盘；需要强一致（测试 / 关停前）时 `await flushTurnDiffs()`。
 */
export function saveTurnDiffs(dataDir: string, sessionKey: string, diffs: UiTurnDiff[]): void {
	if (!dataDir || !sessionKey) return;
	const filePath = resolveStorePath(dataDir, sessionKey);
	if (diffs.length === 0) {
		// 已存在排队写入时也要登记删除（文件此时可能还没落盘，只看 existsSync 会漏）
		const pending = writers.get(filePath);
		if (pending) pending.remove();
		else if (existsSync(filePath)) writerFor(filePath).remove();
		return;
	}
	const trimmed = diffs.length > MAX_STORED_TURNS ? diffs.slice(-MAX_STORED_TURNS) : diffs;
	try {
		writerFor(filePath).write(trimmed);
	} catch (err) {
		// 持久化失败不影响主对话运行（序列化失败也只丢这一笔缓存）
		turnDiffLog.warn("turn_diff_save_failed", {
			filePath,
			error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
		});
	}
}

/** 等待所有轮次 diff 的排队写入/删除落盘（测试与关停路径用）。 */
export async function flushTurnDiffs(): Promise<void> {
	await Promise.all([...writers.values()].map((writer) => writer.flush()));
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
