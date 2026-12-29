/**
 * 多引擎服务门面（从 `server/index.ts` 抽离）：
 * 把面向调用方的 `EngineService` 契约按客户端引擎路由到对应引擎实例。
 * 契约只从 `server/engine-service.ts` 取，运行时由入口注入的 `EngineRuntime` 提供。
 */
import type { AgentService } from "./agent-service-daemon.js";
import type { EngineService } from "./engine-service.js";
import type { EngineRuntime } from "./engine-runtime.js";
import type { ServerMessage } from "./protocol.js";

export function createEngineFacade(runtime: EngineRuntime): EngineService {
	const { ensureEngine, resolveClientEngine, activeEngines, getEffectiveDefaultEngine } = runtime;
	const service: EngineService = {
		attach(clientId, send, sendShared) {
			return ensureEngine(resolveClientEngine(clientId)).attach(clientId, send, sendShared);
		},
		detach(clientId, send) {
			const eng = runtime.getClientEngine(clientId);
			if (eng) {
				ensureEngine(eng).detach(clientId, send);
			} else {
				for (const s of activeEngines()) s.detach(clientId, send);
			}
		},
		get(clientId) {
			if (!clientId) return undefined;
			const eng = runtime.getClientEngine(clientId);
			if (eng) return ensureEngine(eng).get(clientId);
			for (const s of activeEngines()) {
				const cs = s.get(clientId);
				if (cs) return cs;
			}
			return undefined;
		},
		async disposeAll() {
			await Promise.all(activeEngines().map((s) => s.disposeAll()));
		},
		recordInterruptedRuns() {
			for (const s of activeEngines()) s.recordInterruptedRuns();
		},
		noteSocketOpen() {
			runtime.noteSocketOpen();
		},
		noteSocketClose() {
			runtime.noteSocketClose();
		},
		isQuiesced() {
			return runtime.isQuiesced();
		},
		quiesce() {
			runtime.quiesce();
		},
		unquiesce() {
			runtime.unquiesce();
		},
		quiesceInfo() {
			for (const s of activeEngines()) {
				const info = s.quiesceInfo();
				if (info.quiesced) return info;
			}
			return { quiesced: false };
		},
		serviceStatus() {
			const primary = ensureEngine(getEffectiveDefaultEngine());
			const base = primary.serviceStatus();
			let active = 0;
			let pending = 0;
			for (const s of activeEngines()) {
				active += s.activeConversations();
				pending += s.pendingMessages();
			}
			return {
				...base,
				activeConversations: active,
				pendingMessages: pending,
			};
		},
		activeConversations() {
			let n = 0;
			for (const s of activeEngines()) n += s.activeConversations();
			return n;
		},
		pendingMessages() {
			let n = 0;
			for (const s of activeEngines()) n += s.pendingMessages();
			return n;
		},
		applyPluginAgentTools() {
			for (const s of activeEngines()) s.applyPluginAgentTools();
		},
		applyPluginCommandCatalog() {
			for (const s of activeEngines()) s.applyPluginCommandCatalog();
		},
		applyPluginMarkers() {
			for (const s of activeEngines()) s.applyPluginMarkers?.();
		},
		refreshBackgroundServers() {
			for (const s of activeEngines()) s.refreshBackgroundServers();
		},
		setLocale(clientId, locale) {
			return ensureEngine(resolveClientEngine(clientId)).setLocale(clientId, locale);
		},
		openSharedConversation(viewerId, ownerId, convId, send, options) {
			// 跨引擎实时旁观：先试当前客户端引擎，再遍历其他已激活引擎（如 agy-quick 下旁观 pi 的委派会话）
			const primary = ensureEngine(resolveClientEngine(viewerId));
			if (primary.openSharedConversation?.(viewerId, ownerId, convId, send, options)) return true;
			for (const s of activeEngines()) {
				if (s === primary) continue;
				if (s.openSharedConversation?.(viewerId, ownerId, convId, send, options)) return true;
			}
			return false;
		},
		tryAttachStreamingSession(viewerId, sessionFile, send, sessionId) {
			// 跨端流式观战：先查当前客户端引擎，再查其余已激活引擎
			const primary = ensureEngine(resolveClientEngine(viewerId));
			if (primary.tryAttachStreamingSession?.(viewerId, sessionFile, send, sessionId)) return true;
			for (const s of activeEngines()) {
				if (s === primary) continue;
				if (s.tryAttachStreamingSession?.(viewerId, sessionFile, send, sessionId)) return true;
			}
			return false;
		},
		closeSharedConversation(viewerId) {
			for (const s of activeEngines()) {
				s.closeSharedConversation?.(viewerId);
			}
		},
		scheduledConversationFile(ownerId, convId) {
			// 定时任务持有方固定在 pi 引擎（无头执行只有 pi 支持）。
			return (
				ensureEngine("pi") as unknown as { scheduledConversationFile?: (o: string, c: string) => string | undefined }
			).scheduledConversationFile?.(ownerId, convId);
		},
		sharedConversationTarget(viewerId) {
			const primary = ensureEngine(resolveClientEngine(viewerId));
			const hit = primary.sharedConversationTarget?.(viewerId);
			if (hit) return hit;
			for (const s of activeEngines()) {
				if (s === primary) continue;
				const target = s.sharedConversationTarget?.(viewerId);
				if (target) return target;
			}
			return undefined;
		},
		dispatchSharedConversationMessage(viewerId, msg) {
			const primary = ensureEngine(resolveClientEngine(viewerId));
			if (primary.dispatchSharedConversationMessage?.(viewerId, msg)) return true;
			for (const s of activeEngines()) {
				if (s === primary) continue;
				if (s.dispatchSharedConversationMessage?.(viewerId, msg)) return true;
			}
			return false;
		},
		attachConversation(viewerId, target, send) {
			// 全局会话模型：先试当前引擎；未命中时探测其余已实例化引擎的活跃 Room，不硬编码只走 pi
			const primary = ensureEngine(resolveClientEngine(viewerId));
			const probeTarget = {
				conversationId: target.conversationId,
				sessionFile: target.sessionFile,
				sessionId: target.sessionId,
			};
			const matches = (svc: EngineService): boolean => {
				if (typeof svc.hasRoom !== "function") return true;
				try {
					return svc.hasRoom(probeTarget);
				} catch {
					return false;
				}
			};
			if (primary.attachConversation && matches(primary)) return primary.attachConversation(viewerId, target, send);
			const tried = new Set<EngineService>([primary]);
			const candidates: EngineService[] = [];
			for (const s of activeEngines()) {
				if (tried.has(s)) continue;
				tried.add(s);
				candidates.push(s);
			}
			for (const s of candidates) {
				if (!s.attachConversation) continue;
				if (matches(s)) return s.attachConversation(viewerId, target, send);
			}
			// 无引擎命中活跃 Room：交给当前引擎处理历史会话降级，再试 pi 与其余引擎
			if (primary.attachConversation) return primary.attachConversation(viewerId, target, send);
			const pi = ensureEngine("pi");
			if (pi !== primary && pi.attachConversation) return pi.attachConversation(viewerId, target, send);
			for (const s of activeEngines()) {
				if (s === primary || s === pi) continue;
				if (s.attachConversation) return s.attachConversation(viewerId, target, send);
			}
			send({
				type: "notice",
				level: "error",
				text: "当前引擎不支持附着会话",
				textEn: "The current engine does not support attaching conversations.",
			});
			return false;
		},
		setRoomMode(viewerId, roomId, mode) {
			const primary = ensureEngine(resolveClientEngine(viewerId));
			if (primary.setRoomMode?.(viewerId, roomId, mode)) return true;
			for (const s of activeEngines()) {
				if (s === primary) continue;
				if (s.setRoomMode?.(viewerId, roomId, mode)) return true;
			}
			return false;
		},
		recordViewSeq(viewerId, viewSeq) {
			// 记录到全部已实例化引擎：viewSeq 是客户端全局视图序号，跨引擎切换后各引擎都应携带最新序号
			const recorded = new Set<EngineService>();
			const eng = runtime.getClientEngine(viewerId);
			const primary = eng ? ensureEngine(eng) : runtime.getPiServiceInstance();
			if (primary?.recordViewSeq) {
				primary.recordViewSeq(viewerId, viewSeq);
				recorded.add(primary);
			}
			for (const s of activeEngines()) {
				if (recorded.has(s)) continue;
				if (s.recordViewSeq) s.recordViewSeq(viewerId, viewSeq);
			}
		},
		decorateRoomFrame(viewerId, msg) {
			// 逐个尝试可能相关的引擎，直到某引擎为当前快照注入 Room 元数据（origin/readOnly/subscriberCount）
			const hasRoomMeta = (m: ServerMessage): boolean => {
				if (m.type !== "snapshot" && m.type !== "snapshot_delta") return false;
				const state = (m as { state?: Record<string, unknown> }).state;
				return Boolean(
					state && (state.origin !== undefined || state.subscriberCount !== undefined || state.readOnly !== undefined),
				);
			};
			const tried = new Set<EngineService>();
			let current = msg;
			const tryEngine = (svc: EngineService | null | undefined): boolean => {
				if (!svc || tried.has(svc)) return false;
				tried.add(svc);
				const decorated = svc.decorateRoomFrame?.(viewerId, current);
				if (!decorated) return false;
				current = decorated;
				return hasRoomMeta(current);
			};
			const eng = runtime.getClientEngine(viewerId);
			if (eng && tryEngine(ensureEngine(eng))) return current;
			if (tryEngine(runtime.getPiServiceInstance())) return current;
			for (const s of activeEngines()) {
				if (tryEngine(s)) return current;
			}
			return current;
		},
		resolveSharedQuestion(viewerId, id, answers, cancelled, cancelReason) {
			const primary = ensureEngine(resolveClientEngine(viewerId));
			if (primary.resolveSharedQuestion?.(viewerId, id, answers, cancelled, cancelReason)) return true;
			for (const s of activeEngines()) {
				if (s === primary) continue;
				if (s.resolveSharedQuestion?.(viewerId, id, answers, cancelled, cancelReason)) return true;
			}
			return false;
		},
		resolveGlobalQuestion(id, answers, cancelled, cancelReason) {
			for (const s of activeEngines()) {
				if (s.resolveGlobalQuestion?.(id, answers, cancelled, cancelReason)) return true;
			}
			return false;
		},
		resolveSharedToolApproval(viewerId, ...args) {
			const primary = ensureEngine(resolveClientEngine(viewerId));
			if (primary.resolveSharedToolApproval?.(viewerId, ...args)) return true;
			for (const s of activeEngines()) {
				if (s === primary) continue;
				if (s.resolveSharedToolApproval?.(viewerId, ...args)) return true;
			}
			return false;
		},
		takeOverConversation(targetId, ownerId, convId) {
			const targetSvc = ensureEngine(resolveClientEngine(targetId));
			if (typeof targetSvc.takeOverConversation === "function") {
				return targetSvc.takeOverConversation(targetId, ownerId, convId);
			}
			return Promise.resolve();
		},
		/**
		 * 关闭对话：pi 引擎走 daemon 的跨客户端路由（左栏 elsewhere / 离线残骸行都能删）。
		 * 其他引擎的 `dismissConversation` 是本端语义（id, withFinished, force），不能当 daemon 路由用，
		 * 直接退回请求方自己的会话。
		 */
		async dismissConversation(clientId, msg) {
			const engineId = resolveClientEngine(clientId);
			const engine = ensureEngine(engineId);
			// 仅 pi 引擎实现了跨客户端 daemon 路由签名的 `dismissConversation(clientId, msg)`；
			// dsh 等引擎的同名方法签名是会话级本端语义 `(id, withFinishedSubagents, force)`，不得误走此分支。
			if (engineId === "pi" && typeof engine.dismissConversation === "function") {
				return engine.dismissConversation(clientId, msg);
			}
			const cs = engine.get(clientId);
			if (!cs?.dismissConversation) return false;
			await cs.dismissConversation(msg.id, msg.withFinishedSubagents, msg.force);
			return true;
		},
		peekElsewhereQuestion(targetId, ownerId, convId) {
			const targetSvc = ensureEngine(resolveClientEngine(targetId));
			if (typeof targetSvc.peekElsewhereQuestion === "function") {
				return targetSvc.peekElsewhereQuestion(targetId, ownerId, convId);
			}
			return Promise.resolve();
		},
		navigateQuestion(targetId, id) {
			const targetSvc = ensureEngine(resolveClientEngine(targetId));
			return targetSvc.navigateQuestion?.(targetId, id) ?? Promise.resolve();
		},
		answerElsewhereQuestion(targetId, ownerId, id, answers, cancelled, cancelReason) {
			const targetSvc = ensureEngine(resolveClientEngine(targetId));
			if (typeof targetSvc.answerElsewhereQuestion === "function") {
				return targetSvc.answerElsewhereQuestion(targetId, ownerId, id, answers, cancelled, cancelReason);
			}
			return Promise.resolve();
		},
		readConversationForPlugins(options) {
			if (options?.clientId) {
				const eng = resolveClientEngine(options.clientId);
				return ensureEngine(eng).readConversationForPlugins?.(options) ?? null;
			}
			return runtime.getPiServiceInstance()?.readConversationForPlugins?.(options) ?? null;
		},
		chatFromPlugin(pluginId, req) {
			const piSvc = ensureEngine("pi") as AgentService;
			return piSvc.chatFromPlugin(pluginId, req);
		},
	};
	return service;
}
