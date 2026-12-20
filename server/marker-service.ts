import type { ServerMessage, UiActionSuggestion, UiMarkerInfo } from "./protocol.js";
import type { ClientStateStore, MarkerSettings } from "./client-state.js";
import { pick, type ServerLang } from "./i18n.js";
import {
	ensureMarkersRegistered,
	parseMarkers,
	getMarker,
	allMarkers,
	collectGuidance,
	listMarkerNames,
} from "./markers/index.js";
import { loadStateFromBranch, appendSnapshot } from "./markers/store.js";
import { ACTION_NAMESPACE, type ActionState, initActionState } from "./markers/builtins/action.js";
import type { MarkerContext } from "./markers/marker.js";

ensureMarkersRegistered();

export interface MarkerHost {
	clientId: string;
	stateStore: ClientStateStore;
	emit: (msg: ServerMessage) => void;
	isDisposed: () => boolean;
	getActiveConversationId: () => string;
	getSessionManager: (
		conversationId: string,
	) => { getBranch: () => unknown[]; appendCustomEntry?: (t: string, d: unknown) => unknown } | undefined;
	renameConversation: (conversationId: string, title: string) => void;
	refreshMarkers: () => void;
	onActionsChange?: (conversationId: string) => void;
	lang?: () => ServerLang;
	/** 可选的共享标记状态存储（按 convId 隔离）：同引擎多会话注入同一份，保证 actionSuggestions 单源 */
	sharedStates?: Map<string, Map<string, unknown>>;
	/** 可选的共享串行链（按 convId 隔离）：多会话并发处理同一会话标记时串行执行 */
	sharedChains?: Map<string, Promise<void>>;
	/** 可选的共享纪元表（按 convId 隔离）：清空/删除时递增，防止在途异步解析写回旧状态 */
	sharedEpochs?: Map<string, number>;
}

export class MarkerService {
	private settings: MarkerSettings;
	private memStore: Map<string, Map<string, unknown>>;
	private chains: Map<string, Promise<void>>;
	private epochs: Map<string, number>;
	private overlayCache = new Map<string, string[]>();

	constructor(private readonly host: MarkerHost) {
		// 注入共享状态时多个会话读写同一份按 convId 隔离的标记态、串行链与纪元，避免双写覆盖与删除后复活
		this.memStore = host.sharedStates ?? new Map<string, Map<string, unknown>>();
		this.chains = host.sharedChains ?? new Map<string, Promise<void>>();
		this.epochs = host.sharedEpochs ?? new Map<string, number>();
		const loaded = this.host.stateStore.getMarkerSettings(this.host.clientId);
		this.settings = { disabledMarkers: [...loaded.disabledMarkers] };
		// 旧版有独立的「启用标记工具（全局）」开关：曾经全局关闭的用户迁移成「所有标记关闭」，
		// 否则升级后标记会默默复活。写回后旧字段随 markers 整块覆盖消失。
		if (this.host.stateStore.getLegacyMarkersGlobalOff?.() === true) {
			this.setDisabledMarkers(this.visibleMarkerNames());
		}
	}

	get current(): MarkerSettings {
		return { disabledMarkers: [...this.settings.disabledMarkers] };
	}

	get allMarkerNames(): string[] {
		return listMarkerNames();
	}

	/** UI 可见（非别名）的标记名：全局开关只看这一组，别名跟随主标记。 */
	private visibleMarkerNames(): string[] {
		const names: string[] = [];
		for (const m of allMarkers()) {
			if (m.isAlias || m.name === "suggest") continue;
			if (names.includes(m.name)) continue;
			names.push(m.name);
		}
		return names;
	}

	private isNameEnabled(name: string): boolean {
		const disabled = this.settings.disabledMarkers;
		if (disabled.includes(name)) return false;
		if (name === "suggest" && disabled.includes("action")) return false;
		return true;
	}

	/** 全局是否启用：没有独立开关，只要还剩任意一个标记开着就是启用；全关 = 全局关闭。 */
	isGlobalEnabled(): boolean {
		return this.visibleMarkerNames().some((name) => this.isNameEnabled(name));
	}

	isMarkerEnabled(name: string): boolean {
		return this.isNameEnabled(name) && this.isGlobalEnabled();
	}

	private lang(): ServerLang {
		return this.host.lang?.() ?? "en";
	}

	buildGuidance(): string {
		if (!this.isGlobalEnabled()) return "";
		const disabled = new Set(this.settings.disabledMarkers);
		const lines = collectGuidance(disabled, "en");
		if (lines.length === 0) return "";
		const linesText = lines.join("\n");
		return (
			"\n\n────────── Inline Markers ──────────\n" +
			"Use inline markers in reply text for status actions (never call tools for them). Markers are executed and stripped before display.\n\n" +
			linesText +
			"\n──────────\n"
		);
	}

	private persist(): void {
		this.host.stateStore.saveMarkerSettings(this.host.clientId, this.settings);
	}

	/** per-marker 开关的唯一写入口；全局状态由它派生，不再接受「全局开关」字段。 */
	setDisabledMarkers(names: string[]): void {
		this.settings = { disabledMarkers: [...new Set(names)] };
		this.persist();
	}

	toggleMarker(name: string, enabled: boolean): void {
		const set = new Set(this.settings.disabledMarkers);
		if (enabled) {
			set.delete(name);
			if (name === "action") set.delete("suggest");
		} else {
			set.add(name);
			if (name === "action") set.add("suggest");
		}
		this.setDisabledMarkers([...set]);
	}

	private memFor(convId: string, ns: string): unknown | undefined {
		return this.memStore.get(convId)?.get(ns);
	}

	private setMem(convId: string, ns: string, state: unknown): void {
		let m = this.memStore.get(convId);
		if (!m) {
			m = new Map();
			this.memStore.set(convId, m);
		}
		m.set(ns, state);
	}

	private getState<T>(convId: string, namespace: string, init: () => T): T {
		const mgr = this.host.getSessionManager(convId);
		if (mgr?.getBranch) {
			try {
				const branch = mgr.getBranch();
				const fromBranch = loadStateFromBranch(branch, namespace) as T | undefined;
				if (fromBranch !== undefined) {
					this.setMem(convId, namespace, fromBranch);
					return structuredClone(fromBranch);
				}
			} catch {}
		}
		const mem = this.memFor(convId, namespace) as T | undefined;
		if (mem !== undefined) return structuredClone(mem);
		return init();
	}

	private saveState(convId: string, namespace: string, state: unknown): void {
		this.setMem(convId, namespace, structuredClone(state));
		const mgr = this.host.getSessionManager(convId);
		appendSnapshot(
			mgr as unknown as { appendCustomEntry?: (t: string, d: unknown) => unknown; getBranch?: () => unknown[] },
			namespace,
			state,
		);
	}

	handleAssistantText(conversationId: string, text: string): Promise<void> {
		const epochAtEnqueue = this.epochs.get(conversationId) ?? 0;
		const prev = this.chains.get(conversationId) ?? Promise.resolve();
		const next = prev
			.then(() => this.processAssistantText(conversationId, text, epochAtEnqueue))
			.catch((e) => {
				console.error("[markers] handleAssistantText failed:", e);
			})
			.finally(() => {
				if (this.chains.get(conversationId) === next) {
					this.chains.delete(conversationId);
				}
			});
		this.chains.set(conversationId, next);
		return next;
	}

	/** 等指定会话（省略则全部）的标记处理链跑完（关停与需要「标记已解析」事实的测试用）。 */
	async flush(conversationId?: string): Promise<void> {
		if (conversationId) {
			const pending = this.chains.get(conversationId);
			if (pending) await pending;
			return;
		}
		await Promise.all([...this.chains.values()]);
	}

	clearConversation(conversationId: string): void {
		this.epochs.set(conversationId, (this.epochs.get(conversationId) ?? 0) + 1);
		this.chains.delete(conversationId);
		this.overlayCache.delete(`markers:${conversationId}`);
	}

	private async processAssistantText(conversationId: string, text: string, epochAtEnqueue: number): Promise<void> {
		if (!text || !this.isGlobalEnabled()) return;
		if ((this.epochs.get(conversationId) ?? 0) !== epochAtEnqueue) return;
		const tokens = parseMarkers(text);
		if (tokens.length === 0) return;

		const disabled = new Set(this.settings.disabledMarkers);
		const states = new Map<string, unknown>();
		const getOrInit = (ns: string): unknown => {
			const canonicalNs = ns === "suggest" ? ACTION_NAMESPACE : ns;
			let st = states.get(canonicalNs);
			if (st !== undefined) return st;
			if (canonicalNs === ACTION_NAMESPACE) st = this.getState(conversationId, canonicalNs, initActionState);
			else {
				const marker = getMarker(canonicalNs);
				st = this.getState(conversationId, canonicalNs, () => (marker?.init ? (marker.init() as unknown) : {}));
			}
			states.set(canonicalNs, st);
			return st;
		};

		const dirty = new Set<string>();

		for (const token of tokens) {
			if (disabled.has(token.tool)) continue;
			const marker = getMarker(token.tool);
			if (!marker) continue;
			const state = getOrInit(token.tool) as never;
			const ctx: MarkerContext = {
				conversationId,
				notify: (msg, level, msgEn) => {
					this.host.emit({ type: "notice", level: level ?? "info", text: msg, textEn: msgEn });
				},
				renameConversation: (title: string) => {
					this.host.renameConversation(conversationId, title);
				},
			};
			let result;
			try {
				result = await marker.apply(token, ctx, state, this.lang());
			} catch (e) {
				const errMsg = (e as Error)?.message ?? String(e);
				result = {
					applied: false,
					error: pick(
						this.lang(),
						`执行异常: ${errMsg}`,
						`Execution failed: ${errMsg}`,
						"markers.service.execution.failed",
						{ errMsg: errMsg },
					),
				};
			}
			if (result.applied) {
				const canonicalTool = token.tool === "suggest" ? ACTION_NAMESPACE : token.tool;
				if (canonicalTool !== "notify" && canonicalTool !== "conv") {
					dirty.add(canonicalTool);
				}
			} else if (result.error) {
				this.host.emit({
					type: "notice",
					level: "warning",
					text: `[${token.tool}] ${result.error}`,
					textEn: `[${token.tool}] ${result.error}`,
				});
			}
		}

		// 写回前二次校验纪元：若 await marker.apply 期间发生 clearActions 或 deleteConversation，则放弃写回防复活
		if ((this.epochs.get(conversationId) ?? 0) !== epochAtEnqueue) return;

		for (const ns of dirty) {
			const mutated = states.get(ns);
			if (mutated !== undefined) this.saveState(conversationId, ns, mutated);
		}

		this.pushOverlay(conversationId);
		if (dirty.has(ACTION_NAMESPACE)) {
			this.host.onActionsChange?.(conversationId);
		}
	}

	pushOverlay(conversationId: string): void {
		const lines = this.overlayLines(conversationId);
		const key = `markers:${conversationId}`;
		const prev = this.overlayCache.get(key);
		const next = lines.length ? lines : [];
		if (prev && prev.join("\n") === next.join("\n")) return;
		this.overlayCache.set(key, next);
		this.host.refreshMarkers();
	}

	overlayLines(conversationId: string): string[] {
		const lines: string[] = [];
		if (!this.isGlobalEnabled()) return lines;
		for (const m of allMarkers()) {
			if (m.isAlias || m.name === "suggest") continue;
			if (this.settings.disabledMarkers.includes(m.name)) continue;
			if (!m.overlay) continue;
			let state: unknown;
			if (m.name === ACTION_NAMESPACE) state = this.getState(conversationId, m.name, initActionState);
			else {
				state = this.getState(conversationId, m.name, () => (m.init?.() as unknown) ?? {});
				if (state === undefined) continue;
			}
			const ctx: MarkerContext = {
				conversationId,
				notify: () => {},
				renameConversation: (t) => this.host.renameConversation(conversationId, t),
			};
			const ov = m.overlay(state as never, ctx);
			if (!ov) continue;
			lines.push(`[${ov.tool}]`);
			lines.push(...ov.lines.map((l) => `  ${l}`));
		}
		return lines;
	}

	getRawState(conversationId: string, namespace: string): unknown {
		if (namespace === ACTION_NAMESPACE || namespace === "suggest")
			return this.getState(conversationId, ACTION_NAMESPACE, initActionState);
		const m = getMarker(namespace);
		return this.getState(conversationId, namespace, () => (m?.init?.() as unknown) ?? {});
	}

	getActionSuggestions(conversationId: string): UiActionSuggestion[] | null {
		if (!this.isMarkerEnabled("action")) return null;
		const st = this.getState<ActionState>(conversationId, ACTION_NAMESPACE, initActionState);
		if (!st || !st.actions || st.actions.length === 0) return null;
		return st.actions.map((a) => ({ id: a.id, label: a.label, prompt: a.prompt }));
	}

	clearActions(conversationId: string): void {
		// 递增纪元，防止并发在途的 processAssistantText 在清空后把旧 actions 写回复活
		this.epochs.set(conversationId, (this.epochs.get(conversationId) ?? 0) + 1);
		const st = this.getState<ActionState>(conversationId, ACTION_NAMESPACE, initActionState);
		if (st && st.actions && st.actions.length > 0) {
			st.actions = [];
			this.saveState(conversationId, ACTION_NAMESPACE, st);
			this.pushOverlay(conversationId);
			this.host.onActionsChange?.(conversationId);
		}
	}

	listForUi(): Array<UiMarkerInfo> {
		const seen = new Set<string>();
		const out: Array<UiMarkerInfo> = [];
		for (const m of allMarkers()) {
			if (m.isAlias || m.name === "suggest") continue;
			if (seen.has(m.name)) continue;
			seen.add(m.name);
			out.push({
				name: m.name,
				label: m.label,
				pluginId: m.pluginId,
				enabled: this.isMarkerEnabled(m.name),
				guidance: m.getGuidance?.(this.lang()) ?? m.guidance,
			});
		}
		return out;
	}
}
