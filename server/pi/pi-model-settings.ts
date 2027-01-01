/**
 * Layer 1：Pi 引擎模型切换、思考档位与运行时设置同步协作者。
 */

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { contextWindowOf, modelKeyOf } from "../agent-formatters.js";
import { ClientStateStore, normalizeRetryMaxAttempts } from "../client-state.js";
import { createLogger } from "../logger.js";
import type { MarkerService } from "../marker-service.js";
import type { ModelAdminService } from "../model-admin.js";
import { assertProviderEnabled, isProviderDisabled, readModelsJson } from "../model-resolver.js";
import { clampThinkingLevelToAvailable, resolvePiAvailableThinkingLevels } from "../pi-bili-runtime.js";
import { enablePluginAfterInstall } from "../plugin-installer.js";
import { applyQueueModesToSession } from "../queue-modes.js";
import type { SettingsService } from "../settings-service.js";
import {
	DEFAULT_COMPACTION_RESERVE_TOKENS,
	effectiveSoftCap,
	SOFT_CAP_MIN_HEADROOM,
	SOFT_CAP_MIN_TOKENS,
	softCapReserveFor,
} from "../soft-cap.js";
import type { Conversation, ServerMessage } from "./pi-client-state.js";

const agentLog = createLogger("agent-service");

export interface PiModelSettingsDeps {
	agentDir: string;
	getClientId: () => string;
	isBotExecution: () => boolean;
	stateStore: ClientStateStore;
	modelAdmin: ModelAdminService;
	settingsSvc: SettingsService;
	markerSvc: MarkerService;
	getCwd: () => string;
	getActiveId: () => string;
	getActiveConv: () => Conversation;
	peekActiveConv: () => Conversation | undefined;
	getConversation: (id: string) => Conversation | undefined;
	listConversations: () => Iterable<Conversation>;
	botOf: (conv?: Conversation) => { captureModel: (v: undefined) => { provider: string; modelId: string } } | undefined;
	emit: (msg: ServerMessage) => void;
	flushSnapshot: () => void;
	pushSettings: () => void;
	pushSlashCommands: () => Promise<void>;
	refreshPluginTools: () => void;
	notifyPluginModelChange: () => void;
	applyToolGating: (session: AgentSession, preset?: string) => void;
	autoApprovePendingApprovals: (reasonZh: string, reasonEn: string) => void;
}

export class PiModelSettings {
	private modelsThinkingCache: {
		mtimeMs: number;
		providers: Record<string, Record<string, unknown>>;
	} | null = null;

	constructor(private readonly deps: PiModelSettingsDeps) {}

	/** 进入项目时静默恢复该项目的供应商密钥绑定 */
	async restoreProjectProviderKeysForCwd(cwd: string): Promise<void> {
		const clientId = this.deps.getClientId();
		const saved = this.deps.stateStore.getProjectProviderKeys(clientId, cwd);
		if (!saved) return;
		for (const [provider, keyName] of Object.entries(saved)) {
			if (typeof keyName !== "string") continue;
			const cur = this.deps.modelAdmin.getActiveKeyName(provider);
			if (cur === keyName) continue;
			if (!this.deps.modelAdmin.hasProviderKey(provider, keyName)) {
				this.deps.stateStore.deleteProjectProviderKey(clientId, cwd, provider);
				continue;
			}
			const ok = await this.deps.modelAdmin.activateProviderKey(provider, keyName, { silent: true });
			if (!ok) this.deps.stateStore.deleteProjectProviderKey(clientId, cwd, provider);
		}
	}

	/** 切换模型前恢复对应供应商密钥（项目绑定优先，否则全局默认） */
	async restoreKeyForModel(modelId: string, cwd: string): Promise<void> {
		const slash = modelId.indexOf("/");
		if (slash <= 0) return;
		const provider = modelId.slice(0, slash);
		const clientId = this.deps.getClientId();
		const projectPin = this.deps.stateStore.getProjectProviderKey(clientId, cwd, provider);
		if (projectPin) {
			const cur = this.deps.modelAdmin.getActiveKeyName(provider);
			if (cur === projectPin) return;
			if (!this.deps.modelAdmin.hasProviderKey(provider, projectPin)) {
				this.deps.stateStore.deleteProjectProviderKey(clientId, cwd, provider);
				return;
			}
			const ok = await this.deps.modelAdmin.activateProviderKey(provider, projectPin, { silent: true });
			if (!ok) this.deps.stateStore.deleteProjectProviderKey(clientId, cwd, provider);
			return;
		}
		const globalPin = this.deps.stateStore.getDefaultProviderKey(provider);
		if (!globalPin) return;
		if (this.deps.modelAdmin.getActiveKeyName(provider) === globalPin) return;
		if (!this.deps.modelAdmin.hasProviderKey(provider, globalPin)) return;
		await this.deps.modelAdmin.activateProviderKey(provider, globalPin, { silent: true });
	}

	/** 记住当前项目使用的模型与活跃供应商密钥 */
	rememberProjectModel(modelId: string): void {
		const cwd = this.deps.getCwd();
		const clientId = this.deps.getClientId();
		this.deps.stateStore.saveProjectModel(clientId, cwd, modelId, "pi");
		const slash = modelId.indexOf("/");
		if (slash <= 0) return;
		const provider = modelId.slice(0, slash);
		const active = this.deps.modelAdmin.getActiveKeyName(provider);
		if (active) this.deps.stateStore.saveProjectProviderKey(clientId, cwd, provider, active);
	}

	/** 仅在空对话时恢复项目记忆模型（或全局默认模型） */
	async restoreProjectModelForCwd(cwd: string): Promise<void> {
		const savedModel =
			this.deps.stateStore.getProjectModel(this.deps.getClientId(), cwd, "pi") ??
			this.deps.stateStore.getDefaultModel("pi");
		if (!savedModel) return;
		const conv = this.deps.getActiveConv();
		try {
			if (conv.session.getSessionStats().totalMessages > 0) return;
		} catch {
			return;
		}
		try {
			const mr = conv.runtime.services.modelRuntime;
			const slash = savedModel.indexOf("/");
			if (slash <= 0 || slash === savedModel.length - 1) return;
			const savedProvider = savedModel.slice(0, slash);
			if (isProviderDisabled(savedProvider, this.deps.agentDir)) return;
			const model = mr.getModel(savedProvider, savedModel.slice(slash + 1));
			if (!model) return;
			const cur = conv.session.model;
			const curId = cur ? `${cur.provider}/${cur.id}` : null;
			await this.restoreKeyForModel(savedModel, cwd);
			if (curId === savedModel) {
				const sm = conv.session.settingsManager;
				const targetThinking = sm.getModelThinkingLevel(model.provider, model.id) ?? sm.getDefaultThinkingLevel();
				if (targetThinking && conv.session.thinkingLevel !== targetThinking) {
					try {
						conv.session.setThinkingLevel(targetThinking);
					} catch {}
				}
				return;
			}
			await this.applySessionModel(conv.session, model, conv);
		} catch {}
	}

	applySessionOverrides(target?: Conversation): void {
		const conv = target ?? this.deps.getActiveConv();
		if (!conv?.session) return;
		try {
			this.applyQueueModes(conv);
			this.applyRetryOverrides();
			this.applyCompactionOverrides();
			this.applyCodemodeOverrides();
			this.deps.applyToolGating(conv.session, conv.agentPreset);
		} catch {}
	}

	applyQueueModes(target?: Conversation): void {
		const conversations = new Set(this.deps.listConversations());
		if (target) conversations.add(target);
		for (const conv of conversations) {
			if (conv.session) applyQueueModesToSession(conv.session, this.deps.settingsSvc.current);
		}
	}

	applyRetryOverrides(): void {
		const n = normalizeRetryMaxAttempts(this.deps.settingsSvc.current.retryMaxAttempts);
		for (const c of this.deps.listConversations()) {
			try {
				c.session.settingsManager.applyOverrides({ retry: { maxRetries: n } });
			} catch {}
		}
	}

	applyCompactionOverrides(): void {
		const s = this.deps.settingsSvc.current;
		for (const c of this.deps.listConversations()) {
			let reserve = DEFAULT_COMPACTION_RESERVE_TOKENS;
			try {
				const cw = contextWindowOf(c.session);
				if (cw > 0) {
					const cap = effectiveSoftCap(s.softCapTokens, s.softCapByModel, modelKeyOf(c.session));
					let keepRecent = 0;
					try {
						keepRecent = c.session.settingsManager.getCompactionKeepRecentTokens(c.session.model) ?? 0;
					} catch {
						keepRecent = 0;
					}
					reserve = softCapReserveFor(cw, cap, keepRecent) ?? DEFAULT_COMPACTION_RESERVE_TOKENS;
				}
			} catch {}
			try {
				c.session.settingsManager.applyOverrides({ compaction: { reserveTokens: reserve } });
			} catch {}
		}
	}

	applyCodemodeOverrides(): void {
		const mode = this.deps.settingsSvc.current.codemodeMode ?? "on";
		const inlineBudget = this.deps.settingsSvc.current.codemodeInlineBudget ?? 3000;
		for (const c of this.deps.listConversations()) {
			try {
				c.session.settingsManager.applyOverrides({
					codemode: { mode, inlineBudget },
				});
			} catch {}
		}
	}

	/** 从 models.json（按 mtime 缓存）查询指定模型的 thinkingLevelMap */
	getThinkingLevelMapForModel(provider: string, modelId: string): Record<string, string | null> | undefined {
		try {
			const modelsPath = join(this.deps.agentDir, "models.json");
			const mtimeMs = existsSync(modelsPath) ? statSync(modelsPath).mtimeMs : -1;
			if (!this.modelsThinkingCache || this.modelsThinkingCache.mtimeMs !== mtimeMs) {
				const { providers } = readModelsJson(this.deps.agentDir);
				this.modelsThinkingCache = { mtimeMs, providers };
			}
			const providers = this.modelsThinkingCache.providers;
			const pModels = (providers[provider] as { models?: unknown[] } | undefined)?.models;
			if (Array.isArray(pModels)) {
				const hit = pModels.find((m) => (m as { id?: string })?.id === modelId) as
					{ thinkingLevelMap?: Record<string, string | null> } | undefined;
				if (hit?.thinkingLevelMap) return hit.thinkingLevelMap;
			}
			for (const pConfig of Object.values(providers)) {
				const list = (pConfig as { models?: unknown[] } | undefined)?.models;
				if (Array.isArray(list)) {
					const hit = list.find((m) => (m as { id?: string })?.id === modelId) as
						{ thinkingLevelMap?: Record<string, string | null> } | undefined;
					if (hit?.thinkingLevelMap) return hit.thinkingLevelMap;
				}
			}
		} catch {}
		return undefined;
	}

	/** 返回当前 Pi 会话模型的可用思考档位（API 下发优先，未下发走 SDK 默认） */
	getAvailableThinkingLevels(session: AgentSession): string[] {
		const sdkLevels = session.getAvailableThinkingLevels();
		const m = session.model;
		if (!m) return sdkLevels;
		const map = this.getThinkingLevelMapForModel(m.provider, m.id);
		return resolvePiAvailableThinkingLevels(m, sdkLevels, map);
	}

	/** 新建会话应使用的思考强度：按模型的全局记忆优先，其次全局默认档位 */
	newChatThinkingLevel(session: AgentSession): string | undefined {
		try {
			const sm = session.settingsManager;
			const model = session.model;
			const remembered =
				(model ? sm.getModelThinkingLevel(model.provider, model.id) : undefined) ?? sm.getDefaultThinkingLevel();
			if (!remembered) return undefined;
			const available = this.getAvailableThinkingLevels(session);
			return available.length > 0 ? clampThinkingLevelToAvailable(remembered, available) : remembered;
		} catch {
			return undefined;
		}
	}

	/** 唯一换模型出口：校验目标会话的 Bot 固定模型、对齐思考档位并重算压缩软上限 */
	async applySessionModel(
		session: AgentSession,
		model: Parameters<AgentSession["setModel"]>[0],
		conv?: Conversation,
	): Promise<void> {
		const bot = this.deps.botOf(conv);
		if (bot) {
			const fixed = bot.captureModel(undefined);
			if (model.provider !== fixed.provider || model.id !== fixed.modelId)
				throw new Error("这个智能体的模型由身份固定：请到设备中心改 Bot，或新开一条私聊。 / Bot model is fixed");
		}
		await session.setModel(model);
		const available = this.getAvailableThinkingLevels(session);
		if (available.length > 0 && !available.includes(session.thinkingLevel)) {
			const aligned = clampThinkingLevelToAvailable(session.thinkingLevel, available);
			session.setThinkingLevel(aligned as Parameters<AgentSession["setThinkingLevel"]>[0]);
		}
		this.applyCompactionOverrides();
	}

	activeSoftCap(contextWindow: number, session: AgentSession): number | null {
		try {
			const s = this.deps.settingsSvc.current;
			const cap = effectiveSoftCap(s.softCapTokens, s.softCapByModel, modelKeyOf(session));
			if (!cap || cap < SOFT_CAP_MIN_TOKENS) return null;
			if (contextWindow > 0 && cap >= contextWindow - SOFT_CAP_MIN_HEADROOM) return null;
			return cap;
		} catch {
			return null;
		}
	}

	async setSettings(partial: Record<string, unknown>): Promise<void> {
		if (this.deps.isBotExecution()) throw new Error("Bot settings are fixed");
		const { disabledMarkers, quickPhrasesSeeded, ...rest } = partial as {
			disabledMarkers?: string[];
			quickPhrasesSeeded?: boolean;
			[k: string]: unknown;
		};
		if (quickPhrasesSeeded) this.deps.stateStore.markQuickPhrasesSeeded();
		let markerChanged = false;
		if (disabledMarkers !== undefined) {
			this.deps.markerSvc.setDisabledMarkers(disabledMarkers);
			markerChanged = true;
		}
		await this.deps.settingsSvc.set(rest as never);
		if (rest.toolApprovalEnabled === false) {
			this.deps.autoApprovePendingApprovals("审批已全局关闭", "Tool approval was disabled globally");
		}
		if (rest.disabledPluginTools !== undefined) {
			this.deps.refreshPluginTools();
			this.deps.flushSnapshot();
		}
		if (markerChanged) {
			this.deps.pushSettings();
			this.deps.flushSnapshot();
			const conv = this.deps.getActiveConv();
			if (!conv.session.isStreaming) {
				try {
					await conv.session.reload();
					this.applySessionOverrides(conv);
					await this.deps.pushSlashCommands();
					this.deps.pushSettings();
				} catch (err) {
					console.error(`[settings] marker reload failed (conv ${this.deps.getActiveId()}):`, err);
					this.deps.emit({
						type: "notice",
						level: "error",
						text: `设置应用失败：${(err as Error).message}`,
						textEn: `Failed to apply settings: ${(err as Error).message}`,
					});
				}
			}
		}
	}

	async enableInstalledPlugin(pluginId: string): Promise<boolean> {
		if (this.deps.isBotExecution()) return false;
		const next = enablePluginAfterInstall(this.deps.settingsSvc.current.disabledPlugins, pluginId);
		if (!next) return false;
		await this.deps.settingsSvc.set({ disabledPlugins: next });
		return true;
	}

	async setModel(modelId: string, conv = this.deps.getActiveConv()): Promise<void> {
		if (this.deps.isBotExecution()) throw new Error("Bot model is fixed");
		try {
			const mr = conv.runtime.services.modelRuntime;
			const slash = modelId.indexOf("/");
			if (slash <= 0 || slash === modelId.length - 1) {
				throw new Error(`无效的模型 ID：${modelId}`);
			}
			const provider = modelId.slice(0, slash);
			assertProviderEnabled(provider, this.deps.agentDir);
			const id = modelId.slice(slash + 1);
			const model = mr.getModel(provider, id);
			if (!model) throw new Error(`模型不存在：${modelId}`);
			await this.restoreKeyForModel(modelId, conv.cwd);
			if (this.deps.getConversation(conv.id) !== conv) return;
			await this.applySessionModel(conv.session, model, conv);
			if (conv === this.deps.peekActiveConv()) {
				this.rememberProjectModel(modelId);
				try {
					if (!this.deps.isBotExecution() && !conv.botId && conv.session.getSessionStats().totalMessages === 0) {
						this.deps.stateStore.saveNewChatModel(modelId, "pi");
					}
				} catch {}
			}
			if (conv === this.deps.peekActiveConv()) this.deps.notifyPluginModelChange();
			agentLog.info("model_switch", { convId: conv.id, modelId });
		} catch (err) {
			agentLog.warn("model_switch_failed", { convId: conv?.id, modelId, err });
			this.deps.emit({
				type: "notice",
				level: "error",
				text: `切换模型失败：${(err as Error).message}`,
				textEn: `Failed to switch model: ${(err as Error).message}`,
			});
		}
		this.deps.flushSnapshot();
	}

	async setDefaultModel(modelId: string): Promise<void> {
		try {
			const conv = this.deps.getActiveConv();
			const mr = conv.runtime.services.modelRuntime;
			const slash = modelId.indexOf("/");
			if (slash <= 0 || slash === modelId.length - 1) {
				throw new Error(`无效的模型 ID：${modelId}`);
			}
			const provider = modelId.slice(0, slash);
			assertProviderEnabled(provider, this.deps.agentDir);
			const id = modelId.slice(slash + 1);
			if (!mr.getModel(provider, id)) throw new Error(`模型不存在：${modelId}`);
			this.deps.stateStore.saveDefaultModel(modelId, "pi");
			const active = this.deps.modelAdmin.getActiveKeyName(provider);
			if (active) this.deps.stateStore.saveDefaultProviderKey(provider, active);
			try {
				conv.session.settingsManager.setDefaultModelAndProvider(provider, id);
			} catch {}
			this.pushDefaultModel();
			this.deps.emit({
				type: "notice",
				level: "info",
				text: `🌍 已设全局默认模型 ${modelId}（新项目自动使用，项目记忆优先）`,
				textEn: `🌍 Global default model set to ${modelId} (new projects follow it; project memory wins)`,
			});
		} catch (err) {
			this.deps.emit({
				type: "notice",
				level: "error",
				text: `设置全局默认模型失败：${(err as Error).message}`,
				textEn: `Failed to set global default model: ${(err as Error).message}`,
			});
		}
		this.deps.flushSnapshot();
	}

	clearDefaultModel(): void {
		this.deps.stateStore.saveDefaultModel("", "pi");
		try {
			this.deps
				.getActiveConv()
				.session.settingsManager.setDefaultModelAndProvider(
					undefined as unknown as string,
					undefined as unknown as string,
				);
		} catch {}
		this.pushDefaultModel();
		this.deps.emit({
			type: "notice",
			level: "info",
			text: "🌍 已清除全局默认模型（新项目回到 SDK 默认）",
			textEn: "🌍 Global default model cleared (new projects use the SDK default)",
		});
		this.deps.flushSnapshot();
	}

	pushDefaultModel(): void {
		this.deps.emit({ type: "default_model", modelId: this.deps.stateStore.getDefaultModel("pi") ?? null });
	}

	async switchModelOrThrow(modelId: string): Promise<void> {
		await this.setModel(modelId);
		let curId = "";
		try {
			const cur = this.deps.getActiveConv().session?.model;
			curId = cur ? `${cur.provider}/${cur.id}` : "";
		} catch {
			curId = "";
		}
		if (curId && curId !== modelId)
			throw new Error(`切换模型失败（${modelId}），当前仍是 ${curId} —— 请检查模型 ID 与供应商密钥`);
	}

	setThinking(level: string, conv = this.deps.getActiveConv()): void {
		try {
			const available = this.getAvailableThinkingLevels(conv.session);
			const aligned = clampThinkingLevelToAvailable(level, available);
			const thinkingLevel = aligned as Parameters<AgentSession["setThinkingLevel"]>[0];
			conv.session.setThinkingLevel(thinkingLevel, { persist: true });
			const cur = conv.session.model;
			if (cur) {
				conv.session.settingsManager.setModelThinkingLevel(cur.provider, cur.id, thinkingLevel);
			}
		} catch (err) {
			this.deps.emit({
				type: "notice",
				level: "error",
				text: `切换思考强度失败：${(err as Error).message}`,
				textEn: `Failed to switch thinking level: ${(err as Error).message}`,
			});
		}
		this.deps.flushSnapshot();
	}
}
