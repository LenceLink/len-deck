/**
 * 跨客户端运行态扫描与外部会话去重查询（从 agent-service-daemon 抽出，零反向依赖）。
 *
 * 全部函数只接收纯入参（clients / offlineSince / 配置），不反向 import agent-service-daemon / agent-service，
 * 也不触碰计时器或连接生命周期——那些仍由 daemon 负责。行为、边界条件与报错逻辑与原实现完全一致。
 */
import { resolve } from "node:path";
import { isPseudoClientId, isDeviceTaskClientId } from "./client-id-utils.js";
import { isPathLikeSessionKey, normalizeSessionKey } from "./domains/session-identity.js";
import type { ConversationSummary, ElsewhereRunning, ServerMessage } from "./protocol.js";

/** 会话持有者信息（与 agent-service 的 SessionOwnerInfo 结构一致）。 */
export interface SessionOwnerInfo {
	clientId: string;
	convId: string;
	title: string;
	cwd: string;
	isStreaming: boolean;
	connected: boolean;
}

/** 项目内正在运行的会话摘要（与 agent-service 的 ProjectRunnerInfo 结构一致）。 */
export interface ProjectRunnerInfo {
	clientId: string;
	title: string;
	sessionFile?: string;
}

/**
 * 扫描用到的持有方（ClientSession）最小结构。
 * 复杂返回类型用 `any` 兜住：本模块只读取「哪条会话在跑」，不解析会话内部状态。
 */
interface RunnerClient {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	findConversationBySessionFile(path: string): any;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	conversationStreaming(conv: any): boolean;
	sinkCount(): number;
	activeConversations(): number;
	streamingInCwd(cwd: string): { convId: string; title: string; sessionFile?: string }[];
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	streamingSummariesAll(): any[];
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	takeoverBriefs(): any[];
	latestActivity(): number;
	steerOwnConversation(id: string, text: string): Promise<{ ok: boolean; error?: string } | undefined>;
	conversationIdOfSession(sdkSession: unknown): string | undefined;
	resolveExecutionAddress(convId: string): string | undefined;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	getConversation(id: string): any;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	dismissConversation(id: string): any;
	dispose(): Promise<void>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	sharedPendingMessages(): any[];
}

/** 跨客户端扫描的只读客户端登记簿：只需 get 与迭代能力。 */
type Clients = ReadonlyMap<string, RunnerClient>;

/** 仅按运行态查找正在流式输出同一会话文件或会话 ID 的另一客户端（不受 piElsewhereEnabled 开关限制）。 */
export function findStreamingSessionOwner(
	clients: Clients,
	targetPath: string,
	excludeClientId: string,
	sessionId?: string,
): SessionOwnerInfo | null {
	// 只有路径形态才拼绝对路径：UUID / uconv-* / cN 这类 sessionId 拼上工作目录会变成永远查不到的假路径。
	// 这里保留 resolve()（而非 normalizeSessionKey）是因为 ClientSession.findConversationBySessionFile
	// 用 `resolve(sessionFile) === targetPath` 做精确比较，Windows 下小写化会被坏这个大小写敏感的等值判断。
	const trimmedPath = targetPath.trim();
	const abs = isPathLikeSessionKey(trimmedPath) ? resolve(trimmedPath) : "";
	const wantSid = sessionId?.trim() ?? "";
	if (!abs && !wantSid) return null;
	for (const [clientId, cs] of clients) {
		if (clientId === excludeClientId) continue;
		let conv = abs ? cs.findConversationBySessionFile(abs) : undefined;
		if (!conv && wantSid) {
			conv = cs.getConversation(wantSid);
			if (!conv && typeof cs.streamingSummariesAll === "function") {
				for (const row of cs.streamingSummariesAll()) {
					if (!row?.isStreaming || !row.convId) continue;
					const candidate = cs.getConversation(row.convId);
					if (candidate && (candidate.id === wantSid || candidate.session?.sessionId === wantSid)) {
						conv = candidate;
						break;
					}
				}
			}
		}
		if (conv && cs.conversationStreaming(conv)) {
			return {
				clientId,
				convId: conv.id,
				title: conv.title,
				cwd: conv.cwd,
				isStreaming: true,
				connected: cs.sinkCount() > 0,
			};
		}
	}
	return null;
}

/** 是否存在另一客户端仍有正在运行的会话。 */
export function hasStreamingElsewhere(clients: Clients, excludeClientId: string): boolean {
	for (const [clientId, cs] of clients) {
		if (clientId === excludeClientId) continue;
		try {
			if (cs.activeConversations() > 0) return true;
		} catch {}
	}
	return false;
}

/**
 * 按会话文件查找持有它的另一客户端。
 * elsewhereEnabled 关闭时仅保留 scheduler 后台任务互斥（普通多端可同时打开与显示）。
 */
export function findSessionOwner(
	clients: Clients,
	elsewhereEnabled: boolean,
	targetPath: string,
	excludeClientId: string,
): SessionOwnerInfo | null {
	for (const [clientId, cs] of clients) {
		if (clientId === excludeClientId) continue;
		// 默认关闭 Pi 「另一处」独占：仅保留 scheduler 后台任务互斥，允许普通多端同时打开与显示
		if (excludeClientId && !elsewhereEnabled && !clientId.startsWith("scheduler:")) continue;
		const conv = cs.findConversationBySessionFile(targetPath);
		if (conv) {
			return {
				clientId,
				convId: conv.id,
				title: conv.title,
				cwd: conv.cwd,
				isStreaming: cs.conversationStreaming(conv),
				connected: cs.sinkCount() > 0,
			};
		}
	}
	return null;
}

/** 列出某工作目录下其它客户端正在运行的会话。 */
export function listProjectRunners(clients: Clients, cwd: string, excludeClientId: string): ProjectRunnerInfo[] {
	const out: ProjectRunnerInfo[] = [];
	for (const [clientId, cs] of clients) {
		if (clientId === excludeClientId) continue;
		for (const r of cs.streamingInCwd(cwd)) out.push({ clientId, title: r.title, sessionFile: r.sessionFile });
	}
	return out;
}

/** 把一段文字投给「其它客户端」持有的指定会话；命中第一个可接收者即返回。 */
export async function steerElsewhere(
	clients: Clients,
	excludeClientId: string,
	id: string,
	text: string,
): Promise<{ ok: boolean; error?: string } | undefined> {
	for (const [clientId, cs] of clients) {
		if (clientId === excludeClientId) continue;
		try {
			const r = await cs.steerOwnConversation(id, text);
			if (r) return r;
		} catch {}
	}
	return undefined;
}

/**
 * 汇总「别处运行中」列表：跨客户端扫描运行态、去重并剔除当前客户端自己已持有的会话。
 * - offlineRowTtlMs：断连残骸行的存活宽限期（<=0 表示不下发离线行）。
 * - elsewhereEnabled：关闭时仅暴露 pi-delegate 委派子会话，其余客户端一律跳过。
 */
export function listExternalRunning(
	clients: Clients,
	offlineSince: ReadonlyMap<string, number>,
	elsewhereEnabled: boolean,
	offlineRowTtlMs: number,
	excludeClientId: string,
): ElsewhereRunning[] {
	const currentCs = clients.get(excludeClientId);
	const localFiles = new Set<string>();
	const localCwdTitles = new Set<string>();
	if (currentCs) {
		for (const b of currentCs.takeoverBriefs()) {
			if (b.sessionFile) localFiles.add(resolve(b.sessionFile));
			localCwdTitles.add(`${b.cwd}\0${b.title}`);
		}
	}

	const dedupMap = new Map<string, ElsewhereRunning>();
	const now = Date.now();

	for (const [clientId, cs] of clients) {
		if (clientId === excludeClientId) continue;
		// pi-delegate 委派子会话即使在未全局开启 piElsewhereEnabled 时也暴露为可只读旁观的运行中条目
		const isDelegate = clientId.startsWith("pi-delegate-");
		if (!elsewhereEnabled && !isDelegate) continue;
		const isPseudo = isPseudoClientId(clientId) || isDeviceTaskClientId(clientId);
		const sinkOffline = cs.sinkCount() === 0;
		// pi-delegate 仅在在线时暴露（即使已纳入伪客户端，离线也不得残留行）
		if (isDelegate && sinkOffline) continue;
		const offline = !isPseudo && sinkOffline;
		if (offline && offlineRowTtlMs <= 0) continue;
		const offlineSinceAt = offline ? (offlineSince.get(clientId) ?? 0) : 0;

		const rows = cs.streamingSummariesAll();
		// 子代理行只能活在自己父行下面：父行没被推出去时宁可不推，
		// 否则客户端拿不到父行，会把子代理当成根行飘在列表顶部。
		const parentIds = new Set(rows.filter((r) => !r.isSubagent).map((r) => r.convId));

		for (const r of rows) {
			if (r.isSubagent && (!r.parentId || !parentIds.has(r.parentId))) continue;
			const { activity, ...rest } = r;
			if (offline && !rest.isStreaming) {
				const latest = Math.max(offlineSinceAt, activity || 0);
				if (latest > 0 && now - latest > offlineRowTtlMs) continue;
			}
			const normFile = rest.sessionFile ? resolve(rest.sessionFile) : undefined;
			if (normFile && localFiles.has(normFile)) continue;
			if (rest.independent !== false && localCwdTitles.has(`${rest.cwd}\0${rest.title}`)) continue;

			const entry: ElsewhereRunning = {
				...rest,
				...(typeof activity === "number" && activity > 0 ? { modified: activity } : {}),
				owner: clientId,
				...(isDelegate ? { independent: false as const } : {}),
				...(isPseudo ? { pseudo: true as const } : {}),
				...(offline ? { ownerOffline: true as const } : {}),
			};

			const dedupKey = normFile
				? `file:${normFile}`
				: rest.independent === false
					? `shared:${JSON.stringify([clientId, rest.convId])}`
					: `title:${rest.cwd}\0${rest.title}`;
			const existing = dedupMap.get(dedupKey);
			if (existing) {
				const preferNew =
					(!existing.isStreaming && entry.isStreaming) ||
					(!existing.hasQuestion && entry.hasQuestion) ||
					(Boolean(existing.ownerOffline) && !entry.ownerOffline);
				if (preferNew) {
					dedupMap.set(dedupKey, entry);
				}
				continue;
			}
			dedupMap.set(dedupKey, entry);
		}
	}

	return [...dedupMap.values()];
}

/**
 * 在 piElsewhereEnabled 关闭（非独占锁定）时，汇总其他普通客户端正在流式运行的会话，
 * 以便各端像 Universal 引擎（agy/claude/codex）一样在左栏列表/历史行上实时显示运行中转圈标记。
 * - elsewhereEnabled 开启时返回空数组（沿用原有的 elsewhere 独占/接管机制）。
 * - 跳过 pi-delegate-*（已通过 elsewhere 只读旁观）与 scheduler:*（独立后台互斥任务）。
 * - 为避免不同客户端的局部 cN 对话 id 撞车，优先使用 sessionId，否则使用 peer:<owner>:<convId> 稳定 id。
 */
export function listPeerStreamingConversations(
	clients: Clients,
	elsewhereEnabled: boolean,
	excludeClientId: string,
): ConversationSummary[] {
	if (elsewhereEnabled) return [];

	const dedupMap = new Map<string, ConversationSummary>();

	for (const [clientId, cs] of clients) {
		if (clientId === excludeClientId) continue;
		if (clientId.startsWith("pi-delegate-") || clientId.startsWith("scheduler:")) continue;

		const rows = cs.streamingSummariesAll().filter((r) => Boolean(r?.isStreaming));
		if (rows.length === 0) continue;

		// 先为本客户端所有正在流式运行的根会话建立 convId -> 全局唯一 peerId 映射，供子代理绑定 parentId
		const convIdToPeerId = new Map<string, string>();
		const parentIds = new Set<string>();
		for (const r of rows) {
			if (!r.isSubagent && r.convId) parentIds.add(r.convId);
		}

		for (const r of rows) {
			if (r.isSubagent && (!r.parentId || !parentIds.has(r.parentId))) continue;
			const conv = r.convId ? cs.getConversation(r.convId) : undefined;
			let sessionId: string | undefined;
			let sessionFile: string | undefined = r.sessionFile;
			let messageCount = 0;
			let model: string | undefined;
			let thinkingLevel: string | undefined;
			try {
				if (conv?.session) {
					sessionId = conv.session.sessionId || undefined;
					if (!sessionFile) sessionFile = conv.session.sessionFile || undefined;
					if (typeof conv.session.getSessionStats === "function") {
						messageCount = conv.session.getSessionStats().totalMessages ?? 0;
					}
					if (conv.session.model) {
						model = `${conv.session.model.provider}/${conv.session.model.id}`;
					}
					thinkingLevel = conv.session.thinkingLevel ?? undefined;
				}
			} catch {}

			// 只对路径形态做归一：sessionFile 理论上恒为路径，但 transcript 尚未落盘时可能为空/占位值，
			// 空串归一成 undefined，避免不同客户端的空文件互相去重。
			const normFile = sessionFile ? normalizeSessionKey(sessionFile) || undefined : undefined;
			const peerId = sessionId || (r.convId ? `peer:${clientId}:${r.convId}` : normFile ? `peerfile:${normFile}` : "");
			if (!peerId) continue;
			if (r.convId) convIdToPeerId.set(r.convId, peerId);

			const dedupKey = normFile ? `file:${normFile}` : sessionId ? `sid:${sessionId}` : `id:${peerId}`;
			if (dedupMap.has(dedupKey)) continue;

			const parentId = r.isSubagent && r.parentId ? convIdToPeerId.get(r.parentId) : undefined;
			if (r.isSubagent && !parentId) continue;

			const summary: ConversationSummary = {
				id: peerId,
				rowKind: "open",
				independent: r.independent !== false,
				title: r.title,
				cwd: r.cwd,
				messageCount,
				isStreaming: true,
				isSubagent: Boolean(r.isSubagent),
				...(sessionId ? { sessionId } : {}),
				...(sessionFile ? { sessionFile } : {}),
				...(r.activity ? { modified: r.activity } : {}),
				...(r.hasQuestion ? { hasQuestion: true as const } : {}),
				...(r.forked ? { forked: true as const } : {}),
				...(parentId ? { parentId } : {}),
				...(model ? { model } : {}),
				...(thinkingLevel ? { thinkingLevel } : {}),
			};
			dedupMap.set(dedupKey, summary);
		}
	}

	return [...dedupMap.values()];
}

/** 按 SDK 会话对象反查它所属的持有方与对话 id（跨客户端扫描）。 */
export function findConversationHome(
	clients: Clients,
	sdkSession: unknown,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
): { session: any; convId: string } | undefined {
	for (const cs of clients.values()) {
		try {
			const convId = cs.conversationIdOfSession(sdkSession);
			if (convId) return { session: cs, convId };
		} catch {}
	}
	return undefined;
}

/** 按对话 id 反查唯一的子代理持有方（本地 cN id 不是全局地址，仅唯一命中才返回）。 */
export function findSubagentOwner(
	clients: Clients,
	convId: string,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
): { session: any; convId: string } | undefined {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const matches: { session: any; convId: string }[] = [];
	for (const cs of clients.values()) {
		const current = cs.resolveExecutionAddress(convId);
		if (current) matches.push({ session: cs, convId: current });
	}
	return matches.length === 1 ? matches[0] : undefined;
}

/** 定时任务那条对话的转录文件（活会话在内存里时才能解析）。 */
export function scheduledConversationFile(clients: Clients, ownerClientId: string, convId: string): string | undefined {
	if (!ownerClientId.startsWith("scheduler:") || !convId) return undefined;
	const cs = clients.get(ownerClientId);
	if (!cs) return undefined;
	try {
		const file = cs.getConversation(convId)?.session.sessionFile;
		return file ? resolve(file) : undefined;
	} catch {
		return undefined;
	}
}

/** 让后台持有方为某条定时任务对话放手（用户要把它当普通对话打开）；正在跑的回合不抢。 */
export async function releaseScheduledConversation(
	clients: Clients,
	ownerClientId: string,
	convId: string,
): Promise<boolean> {
	if (!ownerClientId.startsWith("scheduler:") || !convId) return true;
	const cs = clients.get(ownerClientId);
	if (!cs) return true;
	const conv = cs.getConversation(convId);
	if (!conv) return true;
	try {
		if (conv.session.isStreaming) return false;
	} catch {
		return false;
	}
	try {
		await cs.dismissConversation(convId);
	} catch {}
	return true;
}

/** 恢复前清理同转录的设备任务残骸持有方（无 sink 且未在运行的 device-task 客户端）。 */
export async function prepareBotSessionResume(
	clients: Map<string, RunnerClient>,
	targetPath: string,
	excludeClientId: string,
	isBotRegistered: (clientId: string) => boolean,
): Promise<void> {
	for (const [ownerId, owner] of clients) {
		if (ownerId === excludeClientId || !ownerId.startsWith("device-task-") || isBotRegistered(ownerId)) continue;
		const conv = owner.findConversationBySessionFile(targetPath);
		if (!conv || owner.conversationStreaming(conv)) continue;
		clients.delete(ownerId);
		await owner.dispose();
	}
}

/** 汇总跨客户端的待答题与待审批交互（无人值守持有方共享给各 viewer）。 */
export function collectGlobalInteractions(
	clients: Clients,
	excludeOwner?: RunnerClient,
): Extract<ServerMessage, { type: "global_interactions" }> {
	const questions: Extract<ServerMessage, { type: "global_interactions" }>["questions"] = [];
	const approvals: Extract<ServerMessage, { type: "global_interactions" }>["approvals"] = [];
	for (const [ownerId, owner] of clients) {
		if (owner === excludeOwner || !(isPseudoClientId(ownerId) || isDeviceTaskClientId(ownerId))) continue;
		for (const pending of owner.sharedPendingMessages()) {
			if (pending.type === "question_pending") questions.push({ ...pending, owner: ownerId, global: true });
			if (pending.type === "tool_approval_pending") approvals.push({ ...pending, owner: ownerId, global: true });
		}
	}
	return { type: "global_interactions", questions, approvals };
}
