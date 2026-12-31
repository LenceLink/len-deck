/**
 * Pi 子代理派发、续跑与重启恢复（Layer 3 / subagent 域）。
 *
 * 承载 `spawnSubagentConversation`、`resumeSubagentRun`、`recoverSubagentRuns`、`spawnSubagentViaHost`。
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	createAgentSessionRuntime,
	SessionManager,
	type AgentSession,
	type AgentSessionEvent,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";
import { getMaxOpenConversations, getMaxSubagents } from "../agent-formatters.js";
import type { ClientStateStore } from "../client-state.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { bindConversationParent, conversationIdentity } from "../conversation-identity.js";
import { pick, type ServerLang } from "../i18n.js";
import type { ServerMessage } from "../protocol.js";
import { isRemoteWorkspaceUri, resolveWorkspaceSessionDir } from "../remote-ssh-service.js";
import { isSameOrSubpath, type SandboxManager } from "../sandbox-service.js";
import { promptSession } from "../session-turns.js";
import type { SettingsService } from "../settings-service.js";
import type { SubagentSpawnBudget } from "../subagent-budget.js";
import { countActiveSubagents } from "../subagent-helpers.js";
import { buildResumePrompt, type SubagentLedger } from "../subagent-ledger.js";
import { resolveSecurityMode, type SubagentSpawnExtra } from "../subagent-security-gate.js";
import { createSubagentTask, type SubagentNotifyMode } from "../subagent-task.js";
import type { SubagentTemplate, SubagentTemplatesStore } from "../subagent-templates.js";
import {
	isSubagentTerminal,
	subagentTitle,
	type SubagentResumeResult,
	type SubagentSnapshot,
} from "../subagents.js";
import type { TerminalManager } from "../terminals.js";
import { WebUIContext } from "../webui-context.js";
import type { SubagentWorktreeContext } from "../worktree-service.js";

/** 子代理宿主会话最小视图（避免反向导入 agent-service.ts） */
export interface PiSubagentHolderLike {
	convs: Map<string, Conversation>;
	activeId: string;
	nextConversationId: () => string;
	onEvent: (conv: Conversation, event: AgentSessionEvent) => void;
	applySessionOverrides: (conv: Conversation) => void;
	assertSubagentWorktreeAdmission: (target: Conversation | string) => void;
	emit: (msg: ServerMessage) => void;
	scheduleSubagentCompletionNotice: (conv: Conversation) => void;
	emitConversations: () => void;
	pushProjects: () => Promise<void>;
	removeConversation: (id: string, runtimeDisposed?: boolean) => void;
	subagentTaskPending: (conv: Conversation) => boolean;
}

/** 子代理派发域依赖接口 */
export interface PiSubagentSpawnDeps {
	agentDir: string;
	selfHolder: PiSubagentHolderLike;
	convs: Map<string, Conversation>;
	sandboxes: SandboxManager;
	stateStore: ClientStateStore;
	subagentSpawnBudget: SubagentSpawnBudget;
	subagentLedger: SubagentLedger;
	subagentTemplates: SubagentTemplatesStore;
	pendingNotices: ServerMessage[];
	sinksSize: () => number;
	getCwd: () => string;
	getActiveId: () => string;
	getActiveSession: () => AgentSession;
	getLang: () => ServerLang;
	getSettings: () => SettingsService["current"];
	getSpawningSubagents: () => number;
	setSpawningSubagents: (n: number) => void;
	getSharedModel: (provider: string, id: string) => unknown;
	findConversationHolder: (session: AgentSession) => PiSubagentHolderLike | undefined;
	resolveExecutionHolder: (id: string) => { session: PiSubagentHolderLike; convId: string } | undefined;
	countOpenConversations: (cwd: string) => number;
	reserveConversationSlot: (cwd: string) => () => void;
	subagentRootId: (parentId: string | undefined) => string;
	subagentAtDepthLimit: (parentId: string | undefined) => boolean;
	subagentSnapshotAnywhere: (convId: string) => SubagentSnapshot | undefined;
	subagentCurrentId: (convId: string) => string;
	makeTerminalManager: (id: string, cwd: string) => TerminalManager;
	makeRuntimeFactory: (
		terminals: TerminalManager,
		template?: SubagentTemplate,
		conversationId?: string,
		noSpawnTools?: boolean,
	) => CreateAgentSessionRuntimeFactory;
	makeConversation: (runtime: AgentSessionRuntime, id: string, terminals: TerminalManager) => Conversation;
	makeExtensionErrorReporter: (
		prefix: { text: string; textEn: string },
		conversationId: string,
	) => (err: any) => void;
	restoreKeyForModel: (modelSpec: string, cwd: string) => Promise<void>;
	applySessionModel: (session: AgentSession, model: unknown) => Promise<void>;
	recordSubagentRunStart: (conv: Conversation, meta: { prompt: string; template?: string; persist: boolean }) => void;
	syncSubagentLedger: (conv: Conversation, patch: { state?: string; event?: string; restart?: boolean }) => void;
	emit: (msg: ServerMessage) => void;
}

/** 派发一条新的子代理（或持久化委派）会话 */
export async function runPiSpawnSubagentConversation(
	deps: PiSubagentSpawnDeps,
	prompt: string,
	type: string,
	cwd: string,
	apply?: SubagentTemplate,
	model?: string | null,
	parentId?: string,
	persist?: boolean,
	title?: string,
	thinking?: string,
	notifyOnDone?: SubagentNotifyMode,
	isolation?: string,
	extra?: SubagentSpawnExtra,
	signal?: AbortSignal,
): Promise<string> {
	signal?.throwIfAborted();
	const parent = parentId ? deps.convs.get(parentId) : undefined;
	const parentRuntime = parent?.runtime;
	const parentSession = parent?.session;
	const inheritedSandbox = deps.sandboxes.getExecutionIdentity(parent?.cwd ?? deps.getCwd());
	if (inheritedSandbox) {
		const requestedCwd = cwd ? resolve(parent?.cwd ?? deps.getCwd(), cwd) : (parent?.cwd ?? deps.getCwd());
		if (!isSameOrSubpath(requestedCwd, inheritedSandbox.path) || isolation === "worktree") {
			throw new Error("Subagents must remain inside their parent's sandbox; worktrees are unavailable");
		}
		deps.sandboxes.getExecutionIdentity(requestedCwd, inheritedSandbox);
	}
	const assertCurrent = () => {
		signal?.throwIfAborted();
		deps.selfHolder.assertSubagentWorktreeAdmission(
			cwd ? resolve(parent?.cwd ?? deps.getCwd(), cwd) : (parent?.cwd ?? deps.getCwd()),
		);
		if (parent?.subagentTaskStopped) throw new Error("Subagent parent task is stopped");
		if (inheritedSandbox) deps.sandboxes.getExecutionIdentity(parent?.cwd ?? deps.getCwd(), inheritedSandbox);
		const holder = (parentSession && deps.findConversationHolder(parentSession)) || deps.selfHolder;
		if (parentId && (!parent || holder.convs.get(parent.id) !== parent || parent.runtime !== parentRuntime)) {
			throw new Error("Subagent parent runtime is no longer current");
		}
	};
	assertCurrent();
	if (persist) {
		const baseCwdForLimit = parentId ? (deps.convs.get(parentId)?.cwd ?? deps.getCwd()) : deps.getCwd();
		const resolvedCwdForLimit = cwd ? resolve(baseCwdForLimit, cwd) : baseCwdForLimit;
		const openInProject = deps.countOpenConversations(resolvedCwdForLimit);
		const maxOpenConversations = getMaxOpenConversations();
		if (openInProject >= maxOpenConversations) {
			throw new Error(
				pick(
					deps.getLang(),
					`目标项目运行的普通对话已达上限（${maxOpenConversations} 个），无法创建持久化对话。请先关闭不需要的对话，或以轻量子代理（persist=false）方式运行`,
					`The project already has max open regular conversations (${maxOpenConversations}). Please close some or run as a lightweight subagent (persist=false)`,
					"agent.conv.limit.reached",
					{ limit: maxOpenConversations },
				),
			);
		}
	} else {
		const maxSubagents = getMaxSubagents();
		const liveSubagents = countActiveSubagents(deps.convs.values(), deps.getSpawningSubagents());
		if (liveSubagents >= maxSubagents) {
			throw new Error(
				pick(
					deps.getLang(),
					`同时运行的子代理数量已达上限（${maxSubagents} 个），请先用 conversation(action="wait_all") 等一部分完成、或用 conversation(action="stop") 停掉不需要的再派发`,
					`Active subagent limit reached (${maxSubagents} live). Wait for some with conversation(action="wait_all") or stop unneeded ones with conversation(action="stop") before spawning more`,
					"agent.subagent.limit.reached",
					{ limit: maxSubagents },
				),
			);
		}
	}
	const quotaBase = parentId ? (deps.convs.get(parentId)?.cwd ?? deps.getCwd()) : deps.getCwd();
	const quotaCwd = isRemoteWorkspaceUri(quotaBase) ? quotaBase : cwd ? resolve(quotaBase, cwd) : quotaBase;
	const releaseSlot = persist ? deps.reserveConversationSlot(quotaCwd) : undefined;
	const isEphemeralSubagent = !persist;
	if (isEphemeralSubagent) deps.setSpawningSubagents(deps.getSpawningSubagents() + 1);
	const budgetRoot = deps.subagentRootId(parentId);
	const budgetReservation = deps.subagentSpawnBudget.reserve(budgetRoot);
	if (!budgetReservation.ok) {
		releaseSlot?.();
		if (isEphemeralSubagent) deps.setSpawningSubagents(Math.max(0, deps.getSpawningSubagents() - 1));
		throw new Error(
			pick(
				deps.getLang(),
				`本次运行树累计已派发 ${budgetReservation.count} 个子代理（上限 ${budgetReservation.limit}），已拒绝继续派发。先收口已有结果；确实需要更多就把 PI_WEB_SUBAGENT_MAX_SPAWNS_PER_RUN 调大，或在新的顶层对话里开一批。`,
				`This run tree already spawned ${budgetReservation.count} subagents (limit ${budgetReservation.limit}); further spawns are refused. Collect the results you have; raise PI_WEB_SUBAGENT_MAX_SPAWNS_PER_RUN or start a new top-level conversation for another batch.`,
				"agent.subagent.budget.reached",
				{ count: budgetReservation.count, limit: budgetReservation.limit },
			),
		);
	}
	let handedOffToConv = false;
	let pendingRuntime: AgentSessionRuntime | undefined;
	let pendingTerminals: TerminalManager | undefined;
	let registered: Conversation | undefined;
	let createdWorktree: SubagentWorktreeContext | undefined;
	let ephemeralDir: string | undefined;
	try {
		const spawner = parentId ? deps.convs.get(parentId) : undefined;
		const spawnerSession = spawner?.session ?? deps.getActiveSession();
		const baseCwd = spawner?.cwd ?? deps.getCwd();
		const resolvedCwd = isRemoteWorkspaceUri(baseCwd) ? baseCwd : cwd ? resolve(baseCwd, cwd) : baseCwd;
		const conversationId = persist ? `conv-${randomUUID().slice(0, 8)}` : `sa-${randomUUID().slice(0, 8)}`;
		if (inheritedSandbox) {
			if (!isSameOrSubpath(resolvedCwd, inheritedSandbox.path) || isolation === "worktree") {
				throw new Error("Subagents must remain inside their parent's sandbox; worktrees are unavailable");
			}
			deps.sandboxes.getExecutionIdentity(resolvedCwd, inheritedSandbox);
		}
		let effectiveCwd = resolvedCwd;
		let worktreeContext: SubagentWorktreeContext | undefined;

		if (isolation === "worktree") {
			if (isRemoteWorkspaceUri(resolvedCwd)) {
				throw new Error(
					pick(
						deps.getLang(),
						"远程 SSH 工作区暂不支持工作树物理隔离",
						"Worktree isolation is not supported in remote SSH workspaces",
						"agent.subagent.worktree.remote_unsupported",
					),
				);
			}
			const { createSubagentWorktree } = await import("../worktree-service.js");
			worktreeContext = await createSubagentWorktree(resolvedCwd, conversationId, () => deps.getLang());
			createdWorktree = worktreeContext;
			effectiveCwd = worktreeContext.subagentCwd;
		}
		assertCurrent();

		const sessionBaseDir = resolveWorkspaceSessionDir(deps.stateStore?.dataDir, effectiveCwd);
		const terminals = deps.makeTerminalManager(conversationId, effectiveCwd);
		pendingTerminals = terminals;
		const sessionManager = persist ? SessionManager.create(sessionBaseDir) : SessionManager.inMemory(sessionBaseDir);
		if (!persist) {
			ephemeralDir = join(deps.agentDir, "subagent-sessions", conversationId);
			try {
				mkdirSync(ephemeralDir, { recursive: true });
				(sessionManager as unknown as { sessionDir: string }).sessionDir = ephemeralDir;
			} catch {}
		}
		const noSpawnTools = !persist && deps.subagentAtDepthLimit(parentId ?? deps.getActiveId() ?? undefined);
		const runtime = await createAgentSessionRuntime(
			deps.makeRuntimeFactory(terminals, apply, conversationId, noSpawnTools),
			{ cwd: sessionBaseDir, agentDir: deps.agentDir, sessionManager },
		);
		pendingRuntime = runtime;
		assertCurrent();
		const conv = deps.makeConversation(runtime, conversationId, terminals);
		const assertChildCurrent = () => {
			assertCurrent();
			const holder = deps.findConversationHolder(runtime.session) ?? deps.selfHolder;
			if (holder.convs.get(conv.id) !== conv || conv.runtime !== runtime)
				throw new Error("Subagent was removed during initialization");
			return holder;
		};
		conv.cwd = effectiveCwd;
		if (worktreeContext) conv.subagentWorktree = worktreeContext;
		conv.isSubagent = !persist;
		if (conv.isSubagent) conv.promptInFlight = true;
		conv.parentId = parent?.id ?? parentId;
		bindConversationParent(conv, parent);
		conv.subagentType = type;
		conv.subagentPrompt = prompt;
		conv.subagentThinking = thinking;
		conv.notifyOnDone = notifyOnDone ?? true;
		conv.subagentTask = createSubagentTask(conv.notifyOnDone);
		conv.subagentTaskPending = () =>
			deps.resolveExecutionHolder(conversationIdentity(conv))?.session.subagentTaskPending(conv) ?? false;
		const securityMode = extra?.securityMode ?? resolveSecurityMode(type, apply);
		conv.subagentSecurityMode = securityMode;
		if (extra?.allowedTools && extra.allowedTools.length > 0) conv.subagentAllowedTools = new Set(extra.allowedTools);
		if (securityMode === "readonly" && !conv.permissionPreset) conv.permissionPreset = "read-only";
		conv.subagentTemplate = apply;
		conv.subagentBarsPluginTools = !!apply && apply.enabledExtensions.length > 0;
		conv.listed = true;
		conv.title = title ?? subagentTitle(prompt);
		const spawnOwner = (parentSession && deps.findConversationHolder(parentSession)) || deps.selfHolder;
		if (spawnOwner.convs.has(conv.id)) conv.id = spawnOwner.nextConversationId();
		spawnOwner.convs.set(conv.id, conv);
		registered = conv;
		releaseSlot?.();
		if (isEphemeralSubagent) {
			handedOffToConv = true;
			deps.setSpawningSubagents(Math.max(0, deps.getSpawningSubagents() - 1));
		}
		conv.unsubscribe = runtime.session.subscribe((event) => {
			const owner = deps.findConversationHolder(runtime.session) ?? spawnOwner;
			if (owner.convs.get(conv.id) === conv && conv.runtime === runtime && conv.session === runtime.session) {
				owner.onEvent(conv, event);
			}
		});
		try {
			await conv.session.bindExtensions({
				mode: "rpc",
				uiContext: WebUIContext.headless(),
				onError: deps.makeExtensionErrorReporter(
					{ text: `子代理 ${conversationId}：`, textEn: `Subagent ${conversationId}: ` },
					conversationId,
				),
			});
		} catch {}
		assertChildCurrent();
		const explicitModel = model?.trim() || apply?.model?.trim() || null;
		const resolvedModel = explicitModel ?? (deps.getSettings().subagentDefaultModel || null);
		const followModel = resolvedModel
			? resolvedModel
			: spawnerSession.model
				? `${spawnerSession.model.provider}/${spawnerSession.model.id}`
				: null;
		if (followModel) {
			const slash = followModel.indexOf("/");
			const m =
				slash > 0 && slash < followModel.length - 1
					? deps.getSharedModel(followModel.slice(0, slash), followModel.slice(slash + 1))
					: undefined;
			if (m) {
				try {
					await deps.restoreKeyForModel(followModel, resolvedCwd);
					assertChildCurrent();
					await deps.applySessionModel(runtime.session, m);
				} catch (err) {
					if (explicitModel) {
						throw new Error(
							pick(
								deps.getLang(),
								`子代理模型切换失败：${followModel}（${(err as Error).message}）`,
								`Failed to set subagent model: ${followModel} (${(err as Error).message})`,
								"agent.subagent.model.failed",
								{ model: followModel, error: (err as Error).message },
							),
						);
					}
					deps.emit({
						type: "notice",
						level: "warning",
						text: `子代理模型切换失败（将按默认模型运行）：${followModel}（${(err as Error).message}）`,
						textEn: `Failed to set subagent model, running with default: ${followModel} (${(err as Error).message})`,
					});
				}
			} else {
				if (explicitModel) {
					throw new Error(
						pick(
							deps.getLang(),
							`子代理指定的模型不存在：${followModel}，请检查 provider/id 格式或通过 /models 确认可用模型`,
							`Subagent model not found: ${followModel}. Please check provider/id format or use /models to confirm available models`,
							"agent.subagent.model.not.found",
							{ model: followModel },
						),
					);
				}
				deps.emit({
					type: "notice",
					level: "warning",
					text: `子代理模型不存在，将按默认模型运行：${followModel}`,
					textEn: `Subagent model not found, running with default: ${followModel}`,
				});
			}
		}
		assertChildCurrent();
		const thinkingLevel = thinking?.trim() || apply?.thinkingLevel?.trim() || spawnerSession.thinkingLevel;
		if (thinkingLevel) {
			try {
				conv.session.setThinkingLevel(thinkingLevel as Parameters<AgentSession["setThinkingLevel"]>[0]);
			} catch (err) {
				deps.emit({
					type: "notice",
					level: "warning",
					text: `子代理思考强度设置失败（将按当前档位运行）：${thinkingLevel}（${(err as Error).message}）`,
					textEn: `Failed to set subagent thinking level, keeping the current one: ${thinkingLevel} (${(err as Error).message})`,
				});
			}
		}
		const holder = assertChildCurrent();
		holder.applySessionOverrides(conv);
		assertChildCurrent();
		const generation = conv.subagentRunGeneration ?? 0;
		const currentHolder = () => {
			const owner = deps.findConversationHolder(runtime.session) ?? deps.selfHolder;
			return owner.convs.get(conv.id) === conv &&
				conv.runtime === runtime &&
				conv.session === runtime.session &&
				(conv.subagentRunGeneration ?? 0) === generation
				? owner
				: undefined;
		};
		const onSpawnAbort = () => {
			if (currentHolder()) void runtime.session.abort().catch(() => {});
		};
		signal?.addEventListener("abort", onSpawnAbort, { once: true });
		holder.assertSubagentWorktreeAdmission(conv);
		deps.recordSubagentRunStart(conv, { prompt, template: apply?.name, persist: Boolean(persist) });
		conv.kickoff = promptSession(runtime.session, prompt)
			.catch((err) => {
				currentHolder()?.emit({
					type: "notice",
					level: "error",
					text: `子代理 ${conversationId} 启动失败: ${err instanceof Error ? err.message : String(err)}`,
					textEn: `Subagent ${conversationId} failed to start: ${err instanceof Error ? err.message : String(err)}`,
				});
			})
			.finally(() => {
				signal?.removeEventListener("abort", onSpawnAbort);
				const owner = currentHolder();
				if (!owner) return;
				conv.promptInFlight = false;
				if (conv.isSubagent) owner.scheduleSubagentCompletionNotice(conv);
				owner.emitConversations();
			});
		signal?.removeEventListener("abort", onSpawnAbort);
		if (persist) holder.pushProjects().catch(() => {});
		holder.emitConversations();
		return conv.id;
	} catch (error) {
		deps.subagentSpawnBudget.refund(budgetRoot);
		if (registered) deps.syncSubagentLedger(registered, { state: "failed", event: "spawn_failed" });
		if (registered) {
			const holder = (pendingRuntime && deps.findConversationHolder(pendingRuntime.session)) || deps.selfHolder;
			if (holder.convs.get(registered.id) === registered && registered.runtime === pendingRuntime) {
				registered.promptInFlight = false;
				if (holder.activeId === registered.id) {
					const fallback =
						holder.convs.get(registered.parentId ?? "") ?? [...holder.convs.values()].find((c) => c !== registered);
					if (fallback) holder.activeId = fallback.id;
				}
				holder.removeConversation(registered.id);
				if (registered.isSubagent) {
					createdWorktree = undefined;
					ephemeralDir = undefined;
				}
			} else {
				createdWorktree = undefined;
				ephemeralDir = undefined;
			}
		} else {
			try {
				await pendingRuntime?.dispose();
			} catch {}
			try {
				pendingTerminals?.killAll();
			} catch {}
		}
		if (createdWorktree) {
			try {
				const { finalizeSubagentWorktree } = await import("../worktree-service.js");
				await finalizeSubagentWorktree(createdWorktree, () => deps.getLang());
			} catch {}
		}
		if (ephemeralDir) {
			try {
				await (await import("node:fs/promises")).rm(ephemeralDir, { recursive: true, force: true });
			} catch {}
		}
		throw error;
	} finally {
		releaseSlot?.();
		if (isEphemeralSubagent && !handedOffToConv) {
			deps.setSpawningSubagents(Math.max(0, deps.getSpawningSubagents() - 1));
		}
	}
}

/** 续跑一条账本运行 */
export async function runPiResumeSubagentRun(
	deps: PiSubagentSpawnDeps,
	selfId: string,
	runId: string,
	message?: string,
): Promise<SubagentResumeResult> {
	const ledger = deps.subagentLedger;
	await ledger.ready();
	const record = ledger.read(runId);
	if (!record) return { ok: false, error: "not_found" };
	const live = deps.subagentSnapshotAnywhere(runId);
	if (live && !isSubagentTerminal(live)) return { ok: false, error: "running", runId };
	if (record.resumedBy) return { ok: false, error: "already_resumed", runId: record.resumedBy };
	const parentId = deps.subagentCurrentId(selfId);
	if (!deps.convs.get(parentId)) return { ok: false, error: "parent_missing" };
	const recordedTemplate = record.template ? deps.subagentTemplates.get(record.template) : undefined;
	const template = recordedTemplate && recordedTemplate.enabled !== false ? recordedTemplate : undefined;
	const templateNote =
		record.template && !template
			? `\n\nNote: the original role template "${record.template}" is gone or disabled; you run with the default role.`
			: "";
	const cwd = record.worktree && !record.worktree.cleanedUp ? record.worktree.path : record.cwd;
	const title = pick(
		deps.getLang(),
		`续跑：${record.title}`,
		`Resumed: ${record.title}`,
		"agent.subagent.resume.title",
		{ title: record.title },
	);
	const convId = await runPiSpawnSubagentConversation(
		deps,
		`${buildResumePrompt(record, message)}${templateNote}`,
		record.type,
		cwd,
		template,
		record.model ?? undefined,
		parentId,
		record.persisted,
		title,
		record.thinking,
		true,
		"none",
	);
	const conv = deps.convs.get(convId);
	const executionId = conv ? conversationIdentity(conv) : undefined;
	const newRunId = executionId ?? convId;
	const fresh = ledger.read(newRunId);
	if (fresh) ledger.upsert({ ...fresh, resumedFrom: runId, updatedAt: Date.now() });
	ledger.markResumed(runId, newRunId);
	return {
		ok: true,
		runId,
		convId,
		executionId,
		mode: "relaunch",
		previousState: record.state,
		sessionFile: record.sessionFile,
	};
}

/** 启动对账：把上一次进程留下的 running 标成 interrupted，并提示可以续跑 */
export async function runPiRecoverSubagentRuns(deps: PiSubagentSpawnDeps): Promise<void> {
	const ledger = deps.subagentLedger;
	if (!ledger.enabled) return;
	const recovered = await ledger.recover();
	if (recovered.length === 0) return;
	const shown = recovered
		.slice(0, 5)
		.map((record) => `${record.title || record.type}（${record.runId.slice(0, 8)}）`)
		.join("、");
	const more = recovered.length > 5 ? ` 等 ${recovered.length} 个` : "";
	const notice: ServerMessage = {
		type: "notice",
		level: "warning",
		text: `上次服务重启中断了 ${recovered.length} 个子代理运行：${shown}${more}。用 conversation(action="resume", runId="…") 带已知进度续跑，或 get_result 取已产出的证据。`,
		textEn: `${recovered.length} subagent run(s) were interrupted by the last restart: ${shown}${more}. Use conversation(action="resume", runId="…") to relaunch with the recorded progress, or get_result for the evidence already produced.`,
	};
	if (deps.sinksSize() === 0) deps.pendingNotices.push(notice);
	else deps.emit(notice);
}

/** 通过子代理工具宿主派发子代理（先解析模板与规范 parentId） */
export async function runPiSpawnSubagentViaHost(
	deps: PiSubagentSpawnDeps,
	prompt: string,
	type: string,
	cwd: string,
	templateName: string | undefined,
	model: string | null | undefined,
	parentId: string | undefined,
	persist: boolean | undefined,
	thinking?: string,
	notifyOnDone?: SubagentNotifyMode,
	isolation?: string,
	extra?: SubagentSpawnExtra,
	signal?: AbortSignal,
): Promise<string> {
	const tpl = templateName ? deps.subagentTemplates.get(templateName) : undefined;
	if (templateName && (!tpl || !tpl.enabled)) {
		throw new Error(
			pick(
				deps.getLang(),
				`子代理模板不可用：${templateName}（不存在或已停用）`,
				`Subagent template unavailable: ${templateName} (missing or disabled)`,
				"agent.subagent.template.unavailable",
				{ templateName },
			),
		);
	}
	const canonParent = parentId ? deps.resolveExecutionHolder(parentId)?.convId : undefined;
	if (parentId && !canonParent) throw new Error("Subagent parent is unavailable or ambiguous");
	return runPiSpawnSubagentConversation(
		deps,
		prompt,
		type,
		cwd,
		tpl,
		model,
		canonParent,
		persist,
		undefined,
		thinking,
		notifyOnDone,
		isolation,
		extra,
		signal,
	);
}
