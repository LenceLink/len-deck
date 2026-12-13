/**
 * agent-service 的顶层无状态辅助：会话 cwd 归属判定、置顶路径过滤、列表文本裁剪，
 * 以及只依赖入参、不依赖 ClientSession `this` 的模块级常量与类型聚合。
 * 抽离自 server/agent-service.ts，对外导出符号仍从该入口 re-export 以保持兼容。
 */
import { resolve } from "node:path";
import { homedir } from "node:os";
import { restoreWorkspaceUriFromSessionDir } from "./remote-ssh-service.js";
import { readCwdFromSessionHeader } from "./session-search.js";
import { normalizePathKey } from "./client-state.js";
import { desktopDirWire } from "./files-service.js";
import { conversationIdentity } from "./conversation-identity.js";
import { clipSessionListText } from "./domains/session-catalog.js";
import type { PendingQuestion } from "./pending-question.js";
import type { PageCallRequest, PageCallResult } from "./browser-page-tool.js";
import type { ToolApprovalResolution } from "./tool-approval.js";
import type { UiApprovalCategory, UiApprovalHit, UiMessage } from "./protocol.js";
import type { Conversation } from "./contracts/agent-contracts.js";

/**
 * 会话文件 header 里的真实 cwd（跨机器 workspace URI 会先还原成本地路径）。
 * 读不到时回落到 fallback —— 不能让一句读盘失败把置顶弄丢。
 */
export async function sessionOwnerCwd(sessionFile: string, fallback: string): Promise<string> {
	try {
		const headerCwd = restoreWorkspaceUriFromSessionDir((await readCwdFromSessionHeader(resolve(sessionFile))) ?? "");
		return headerCwd || fallback;
	} catch {
		return fallback;
	}
}

/**
 * 过滤掉不属于当前 cwd 的置顶路径。
 * 历史脏数据（在 A 视图下钉了 B 的会话）就靠这一层拦住，不必要求用户手工清理
 * `client-state.json`。归属读不出来的路径保留原行为，宁多勿丢。
 */
export async function pinnedPathsOwnedBy(paths: string[], cwd: string): Promise<string[]> {
	const owner = normalizePathKey(cwd);
	const kept: string[] = [];
	for (const path of paths) {
		try {
			const headerCwd = restoreWorkspaceUriFromSessionDir((await readCwdFromSessionHeader(resolve(path))) ?? "");
			if (!headerCwd || normalizePathKey(headerCwd) === owner) kept.push(path);
		} catch {
			kept.push(path);
		}
	}
	return kept;
}

export const communicationAddress = conversationIdentity;

export { SNAPSHOT_INTERVAL_MS } from "./domains/session-common.js";
export const HOME_WIRE = homedir().replace(/\\/g, "/");
export const DESKTOP_WIRE = desktopDirWire(HOME_WIRE);
export const STREAMING_SNAPSHOT_INTERVAL_MS = 2000;
export const DELTA_ACTIVE_WINDOW_MS = 1500;
export const STATS_CACHE_MS = 250;
export const WIDGET_REFRESH_MS = 2000;
export const SPAWN_TOOLS_BARRED = new WeakSet<object>();
export const STALL_NOTIFY_MS = (() => {
	const v = Number(process.env.PI_WEB_STALL_NOTIFY_MS);
	return Number.isFinite(v) && v >= 0 ? v : 180_000;
})();
/**
 * 无人值守会话（伪客户端：plugin:/scheduler:/canvas:）的审批等待上限与工具审批判定。
 * 超时按「拒绝」处理 —— 无人可点时绝不自作主张放行，但也绝不无限期挂住整个 run。
 *
 * 判定与取值见 `unattendedApprovalTimeoutMs`（server/tool-approval.ts）。
 */
export const OFFLINE_ROW_TTL_MS = (() => {
	const raw = String(process.env.PI_WEB_OFFLINE_ROWS_TTL_MS ?? "")
		.trim()
		.toLowerCase();
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no") return 0;
	const v = Number(raw);
	const ms = Number.isFinite(v) && v > 0 ? v : 30 * 60_000;
	return Math.min(ms, 6 * 60 * 60_000);
})();
export const UI_MESSAGE_CACHE_CAP = 4096;
/** 自动收起闲置对话的最小空闲时长：刚切走的对话不立即收，给「切回去接着写」留出窗口。 */
export const EVICT_MIN_IDLE_MS = 120_000;
/** 已结束子代理的回收节流：扫一次的开销很小，但没必要更密。 */
export const SUBAGENT_RECYCLE_INTERVAL_MS = (() => {
	const raw = Number(process.env.PI_WEB_SUBAGENT_RECYCLE_MS);
	return Number.isFinite(raw) && raw >= 0 ? raw : 5 * 60_000;
})();
/** 已结束子代理空闲多久后可回收 runtime（issue #944：此前永不回收，只能手动清）。 */
export const SUBAGENT_RECYCLE_IDLE_MS = 15 * 60_000;

/** 一条待发的子代理完成通知：带上入队时的轮次，防止「入队后又被 steer 重新开工」的误报。 */
export interface SubagentNoticeItem {
	conv: Conversation;
	generation: number;
}

export type TakeoverQuestion = PendingQuestion;

export const consultWaitingParents = new WeakSet<Conversation>();

export interface TakeoverPageCall {
	resolve: (r: PageCallResult) => void;
	req: PageCallRequest;
	timeoutMs: number;
	conversationId: string;
}

export const settledApprovalRequests = new WeakSet<object>();

export interface TakeoverApproval {
	resolve: (res: ToolApprovalResolution) => void;
	toolCallId: string;
	toolName: string;
	params: Record<string, unknown> | unknown;
	reason?: string;
	reasonEn?: string;
	category?: UiApprovalCategory;
	hits?: UiApprovalHit[];
	conversationId: string;
	conversationTitle?: string;
	createdAt: number;
}

export interface TakeoverPayload {
	convs: Conversation[];
	questions: TakeoverQuestion[];
	pageCalls: TakeoverPageCall[];
	approvals: TakeoverApproval[];
}

export interface PreviewIdSeed {
	msgIds: Map<string, number>;
	nextMsgId: number;
	uiMessageCache: Map<string, UiMessage>;
}

/**
 * 一个持有方（ClientSession）向「别处运行中」列表上报的会话行。
 * 子代理行由 `isSubagent` + `parentId` 标出来，客户端据此挂到父行下面；
 * 无人值守持有方（`scheduler:` / `plugin:` 这类伪客户端）也会上报子代理，
 * 否则定时任务里跑的子代理在侧栏里彻底没有落脚点。
 */
export interface ElsewhereClientRow {
	title: string;
	cwd: string;
	isStreaming: boolean;
	convId: string;
	independent: boolean;
	forked: boolean;
	hasQuestion: boolean;
	questionTitle?: string;
	sessionFile?: string;
	activity: number;
	isSubagent: boolean;
	/** 父对话在本持有方内的 id（跨持有方无法解析，故只给同持有方的父行） */
	parentId?: string;
}

export function clipListText(text: string): string {
	return clipSessionListText(text);
}
