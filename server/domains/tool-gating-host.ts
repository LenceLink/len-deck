/**
 * 工具覆盖与门控装配宿主域（S2）：把 `ClientSession` 的 `toolOverrideSpecs`（内置工具覆写
 * 与权限/沙箱/计划门控装配）和 `applyToolGating`（预设/禁用集/子代理闸门）抽成 Host 函数。
 *
 * 约束：
 * - 不 import 任何引擎实现，也不 import 其他 `server/domains/*`（架构守卫的域间隔离）；
 * - 引擎侧保留同名薄委托方法，测试直接通过 `ClientSession.prototype` 取方法；
 * - 动态 anchor 重解析所需的 `toolOverrideSpecs` 调用由调用方注入 `resolveCurrent`，
 *   既保持运行期动态派发，又避免本域反向依赖引擎实现。
 */
import {
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	type AgentSession,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ApprovalAuditLogger } from "../approval-audit.js";
import type { ApprovalRule } from "../approval-rules.js";
import { makeAdaptiveBashTool, makeKillableBashTool } from "../bash-tool.js";
import { withDefaultBashTimeout } from "../bash-timeout.js";
import type { ClientSettings } from "../client-state.js";
import { withContextEvidenceRead } from "../context-evidence.js";
import { conversationIdentity } from "../conversation-identity.js";
import { makeConversationReadTool, type ConversationReadHost } from "../conversation-read-tool.js";
import { mergeConversationTools } from "../conversation-tool.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { DELEGATE_MODE_BLOCKED_TOOL_NAMES } from "../delegate-mode.js";
import { makeEditToolDefinition } from "../edit-tool.js";
import type { ServerLang } from "../i18n.js";
import type { JobRegistry } from "../job-runner.js";
import { SPAWN_TOOLS_BARRED } from "../pi-session-helpers.js";
import { PLAN_MODE_BLOCKED_TOOL_NAMES, syncTerminalReadOnlySchema } from "../plan-mode.js";
import { makeReadDirTool, withReadDirSupport, type ReadDirToolOptions } from "../read-tool.js";
import { createRemoteSdkOperations } from "../remote-ssh-service.js";
import { withSandboxJailGate, type SandboxManager } from "../sandbox-service.js";
import {
	SUBAGENT_WRITE_TOOL_NAMES,
	subagentAllowedToolVisible,
	withSubagentSecurityGate,
	type SubagentSecurityMode,
} from "../subagent-security-gate.js";
import { makeSubagentTools, withSubagentOwner, type SubagentToolHost } from "../subagents.js";
import { applyHeadTail, makeTerminalBashTool, type TerminalManager } from "../terminals.js";
import {
	applyAgentToolsGating,
	effectiveDisabledAgentTools,
	lazyLoadingDisabledTools,
	LOAD_TOOLS_TOOL_NAME,
} from "../tool-manager.js";
import {
	type AskApprovalFn,
	type ToolGuardHook,
	withDelegationGate,
	withGoalReviewGate,
	withPlanModeGate,
	withToolGuard,
	wrapBashToolWithPermission,
	wrapEditToolWithPermission,
	wrapWriteToolWithPermission,
} from "../tool-guards.js";
import {
	FIND_DESCRIPTION,
	FIND_PARAMETERS,
	GREP_DESCRIPTION,
	GREP_PARAMETERS,
	LS_DESCRIPTION,
	LS_PARAMETERS,
	POWERSHELL_DESCRIPTION,
	POWERSHELL_PARAMETERS,
	WRITE_DESCRIPTION,
	WRITE_PARAMETERS,
} from "../tool-prompts.js";
import { applyToolPromptOverrides, type ToolPromptSessionLike } from "../tool-prompt-overrides.js";
import {
	syncSubagentOverride,
	withSlimPrompt,
	type AnyToolDefinition,
	type OverrideSessionLike,
	type ToolOverrideSpec,
} from "../tool-overrides.js";
import { withWorkspaceSnapshotGate } from "../workspace-snapshot.js";

/** 动态 anchor 重绑定时解析当前 owner 工具覆写规格的最小客户端面。 */
export interface ToolOverrideHomeClient {
	askApproval: AskApprovalFn;
	toolOverrideSpecs(
		ownerId: string | undefined,
		cwd: string,
		terminals?: TerminalManager,
		anchor?: { session?: AgentSession },
		evidenceSession?: AgentSession,
	): ToolOverrideSpec[];
}

export interface ToolOverrideHome {
	client: ToolOverrideHomeClient;
	conv: Conversation;
}

export type ResolveToolOverrideSpecs = (
	home: ToolOverrideHome,
	anchor: { session?: AgentSession },
) => ToolOverrideSpec[];

/** 工具覆写与门控装配宿主的最小依赖面（由引擎侧 `ClientSession` 注入）。 */
export interface ToolGatingHost {
	readonly convs: Map<string, Conversation>;
	readonly cwd: string;
	readonly activeId: string;
	readonly roots: string[];
	readonly settingsSvc: { readonly current: ClientSettings };
	readonly sandboxes: SandboxManager;
	readonly lateToolGuard: ToolGuardHook | undefined;
	readonly approvalRules: { list(): ApprovalRule[] };
	readonly auditLogger: ApprovalAuditLogger;
	readonly jobs: JobRegistry;
	readonly subagentHost: SubagentToolHost;
	readonly findConversationHome?: (
		sdkSession: AgentSession,
	) => { session: { readonly convs: Map<string, Conversation> }; convId: string } | undefined;
	sessionStatsCache: unknown;
	cachedBaseTokens: unknown;
	getLang(): ServerLang;
	askApproval: AskApprovalFn;
	toolConversationHome(session: AgentSession): ToolOverrideHome | undefined;
	bashKillsOf(conv: Conversation): Set<AbortController>;
	notifyTerminalBashDone(
		terminals: TerminalManager,
		info: { terminalId: string; command: string; exitCode: number | null },
	): void;
	wrapGenericTool(
		def: ToolDefinition,
		ownerId?: string,
		cwdOverride?: string,
		anchor?: { session?: AgentSession },
		trustedTool?: boolean,
	): ToolDefinition;
	planModeOf(ownerId: string | undefined): boolean;
	delegateModeOf(ownerId: string | undefined): boolean;
	goalReviewTurnOf(ownerId: string | undefined): boolean;
	subagentSecurityModeOf(ownerId: string | undefined): SubagentSecurityMode;
	subagentAllowedToolsOf(ownerId: string | undefined): Set<string> | undefined;
	awaitPendingWorkspaceSnapshot(ownerId: string | undefined): Promise<void>;
	convOfSession(session: AgentSession): Conversation | undefined;
	presetOfSession(session: AgentSession): string | undefined;
	syncPluginTools(session: AgentSession, preset?: string): void;
	botOf(conversationId?: string): unknown;
	botToolRegistrationAllowed(name: string, cwd?: string, conversationId?: string): boolean;
	lazyEffectiveOn(): boolean;
	lazyLoadedFor(session: AgentSession, seedFromActive: boolean): Set<string>;
	sessionHasTranscript(session: AgentSession): boolean;
	lazyOnDemandSet(): Set<string>;
	communicationBoundSubagentHost(anchor: { session?: AgentSession }): SubagentToolHost;
	requireSubagentOwner(anchor: { session?: AgentSession }, ownerId: string): string;
	conversationReadHost(): ConversationReadHost;
	flushSnapshot(): void;
}

/** 构造内置工具覆写规格（含 anchor 动态重绑定）；动态解析由 `resolveCurrent` 注入。 */
export function buildToolOverrideSpecs(
	host: ToolGatingHost,
	ownerId: string | undefined,
	cwd: string,
	terminals?: TerminalManager,
	anchor?: { session?: AgentSession },
	evidenceSession?: AgentSession,
	resolveCurrent?: ResolveToolOverrideSpecs,
): ToolOverrideSpec[] {
	const currentPermission = (): string =>
		(ownerId ? host.convs.get(ownerId)?.permissionPreset : undefined) ??
		host.settingsSvc.current.defaultPermissionPreset ??
		"workspace-write-never";
	const approve: AskApprovalFn = (toolCallId, toolName, params, reason, reasonEn, convId, category, hits, signal) => {
		const home = anchor?.session ? host.toolConversationHome(anchor.session) : undefined;
		if (anchor?.session && !home) return Promise.resolve({ decision: "deny" as const });
		return (home?.client ?? host).askApproval(
			toolCallId,
			toolName,
			params,
			reason,
			reasonEn,
			home?.conv.id ?? convId,
			category,
			hits,
			signal,
		);
	};
	const readDirOptions: ReadDirToolOptions = {
		dirEnabled: (): boolean => host.settingsSvc.current.readDirEnabled !== false,
		getLang: (): ServerLang => host.getLang(),
	};
	const readGuardOptions: Parameters<typeof withToolGuard>[1] = {
		toolName: "read",
		guard: host.lateToolGuard,
		conversationId: () => ownerId,
		getLang: () => host.getLang(),
		cwd,
		getRoots: () => host.roots,
		askApproval: approve,
		getRules: () => host.approvalRules.list(),
		onAudit: (entry) => host.auditLogger.record(entry),
	};
	const sandboxIdentity = host.sandboxes.getExecutionIdentity(cwd);
	const planGate = (def: ToolDefinition): ToolDefinition =>
		withWorkspaceSnapshotGate(
			withSubagentSecurityGate(
				withGoalReviewGate(
					withDelegationGate(
						withPlanModeGate(
							withSandboxJailGate(
								def,
								() => host.sandboxes.getExecutionIdentity(cwd, sandboxIdentity),
								() => cwd,
								() => host.getLang(),
								{ trustedTool: !remoteOps },
								() => host.sandboxes.acquireExecution(cwd, sandboxIdentity),
							),
							() => host.planModeOf(ownerId),
							() => host.getLang(),
						),
						() => host.delegateModeOf(ownerId),
						() => host.getLang(),
					),
					() => host.goalReviewTurnOf(ownerId),
					() => host.getLang(),
				),
				() => ({
					mode: host.subagentSecurityModeOf(ownerId),
					allowedTools: host.subagentAllowedToolsOf(ownerId),
				}),
				() => host.getLang(),
			),
			() => host.awaitPendingWorkspaceSnapshot(ownerId),
		);
	const composeWrite = (base?: AnyToolDefinition): ToolDefinition =>
		withSlimPrompt(
			planGate(
				wrapWriteToolWithPermission(
					cwd,
					currentPermission,
					() => host.roots,
					() => host.getLang(),
					approve,
					() => ownerId,
					() => host.approvalRules.list(),
					base,
				),
			),
			WRITE_DESCRIPTION,
			WRITE_PARAMETERS,
		);
	const composeEdit = (base?: AnyToolDefinition): ToolDefinition =>
		planGate(
			wrapEditToolWithPermission(
				cwd,
				currentPermission,
				() => host.roots,
				() => host.getLang(),
				approve,
				() => ownerId,
				() => host.approvalRules.list(),
				base,
			),
		);
	const composeBash = (base?: AnyToolDefinition): ToolDefinition => {
		const makeCore = (convKills: Set<AbortController>): ToolDefinition => {
			let core: ToolDefinition;
			if (base) {
				core = {
					...base,
					execute: async (toolCallId, params, signal, onUpdate, ctx) => {
						const ac = new AbortController();
						convKills.add(ac);
						try {
							const signals = [signal, ac.signal].filter((s): s is AbortSignal => s !== undefined);
							const combinedSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
							const result = (await base.execute(toolCallId, params as never, combinedSignal, onUpdate, ctx)) as {
								content?: Array<{ type: string; text?: string }>;
							};
							const p = params as { head?: number; tail?: number };
							if ((p?.head || p?.tail) && result?.content?.[0]?.text != null) {
								result.content![0].text = applyHeadTail(result.content![0].text!, p.head, p.tail, host.getLang());
							}
							return result as never;
						} finally {
							convKills.delete(ac);
						}
					},
				};
			} else {
				core = makeAdaptiveBashTool(
					makeKillableBashTool(
						cwd,
						convKills,
						() => host.getLang(),
						host.jobs,
						() => ownerId,
					),
					terminals
						? makeTerminalBashTool(terminals, {
								cwd,
								defaultPersist: () => false,
								idleMs: () => Math.max(0, Math.floor(host.settingsSvc.current.terminalBashIdleMs) || 0),
								maxForegroundMs: () =>
									Math.max(0, Math.floor(host.settingsSvc.current.terminalBashMaxForegroundMs) || 0),
								kills: convKills,
								notifyBackgroundDone: (info) => host.notifyTerminalBashDone(terminals, info),
								lang: () => host.getLang(),
							})
						: makeKillableBashTool(
								cwd,
								convKills,
								() => host.getLang(),
								host.jobs,
								() => ownerId,
							),
					() => Boolean(terminals && host.settingsSvc.current.terminalBash),
				);
			}

			return core;
		};
		const core: ToolDefinition = {
			...makeCore(new Set<AbortController>()),
			execute: (...args) => {
				const conv = evidenceSession
					? host.toolConversationHome(evidenceSession)?.conv
					: ownerId
						? host.convs.get(ownerId)
						: undefined;
				if (!conv) throw new Error("Tool conversation is no longer available");
				return makeCore(host.bashKillsOf(conv)).execute(...args);
			},
		};

		const guarded = withToolGuard(
			withWorkspaceSnapshotGate(core, () => host.awaitPendingWorkspaceSnapshot(ownerId)),
			{
				toolName: "bash",
				guard: host.lateToolGuard,
				conversationId: () => ownerId,
				getLang: () => host.getLang(),
				cwd,
				getRoots: () => host.roots,
				askApproval: approve,
				getRules: () => host.approvalRules.list(),
				onAudit: (entry) => host.auditLogger.record(entry),
			},
		);

		const permissionWrapped = wrapBashToolWithPermission(guarded, currentPermission, () => host.getLang());

		return host.wrapGenericTool(permissionWrapped, ownerId, cwd, anchor);
	};
	const remoteOps = createRemoteSdkOperations(cwd);
	const specs: ToolOverrideSpec[] = [
		{
			name: "bash",
			fallback: () => composeBash(),
			composeWith: (base) => composeBash(base),
		},
		{
			name: "read",
			fallback: () =>
				planGate(
					withContextEvidenceRead(withToolGuard(makeReadDirTool(cwd, readDirOptions), readGuardOptions), () =>
						(evidenceSession ?? anchor?.session)?.sessionManager.getSessionFile(),
					),
				),
			composeWith: (base) =>
				withContextEvidenceRead(withToolGuard(withReadDirSupport(base, cwd, readDirOptions), readGuardOptions), () =>
					(evidenceSession ?? anchor?.session)?.sessionManager.getSessionFile(),
				),
		},
		{ name: "write", fallback: () => composeWrite(), composeWith: (base) => composeWrite(base) },
		{
			name: "edit",
			fallback: () => composeEdit(makeEditToolDefinition(cwd, () => host.getLang()) as unknown as AnyToolDefinition),
			composeWith: (base) => composeEdit(base),
		},
		{
			name: "find",
			fallback: () =>
				withSlimPrompt(
					createFindToolDefinition(
						cwd,
						remoteOps ? { operations: remoteOps.find } : undefined,
					) as unknown as AnyToolDefinition,
					FIND_DESCRIPTION,
					FIND_PARAMETERS,
				),
		},
		{
			name: "grep",
			fallback: () => {
				const base = createGrepToolDefinition(cwd) as unknown as AnyToolDefinition;
				const slimmed = remoteOps
					? ({
							...base,
							execute: async (_id: string, params: any) => ({
								content: [{ type: "text" as const, text: await remoteOps.grepExecute(params ?? {}) }],
								details: undefined,
							}),
						} as unknown as AnyToolDefinition)
					: base;
				return withSlimPrompt(slimmed, GREP_DESCRIPTION, GREP_PARAMETERS);
			},
		},
		{
			name: "ls",
			fallback: () =>
				withSlimPrompt(
					createLsToolDefinition(
						cwd,
						remoteOps ? { operations: remoteOps.ls } : undefined,
					) as unknown as AnyToolDefinition,
					LS_DESCRIPTION,
					LS_PARAMETERS,
				),
		},
	];
	specs.push({
		name: "powershell",
		fallback: () => {
			const slim = withSlimPrompt(
				createPowerShellToolDefinition(cwd) as unknown as AnyToolDefinition,
				POWERSHELL_DESCRIPTION,
				POWERSHELL_PARAMETERS,
			);
			// 与 bash 同一处归一（server/bash-timeout.ts）：漏传 timeout 不等于无时限。
			return {
				...slim,
				execute: (id, params, signal, onUpdate, ctx) =>
					slim.execute(id, withDefaultBashTimeout(params as { timeout?: number }) as never, signal, onUpdate, ctx),
			} as AnyToolDefinition;
		},
	});
	if (!anchor) return specs;
	return specs.map((spec) => {
		const bindOwner = (initial: AnyToolDefinition, base?: AnyToolDefinition): AnyToolDefinition => ({
			...initial,
			execute: async (...args) => {
				const home = anchor.session ? host.toolConversationHome(anchor.session) : undefined;
				if (!home) throw new Error("Tool conversation is no longer available");
				host.sandboxes.getExecutionIdentity(home.conv.cwd, sandboxIdentity);
				const current = resolveCurrent
					? resolveCurrent(home, anchor).find((entry) => entry.name === spec.name)
					: undefined;
				if (!current) throw new Error("Tool is no longer available");
				const implementation = base && current.composeWith ? current.composeWith(base) : current.fallback();
				return implementation.execute(...args);
			},
		});
		return {
			...spec,
			fallback: () => bindOwner(spec.fallback()),
			...(spec.composeWith
				? { composeWith: (base: AnyToolDefinition) => bindOwner(spec.composeWith!(base), base) }
				: {}),
		};
	});
}

/** 应用工具门控：预设 / 禁用集 / 计划与委派模式 / 子代理白名单 / 懒加载 / 提示词覆写。 */
export function applyToolGatingHost(host: ToolGatingHost, session: AgentSession, preset?: string): void {
	const conv = host.convOfSession(session);
	const targetPreset =
		preset ??
		conv?.agentPreset ??
		host.presetOfSession(session) ??
		host.settingsSvc.current.defaultAgentPreset ??
		"standard";
	host.syncPluginTools(session, targetPreset);
	if (host.botOf(conv?.id)) {
		session.setActiveToolsByName(
			session
				.getAllTools()
				.filter((tool) => host.botToolRegistrationAllowed(tool.name, conv?.cwd ?? host.cwd, conv?.id))
				.map((tool) => tool.name),
		);
		return;
	}
	const isPlanMode = conv?.planMode === true;
	const isDelegateMode = conv?.delegateMode === true;
	const disabled = new Set(effectiveDisabledAgentTools(host.settingsSvc.current));
	if (isPlanMode) {
		for (const toolName of PLAN_MODE_BLOCKED_TOOL_NAMES) {
			disabled.add(toolName);
		}
	} else if (isDelegateMode) {
		for (const toolName of DELEGATE_MODE_BLOCKED_TOOL_NAMES) {
			disabled.add(toolName);
		}
	}
	if (conv?.subagentAllowedTools && conv.subagentAllowedTools.size > 0) {
		try {
			for (const t of session.getAllTools()) {
				if (!subagentAllowedToolVisible(conv.subagentAllowedTools, t.name)) {
					disabled.add(t.name);
				}
			}
		} catch {}
	}
	if (conv?.subagentSecurityMode === "readonly" || conv?.subagentSecurityMode === "verify") {
		for (const toolName of SUBAGENT_WRITE_TOOL_NAMES) {
			disabled.add(toolName);
		}
	}
	const sessionAllowed =
		conv?.sessionAllowedTools && conv.sessionAllowedTools.size > 0 ? conv.sessionAllowedTools : undefined;
	let loadedNames: string[] = [];
	const lazy = !sessionAllowed && host.lazyEffectiveOn();
	if (lazy) {
		try {
			const loaded = host.lazyLoadedFor(session, host.sessionHasTranscript(session));
			loadedNames = [...loaded];
			// 名单制：只延迟名单里的工具；名单为空等于都不延迟（仅常驻 + load_tools）。
			const only = host.lazyOnDemandSet();
			for (const name of lazyLoadingDisabledTools(
				session.getAllTools().map((t) => t.name),
				loaded,
				undefined,
				only,
			)) {
				disabled.add(name);
			}
		} catch {}
	} else {
		disabled.add(LOAD_TOOLS_TOOL_NAME);
	}
	applyAgentToolsGating(session, [...disabled], targetPreset, {
		forceActive: lazy && targetPreset !== "ask" ? [LOAD_TOOLS_TOOL_NAME, ...loadedNames] : [],
		allowedTools: sessionAllowed,
	});
	const ownerId = conv?.id;
	const subagentOff =
		disabled.has("conversation") ||
		SPAWN_TOOLS_BARRED.has(session) ||
		(sessionAllowed ? !sessionAllowed.has("conversation") : false);
	syncSubagentOverride(session as unknown as OverrideSessionLike, subagentOff, (name) =>
		mergeConversationTools([
			...(ownerId
				? makeSubagentTools(
						withSubagentOwner(host.communicationBoundSubagentHost({ session }), ownerId, () =>
							host.requireSubagentOwner({ session }, ownerId),
						),
						undefined,
						() => {
							const home = host.findConversationHome?.(session);
							const conv = home?.session.convs.get(home.convId);
							return conv ? conversationIdentity(conv) : undefined;
						},
					)
				: makeSubagentTools(host.subagentHost)),
			makeConversationReadTool(host.conversationReadHost(), () => host.getLang()),
		]).find((tool) => tool.name === name)!,
	);
	syncTerminalReadOnlySchema(
		session as unknown as { _toolRegistry?: Map<string, any> },
		isPlanMode ||
			targetPreset === "reader" ||
			conv?.subagentSecurityMode === "readonly" ||
			conv?.subagentSecurityMode === "verify",
	);
	applyToolPromptOverrides(session as unknown as ToolPromptSessionLike, host.settingsSvc.current.toolPromptOverrides);
	host.sessionStatsCache = null;
	host.cachedBaseTokens = null;
	const active = host.convs.get(host.activeId);
	if (active && active.session === session) host.flushSnapshot();
}
