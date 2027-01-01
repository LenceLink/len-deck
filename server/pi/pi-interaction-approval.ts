/**
 * Pi 工具审批交互通道（Layer 3）。
 *
 * 承载 `askApproval`、`resolveToolApproval`、`autoApprovePendingApprovals`、
 * `setApprovalPolicy`、`cancelPendingApprovals` 与审批快照投影。
 */

import { randomUUID } from "node:crypto";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { Conversation } from "../contracts/agent-contracts.js";
import { settledApprovalRequests } from "../pi-session-helpers.js";
import type { UiApprovalCategory, UiApprovalHit, UiApprovalPolicyState, UiState } from "../protocol.js";
import { cachedPiSessionCoreDeps, extendPiSessionCore, type PiSessionCore } from "./pi-session-core.js";
import {
	approvalSuppressionReason,
	isApprovalPolicyEmpty,
	unattendedApprovalTimeoutMs,
	type ApprovalPolicy,
	type PendingApprovalEntry,
	type ToolApprovalResolution,
} from "../tool-approval.js";

/** 工具审批域依赖接口 */
export interface PiApprovalDeps extends PiSessionCore {
	getActiveConv: () => Conversation | undefined;
	notifyMobile: (
		conv: Conversation,
		kind: "done" | "approval" | "question" | "error",
		eventId: string,
		sessionId?: string,
		createdAt?: number,
	) => void;
	emitApprovalResolvedOnHome: (session: AgentSession, id: string) => void;
	ensurePendingApprovals: (conv: Conversation) => Map<string, PendingApprovalEntry>;
	findPendingApproval: (id: string) => { conv: Conversation; entry: PendingApprovalEntry } | undefined;
	getLegacyPendingApprovals?: () => Map<string, PendingApprovalEntry> | undefined;
}

/** 发起一次高危工具审批请求 */
export function runPiAskApproval(
	deps: PiApprovalDeps,
	toolCallId: string,
	toolName: string,
	params: unknown,
	reason?: string,
	reasonEn?: string,
	conversationId?: string,
	category?: UiApprovalCategory,
	hits?: UiApprovalHit[],
	signal?: AbortSignal,
): Promise<ToolApprovalResolution> {
	return new Promise((resolve) => {
		if (deps.isDisposed() || signal?.aborted) {
			resolve({ decision: "deny", reason: "会话已关闭" });
			return;
		}
		const id = `appr-${randomUUID()}`;
		const targetConv = conversationId ? deps.convs.get(conversationId) : deps.getActiveConv();
		const resolvedConvId = conversationId ?? targetConv?.id ?? deps.getActiveId();
		const conv = (resolvedConvId ? deps.convs.get(resolvedConvId) : undefined) ?? targetConv;
		if (!conv) {
			resolve({ decision: "deny", reason: "目标对话不存在" });
			return;
		}
		const settings = deps.getSettings();
		const perm = conv?.permissionPreset ?? settings.defaultPermissionPreset ?? "workspace-write-never";
		const approvalEnabled = perm !== "danger-full-access" && settings.toolApprovalEnabled !== false;
		const suppression = approvalSuppressionReason(
			conv?.approvalPolicy,
			approvalEnabled,
			category?.id,
			toolName,
			params,
		);
		if (suppression) {
			deps.auditLogger.record({
				conversationId: resolvedConvId,
				toolName,
				params,
				decision: "approved",
				decisionSource:
					suppression === "disabled"
						? "suppressed_disabled"
						: suppression === "allow-all"
							? "suppressed_all"
							: "suppressed_category",
				categoryId: category?.id,
				reason,
			});
			resolve({ decision: "approve" });
			return;
		}
		const conversationTitle = conv?.title;
		let parentTool: string | undefined;
		if (conv?.activeToolCalls) {
			for (const [cid, name] of conv.activeToolCalls.entries()) {
				if (name === "codemode" && cid !== toolCallId) {
					parentTool = "codemode";
					break;
				}
			}
		}
		const approvalSession = conv.session;
		let settled = false;
		let unattendedTimer: ReturnType<typeof setTimeout> | null = null;
		const onAbort = () => {
			if (settled) return;
			finish({ decision: "deny", reason: "Operation canceled" });
			deps.emitApprovalResolvedOnHome(approvalSession, entry.id);
		};
		const finish = (result: ToolApprovalResolution) => {
			if (settled) return;
			settled = true;
			if (unattendedTimer) {
				clearTimeout(unattendedTimer);
				unattendedTimer = null;
			}
			settledApprovalRequests.add(entry);
			signal?.removeEventListener("abort", onAbort);
			if (conv.pendingApprovals?.get(entry.id) === entry) conv.pendingApprovals?.delete(entry.id);
			resolve(result);
		};
		const entry: PendingApprovalEntry = {
			id,
			toolCallId,
			toolName,
			params: params as Record<string, unknown>,
			reason,
			reasonEn,
			...(category ? { category } : {}),
			...(hits && hits.length > 0 ? { hits } : {}),
			...(parentTool ? { parentTool } : {}),
			conversationId: conv.id,
			conversationTitle,
			resolve: finish,
			createdAt: Date.now(),
		};
		deps.ensurePendingApprovals(conv).set(id, entry);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
			return;
		}
		const unattendedApprovalMs = unattendedApprovalTimeoutMs(deps.getClientId() ?? "");
		if (unattendedApprovalMs !== null) {
			unattendedTimer = setTimeout(() => {
				if (settled) return;
				const seconds = Math.round(unattendedApprovalMs / 1000);
				deps.emitNotice(
					"warning",
					`无人值守审批超时（${seconds}s）：已拒绝工具 ${toolName}。如需自动放行请调整审批策略或该会话的白名单。`,
					`Unattended approval timed out after ${seconds}s: tool ${toolName} was denied. Adjust the approval policy to allow it.`,
				);
				deps.auditLogger.record({
					conversationId: conv.id,
					toolName,
					params,
					decision: "denied",
					decisionSource: "unattended_timeout",
					...(category ? { categoryId: category.id } : {}),
					reason: "unattended approval timeout",
				});
				finish({ decision: "deny", reason: "Unattended approval timeout" });
			}, unattendedApprovalMs);
			unattendedTimer.unref?.();
		}
		deps.notifyMobile(conv, "approval", id, conv.session?.sessionId, entry.createdAt);
		deps.emit({
			type: "tool_approval_pending",
			id,
			toolCallId,
			toolName,
			params: params as Record<string, unknown>,
			reason,
			reasonEn,
			...(category ? { category } : {}),
			...(hits && hits.length > 0 ? { hits } : {}),
			...(parentTool ? { parentTool } : {}),
			conversationId: conv.id,
			...(conversationTitle ? { conversationTitle } : {}),
		});
		deps.flushSnapshot();
	});
}

/** 响应一条待处理的工具审批 */
export function runPiResolveToolApproval(
	deps: PiApprovalDeps,
	id: string,
	decision: "approve" | "deny" | "edit",
	editedParams?: unknown,
	reason?: string,
	scope?: "once" | "category" | "all",
): boolean {
	let found = deps.findPendingApproval(id);
	const legacyMap = deps.getLegacyPendingApprovals?.();
	if (!found && legacyMap) {
		const legacyPending = legacyMap.get(id);
		if (legacyPending) {
			const convId = legacyPending.conversationId ?? deps.getActiveId();
			const conv = convId ? deps.convs.get(convId) : undefined;
			if (conv) found = { conv, entry: legacyPending };
		}
	}
	if (!found) return false;
	const { conv, entry: pending } = found;
	const convId = conv.id;
	conv.pendingApprovals?.delete(id);
	legacyMap?.delete(id);
	deps.auditLogger.record({
		conversationId: convId,
		toolName: pending.toolName,
		params: decision === "edit" ? editedParams : pending.params,
		decision: decision === "approve" ? "approved" : decision === "edit" ? "edited" : "denied",
		decisionSource: "user_dialog",
		scope: decision === "approve" ? scope : undefined,
		userEdited: decision === "edit",
		categoryId: pending.category?.id,
		reason: decision === "deny" ? reason : pending.reason,
	});
	conv.autonomousTurnsWithoutUser = 0;
	conv.consecutiveIdleWakeTurns = 0;
	conv.recentWakeSubagentIds = [];
	pending.resolve({ decision, editedParams, reason });
	deps.emit({ type: "tool_approval_resolved", id });
	if (decision === "approve" && scope && scope !== "once") {
		const policy = ensureApprovalPolicy(conv);
		if (scope === "all") policy.allowAll = true;
		else if (pending.category) policy.categories.set(pending.category.id, pending.category);
		emitApprovalPolicyNotice(deps, scope, pending.category, approveCoveredPending(deps, conv, policy));
		deps.pushSettings();
	}
	deps.flushSnapshot();
	return true;
}

export function ensureApprovalPolicy(conv: Conversation): ApprovalPolicy {
	if (!conv.approvalPolicy) conv.approvalPolicy = { allowAll: false, categories: new Map() };
	return conv.approvalPolicy;
}

function approveCoveredPending(deps: PiApprovalDeps, conv: Conversation, policy: ApprovalPolicy): number {
	let n = 0;
	if (!conv.pendingApprovals || conv.pendingApprovals.size === 0) return 0;
	for (const [oid, o] of [...conv.pendingApprovals]) {
		if (!approvalSuppressionReason(policy, true, o.category?.id, o.toolName, o.params)) continue;
		conv.pendingApprovals.delete(oid);
		deps.auditLogger.record({
			conversationId: conv.id,
			toolName: o.toolName,
			params: o.params,
			decision: "approved",
			decisionSource: "batch_approved_policy",
			categoryId: o.category?.id,
			reason: o.reason,
		});
		o.resolve({ decision: "approve" });
		deps.emit({ type: "tool_approval_resolved", id: oid });
		n++;
	}
	return n;
}

function emitApprovalPolicyNotice(
	deps: PiApprovalDeps,
	scope: "category" | "all",
	category?: UiApprovalCategory,
	auto = 0,
): void {
	const tailZh = auto > 0 ? `，并已自动放行另外 ${auto} 项待审批` : "";
	const tailEn = auto > 0 ? ` (auto-approved ${auto} other pending request(s))` : "";
	if (scope === "all") {
		deps.emit({
			type: "notice",
			level: "info",
			text: `本对话已允许全部工具审批，后续高危操作不再询问${tailZh}；可在 设置 →「工具」页撤销。`,
			textEn: `All tool approvals are now allowed in this conversation${tailEn}; revoke it under Settings → Tools.`,
		});
		return;
	}
	const label = category?.label ?? "同类";
	const labelEn = category?.labelEn ?? "this category";
	deps.emit({
		type: "notice",
		level: "info",
		text: `本对话已允许「${label}」类操作，后续同类不再询问${tailZh}；可在 设置 →「工具」页撤销。`,
		textEn: `Allowed "${labelEn}" in this conversation${tailEn}; revoke it under Settings → Tools.`,
	});
}

/** 批量自动放行全部待审批请求 */
export function runPiAutoApprovePendingApprovals(deps: PiApprovalDeps, reasonZh: string, reasonEn: string): void {
	let n = 0;
	for (const conv of deps.convs.values()) {
		if (!conv.pendingApprovals || conv.pendingApprovals.size === 0) continue;
		for (const [oid, o] of [...conv.pendingApprovals]) {
			conv.pendingApprovals.delete(oid);
			deps.auditLogger.record({
				conversationId: o.conversationId,
				toolName: o.toolName,
				params: o.params,
				decision: "approved",
				decisionSource: "batch_approved_disabled",
				categoryId: o.category?.id,
				reason: o.reason,
			});
			o.resolve({ decision: "approve" });
			deps.emit({ type: "tool_approval_resolved", id: oid });
			n++;
		}
	}
	if (n > 0) {
		deps.emit({
			type: "notice",
			level: "info",
			text: `${reasonZh}，已自动放行 ${n} 项待审批。`,
			textEn: `${reasonEn} — auto-approved ${n} pending request(s).`,
		});
		deps.flushSnapshot();
	}
}

/** 读取当前激活对话的审批策略状态 */
export function runPiApprovalPolicyState(deps: PiApprovalDeps): UiApprovalPolicyState {
	const activeId = deps.getActiveId();
	const conv = deps.convs.get(activeId);
	const policy = conv?.approvalPolicy;
	return {
		conversationId: activeId,
		allowAll: policy?.allowAll ?? false,
		categories: policy ? [...policy.categories.values()] : [],
	};
}

/** 更新会话级工具审批策略 */
export function runPiSetApprovalPolicy(
	deps: PiApprovalDeps,
	partial: { conversationId?: string; allowAll?: boolean; categories?: string[] },
): void {
	const convId = partial.conversationId ?? deps.getActiveId();
	if (!convId) return;
	const conv = deps.convs.get(convId);
	if (!conv || conv.isSubagent) return;
	const cur = conv.approvalPolicy;
	const next: ApprovalPolicy = {
		allowAll: partial.allowAll ?? cur?.allowAll ?? false,
		categories: new Map(cur?.categories ?? []),
	};
	if (partial.categories) {
		const keep = new Set(partial.categories);
		for (const key of [...next.categories.keys()]) if (!keep.has(key)) next.categories.delete(key);
	}
	conv.approvalPolicy = isApprovalPolicyEmpty(next) ? undefined : next;
	deps.pushSettings();
	deps.flushSnapshot();
}

/** 投影所有对话的待审批列表 */
export function pendingApprovalsForSnapshot(
	convs: Map<string, Conversation>,
): NonNullable<UiState["pendingApprovals"]> {
	return [...convs.values()]
		.flatMap((conv) =>
			[...(conv.pendingApprovals?.values() ?? [])].map((entry) => ({
				id: entry.id,
				toolCallId: entry.toolCallId,
				toolName: entry.toolName,
				params: entry.params,
				reason: entry.reason,
				reasonEn: entry.reasonEn,
				category: entry.category,
				hits: entry.hits,
				parentTool: entry.parentTool,
				conversationId: entry.conversationId,
				conversationTitle: entry.conversationTitle,
				createdAt: entry.createdAt,
			})),
		)
		.sort((a, b) => a.createdAt - b.createdAt);
}

/** 投影单会话首个待审批条目 */
export function pendingApprovalForSnapshot(conv: Conversation | undefined): UiState["pendingApproval"] {
	if (!conv?.pendingApprovals || conv.pendingApprovals.size === 0) return null;
	for (const [id, p] of conv.pendingApprovals) {
		return {
			id,
			toolCallId: p.toolCallId,
			toolName: p.toolName,
			params: p.params,
			reason: p.reason,
			reasonEn: p.reasonEn,
			...(p.category ? { category: p.category } : {}),
			...(p.hits ? { hits: p.hits } : {}),
			conversationId: p.conversationId,
			conversationTitle: p.conversationTitle,
		};
	}
	return null;
}

/** 取消所有对话中挂起的审批请求 */
export function runPiCancelPendingApprovals(deps: PiApprovalDeps): void {
	for (const conv of deps.convs.values()) {
		if (!conv.pendingApprovals || conv.pendingApprovals.size === 0) continue;
		for (const [id, a] of conv.pendingApprovals) {
			try {
				a.resolve({ decision: "deny", reason: "会话已关闭" });
			} catch {}
			deps.emit({ type: "tool_approval_resolved", id });
		}
		conv.pendingApprovals.clear();
	}
}

const approvalCache = new WeakMap<object, PiApprovalDeps>();

/** 构造工具审批域协作者依赖（宿主属性由 PiSessionCore getter 实时透传） */
export function createPiApprovalDeps(core: PiSessionCore, host: any): PiApprovalDeps {
	return cachedPiSessionCoreDeps(approvalCache, host, () => {
		const specific: Partial<PiApprovalDeps> = {
			getActiveConv: () => host.conv,
			notifyMobile: (conv, kind, eventId, sessionId, createdAt) =>
				host.notifyMobile(conv, kind, eventId, sessionId, createdAt),
			emitApprovalResolvedOnHome: (approvalSession, id) => {
				const home = host.findConversationHome?.(approvalSession);
				(home?.session ?? host).emit({ type: "tool_approval_resolved", id });
				(home?.session ?? host).flushSnapshot();
			},
			ensurePendingApprovals: (conv) => host.ensurePendingApprovals(conv),
			findPendingApproval: (id) =>
				typeof host.findPendingApproval === "function" ? host.findPendingApproval(id) : undefined,
			getLegacyPendingApprovals: () => host.pendingApprovals,
		};
		return extendPiSessionCore<PiApprovalDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}
