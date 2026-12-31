/**
 * Layer 1：Pi 客户端缓存清理与房间驱逐管家。
 *
 * 将原 `ClientSession.convFileMtimeCache` 下沉为实例级字段，彻底消除多实例与单测间的静态缓存串味。
 */

import { statSync } from "node:fs";
import { basename } from "node:path";
import { piSessionCatalog } from "../domains/session-catalog.js";
import { UI_MESSAGE_CACHE_CAP } from "../pi-session-helpers.js";
import type { Conversation, ServerMessage } from "./pi-client-state.js";

export const CONV_FILE_MTIME_TTL_MS = 2_000;
export const CONV_FILE_MTIME_CACHE_CAP = 1024;

export interface PiHousekeeperOptions {
	ttlMs?: number;
	cacheCap?: number;
	now?: () => number;
	readMtimeMs?: (file: string) => number | undefined;
}

export class PiHousekeeper {
	private readonly convFileMtimeCache = new Map<string, { at: number; mtime: number | undefined }>();
	private readonly ttlMs: number;
	private readonly cacheCap: number;
	private readonly now: () => number;
	private readonly readMtimeMs: (file: string) => number | undefined;

	constructor(opts: PiHousekeeperOptions = {}) {
		this.ttlMs = opts.ttlMs ?? CONV_FILE_MTIME_TTL_MS;
		this.cacheCap = opts.cacheCap ?? CONV_FILE_MTIME_CACHE_CAP;
		this.now = opts.now ?? (() => Date.now());
		this.readMtimeMs =
			opts.readMtimeMs ??
			((f: string) => {
				const statMtime = statSync(f).mtimeMs;
				return piSessionCatalog.getCachedMtime(f) ?? statMtime;
			});
	}

	/** 读取会话文件 mtime（带 TTL 与上限淘汰的实例级缓存） */
	conversationFileMtime(file: string): number | undefined {
		const now = this.now();
		const hit = this.convFileMtimeCache.get(file);
		if (hit && now - hit.at < this.ttlMs) return hit.mtime;
		let mtime: number | undefined;
		try {
			mtime = this.readMtimeMs(file);
		} catch {
			mtime = undefined;
		}
		if (this.convFileMtimeCache.size >= this.cacheCap) this.convFileMtimeCache.clear();
		this.convFileMtimeCache.set(file, { at: now, mtime });
		return mtime;
	}

	/** 当前缓存条目数（便于单测断言隔离与上限回收） */
	get mtimeCacheSize(): number {
		return this.convFileMtimeCache.size;
	}

	/** 清空实例内 mtime 缓存 */
	clearMtimeCache(): void {
		this.convFileMtimeCache.clear();
	}

	/** 修剪单个会话的 UI 消息投影缓存，移除已不在活跃列表中的过期键 */
	pruneMessageCache(conv: Conversation, live: ReadonlySet<string>): void {
		const cache = conv.uiMessageCache;
		if (cache.size <= UI_MESSAGE_CACHE_CAP || cache.size <= live.size) return;
		for (const key of cache.keys()) {
			if (!live.has(key)) cache.delete(key);
		}
	}

	/** 按最久未活跃顺序淘汰可驱逐对话，腾出项目槽位并广播提示 */
	makeRoomForConversation(params: {
		cwd: string;
		needed: number;
		max: number;
		active: Conversation | null;
		activeWillBeFreed: boolean | (() => boolean);
		convs: Iterable<Conversation>;
		countProjectSlots: (cwd: string) => number;
		conversationsWithChildren: () => ReadonlySet<Conversation>;
		isEvictable: (conv: Conversation, withChildren: ReadonlySet<Conversation>) => boolean;
		removeConversation: (id: string) => void;
		emit: (msg: ServerMessage) => void;
		emitConversations: () => void;
	}): boolean {
		const { cwd, needed, max, active, activeWillBeFreed } = params;
		if (params.countProjectSlots(cwd) + needed <= max) return true;
		const freed = typeof activeWillBeFreed === "function" ? activeWillBeFreed() : activeWillBeFreed;
		const activeCredit =
			freed && active && active.cwd === cwd && !active.isSubagent && !active.isEphemeral && !active.pinned ? 1 : 0;
		const over = () => params.countProjectSlots(cwd) + needed - activeCredit > max;
		if (!over()) return true;
		const candidates = [...params.convs].filter((c) => c.cwd === cwd).sort((a, b) => a.lastActiveAt - b.lastActiveAt);
		const withChildren = params.conversationsWithChildren();
		const evicted: string[] = [];
		for (const c of candidates) {
			if (!over()) break;
			if (!params.isEvictable(c, withChildren)) continue;
			evicted.push(c.title || basename(c.session.sessionFile ?? "") || c.id);
			params.removeConversation(c.id);
		}
		if (evicted.length > 0) {
			const names = evicted.map((t) => `「${t}」`).join("、");
			params.emit({
				type: "notice",
				level: "info",
				text: `运行的对话已达上限（${max} 个），已自动收起较早的对话 ${names}，可在历史对话中重新打开`,
				textEn: `Running chats reached the limit (${max}); closed ${evicted.length} earlier chat(s) to make room. Reopen them from history anytime.`,
			});
			params.emitConversations();
		}
		return !over();
	}
}
