/**
 * 多引擎服务门面（从 `server/index.ts` 抽离）：
 * 把面向调用方的 `EngineService` 契约按客户端引擎路由到对应引擎实例。
 * 契约只从 `server/engine-service.ts` 取，运行时由入口注入的 `EngineRuntime` 提供。
 */
import { AgentService } from "./agent-service-daemon.js";
import type { EngineService } from "./engine-service.js";
import type { EngineRuntime } from "./engine-runtime.js";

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
			// 阶段 1：pi 引擎是全局 Room 的主实现；先试当前引擎，再试 pi，再遍历其余已激活引擎
			const primary = ensureEngine(resolveClientEngine(viewerId));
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
			const eng = runtime.getClientEngine(viewerId);
			const primary = eng ? ensureEngine(eng) : runtime.getPiServiceInstance();
			if (primary?.recordViewSeq) {
				primary.recordViewSeq(viewerId, viewSeq);
				return;
			}
			for (const s of activeEngines()) {
				if (s.recordViewSeq) {
					s.recordViewSeq(viewerId, viewSeq);
					return;
				}
			}
		},
		decorateRoomFrame(viewerId, msg) {
			const eng = runtime.getClientEngine(viewerId);
			if (eng) {
				const decorated = ensureEngine(eng).decorateRoomFrame?.(viewerId, msg);
				if (decorated) return decorated;
			}
			const pi = runtime.getPiServiceInstance();
			return pi?.decorateRoomFrame?.(viewerId, msg) ?? msg;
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
			const engine = ensureEngine(resolveClientEngine(clientId));
			if (engine instanceof AgentService) return engine.dismissConversation(clientId, msg);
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
