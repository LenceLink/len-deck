/**
 * Pi 引擎 Layer 2：会话过户（Takeover）事务模块。
 * 职责：承载 takeoverBriefs、prepareTakeoverConversations、commitTakeoverRemoval、
 * restoreTakeoverState、insertTakeoverConvs、reclaimTakeoverConvs。
 * 严格保持两段式交接（先 insert 后 remove，零真空期）与事务性回滚语义，
 * 严禁反向导入 server/agent-service.ts。
 */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { ServerMessage } from "../protocol.js";
import type { TerminalManager } from "../terminals.js";
import type { PageCallRequest, PageCallResult } from "../browser-page-tool.js";
import type { PendingQuestion } from "../pending-question.js";
import type { RoleWaitOutcome } from "../goal-service.js";
import type { PendingApprovalEntry } from "../tool-approval.js";
import {
	bindConversationParent,
	conversationHomeOf,
	conversationParent,
	forgetConversationHome,
	hasConversationParentBinding,
	indexConversationChild,
	registerConversationHome,
} from "../conversation-identity.js";
import {
	settledApprovalRequests,
	type TakeoverApproval,
	type TakeoverPageCall,
	type TakeoverPayload,
	type TakeoverQuestion,
} from "../pi-session-helpers.js";
interface PendingPageCallEntry {
	resolve: (r: PageCallResult) => void;
	timer: ReturnType<typeof setTimeout>;
	conversationId?: string;
	req: PageCallRequest;
	timeoutMs: number;
}

/** 过户事务依赖接口（由 ClientSession 组装注入，严禁反向依赖 ClientSession 类） */
export interface PiSessionTakeoverDeps {
	homeToken: object;
	convs: Map<string, Conversation>;
	getActiveId: () => string;
	setActiveId: (id: string) => void;
	isBotExecution: () => boolean;
	pluginModelKeys: Map<string, string> | undefined;
	turnEndWaiters: Map<string, Set<(o: RoleWaitOutcome) => void>>;
	pendingQuestions: Map<string, PendingQuestion>;
	pendingPageCalls: Map<string, PendingPageCallEntry>;
	nextPageSeq: () => number;
	localParentId: (conv: Conversation) => string | undefined;
	parentExecution: (conv: Conversation) => unknown;
	switchConversation: (id: string) => Promise<void>;
	newChat: () => Promise<boolean>;
	clearAllToolWatchdogs: (conv: Conversation) => void;
	notifyGoalTakeover: (conv: Conversation) => void;
	emit: (msg: ServerMessage) => void;
	questionsChanged: () => void;
	registerQuestion: (q: PendingQuestion) => void;
	armPageCallTimeout: (
		id: string,
		resolveFn: (r: PageCallResult) => void,
		timeoutMs: number,
	) => ReturnType<typeof setTimeout>;
	ensurePendingApprovals: (conv: Conversation) => Map<string, PendingApprovalEntry>;
	nextConversationId: () => string;
	emitTerminal: (convId: string, msg: ServerMessage) => void;
	configureNativeCliRuntime: (convId: string, terminals: TerminalManager, conv?: Conversation) => void;
	notifyTerminalIdle: (convId: string, terminalId: string, idleMs: number, title: string, lastLines: string) => void;
	onEvent: (conv: Conversation, event: AgentSessionEvent) => void;
	getBaseToolWatchdogTimeoutMs: () => number;
	rearmToolWatchdog: (conv: Conversation, toolCallId: string, remainingMs: number, baseMs: number) => void;
	removeConversation: (id: string) => void;
}

export function runPiTakeoverBriefs(deps: PiSessionTakeoverDeps): {
	id: string;
	title: string;
	cwd: string;
	parentId?: string;
	isSubagent: boolean;
	isEphemeral?: boolean;
	sessionFile?: string;
}[] {
	return [...deps.convs.values()].map((c) => {
		let sessionFile: string | undefined;
		try {
			sessionFile = c.session.sessionFile ? resolve(c.session.sessionFile) : undefined;
		} catch {}
		const parentId = deps.localParentId(c);
		return {
			id: c.id,
			title: c.title,
			cwd: c.cwd,
			...(parentId ? { parentId } : {}),
			isSubagent: c.isSubagent,
			isEphemeral: !!c.isEphemeral,
			...(sessionFile ? { sessionFile } : {}),
		};
	});
}

/**
 * 过户交接第一步：把要搬的对话从当前页的排队/订阅/看门狗里摘出来，组装 payload。
 * 本步不动 `convs`，持有权等目标页 `insertTakeoverConvs` 完成后再由 `commitTakeoverRemoval` 摘掉。
 */
export async function runPiPrepareTakeoverConversations(
	deps: PiSessionTakeoverDeps,
	ids: string[],
): Promise<{ ok: true; payload: TakeoverPayload } | { ok: false; reason: "missing" | "empty" }> {
	if (deps.isBotExecution()) return { ok: false, reason: "missing" };
	const set = new Set(ids);
	const convs = [...deps.convs.values()].filter((c) => set.has(c.id));
	if (convs.length === 0) return { ok: false, reason: "missing" };
	for (const conv of deps.convs.values()) deps.parentExecution(conv);
	for (const conv of convs) conv.transferring = true;
	try {
		if (set.has(deps.getActiveId())) {
			const remaining =
				[...deps.convs.values()].find((c) => !set.has(c.id) && !c.isSubagent) ??
				[...deps.convs.values()].find((c) => !set.has(c.id));
			if (remaining) {
				await deps.switchConversation(remaining.id);
			} else if (!(await deps.newChat())) {
				return { ok: false, reason: "empty" };
			}
		}
	} finally {
		for (const conv of convs) delete conv.transferring;
	}
	for (const conv of convs) {
		deps.pluginModelKeys?.delete(conv.id);
		deps.clearAllToolWatchdogs(conv);
		conv.unsubscribe?.();
		conv.unsubscribe = undefined;
		const waiters = deps.turnEndWaiters.get(conv.id);
		if (waiters) {
			deps.turnEndWaiters.delete(conv.id);
			for (const fn of waiters) fn("gone");
		}
		deps.notifyGoalTakeover(conv);
	}
	const questions: TakeoverQuestion[] = [];
	for (const [qid, p] of deps.pendingQuestions) {
		if (p.conversationId !== undefined && set.has(p.conversationId)) {
			deps.pendingQuestions.delete(qid);
			p.onSettled = undefined;
			questions.push(p);
			deps.emit({ type: "question_retracted", id: qid });
		}
	}
	const pageCalls: TakeoverPageCall[] = [];
	for (const [pid, p] of deps.pendingPageCalls) {
		if (p.conversationId !== undefined && set.has(p.conversationId)) {
			deps.pendingPageCalls.delete(pid);
			clearTimeout(p.timer);
			pageCalls.push({ resolve: p.resolve, req: p.req, timeoutMs: p.timeoutMs, conversationId: p.conversationId });
		}
	}
	const approvals: TakeoverApproval[] = [];
	for (const conv of convs) {
		if (conv.pendingApprovals && conv.pendingApprovals.size > 0) {
			for (const [, a] of conv.pendingApprovals) {
				approvals.push(Object.assign(a, { conversationId: a.conversationId ?? conv.id }));
			}
			conv.pendingApprovals.clear();
		}
	}
	deps.questionsChanged();
	return { ok: true, payload: { convs, questions, pageCalls, approvals } };
}

/**
 * 过户交接第二步：目标页接管后摘掉来源页的持有权。同步且紧跟 `insertTakeoverConvs` 之后调用。
 */
export function runPiCommitTakeoverRemoval(deps: PiSessionTakeoverDeps, payload: TakeoverPayload): void {
	// 按对象身份摘，不按 id：insertTakeoverConvs 撞号重编后来源页 map 的 key 仍是旧 id
	const moved = new Set(payload.convs);
	for (const [id, conv] of deps.convs) {
		if (!moved.has(conv)) continue;
		deps.convs.delete(id);
		if (conversationHomeOf(conv) === deps.homeToken) forgetConversationHome(conv);
	}
	if (!deps.convs.has(deps.getActiveId())) {
		const fallback = [...deps.convs.values()].find((c) => !c.isSubagent) ?? [...deps.convs.values()][0];
		if (fallback) deps.setActiveId(fallback.id);
	}
}

/**
 * 恢复随过户打包的挂起交互（问卷 / 页面调用 / 工具审批）并重新登记 home。
 */
export function runPiRestoreTakeoverState(
	deps: PiSessionTakeoverDeps,
	payload: TakeoverPayload,
	mainId: string,
	fix: (id: string) => string = (id) => id,
): void {
	for (const conv of payload.convs) registerConversationHome(conv, deps.homeToken);
	for (const q of payload.questions) {
		q.conversationId = fix(q.conversationId);
		deps.registerQuestion(q);
	}
	for (const p of payload.pageCalls) {
		const nid = `p-${deps.nextPageSeq()}`;
		const timer = deps.armPageCallTimeout(nid, p.resolve, p.timeoutMs);
		deps.pendingPageCalls.set(nid, {
			resolve: p.resolve,
			timer,
			conversationId: fix(p.conversationId),
			req: p.req,
			timeoutMs: p.timeoutMs,
		});
		deps.emit({
			type: "page_request",
			id: nid,
			op: p.req.op,
			args: p.req.args,
			target: p.req.target,
			timeoutMs: p.timeoutMs,
		});
	}
	for (const a of payload.approvals) {
		if (settledApprovalRequests.has(a)) continue;
		const nid = `appr-${randomUUID()}`;
		const aConvId = fix(a.conversationId);
		const targetConv = deps.convs.get(aConvId);
		if (!targetConv) continue;
		const entry = Object.assign(a, { id: nid, conversationId: aConvId }) as PendingApprovalEntry;
		deps.ensurePendingApprovals(targetConv).set(nid, entry);
		if (aConvId === mainId) {
			deps.emit({
				type: "tool_approval_pending",
				id: nid,
				toolCallId: a.toolCallId,
				toolName: a.toolName,
				params: a.params as Record<string, unknown>,
				reason: a.reason,
				reasonEn: a.reasonEn,
				...(a.category ? { category: a.category } : {}),
				...(a.hits ? { hits: a.hits } : {}),
				conversationId: aConvId,
				...(a.conversationTitle ? { conversationTitle: a.conversationTitle } : {}),
			});
		}
	}
	if (payload.questions.length > 0) deps.questionsChanged();
}

export function runPiInsertTakeoverConvs(deps: PiSessionTakeoverDeps, payload: TakeoverPayload): string {
	if (deps.isBotExecution()) throw new Error("Bot sessions cannot receive transferred conversations");
	const remap = new Map<string, string>();
	const incomingIds = new Set(payload.convs.map((conv) => conv.id));
	const reserved = new Set([...deps.convs.keys(), ...incomingIds]);
	for (const conv of payload.convs) {
		if (!hasConversationParentBinding(conv)) {
			bindConversationParent(
				conv,
				payload.convs.find((candidate) => candidate.id === conv.parentId),
			);
		}
	}
	for (const conv of payload.convs) {
		if (deps.convs.has(conv.id)) {
			let next: string;
			do next = deps.nextConversationId();
			while (reserved.has(next));
			reserved.add(next);
			remap.set(conv.id, next);
		}
	}
	const fix = (id: string): string => remap.get(id) ?? id;
	const parentDisplayIds = new Map(
		payload.convs.map((conv) => {
			const parent = conversationParent(conv) as Conversation | undefined;
			return [conv, parent ? (payload.convs.includes(parent) ? fix(parent.id) : parent.id) : undefined];
		}),
	);
	let mainId = "";
	for (const conv of payload.convs) {
		conv.id = fix(conv.id);
		conv.parentId = parentDisplayIds.get(conv);
		if (!conv.isSubagent && !mainId) {
			mainId = conv.id;
			conv.listed = true;
		}
		conv.lastActiveAt = Date.now();
		conv.terminals.rebindEmit((msg) => deps.emitTerminal(conv.id, msg));
		deps.configureNativeCliRuntime(conv.id, conv.terminals, conv);
		conv.terminals.onAgentIdle = (terminalId, idleMs, title, lastLines) =>
			deps.notifyTerminalIdle(conv.id, terminalId, idleMs, title, lastLines);
		conv.unsubscribe?.();
		conv.unsubscribe = conv.session.subscribe((event) => deps.onEvent(conv, event));
		for (const [toolCallId, start] of conv.toolStartTimes) {
			if (!conv.toolWatchdogs.has(toolCallId)) {
				const baseMs = deps.getBaseToolWatchdogTimeoutMs();
				if (baseMs > 0) {
					deps.rearmToolWatchdog(conv, toolCallId, baseMs - (Date.now() - start), baseMs);
				}
			}
		}

		let incomingFile: string | undefined;
		try {
			incomingFile = conv.session.sessionFile ? resolve(conv.session.sessionFile) : undefined;
		} catch {}
		if (incomingFile) {
			for (const [existingId, existingConv] of deps.convs) {
				if (existingId === conv.id) continue;
				let existingFile: string | undefined;
				try {
					existingFile = existingConv.session.sessionFile ? resolve(existingConv.session.sessionFile) : undefined;
				} catch {}
				if (existingFile && existingFile === incomingFile) {
					if (existingId === deps.getActiveId()) {
						existingConv.listed = false;
						existingConv.pinned = false;
					} else {
						deps.removeConversation(existingId);
					}
				}
			}
		}

		deps.convs.set(conv.id, conv);
		indexConversationChild(conv);
	}
	if (!mainId) mainId = payload.convs[0]?.id ?? "";
	runPiRestoreTakeoverState(deps, payload, mainId, fix);
	return mainId;
}

export function runPiReclaimTakeoverConvs(deps: PiSessionTakeoverDeps, payload: TakeoverPayload): void {
	const moved = new Set(payload.convs);
	for (const request of payload.questions) {
		if (deps.pendingQuestions.get(request.id) === request) {
			deps.pendingQuestions.delete(request.id);
			request.onSettled = undefined;
		}
	}
	if (payload.pageCalls.length > 0) {
		const resolves = new Set(payload.pageCalls.map((p) => p.resolve));
		for (const [id, pending] of deps.pendingPageCalls) {
			if (!resolves.has(pending.resolve)) continue;
			deps.pendingPageCalls.delete(id);
			clearTimeout(pending.timer);
		}
	}
	if (payload.approvals.length > 0) {
		const approvals = new Set<object>(payload.approvals);
		for (const conv of deps.convs.values()) {
			if (!moved.has(conv) || !conv.pendingApprovals) continue;
			for (const [aid, entry] of conv.pendingApprovals) {
				if (!approvals.has(entry)) continue;
				conv.pendingApprovals.delete(aid);
				deps.emit({ type: "tool_approval_resolved", id: aid });
			}
		}
	}
	for (const [id, conv] of deps.convs) {
		if (!moved.has(conv)) continue;
		deps.convs.delete(id);
		if (conversationHomeOf(conv) === deps.homeToken) forgetConversationHome(conv);
	}
	if (!deps.convs.has(deps.getActiveId())) {
		const fallback = [...deps.convs.values()].find((c) => !c.isSubagent) ?? [...deps.convs.values()][0];
		if (fallback) deps.setActiveId(fallback.id);
	}
}
