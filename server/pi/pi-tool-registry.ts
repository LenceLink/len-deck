/**
 * Layer 2：Pi 引擎工具注册、7 层安全门控包装、插件工具热同步与预设/权限切换协作者。
 *
 * 严格遵守分层：仅依赖 Layer 1 (`pi-client-state`) 与外部基础设施，严禁反向导入 `agent-service.ts`。
 */

import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { pluginToolToDefinition } from "../agent-formatters.js";
import type { ApprovalAuditLogger } from "../approval-audit.js";
import type { ApprovalRulesStore } from "../approval-rules.js";
import { ClientStateStore, normalizeDisabledPluginTools } from "../client-state.js";
import type { BotExecutionCapability } from "../device-center/bot-execution.js";
import { buildPiEngineChrome } from "../domains/engine-chrome.js";
import { goalReviewDenial } from "../goal-review-gate.js";
import type { ServerLang } from "../i18n.js";
import type { McpBridge } from "../mcp-bridge.js";
import { appendModeEntry, MODE_ENTRY_TYPES } from "../permission-preset.js";
import { planModeDenial } from "../plan-mode.js";
import { syncPluginToolsIntoSession } from "../plugins.js";
import type { UiApprovalHit } from "../protocol.js";

export type PiPluginToolDef = Parameters<typeof pluginToolToDefinition>[0];
import { evaluateSandboxJail, type SandboxManager, withSandboxJailGate } from "../sandbox-service.js";
import type { SettingsService } from "../settings-service.js";
import {
	type SubagentSecurityMode,
	subagentSecurityDenial,
	withSubagentSecurityGate,
} from "../subagent-security-gate.js";
import { checkDangerousToolCall, pluginApprovalCategory } from "../tool-approval.js";
import {
	type AskApprovalFn,
	type ToolGuardHook,
	withApprovalGate,
	withDelegationGate,
	withGoalReviewGate,
	withPlanModeGate,
} from "../tool-guards.js";
import { localizedName, PI_AGENT_PRESETS, PI_PERMISSION_OPTIONS, presetAllowsPluginTools } from "../tool-manager.js";
import type { Conversation, ServerMessage, UiApprovalCategory } from "./pi-client-state.js";

export interface PiToolHome {
	conv: Conversation;
	wrapGenericTool: (
		def: ToolDefinition,
		ownerId?: string,
		cwdOverride?: string,
		anchor?: { session?: AgentSession },
		trustedTool?: boolean,
	) => ToolDefinition;
}

export interface PiToolRegistryDeps {
	stateStore: ClientStateStore;
	settingsSvc: SettingsService;
	sandboxes: SandboxManager;
	approvalRules: ApprovalRulesStore;
	auditLogger: ApprovalAuditLogger;
	appliedPluginToolNames: WeakMap<AgentSession, Set<string>>;
	getClientId: () => string;
	getCwd: () => string;
	getRoots: () => string[];
	getLang: () => ServerLang;
	getActiveConv: () => Conversation;
	getConversation: (id: string) => Conversation | undefined;
	listConversationEntries: () => Iterable<[string, Conversation]>;
	getBotExecution: () => BotExecutionCapability | undefined;
	botOf: (conversationId?: string) => BotExecutionCapability | undefined;
	executionMcpBridge: (cwd: string, conversationId?: string) => McpBridge | undefined;
	botToolAllowed: (name: string, cwd?: string, params?: unknown, conversationId?: string) => boolean;
	botToolRegistrationAllowed: (name: string, cwd?: string, conversationId?: string) => boolean;
	getPluginTools: (cwd?: string) => PiPluginToolDef[];
	getLateToolGuard: () => ToolGuardHook | undefined;
	resolveToolHome: (session: AgentSession) => PiToolHome | undefined;
	planModeOf: (ownerId: string | undefined) => boolean;
	delegateModeOf: (ownerId: string | undefined) => boolean;
	goalReviewTurnOf: (ownerId: string | undefined) => boolean;
	subagentSecurityModeOf: (ownerId: string | undefined) => SubagentSecurityMode;
	subagentAllowedToolsOf: (ownerId: string | undefined) => Set<string> | undefined;
	askApproval: AskApprovalFn;
	applyToolGating: (session: AgentSession, preset?: string) => void;
	isBlankConversation: (conv: Conversation) => boolean;
	clearStatsAndBaseTokensCache: () => void;
	notifyModePersistFailure: (kind: "permission") => void;
	notifyModeTransient: (kind: "permission") => void;
	emit: (msg: ServerMessage) => void;
	pushSettings: () => void;
	flushSnapshot: () => void;
}

export class PiToolRegistry {
	constructor(private readonly deps: PiToolRegistryDeps) {}

	/** 为持久化终端工具构造统一安全门控检查函数（沙箱/计划/评审/子代理/权限预设/危险规则/插件守卫/审批） */
	buildTerminalSafetyCheck(effectiveCwd: string, ownerId?: string) {
		return async (cmd: string, ctx: { toolCallId: string; terminalId?: string }) => {
			const activeSbx = this.deps.sandboxes.getByCwd(effectiveCwd);
			if (activeSbx) {
				const sbxDenied = evaluateSandboxJail(activeSbx, "bash", { command: cmd }, effectiveCwd);
				if (sbxDenied) return { blocked: true, reason: sbxDenied.reason, reasonEn: sbxDenied.reasonEn };
			}
			if (this.deps.planModeOf(ownerId)) {
				const denied = planModeDenial("bash", { command: cmd });
				if (denied) return { blocked: true, reason: denied.reason, reasonEn: denied.reasonEn };
			}
			if (this.deps.goalReviewTurnOf(ownerId)) {
				const denied = goalReviewDenial("bash", { command: cmd });
				if (denied) return { blocked: true, reason: denied.reason, reasonEn: denied.reasonEn };
			}
			const subagentMode = this.deps.subagentSecurityModeOf(ownerId);
			if (subagentMode !== "normal" || this.deps.subagentAllowedToolsOf(ownerId)) {
				const denied = subagentSecurityDenial(
					subagentMode,
					"bash",
					{ command: cmd },
					this.deps.subagentAllowedToolsOf(ownerId),
				);
				if (denied) return { blocked: true, reason: denied.reason, reasonEn: denied.reasonEn };
			}
			const perm =
				(ownerId ? this.deps.getConversation(ownerId)?.permissionPreset : undefined) ??
				this.deps.settingsSvc.current.defaultPermissionPreset ??
				"workspace-write-never";
			if (perm === "read-only") {
				const danger = checkDangerousToolCall(
					"bash",
					{ command: cmd },
					effectiveCwd,
					this.deps.getRoots(),
					this.deps.approvalRules.list(),
				);
				if (danger.denied || danger.dangerous) {
					return {
						blocked: true,
						reason: danger.reason || "只读模式禁止执行高危/破坏性命令",
						reasonEn: danger.reasonEn || "Read-only mode forbids dangerous or destructive commands",
					};
				}
			}
			const danger = checkDangerousToolCall(
				"bash",
				{ command: cmd },
				effectiveCwd,
				this.deps.getRoots(),
				this.deps.approvalRules.list(),
			);
			if (danger.denied) {
				return {
					blocked: true,
					reason: danger.reason || "命中系统阻断规则",
					reasonEn: danger.reasonEn || "Blocked by system approval rule",
				};
			}
			const lateToolGuard = this.deps.getLateToolGuard();
			let pre: Awaited<ReturnType<ToolGuardHook["pre"]>> | undefined;
			if (lateToolGuard) {
				try {
					pre = await lateToolGuard.pre(
						{ toolName: "bash", params: { command: cmd }, conversationId: ownerId },
						this.deps.getLang(),
					);
				} catch {
					pre = { verdict: { decision: "allow" } };
				}
			}
			if (pre?.verdict.decision === "deny") {
				return {
					blocked: true,
					reason: pre.verdict.reason ?? "插件拒绝执行此命令",
					reasonEn: pre.verdict.reasonEn ?? "Plugin denied execution of this command",
				};
			}

			let needApproval = false;
			let approvalReason: string | undefined;
			let approvalReasonEn: string | undefined;
			let approvalCategory: UiApprovalCategory | undefined;
			let approvalHits: UiApprovalHit[] | undefined;

			if (danger.dangerous) {
				needApproval = true;
				approvalReason = danger.reason;
				approvalReasonEn = danger.reasonEn;
				approvalCategory = danger.category;
				approvalHits = danger.hits;
			} else if (pre?.verdict.decision === "ask") {
				needApproval = true;
				approvalReason = pre.verdict.reason ?? "插件要求确认本次操作";
				approvalReasonEn = pre.verdict.reasonEn ?? "Plugin requested confirmation for this operation";
				approvalCategory = pluginApprovalCategory(pre.pluginId ?? "plugin");
			}

			if (needApproval) {
				const res = await this.deps.askApproval(
					ctx.toolCallId,
					"bash",
					{ command: cmd, terminalId: ctx.terminalId },
					approvalReason,
					approvalReasonEn,
					ownerId,
					approvalCategory,
					approvalHits,
				);
				if (res.decision === "deny") {
					return {
						blocked: true,
						userDenied: true,
						reason: res.reason || "操作被用户拒绝",
						reasonEn: res.reason || "Operation denied by user",
					};
				}
				if (res.decision === "edit") {
					const editedCmd =
						typeof (res.editedParams as { command?: unknown } | undefined)?.command === "string"
							? (res.editedParams as { command: string }).command
							: cmd;
					return { editedCommand: editedCmd };
				}
			}
			return {};
		};
	}

	/** 对通用工具叠加 Bot 授权、沙箱囚笼、审批、计划、委派、目标评审与子代理安全门控栈 */
	wrapGenericTool(
		def: ToolDefinition,
		ownerId?: string,
		cwdOverride?: string,
		anchor?: { session?: AgentSession },
		trustedTool = false,
	): ToolDefinition {
		const botExecution = this.deps.getBotExecution();
		if (botExecution) {
			const execute = def.execute;
			def = {
				...def,
				execute: async (...args) => {
					await this.deps.getBotExecution()?.assertWorkspace(cwdOverride ?? this.deps.getCwd());
					if (!this.deps.botToolAllowed(def.name, cwdOverride, args[1]))
						throw new Error("Tool is not authorized for this Bot");
					return execute(...args);
				},
			};
		}
		const capturedSandbox = this.deps.sandboxes.getExecutionIdentity(cwdOverride ?? this.deps.getCwd());
		if (anchor) {
			return {
				...def,
				execute: async (...args) => {
					const home = anchor.session ? this.deps.resolveToolHome(anchor.session) : undefined;
					if (!home) throw new Error("Tool conversation is no longer available");
					this.deps.sandboxes.getExecutionIdentity(home.conv.cwd, capturedSandbox);
					return home.wrapGenericTool(def, home.conv.id, home.conv.cwd, undefined, trustedTool).execute(...args);
				},
			};
		}
		const getEffectiveCwd = () =>
			(ownerId ? this.deps.getConversation(ownerId)?.cwd : undefined) ?? cwdOverride ?? this.deps.getCwd();
		return withSubagentSecurityGate(
			withGoalReviewGate(
				withDelegationGate(
					withPlanModeGate(
						withSandboxJailGate(
							withApprovalGate(def, {
								cwd: getEffectiveCwd,
								getRoots: () => this.deps.getRoots(),
								getRules: () => this.deps.approvalRules.list(),
								getLang: () => this.deps.getLang(),
								conversationId: () => ownerId,
								askApproval: (toolCallId, toolName, params, reason, reasonEn, convId, category, hits, signal) =>
									this.deps.askApproval(toolCallId, toolName, params, reason, reasonEn, convId, category, hits, signal),
								onAudit: (entry) => this.deps.auditLogger.record(entry),
							}),
							() => this.deps.sandboxes.getExecutionIdentity(getEffectiveCwd(), capturedSandbox),
							getEffectiveCwd,
							() => this.deps.getLang(),
							{ trustedTool },
							() => this.deps.sandboxes.acquireExecution(getEffectiveCwd(), capturedSandbox),
						),
						() =>
							this.deps.planModeOf(ownerId) ||
							(def.name === "terminal" &&
								((ownerId ? this.deps.getConversation(ownerId)?.agentPreset : undefined) ??
									this.deps.settingsSvc.current.defaultAgentPreset) === "reader"),
						() => this.deps.getLang(),
					),
					() => this.deps.delegateModeOf(ownerId),
					() => this.deps.getLang(),
				),
				() => this.deps.goalReviewTurnOf(ownerId),
				() => this.deps.getLang(),
			),
			() => ({
				mode: this.deps.subagentSecurityModeOf(ownerId),
				allowedTools: this.deps.subagentAllowedToolsOf(ownerId),
			}),
			() => this.deps.getLang(),
		);
	}

	/** 计算当前会话/Bot 可用的插件或 MCP 工具定义 */
	enabledPluginToolDefs(preset?: string, cwd?: string, conversationId?: string): ToolDefinition[] {
		if (!presetAllowsPluginTools(preset)) return [];
		const off = new Set(normalizeDisabledPluginTools(this.deps.settingsSvc.current.disabledPluginTools));
		const disabledPlugins = new Set(this.deps.settingsSvc.current.disabledPlugins ?? []);
		const bot = this.deps.botOf(conversationId);
		const botBridge = bot ? this.deps.executionMcpBridge(cwd ?? this.deps.getCwd(), conversationId) : undefined;
		const coreNames = ["bash", "read", "write", "edit", "powershell", "ls", "grep", "find"];
		return (bot ? (botBridge?.getTools() ?? []) : this.deps.getPluginTools(cwd))
			.filter((t) => {
				if (bot) {
					const mcp = botBridge?.getTools() ?? [];
					return (
						mcp.includes(t) &&
						this.deps.botToolRegistrationAllowed(t.name, cwd, conversationId) &&
						!coreNames.includes(t.name)
					);
				}
				if (t.pluginId && disabledPlugins.has(t.pluginId)) return false;
				return !off.has(t.name);
			})
			.map((tool) => {
				const def = pluginToolToDefinition(tool);
				if (!bot) return def;
				const execute = def.execute;
				return {
					...def,
					execute: async (...args: Parameters<typeof execute>) => {
						bot.assertActive();
						await bot.assertWorkspace(cwd ?? this.deps.getCwd());
						const current = botBridge?.getTools() ?? [];
						if (!current.includes(tool) || !this.deps.botToolAllowed(tool.name, cwd, args[1], conversationId))
							throw new Error("Bot MCP tool authorization expired");
						return execute(...args);
					},
				};
			});
	}

	/** 将最新插件工具热同步到指定 AgentSession */
	syncPluginTools(session: AgentSession, preset?: string): void {
		let targetPreset = preset;
		let ownerId: string | undefined;
		let cwd: string | undefined;
		for (const [id, conv] of this.deps.listConversationEntries()) {
			if (conv.session !== session) continue;
			ownerId = id;
			cwd = conv.cwd;
			if (conv.subagentBarsPluginTools) return;
			targetPreset ??= conv.agentPreset;
		}
		try {
			if (!cwd) return;
			if (this.deps.sandboxes.getExecutionIdentity(cwd)) return;
			const defs = this.enabledPluginToolDefs(targetPreset, cwd, ownerId).map((t) =>
				this.wrapGenericTool(t, ownerId, undefined, { session }),
			);
			const universe = new Set([
				...(this.deps.appliedPluginToolNames.get(session) ?? []),
				...this.deps.getPluginTools(cwd).map((t) => t.name),
			]);
			const next = syncPluginToolsIntoSession(
				session as unknown as Parameters<typeof syncPluginToolsIntoSession>[0],
				defs as unknown as Parameters<typeof syncPluginToolsIntoSession>[1],
				universe,
			);
			if (next) this.deps.appliedPluginToolNames.set(session, new Set(next));
		} catch (err) {
			console.error("[plugins] sync tools to session failed:", err);
		}
	}

	async refreshAgentPresets(): Promise<void> {
		this.deps.emit({
			type: "dsh_presets",
			...buildPiEngineChrome(this.deps.settingsSvc.current, PI_AGENT_PRESETS, PI_PERMISSION_OPTIONS).dshPresets!,
		});
	}

	async selectAgentPreset(preset: string): Promise<void> {
		const conv = this.deps.getActiveConv();
		if (conv.presetLocked || !this.deps.isBlankConversation(conv)) {
			conv.presetLocked = true;
			this.deps.emit({
				type: "notice",
				level: "warning",
				text: `会话已开始，预设锁定为「${PI_AGENT_PRESETS.find((p) => p.id === conv.agentPreset)?.name ?? conv.agentPreset}」（空白会话可切换）`,
				textEn: `Session already started; preset locked to "${conv.agentPreset}" (only blank sessions can switch)`,
			});
			this.deps.flushSnapshot();
			return;
		}
		const hit = PI_AGENT_PRESETS.find((p) => p.id === preset);
		if (!hit) {
			this.deps.emit({
				type: "notice",
				level: "warning",
				text: `未知预设「${preset}」`,
				textEn: `Unknown preset "${preset}"`,
			});
			return;
		}
		conv.agentPreset = hit.id;
		this.deps.applyToolGating(conv.session, hit.id);
		this.deps.clearStatsAndBaseTokensCache();
		try {
			await conv.session.resourceLoader.reload();
		} catch {}
		this.deps.emit({
			type: "notice",
			level: "info",
			text: `已切换为「${localizedName(hit, this.deps.getLang())}」预设`,
			textEn: `Switched to preset "${localizedName(hit, this.deps.getLang())}"`,
		});
		this.deps.pushSettings();
		this.deps.flushSnapshot();
	}

	async setDefaultAgentPreset(preset: string): Promise<void> {
		const hit = PI_AGENT_PRESETS.find((p) => p.id === preset);
		if (!hit) {
			this.deps.emit({
				type: "notice",
				level: "warning",
				text: `未知预设「${preset}」，默认预设未改`,
				textEn: `Unknown preset "${preset}"; default preset unchanged`,
			});
			return;
		}
		this.deps.stateStore.saveSettings(this.deps.getClientId(), { defaultAgentPreset: hit.id });
		this.deps.pushSettings();
		await this.refreshAgentPresets();
		this.deps.flushSnapshot();
	}

	async refreshPermission(): Promise<void> {
		this.deps.emit({
			type: "dsh_permission",
			options: PI_PERMISSION_OPTIONS,
			defaultPreset: this.deps.settingsSvc.current.defaultPermissionPreset ?? "workspace-write-never",
		});
	}

	async setPermissionPreset(preset: string): Promise<void> {
		const hit = PI_PERMISSION_OPTIONS.find((p) => p.value === preset);
		if (!hit) {
			this.deps.emit({
				type: "notice",
				level: "warning",
				text: `未知权限预设「${preset}」`,
				textEn: `Unknown permission preset "${preset}"`,
			});
			return;
		}
		const conv = this.deps.getActiveConv();
		const unchanged = conv.permissionPreset === hit.value;
		const persisted = appendModeEntry(conv.session.sessionManager, MODE_ENTRY_TYPES.permission, {
			preset: hit.value,
		});
		if (persisted === "failed") {
			this.deps.notifyModePersistFailure("permission");
			this.deps.flushSnapshot();
			return;
		}
		const isBlank = this.deps.isBlankConversation(conv);
		if (unchanged) {
			if (isBlank && this.deps.settingsSvc.current.defaultPermissionPreset !== hit.value) {
				this.deps.stateStore.saveSettings(this.deps.getClientId(), { defaultPermissionPreset: hit.value });
				await this.refreshPermission();
			}
			if (persisted === "transient") this.deps.notifyModeTransient("permission");
			this.deps.flushSnapshot();
			return;
		}
		conv.permissionPreset = hit.value;
		if (isBlank) {
			this.deps.stateStore.saveSettings(this.deps.getClientId(), { defaultPermissionPreset: hit.value });
			await this.refreshPermission();
		}
		this.deps.emit({
			type: "notice",
			level: "info",
			text: `当前会话权限已切换为「${localizedName(hit, this.deps.getLang())}」`,
			textEn: `Current session permission switched to "${localizedName(hit, this.deps.getLang())}"`,
		});
		if (persisted === "transient") this.deps.notifyModeTransient("permission");
		this.deps.flushSnapshot();
	}
}
