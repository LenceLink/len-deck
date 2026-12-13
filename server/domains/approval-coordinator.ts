import type { ServerMessage, UiToolApproval } from "../protocol.js";
import {
	approvalSuppressionReason,
	checkDangerousToolCall,
	unattendedApprovalTimeoutMs,
	type ApprovalPolicy,
	type ApprovalRule,
	type DangerousCheckResult,
} from "../tool-approval.js";

export type ApprovalDecision = "approve" | "edit" | "deny";

export interface ManagedApprovalEntry<TMeta = unknown> {
	id: string;
	requestId: string;
	toolName: string;
	approval: UiToolApproval;
	meta: TMeta;
	onRespond: (decision: ApprovalDecision, editedParams?: Record<string, unknown>, reason?: string) => void;
}

export interface ApprovalCoordinatorHooks {
	getClientId: () => string;
	hasAttachedClients: () => boolean;
	send: (msg: ServerMessage) => void;
	flushSnapshot: () => void;
	emitNotice: (level: "info" | "warning" | "error", text: string, textEn: string) => void;
}

/**
 * 统一评估工具调用的审批策略与危险规则：
 * 结合白名单策略抑制（allowAll / category）与规则引擎（DEFAULT_APPROVAL_RULES / 自定义规则）。
 */
export function evaluateToolApprovalGate(opts: {
	toolName: string;
	params: unknown;
	cwd: string;
	workspaceRoots?: string[];
	rules?: ApprovalRule[];
	policy?: ApprovalPolicy;
	enabled: boolean;
}): {
	danger: DangerousCheckResult;
	suppressedBy: "disabled" | "allow-all" | "category" | null;
	needsApproval: boolean;
} {
	const danger = checkDangerousToolCall(opts.toolName, opts.params, opts.cwd, opts.workspaceRoots, opts.rules);
	if (!danger.dangerous || danger.denied) {
		return { danger, suppressedBy: null, needsApproval: false };
	}
	const suppressedBy = approvalSuppressionReason(
		opts.policy,
		opts.enabled,
		danger.category?.id,
		opts.toolName,
		opts.params,
	);
	return {
		danger,
		suppressedBy,
		needsApproval: suppressedBy === null,
	};
}

/**
 * 跨引擎共享的待决审批队列与超时协调器：
 * 统一收口无人连接自动拒绝、伪客户端无人值守超时、决断派发与多端快照恢复；
 * 各引擎仅通过 `onRespond` 保留各自底层阻塞/回传原语（不强行拉平协议差异）。
 */
export class ApprovalCoordinator<TMeta = unknown> {
	private readonly pending = new Map<string, ManagedApprovalEntry<TMeta>>();
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(private readonly hooks: ApprovalCoordinatorHooks) {}

	get size(): number {
		return this.pending.size;
	}

	enqueue(opts: {
		id: string;
		requestId: string;
		toolName: string;
		approval: UiToolApproval;
		meta: TMeta;
		onRespond: (decision: ApprovalDecision, editedParams?: Record<string, unknown>, reason?: string) => void;
	}): boolean {
		if (!this.hooks.hasAttachedClients()) {
			opts.onRespond("deny", undefined, "no attached client");
			this.hooks.emitNotice(
				"warning",
				`无人可答的审批（该会话没有已连接的界面）：已拒绝工具 ${opts.toolName}。`,
				`Approval nobody can answer (no attached client): tool ${opts.toolName} was denied.`,
			);
			return false;
		}

		this.clearTimer(opts.id);
		this.pending.set(opts.id, {
			id: opts.id,
			requestId: opts.requestId,
			toolName: opts.toolName,
			approval: opts.approval,
			meta: opts.meta,
			onRespond: opts.onRespond,
		});

		const timeoutMs = unattendedApprovalTimeoutMs(this.hooks.getClientId());
		if (timeoutMs !== null) {
			const timer = setTimeout(() => {
				this.timers.delete(opts.id);
				const entry = this.pending.get(opts.id);
				if (!entry) return;
				this.pending.delete(opts.id);
				entry.onRespond("deny", undefined, "unattended timeout");
				this.hooks.send({ type: "tool_approval_resolved", id: opts.id });
				this.hooks.flushSnapshot();
				this.hooks.emitNotice(
					"warning",
					`无人值守审批超时（${Math.round(timeoutMs / 1000)}s）：已拒绝工具 ${opts.toolName}。`,
					`Unattended approval timed out after ${Math.round(timeoutMs / 1000)}s: tool ${opts.toolName} was denied.`,
				);
			}, timeoutMs);
			timer.unref?.();
			this.timers.set(opts.id, timer);
		}

		this.hooks.send({ type: "tool_approval_pending", ...opts.approval });
		return true;
	}

	resolve(id: string, decision: ApprovalDecision, editedParams?: Record<string, unknown>, reason?: string): boolean {
		const entry = this.pending.get(id);
		if (!entry) return false;
		this.pending.delete(id);
		this.clearTimer(id);
		entry.onRespond(decision, editedParams, reason);
		this.hooks.send({ type: "tool_approval_resolved", id });
		this.hooks.flushSnapshot();
		return true;
	}

	denyAll(reason: string, convId?: string): void {
		if (this.pending.size === 0) return;
		const entries = [...this.pending.entries()];
		let changed = false;
		for (const [id, entry] of entries) {
			if (convId && entry.approval.conversationId && entry.approval.conversationId !== convId) {
				continue;
			}
			this.pending.delete(id);
			this.clearTimer(id);
			entry.onRespond("deny", undefined, reason);
			this.hooks.send({ type: "tool_approval_resolved", id });
			changed = true;
		}
		if (changed) {
			this.hooks.flushSnapshot();
		}
	}

	getFirstForConv(convId: string): UiToolApproval | null {
		for (const entry of this.pending.values()) {
			if (!entry.approval.conversationId || entry.approval.conversationId === convId) {
				return entry.approval;
			}
		}
		return null;
	}

	getAllForConv(convId: string): UiToolApproval[] {
		const list: UiToolApproval[] = [];
		for (const entry of this.pending.values()) {
			if (!entry.approval.conversationId || entry.approval.conversationId === convId) {
				list.push(entry.approval);
			}
		}
		return list;
	}

	dispose(): void {
		this.denyAll("disposed");
		for (const timer of this.timers.values()) {
			clearTimeout(timer);
		}
		this.timers.clear();
		this.pending.clear();
	}

	private clearTimer(id: string): void {
		const timer = this.timers.get(id);
		if (!timer) return;
		clearTimeout(timer);
		this.timers.delete(id);
	}
}
