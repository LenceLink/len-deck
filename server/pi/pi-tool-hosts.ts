/**
 * Pi 引擎 Layer 2：工具与通信宿主（Tool Host）纯组装工厂。
 *
 * 收口原先散落在 `server/agent-service.ts` 中的 `*Host` 组装方法，
 * 仅做依赖装配，不承载业务状态机；宿主能力通过结构宽松的 `host` 视图访问。
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ClaimFilesHost } from "../claim-files-tool.js";
import type { CompactContextHost } from "../compact-context-tool.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { conversationIdentity } from "../conversation-identity.js";
import type { DeliveryHost } from "../conversation-delivery.js";
import type { ConversationReadHost } from "../conversation-read-tool.js";
import * as lazyToolsHost from "../domains/lazy-tools-host.js";
import type { LoadToolsHost } from "../load-tools-tool.js";
import type { McpManageToolHost } from "../mcp-agent-tool.js";
import type { ScheduleToolHost } from "../schedule-agent-tool.js";
import type { SkillToolHost } from "../skill-tool.js";
import type { LedgerRunRecord } from "../subagent-ledger.js";
import type { SubagentToolHost } from "../subagents.js";
import {
	createClaimToolHost,
	createCompactContextHost,
	createConversationReadHost,
	createScheduleToolHost,
	createSkillToolHost,
} from "../tool-host-factories.js";

/** 宿主视图：由 ClientSession 传入，跨层结构访问（禁止反向导入 ClientSession 类型） */
type HostLike = any;

/** 组装对话入站投递宿主 */
export function createPiDeliveryHost(host: HostLike, conv: Conversation): DeliveryHost {
	return {
		mode: () => host.deliveryModeOf(conv),
		deliver: (intent) => host.deliverIntent(conv, intent),
		onDelivered: (intent) => host.commitIntent(conv, intent),
		onDropped: (intent, reason, error) => host.dropIntent(conv, intent, reason, error),
		onRetryable: (intent, error) => {
			console.warn(`[delivery] ${intent.kind} 提交点副作用失败`, error);
		},
	};
}

/** 组装延迟加载工具宿主 */
export function createPiLoadToolsHost(host: HostLike, ownerId: string | undefined): LoadToolsHost {
	return lazyToolsHost.createLoadToolsHost(host as unknown as lazyToolsHost.LazyToolsHost, ownerId);
}

/** 组装定时任务工具宿主 */
export function createPiScheduleToolHost(host: HostLike, anchor?: { session?: AgentSession }): ScheduleToolHost {
	const source = () => {
		const home = anchor?.session ? host.toolConversationHome(anchor.session) : undefined;
		if (!home) throw new Error("Scheduled-task source session is no longer available");
		return home;
	};
	const scheduleHost = createScheduleToolHost({
		getSchedulerStore: () => host.schedulerStore,
		getCwd: () => host.cwd,
		getActiveId: () => host.activeId,
		getConversation: (id) => host.convs.get(id),
	});
	if (anchor) {
		scheduleHost.store = () => source().client.schedulerStore;
		scheduleHost.executionSource = () => {
			const { conv } = source();
			return { cwd: conv.cwd, conversationId: conv.id, sessionFile: conv.session.sessionFile ?? "" };
		};
	}
	return scheduleHost;
}

/** 组装对话只读工具宿主 */
export function createPiConversationReadHost(host: HostLike): ConversationReadHost {
	return createConversationReadHost({
		getConversations: () => host.convs.values(),
		getConversation: (id) => host.convs.get(id),
		getConvTranscript: (c) => host.convTranscript(c),
		getCwd: () => host.cwd,
	});
}

/** 组装文件认领工具宿主 */
export function createPiClaimToolHost(host: HostLike, ownerId?: string): ClaimFilesHost {
	return createClaimToolHost({
		resolveTarget: (oid) => ((oid ?? "").trim() !== "" ? host.convs.get(oid!.trim()) : host.convs.get(host.activeId)),
		getActiveId: () => host.activeId,
		getCwd: () => host.cwd,
		getClaimStore: () => host.getClaimStore?.(),
		ownerId,
	});
}

/** 组装上下文压缩工具宿主 */
export function createPiCompactContextHost(host: HostLike, ownerId?: string): CompactContextHost {
	return createCompactContextHost({
		resolveTarget: (oid) => ((oid ?? "").trim() !== "" ? host.convs.get(oid!.trim()) : host.convs.get(host.activeId)),
		getActiveId: () => host.activeId,
		ownerId,
	});
}

/** 组装技能工具宿主 */
export function createPiSkillToolHost(host: HostLike, ownerId?: string): SkillToolHost {
	return createSkillToolHost({
		resolveTarget: (oid) => ((oid ?? "").trim() !== "" ? host.convs.get(oid!.trim()) : host.convs.get(host.activeId)),
		getDisabledSkills: () => host.settingsSvc.current.disabledSkills,
		getMaxFileBytes: () => host.settingsSvc.current.skillsMaxFileBytes,
		ownerId,
	});
}

/** 组装绑定到调用方会话的子代理工具宿主 */
export function createPiCommunicationBoundSubagentHost(
	host: HostLike,
	anchor: { session?: AgentSession },
): SubagentToolHost {
	const current = () => {
		const home = anchor.session && host.findConversationHome?.(anchor.session);
		if (!home) throw new Error("Calling conversation is no longer available");
		return home;
	};
	return {
		...host.subagentHost,
		resolveConversationId: (id) => current().session.resolveExecution(id)?.convId,
		getSubagent: (id) => current().session.subagentHost.getSubagent(id),
		listSubagents: (scope, self) => current().session.subagentHost.listSubagents(scope, self),
		steerSubagent: (id, message) => current().session.subagentHost.steerSubagent(id, message),
		stopSubagent: (id) => current().session.subagentHost.stopSubagent(id),
		markSubagentsConsumed: (ids) => current().session.subagentHost.markSubagentsConsumed?.(ids),
		finalizeSubagentWorktree: (id) =>
			current().session.subagentHost.finalizeSubagentWorktree?.(id) ?? Promise.resolve(),
		dismissSubagent: (id, options) =>
			current().session.subagentHost.dismissSubagent?.(id, options) ??
			Promise.resolve({ ok: false, reason: "unsupported" }),
		getActiveConversationId: () => current().session.activeId,
		spawnSubagent: (
			prompt,
			type,
			cwd,
			templateName,
			model,
			_parentId,
			persist,
			thinking,
			notifyOnDone,
			isolation,
			extra,
			signal,
		) => {
			const home = current();
			return home.session.spawnSubagentViaHost(
				prompt,
				type,
				cwd,
				templateName,
				model,
				home.convId,
				persist,
				thinking,
				notifyOnDone,
				isolation,
				extra,
				signal,
			);
		},
		handoffSubagent: async (_from, to, payload) => {
			const home = current();
			await home.session.communicate(home.convId, "send", { to, message: payload });
		},
		consultParent: (_self, questions, signal) => {
			const home = current();
			return home.session.consultParent(conversationIdentity(home.session.convs.get(home.convId)!), questions, signal);
		},
		answerConsult: (_self, runId, requestId, answers, message) => {
			const home = current();
			return home.session.answerConsult(
				conversationIdentity(home.session.convs.get(home.convId)!),
				runId,
				requestId,
				answers,
				message,
			);
		},
		escalateConsult: (_self, runId, requestId) => {
			const home = current();
			return home.session.answerConsult(conversationIdentity(home.session.convs.get(home.convId)!), runId, requestId);
		},
		completeSubagent: (_self, summary, evidence) => {
			const home = current();
			return home.session.subagentHost.completeSubagent!(home.convId, summary, evidence);
		},
		waitForSubagentSettle: (ids, opts) => current().session.subagentSettle.waitFor(ids, opts),
		listLedgerRuns: (opts) =>
			current().session.subagentHost.listLedgerRuns?.(opts) ?? Promise.resolve([] as LedgerRunRecord[]),
		getLedgerRun: (runId) => current().session.subagentHost.getLedgerRun?.(runId) ?? Promise.resolve(undefined),
		getLedgerEvents: (runId, limit) =>
			current().session.subagentHost.getLedgerEvents?.(runId, limit) ?? Promise.resolve([]),
		resumeLedgerRun: (_self, runId, message) => {
			const home = current();
			const resume = home.session.subagentHost.resumeLedgerRun;
			if (!resume) return Promise.resolve({ ok: false as const, error: "unsupported" });
			return resume(home.convId, runId, message);
		},
		getPendingConsults: () => {
			const home = current();
			return home.session.getPendingConsults(conversationIdentity(home.session.convs.get(home.convId)!));
		},
		setConsultWaiting: (_self, waiting) => {
			const home = current();
			home.session.subagentHost.setConsultWaiting?.(home.convId, waiting);
		},
	};
}

/** 组装 MCP 管理工具宿主 */
export function createPiMcpManageToolHost(host: HostLike, cwd: string): McpManageToolHost {
	return host.piMcp.mcpManageToolHost(cwd);
}
