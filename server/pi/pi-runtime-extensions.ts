/**
 * Layer 2：Pi 会话内置隐藏扩展装配（sampling overrides / sandbox+bot 终审闸 / 群组上下文 / 人设与提示词拼装）。
 */

import type { AgentSession, createAgentSessionServices } from "@earendil-works/pi-coding-agent";
import type { BotExecutionCapability } from "../device-center/bot-execution.js";
import { prepareBotExecutionSystemPrompt } from "../device-center/execution-system-prompt.js";
import {
	extractGroupContextMetrics,
	groupContextMessage,
	recordGroupContextMetrics,
	repairGroupContextRequest,
} from "../device-center/group-context-message.js";
import { staleSafe } from "../extension-guards.js";
import {
	getConversationSamplingOverrides,
	mergeModelSamplingParamsIntoProviderPayload,
} from "../provider-payload-overrides.js";
import { formatCwdForPrompt, isRemoteWorkspaceUri, restoreWorkspaceUriFromSessionDir } from "../remote-ssh-service.js";
import { requestContextExtension } from "../request-context.js";
import type { createSandboxRuntimeGate } from "../sandbox-runtime-gate.js";
import type { SettingsService } from "../settings-service.js";
import type { SubagentTemplate } from "../subagent-templates.js";
import { effectiveToolPrompt, toolPromptOverrideOf } from "../tool-prompt-overrides.js";
import type { Conversation } from "./pi-client-state.js";

export type PiExtensionFactoryEntry = NonNullable<
	NonNullable<Parameters<typeof createAgentSessionServices>[0]["resourceLoaderOptions"]>["extensionFactories"]
>[number];

export interface PiRuntimeExtensionsDeps {
	settingsSvc: SettingsService;
	getCwd: () => string;
	getActiveId: () => string;
	getActiveConv: () => Conversation;
	getConversation: (id: string) => Conversation | undefined;
	botToolAuthorization: (
		name: string,
		cwd?: string,
		params?: unknown,
		phase?: "execute" | "register",
		conversationId?: string,
	) => { allowed: boolean; reason?: string };
	templatePrompt: (tpl: SubagentTemplate) => string;
	lazyEffectiveOn: () => boolean;
	promptToolCatalog: (
		session: AgentSession,
		conv: Conversation | undefined,
	) => { names: string[]; snippets: Record<string, string>; signatures: Record<string, string> };
	lazyResidentNames: (session: AgentSession, conv: Conversation | undefined) => string[];
	renderMainCompose: (params: Record<string, unknown>) => string | undefined;
}

export interface PiRuntimeExtensionsParams {
	sdkBuiltins: PiExtensionFactoryEntry[];
	effectiveCwd: string;
	ownerId?: string;
	apply?: SubagentTemplate;
	targetPreset?: string;
	botExecution?: BotExecutionCapability;
	sandboxRuntimeGate: ReturnType<typeof createSandboxRuntimeGate>;
}

/** 构建 Pi 会话运行时所需的全部内置隐藏扩展 */
export function buildPiRuntimeExtensionFactories(
	deps: PiRuntimeExtensionsDeps,
	params: PiRuntimeExtensionsParams,
): PiExtensionFactoryEntry[] {
	const { sdkBuiltins, effectiveCwd, ownerId, apply, targetPreset, botExecution, sandboxRuntimeGate } = params;
	return [
		...sdkBuiltins,
		requestContextExtension,
		{
			name: "pi-webui-provider-payload-overrides",
			hidden: true,
			factory: (pi) => {
				pi.on(
					"before_provider_request",
					staleSafe((event, ctx) => {
						const parentConversationId = deps.getConversation(ownerId ?? "")?.parentId;
						return mergeModelSamplingParamsIntoProviderPayload(
							event.payload,
							ctx.model,
							getConversationSamplingOverrides(ownerId, parentConversationId),
						);
					}),
				);
			},
		},
		{
			name: "pi-webui-sandbox-final-gate",
			hidden: true,
			factory: (pi) => {
				pi.on(
					"tool_call",
					// 守卫类钩子必须 fail-closed：ctx 失效时拒绝工具调用
					staleSafe(
						async (event) => {
							if (botExecution) {
								try {
									await botExecution.assertWorkspace(effectiveCwd);
									const auth = deps.botToolAuthorization(event.toolName, effectiveCwd, event.input, "execute", ownerId);
									if (!auth.allowed)
										return { block: true, reason: auth.reason ?? "Tool is not authorized for this Bot" };
								} catch {
									return { block: true, reason: "Bot execution authorization expired" };
								}
							}
							return sandboxRuntimeGate.check(event);
						},
						{ onStale: () => ({ block: true, reason: "This session was retired; tool calls are blocked." }) },
					),
				);
			},
		},
		{
			name: "pi-webui-device-group-context",
			hidden: true,
			factory: (pi) => {
				pi.on(
					"context",
					staleSafe((event, ctx) => {
						const bot = botExecution;
						if (!bot?.groupContext) return;
						const messages = repairGroupContextRequest(bot.groupContext, event.messages, bot.bot.id);
						const metrics =
							messages !== event.messages
								? (messages.at(-1) as ReturnType<typeof groupContextMessage>).details.metrics
								: extractGroupContextMetrics(bot.groupContext, [], "", "none", true);
						recordGroupContextMetrics(ctx.sessionManager.getSessionId(), metrics);
						if (messages !== event.messages) return { messages };
					}),
				);
				pi.on(
					"before_agent_start",
					staleSafe((_event, ctx) => {
						const bot = botExecution;
						const current = bot?.groupContext;
						if (!current) return;
						const message = groupContextMessage(
							current,
							ctx.sessionManager.buildSessionProjection().messages,
							bot.bot.id,
						);
						recordGroupContextMetrics(ctx.sessionManager.getSessionId(), message.details.metrics);
						return { message };
					}),
				);
			},
		},
		{
			name: "pi-webui-persona",
			hidden: true,
			factory: (pi) => {
				pi.on(
					"before_agent_start",
					staleSafe((event) => {
						const { core, rewrap } = prepareBotExecutionSystemPrompt(event, botExecution);
						if (apply) {
							const tplPrompt = deps.templatePrompt(apply).trim();
							if (apply.promptMode !== "replace" || !tplPrompt) return undefined;
							const boundary = core.indexOf("\n\nAvailable tools:");
							const swapped = rewrap(boundary === -1 ? `${tplPrompt}\n\n${core}` : tplPrompt + core.slice(boundary));
							return swapped === event.systemPrompt ? undefined : { systemPrompt: swapped };
						}
						const conv = deps.getConversation(ownerId ?? deps.getActiveId()) ?? deps.getActiveConv();
						const sess = conv?.session;
						const activeToolNames = sess ? sess.getActiveToolNames() : [];
						const lazyOn = deps.lazyEffectiveOn();
						const catalog =
							lazyOn && sess
								? deps.promptToolCatalog(sess, conv)
								: { names: activeToolNames, snippets: {}, signatures: {} };
						const baseNames = lazyOn && sess ? deps.lazyResidentNames(sess, conv) : activeToolNames;
						const activeSnippets: Record<string, string> = {};
						const activeSignatures: Record<string, string> = catalog.signatures ?? {};
						if (sess) {
							for (const name of catalog.names) {
								const def = sess.getToolDefinition(name);
								if (!def) continue;
								const ov = toolPromptOverrideOf(deps.settingsSvc.current.toolPromptOverrides, name);
								const eff = effectiveToolPrompt(def, ov);
								if (eff.promptSnippet && eff.promptSnippet.trim() && (lazyOn || ov?.promptSnippet)) {
									activeSnippets[name] = eff.promptSnippet.trim();
								}
							}
						}
						const currentPreset =
							conv?.agentPreset ?? targetPreset ?? deps.settingsSvc.current.defaultAgentPreset ?? "standard";
						const opts = event.systemPromptOptions as
							| {
									cwd?: string;
									selectedTools?: string[];
									contextFiles?: { path: string; content: string }[];
									skills?: { name: string; description?: string; filePath?: string }[];
							  }
							| undefined;
						const rawCwdForPrompt =
							typeof opts?.cwd === "string" ? opts.cwd : (conv?.cwd ?? effectiveCwd ?? deps.getCwd());
						const realCwdForPrompt = restoreWorkspaceUriFromSessionDir(rawCwdForPrompt);
						const rendered = deps.renderMainCompose({
							cwd: realCwdForPrompt,
							selectedTools: baseNames.length > 0 ? baseNames : (opts?.selectedTools ?? []),
							toolSnippets: activeSnippets,
							toolSignatures: activeSignatures,
							...(lazyOn ? { lazy: true, catalogTools: catalog.names } : {}),
							contextFiles: opts?.contextFiles ?? [],
							skills: (opts?.skills ?? []).map((s) => ({
								name: s.name,
								description: s.description ?? "",
								filePath: s.filePath ?? "",
							})),
							preset: currentPreset,
							session: sess ?? undefined,
						});
						if (rendered) return { systemPrompt: rewrap(rendered) };
						if (isRemoteWorkspaceUri(realCwdForPrompt)) {
							const patchedCore = core.replace(
								/Current working directory:\s*[^\r\n]+/,
								`Current working directory: ${formatCwdForPrompt(realCwdForPrompt)}`,
							);
							if (patchedCore !== core) return { systemPrompt: rewrap(patchedCore) };
						}
						return undefined;
					}),
				);
			},
		},
	];
}
