/**
 * Pi 引擎 Layer 3（subagent 域）：子代理派发/生命周期/通信协作者的 deps 组装工厂。
 *
 * 收口原先 `server/agent-service.ts` 中的 `buildPiSubagent*Deps` 胶水，
 * 统一走 `PiSessionCore` + `extendPiSessionCore` 与宿主实例 WeakMap 惰性缓存。
 */
import type { CommunicationHost } from "../conversation-communication.js";
import { extendPiSessionCore, type PiSessionCore } from "./pi-session-core.js";
import type { PiSubagentCommDeps, PiSubagentCommOwnerLike } from "./pi-subagent-comm.js";
import { runPiBuildCommunicationHost } from "./pi-subagent-comm.js";
import type { PiSubagentLifecycleDeps, PiSubagentLifecycleOwnerLike } from "./pi-subagent-lifecycle.js";
import type { PiSubagentHolderLike, PiSubagentSpawnDeps } from "./pi-subagent-spawn.js";

/** 宿主视图：由 ClientSession 传入，跨层结构访问（禁止反向导入 ClientSession 类型） */
type HostLike = any;

/** 把宿主会话包装为子代理派发所需的持有者视图（兼容未继承原型方法的测试假体）。 */
function holderOf(session: HostLike): PiSubagentHolderLike {
	return {
		get convs() {
			return session.convs;
		},
		get activeId() {
			return session.activeId;
		},
		set activeId(v: string) {
			session.activeId = v;
		},
		nextConversationId: () => session.nextConversationId(),
		onEvent: (conv, event) => session.onEvent(conv, event),
		applySessionOverrides: (conv) => session.applySessionOverrides(conv),
		assertSubagentWorktreeAdmission: (target) => session.assertSubagentWorktreeAdmission(target),
		emit: (msg) => session.emit(msg),
		scheduleSubagentCompletionNotice: (conv) => session.scheduleSubagentCompletionNotice(conv),
		emitConversations: () => session.emitConversations(),
		pushProjects: () => session.pushProjects(),
		removeConversation: (id, ...rest) => session.removeConversation(id, ...rest),
		subagentTaskPending: (conv) => session.subagentTaskPending(conv),
	};
}

/** 构造子代理生命周期协作者所需的宿主视图。 */
function lifecycleOwnerOf(session: HostLike): PiSubagentLifecycleOwnerLike {
	return {
		convs: session.convs,
		get spawningSubagents() {
			return session.spawningSubagents;
		},
		pendingQuestions: session.pendingQuestions,
		getLang: () => session.getLang?.() ?? "zh",
		getSubagentAutoWakeMaxTurns: () => session.settingsSvc?.current?.subagentAutoWakeMaxTurns,
		settlePendingsForConv: (convId) => session.settlePendingsForConv(convId),
		interruptRun: (conv, reason) => session.interruptRun(conv, reason),
		scheduleSubagentCompletionNotice: (conv) => session.scheduleSubagentCompletionNotice(conv),
		emitConversations: () => session.emitConversations(),
		emit: (msg) => session.emit(msg),
		finalizeSubagentWorktree: (conv) => session.finalizeSubagentWorktree(conv),
		conversationStreaming: (conv) => session.conversationStreaming(conv),
		communicationPending: (conv) => session.communicationPending?.(conv) ?? false,
		parkSubagentNotice: (parent, children) => session.parkSubagentNotice(parent, children),
		resolveExecutionConv: (id) => session.resolveExecution?.(id)?.conv,
	};
}

/** 构造子代理通信协作者所需的宿主视图。 */
function commOwnerOf(session: HostLike): PiSubagentCommOwnerLike {
	return {
		convs: session.convs,
		pendingQuestions: session.pendingQuestions,
		get disposed() {
			return session.disposed;
		},
		get botExecution() {
			return session.botExecution;
		},
		sandboxes: session.sandboxes,
		getQuestionTimeoutSeconds: () => session.settingsSvc.current.questionTimeoutSeconds ?? 240,
		parentExecutionConv: (child) => session.parentExecution(child)?.conv,
		subagentOwnerOf: (convId) => commOwnerOf(session.subagentOwnerOf(convId)),
		subagentCurrentId: (convId) => session.subagentCurrentId(convId),
		registerQuestion: (q) => session.registerQuestion(q),
		questionsChanged: () => session.questionsChanged(),
		scheduleSubagentCompletionNotice: (conv) => session.scheduleSubagentCompletionNotice(conv),
		checkWakeCircuitBreaker: (conv, source) => session.checkSubagentWakeCircuitBreaker(conv, session, [source]),
		isWaitingOnUser: (convId) => session.isWaitingOnUser(convId),
		sendNotice: (msg) => session.sendNotice(msg),
		deliveryModeOf: (conv) => session.deliveryModeOf(conv),
		deliveryQueue: (conv) => session.deliveryQueue(conv),
		drainDeliveries: (conv) => session.drainDeliveries(conv),
		assertSubagentWorktreeAdmission: (conv) => session.assertSubagentWorktreeAdmission(conv),
		emitConversations: () => session.emitConversations(),
		askUser: (questions, sig, convId) => session.askUser(questions, sig, convId),
		communicate: (selfId, action, args, signal) => session.communicate(selfId, action, args, signal),
		resolveCommunicationTarget: (senderId, to) => session.resolveCommunicationTarget(senderId, to),
	};
}

function cachedDeps<T extends object>(cache: WeakMap<object, T>, host: object, build: () => T): T {
	const hit = cache.get(host);
	if (hit) return hit;
	const created = build();
	cache.set(host, created);
	return created;
}

const spawnCache = new WeakMap<object, PiSubagentSpawnDeps>();
export function createPiSubagentSpawnDeps(core: PiSessionCore, host: HostLike): PiSubagentSpawnDeps {
	return cachedDeps(spawnCache, host, () => {
		const specific: Partial<PiSubagentSpawnDeps> = {
			selfHolder: holderOf(host),
			sinksSize: () => host.sinks?.size ?? 0,
			getActiveSession: () => host.session,
			getSpawningSubagents: () => host.spawningSubagents,
			setSpawningSubagents: (n) => {
				host.spawningSubagents = n;
			},
			getSharedModel: (provider, id) => host.sharedModelRuntime?.getModel(provider, id),
			findConversationHolder: (s) => {
				const h = host.findConversationHome?.(s)?.session;
				return h ? holderOf(h) : undefined;
			},
			resolveExecutionHolder: (id) => {
				const f = host.resolveExecution(id);
				return f ? { session: holderOf(f.session), convId: f.convId } : undefined;
			},
			countOpenConversations: (cwd) => host.countOpenConversations(cwd),
			reserveConversationSlot: (cwd) => host.reserveConversationSlot(cwd),
			subagentRootId: (parentId) => host.subagentRootId(parentId),
			subagentAtDepthLimit: (parentId) => host.subagentAtDepthLimit(parentId),
			subagentSnapshotAnywhere: (convId) => host.subagentSnapshotAnywhere(convId),
			subagentCurrentId: (convId) => host.subagentCurrentId(convId),
			makeTerminalManager: (id, cwd) => host.makeTerminalManager(id, cwd),
			makeRuntimeFactory: (terminals, template, conversationId, noSpawnTools) =>
				host.makeRuntimeFactory(terminals, template, conversationId, undefined, undefined, noSpawnTools),
			makeConversation: (runtime, id, terminals) => host.makeConversation(runtime, id, terminals),
			makeExtensionErrorReporter: (prefix, conversationId) => host.makeExtensionErrorReporter(prefix, conversationId),
			restoreKeyForModel: (modelSpec, cwd) => host.restoreKeyForModel(modelSpec, cwd),
			applySessionModel: (session, model) => host.applySessionModel(session, model),
			recordSubagentRunStart: (conv, meta) => host.recordSubagentRunStart(conv, meta),
			syncSubagentLedger: (conv, patch) => host.syncSubagentLedger(conv, patch),
		};
		return extendPiSessionCore<PiSubagentSpawnDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}

const lifecycleCache = new WeakMap<object, PiSubagentLifecycleDeps>();
export function createPiSubagentLifecycleDeps(core: PiSessionCore, host: HostLike): PiSubagentLifecycleDeps {
	return cachedDeps(lifecycleCache, host, () => {
		const wrapOwner = (s: HostLike) => lifecycleOwnerOf(s);
		const specific: Partial<PiSubagentLifecycleDeps> = {
			allOwners: () => [...new Set([host, ...(host.allSubagentSessions?.() ?? [])])].map(wrapOwner),
			subagentOwnerOf: (convId) => wrapOwner(host.subagentOwnerOf ? host.subagentOwnerOf(convId) : host),
			subagentCurrentId: (convId) => host.subagentCurrentId?.(convId) ?? convId,
			resolveExecutionOwner: (id) => {
				const s = host.resolveExecution?.(id)?.session;
				return s ? wrapOwner(s) : undefined;
			},
			parentExecutionConv: (child) => host.parentExecution?.(child)?.conv,
			parentExecutionKey: (child) => (host.parentExecutionKey ? host.parentExecutionKey(child) : child.parentId),
			subagentTaskPending: (conv) => host.subagentTaskPending?.(conv) ?? false,
			syncSubagentLedger: (conv, patch) => host.syncSubagentLedger?.(conv, patch),
			deliveryModeOf: (conv) => host.deliveryModeOf(conv),
			deliveryQueue: (conv) => host.deliveryQueue(conv),
			drainDeliveries: (conv) => host.drainDeliveries(conv),
			submitText: (conv, text, mode) => host.submitText(conv, text, mode),
			parkSteer: (conv, message) => host.parkSteer(conv, message),
			flushSubagentNoticeTimer: (parentKey) => host.flushSubagentNoticeTimer(parentKey),
			refreshCompletionState: (parentId) => host.refreshCompletionState?.(parentId),
			subagentNoticeStillWanted: (child, generation) => host.subagentNoticeStillWanted(child, generation),
		};
		return extendPiSessionCore<PiSubagentLifecycleDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}

const commCache = new WeakMap<object, PiSubagentCommDeps>();
export function createPiSubagentCommDeps(core: PiSessionCore, host: HostLike): PiSubagentCommDeps {
	return cachedDeps(commCache, host, () => {
		const specific: Partial<PiSubagentCommDeps> = {
			allOwners: () => [...new Set([host, ...(host.allSubagentSessions?.() ?? [])])].map((s) => commOwnerOf(s)),
			subagentOwnerOf: (convId) => commOwnerOf(host.subagentOwnerOf(convId)),
			subagentCurrentId: (convId) => host.subagentCurrentId(convId),
			parentExecutionConv: (child) => host.parentExecution(child)?.conv,
			submitText: (conv, text, mode) => host.submitText(conv, text, mode),
			commitCommunication: (conv, envelope) => host.commitCommunication(conv, envelope),
		};
		return extendPiSessionCore<PiSubagentCommDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}

/** 构造对话间通信宿主实现（收口原 ClientSession.communicationHost） */
export function createPiCommunicationHost(core: PiSessionCore, host: HostLike): CommunicationHost {
	return runPiBuildCommunicationHost(createPiSubagentCommDeps(core, host));
}
