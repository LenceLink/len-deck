/**
 * Layer 1：Pi 客户端事件分发、通知封装与扩展报错采样器。
 *
 * 保持热路径直连（直接遍历 sinks 回调，无 Proxy 包装）。
 */

import type { ExtensionError } from "@earendil-works/pi-coding-agent";
import type { SessionFileRepair } from "../compaction-markers.js";
import { countExtensionError, extensionErrorLogPlan, isAbortedTurnBoundaryError } from "../extension-error-policy.js";
import { createLogger } from "../logger.js";
import type { ServerMessage } from "./pi-client-state.js";

const extensionLog = createLogger("extension");

export type PiEventSink = (msg: ServerMessage) => void;

export interface PiClientEventsHost {
	isDisposed: () => boolean;
	getSinks: () => Set<PiEventSink> | undefined;
	getPendingNotices: () => ServerMessage[];
	getExtensionErrorCounts: () => Map<string, Map<string, number>>;
	getRetainFinishedConversations: () => boolean;
}

export class PiClientEvents {
	constructor(private readonly host: PiClientEventsHost) {}

	/** 向全部已附着的前端连接广播一条服务端消息 */
	emit(msg: ServerMessage): void {
		if (this.host.isDisposed()) return;
		const sinks = this.host.getSinks();
		if (!sinks) return;
		// 复制快照，允许监听回调在派发期间自我退订
		for (const sink of [...sinks]) {
			try {
				sink(msg);
			} catch (err) {
				console.warn("[ClientSession] emit sink error:", err instanceof Error ? err.message : String(err));
			}
		}
	}

	/** 发出一条标准 notice 消息 */
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void {
		this.emit({ type: "notice", level, text, ...(textEn ? { textEn } : {}) });
	}

	/** 当压缩被重启打断时发送提醒；若尚无前端连接则暂存至 pendingNotices */
	emitCompactionInterruptedNotice(): void {
		const notice: ServerMessage = {
			type: "notice",
			level: "warning",
			text: "上次压缩上下文被服务端重启打断，未完成。可发送 /compact 重试。",
			textEn:
				"The last context compaction was interrupted by a server restart and did not finish. Send /compact to retry.",
		};
		if (this.host.getSinks()?.size === 0) this.host.getPendingNotices().push(notice);
		else this.emit(notice);
	}

	/** 根据会话修复结果生成面向用户的提示消息列表 */
	buildTranscriptRepairNotices(
		repair: SessionFileRepair,
	): Array<{ type: "notice"; level: "warning"; text: string; textEn: string }> {
		const out: Array<{ type: "notice"; level: "warning"; text: string; textEn: string }> = [];
		if (repair.unparsableLines > 0) {
			out.push({
				type: "notice",
				level: "warning",
				text: `该对话记录里有 ${repair.unparsableLines} 行无法解析，已原样保留（未删除）；如后续打开异常，可用同目录 .bak 恢复。`,
				textEn: `The transcript has ${repair.unparsableLines} unparsable line(s) left untouched (nothing deleted); restore the .bak next to it if the conversation misbehaves.`,
			});
		}
		if (repair.interrupted) {
			out.push({
				type: "notice",
				level: "warning",
				text: "上次压缩上下文被服务端重启打断，未完成。可发送 /compact 重试。",
				textEn:
					"The last context compaction was interrupted by a server restart and did not finish. Send /compact to retry.",
			});
		}
		if (repair.renamedIds > 0 || repair.rewiredParents > 0 || repair.cyclesBroken > 0) {
			out.push({
				type: "notice",
				level: "warning",
				text: `对话记录链损坏已自动修复（重复的压缩标记），原文件备份在 ${repair.backup ?? "同目录 .bak 文件"}。如内容异常可手动恢复。`,
				textEn: `The conversation transcript had a corrupted parent chain (duplicate compaction markers) and was auto-repaired. The original file is backed up at ${repair.backup ?? "a .bak file next to it"}; restore it manually if anything looks off.`,
			});
		}
		if (repair.reorderedBranches) {
			out.push({
				type: "notice",
				level: "warning",
				text: `对话活跃分支已纠偏（检测到陈旧元数据侧枝），已恢复包含完整记录的主分支，原文件备份在 ${repair.backup ?? "同目录 .bak 文件"}。`,
				textEn: `The active conversation branch was restored to the complete main path (stale metadata branch corrected). Original transcript backed up at ${repair.backup ?? "a .bak file next to it"}.`,
			});
		}
		return out;
	}

	/** 发送会话修复失败提醒 */
	emitTranscriptRepairFailure(reason: string): void {
		this.emit({
			type: "notice",
			level: "warning",
			text: `对话记录修复未能完成：${reason}。原文件保持原样；可从同目录 .bak 或历史备份手动恢复。`,
			textEn: `Transcript repair could not complete: ${reason}. The original file is untouched; restore it manually from the .bak next to it if needed.`,
		});
	}

	/** 生成单项目打开对话数达上限的提醒文案 */
	maxOpenConversationsNotice(limit: number): { text: string; textEn: string } {
		const retain = this.host.getRetainFinishedConversations();
		if (retain) {
			return {
				text: `当前项目运行的对话已达上限（${limit} 个），请先在「运行的对话」中点击 ✕ 移出不需要的对话（钉住的对话需先取消钉住）`,
				textEn: `This project already has the max open conversations (${limit}). Please remove unneeded conversations with ✕ in "Running Chats" first (pinned chats must be unpinned first).`,
			};
		}
		return {
			text: `当前项目运行的对话已达上限（${limit} 个），请先移出不需要的对话（打开后离开不继续对话即移出；钉住的对话需先取消钉住）`,
			textEn: `This project already has the max open conversations (${limit}). Open one and leave it (without continuing) to remove it from the list; pinned chats must be unpinned first.`,
		};
	}

	/** 发送单项目打开对话数达上限的过渡进度与提醒 */
	emitMaxOpenConversationsReached(targetPath: string, maxOpenConversations: number): void {
		this.emit({
			type: "transition_progress",
			kind: "session",
			target: targetPath,
			phase: "error",
			progress: 100,
			text: `当前项目运行的对话已达上限（${maxOpenConversations} 个）`,
			textEn: `Max open conversations (${maxOpenConversations}) reached`,
		});
		const notice = this.maxOpenConversationsNotice(maxOpenConversations);
		this.emit({
			type: "notice",
			level: "warning",
			text: notice.text,
			textEn: notice.textEn,
		});
	}

	/** 创建按会话去重采样的扩展报错回调 */
	makeExtensionErrorReporter(
		prefix?: { text: string; textEn: string },
		conversationId?: string,
	): (err: ExtensionError) => void {
		const countsMap = this.host.getExtensionErrorCounts();
		const countsKey = conversationId ?? "";
		let counts = countsMap.get(countsKey);
		if (!counts) {
			counts = new Map<string, number>();
			countsMap.set(countsKey, counts);
		}
		const buckets = counts;
		return (err) => {
			if (isAbortedTurnBoundaryError(err)) return;
			const message = err?.error ?? String(err);
			const key = `${err?.extensionPath ?? ""}|${err?.event ?? ""}|${message}`;
			const count = countExtensionError(buckets, key);
			const plan = extensionErrorLogPlan(count);
			if (plan.log) {
				extensionLog.error("extension_error", {
					convId: conversationId ?? "",
					extensionPath: err?.extensionPath,
					event: err?.event,
					prefix: prefix?.text,
					error: message,
					count,
					...(plan.withStack && err?.stack ? { stack: err.stack } : {}),
				});
			}
			// 界面通知仅首报一次，避免长会话反复刷屏
			if (count > 1) return;
			this.emit({
				type: "notice",
				level: "error",
				text: prefix ? `${prefix.text}扩展报错：${message}` : message,
				textEn: prefix ? `${prefix.textEn} Extension error: ${message}` : message,
			});
		};
	}
}
