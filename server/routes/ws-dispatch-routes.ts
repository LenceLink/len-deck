/**
 * 会话级内联 WS 分发（`dispatchToSession` 里那段 `switch (msg.type)`）。
 *
 * 从 `server/index.ts` 纯结构抽离，行为零变化：分支顺序、错误捕获、refusal、
 * open_shared_conversation / restart_service / mark_session_read 与 unknown type 统计全部原样保留。
 */
import { resolve } from "node:path";
import { createLogger, withLogContext } from "../logger.js";
import type { ClientMessage, ServerMessage } from "../protocol.js";
import type { DispatchSession, EngineService } from "../engine-service.js";
import type { HostUpdatesService } from "../domains/host-capabilities.js";
import { handleSessionLifecycleMessage } from "../dispatch-domain-handlers.js";
import { probeAllEngines } from "../engine-probe.js";
import { recordUnknownWsType } from "../ws-unknown-types.js";
import type { SchedulerStore } from "../scheduler-tasks.js";
import type { UnifiedSessionIndex } from "../unified-sessions.js";

const dispatchLog = createLogger("ws-dispatch");
const wsLog = createLogger("ws");
const SLOW_DISPATCH_THRESHOLD_MS = 2_000;

export interface WsDispatchRoutesDeps {
	send: (msg: ServerMessage) => void;
	sendShared: (msg: ServerMessage) => void;
	isClosed: () => boolean;
	/** 顶层入口引擎服务（共享会话 / 过户 / 跨页作答等都在它身上）。 */
	service: () => EngineService;
	scheduler: () => SchedulerStore;
	unifiedSessionIndex: () => UnifiedSessionIndex;
	/** 是否由 pi-web-ui 服务（supervisor）拉起：否则 restart_service 直接拒绝。 */
	supervisor: () => boolean;
	scheduleQuit: () => boolean;
	/** 宿主共享更新检查服务（DF-A1）。 */
	hostUpdates?: HostUpdatesService;
}

export interface WsDispatchRoutesContext {
	msg: ClientMessage;
	cs: DispatchSession;
	clientId: string;
}

/** 执行内联 switch 分发；异常分支与抽离前完全一致（console.error + error notice）。 */
export function dispatchInlineMessage(ctx: WsDispatchRoutesContext, deps: WsDispatchRoutesDeps): void {
	const { msg, cs, clientId } = ctx;
	const activeConvId = cs.activeConversationId?.();
	withLogContext(
		{
			clientId,
			...(activeConvId ? { convId: activeConvId } : {}),
		},
		() => {
			const t0 = performance.now();
			try {
				dispatchInlineMessageInner(ctx, deps);
			} finally {
				const durMs = Math.round(performance.now() - t0);
				if (durMs > SLOW_DISPATCH_THRESHOLD_MS) {
					dispatchLog.warn("ws_dispatch_slow", {
						clientId,
						msgType: msg.type,
						convId: activeConvId,
						durMs,
						thresholdMs: SLOW_DISPATCH_THRESHOLD_MS,
					});
				}
			}
		},
	);
}

function dispatchInlineMessageInner(ctx: WsDispatchRoutesContext, deps: WsDispatchRoutesDeps): void {
	const { msg, cs, clientId } = ctx;
	const service = deps.service();
	const scheduler = deps.scheduler();
	const unifiedSessionIndex = deps.unifiedSessionIndex();
	const send = deps.send;
	switch (msg.type) {
		case "prompt": {
			if (
				msg.targetConversationId !== undefined &&
				(typeof msg.targetConversationId !== "string" ||
					!msg.targetConversationId ||
					cs.activeConversationId?.() !== msg.targetConversationId)
			) {
				send({
					type: "notice",
					level: "warning",
					text: "发送已取消：目标对话已改变，请重新发送。",
					textEn: "Prompt canceled: the target conversation changed. Please send again.",
				});
				break;
			}
			const hasAttach = Boolean(msg.attachments && msg.attachments.length > 0);
			if (!msg.text?.trim() && !hasAttach) {
				send({
					type: "notice",
					level: "warning",
					text: "发送已忽略：提示词为空且未附带文件或上下文引用。",
					textEn: "Prompt ignored: text is empty and no attachments were provided.",
				});
				break;
			}
			const clientTurnId =
				typeof msg.clientTurnId === "string" && msg.clientTurnId.length > 0 && msg.clientTurnId.length <= 128
					? msg.clientTurnId
					: undefined;
			void cs.prompt(msg.text, msg.attachments, msg.queue, clientTurnId).catch((err: unknown) => {
				// `prompt()` 的前置门禁是直接抛的：不接住就只剩一条 Unhandled Rejection，
				// 用户那边看起来就是「点了发送什么都没发生」。
				dispatchLog.warn("ws_prompt_failed", {
					clientId,
					convId: cs.activeConversationId?.() ?? undefined,
					clientTurnId: clientTurnId ?? null,
					error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
				});
				if (clientTurnId) {
					send({
						type: "prompt_rejected",
						conversationId: cs.activeConversationId?.() ?? "",
						clientTurnId,
						text: (msg.text ?? "").trim(),
					});
				}
				send({
					type: "notice",
					level: "error",
					text: `发送失败：${(err as Error)?.message ?? err}`,
					textEn: `Failed to send: ${(err as Error)?.message ?? err}`,
				});
			});
			break;
		}
		case "queue_remove":
			void Promise.resolve(cs.removeQueued(msg.kind, msg.text, msg.index, msg.id))
				.then((result) => {
					if (msg.reqId) {
						send({ type: "queue_remove_result", reqId: msg.reqId, ok: result !== false, kind: msg.kind });
					}
				})
				.catch(() => {
					if (msg.reqId) {
						send({ type: "queue_remove_result", reqId: msg.reqId, ok: false, kind: msg.kind });
					}
				});
			break;
		case "queue_send_now":
			void cs.sendQueuedNow?.(msg.kind, msg.text, msg.index, msg.id);
			break;
		case "draft_update":
			cs.saveDraft?.(msg.sessionId, msg.text, msg.ts);
			break;
		case "abort":
			void cs.abort();
			break;
		case "abort_bash":
			void cs.abortBash(msg.conversationId);
			break;
		case "retry_last":
			void cs.retryLast();
			break;
		case "get_state":
			cs.flushSnapshot(true);
			break;
		case "get_commands":
			void cs.pushSlashCommands();
			break;
		case "get_tool_info":
			if (typeof cs.getToolInfo === "function") {
				void cs.getToolInfo(msg.name);
			} else {
				send({ type: "tool_info", name: msg.name, found: false, unsupported: true });
			}
			break;
		case "get_tool_prompt":
			if (typeof cs.getToolPrompt === "function") {
				void cs.getToolPrompt(msg.name);
			} else {
				send({ type: "tool_prompt", name: msg.name, found: false, unsupported: true });
			}
			break;
		case "open_shared_conversation": {
			// 薄兼容入口：旧版移动端/插件仍会发 open_shared_conversation，统一转调 attach_conversation（不再维护独立双轨逻辑）
			const convId = String(msg.id ?? "").trim();
			if (!convId) {
				send({
					type: "notice",
					level: "error",
					text: "共享对话不可用",
					textEn: "Shared conversation is unavailable.",
				});
				return;
			}
			const owner = String(msg.owner ?? "").trim();
			if (service.attachConversation) {
				const target = {
					conversationId: convId,
					...(owner ? { owner } : {}),
					mode: msg.readOnly === true ? ("ro" as const) : ("rw" as const),
					viewSeq: msg.viewSeq,
				};
				void Promise.resolve(service.attachConversation(clientId, target, deps.sendShared)).catch((err: unknown) => {
					if (deps.isClosed()) return;
					const message = err instanceof Error ? err.message : String(err);
					dispatchLog.warn("ws_attach_conversation_failed", {
						clientId,
						conversationId: convId,
						error: message.slice(0, 500),
					});
					send({
						type: "notice",
						level: "error",
						text: `附着会话失败：${message}`,
						textEn: `Failed to attach conversation: ${message}`,
					});
				});
				return;
			}
			if (
				!service.openSharedConversation?.(clientId, owner, convId, deps.sendShared, { readOnly: msg.readOnly === true })
			) {
				send({
					type: "notice",
					level: "error",
					text: "共享对话不可用",
					textEn: "Shared conversation is unavailable.",
				});
			}
			return;
		}
		case "attach_conversation": {
			// 全局会话模型统一附着入口：按 conversationId / sessionFile / sessionId 定位活跃 Room 或降级打开历史
			const target = {
				conversationId: msg.conversationId,
				sessionFile: msg.sessionFile,
				sessionId: msg.sessionId,
				mode: msg.mode,
				viewSeq: msg.viewSeq,
			};
			if (!service.attachConversation) {
				// 未改造引擎兑底：带 sessionFile/sessionId 时退化为普通 switch_session
				if (msg.sessionFile || msg.sessionId) {
					handleSessionLifecycleMessage(
						{ type: "switch_session", path: msg.sessionFile ?? "", sessionId: msg.sessionId },
						cs,
						send,
						service,
						clientId,
						deps.sendShared,
					);
					return;
				}
				send({
					type: "notice",
					level: "error",
					text: "当前引擎不支持附着会话",
					textEn: "The current engine does not support attaching conversations.",
				});
				return;
			}
			void Promise.resolve(service.attachConversation(clientId, target, deps.sendShared)).catch((err: unknown) => {
				if (deps.isClosed()) return;
				const message = err instanceof Error ? err.message : String(err);
				dispatchLog.warn("ws_attach_conversation_failed", {
					clientId,
					conversationId: msg.conversationId,
					sessionFile: msg.sessionFile,
					sessionId: msg.sessionId,
					error: message.slice(0, 500),
				});
				send({
					type: "notice",
					level: "error",
					text: `附着会话失败：${message}`,
					textEn: `Failed to attach conversation: ${message}`,
				});
			});
			return;
		}
		case "set_room_mode": {
			const ok = service.setRoomMode?.(clientId, msg.roomId, msg.mode) === true;
			if (!ok) {
				wsLog.warn("room_mode_switch_failed", { clientId, roomId: msg.roomId, mode: msg.mode });
				send({
					type: "notice",
					level: "warning",
					text: "无法切换会话读写模式",
					textEn: "Unable to switch the conversation access mode.",
				});
			}
			return;
		}
		case "open_scheduled_conversation": {
			// 定时任务的对话就是一条普通对话：直接打开（走 switch_session，不再另做
			// 「另一处 / 只读共享」）。打开前服务端会让后台持有方放手，避免两个 writer；
			// 正在跑那一轮则拒绝，等它结束再开。
			const taskId = String(msg.taskId ?? "").trim();
			const owner = `scheduler:${taskId.replace(/[^A-Za-z0-9_-]/g, "") || "task"}`;
			const task = taskId ? scheduler.list().find((t) => t.id === taskId) : undefined;
			const recorded = new Set<string>();
			if (task) {
				for (const h of [task.lastRun, ...task.history]) {
					if (h?.sessionFile) recorded.add(resolve(h.sessionFile));
				}
				if (task.sessionFile) recorded.add(resolve(task.sessionFile));
			}
			// sessionFile 只认该任务运行记录里真的记过的那个（不让这条消息变成任意会话打开器）；
			// 老记录没有 sessionFile 时，才拿活会话反查文件。
			let sessionFile = String(msg.sessionFile ?? "").trim();
			if (sessionFile && !recorded.has(resolve(sessionFile))) sessionFile = "";
			if (!sessionFile) {
				const convId = String(msg.conversationId ?? "").trim();
				const live = convId ? service.scheduledConversationFile?.(owner, convId) : undefined;
				if (live && recorded.has(resolve(live))) sessionFile = live;
			}
			if (sessionFile) {
				handleSessionLifecycleMessage(
					{ type: "switch_session", path: sessionFile },
					cs,
					send,
					service,
					clientId,
					deps.sendShared,
				);
				return;
			}
			send({
				type: "notice",
				level: "warning",
				text: "这次运行还没有可打开的对话（既没有存活会话，也没记录会话文件）",
				textEn: "This run has no conversation to open: the live session is gone and no session file was recorded.",
			});
			return;
		}
		case "take_over_conversation":
			if (typeof service.takeOverConversation === "function") {
				void service.takeOverConversation(clientId, msg.owner, msg.id);
			} else {
				send({
					type: "notice",
					level: "error",
					text: "当前引擎不支持过户（take over），请用 pi 引擎",
					textEn: "Takeover is not supported by the current engine; use the pi engine.",
				});
			}
			break;
		case "navigate_question":
			if (typeof service.navigateQuestion === "function") void service.navigateQuestion(clientId, msg.id);
			break;
		case "peek_elsewhere_question":
			if (typeof service.peekElsewhereQuestion === "function") {
				void service.peekElsewhereQuestion(clientId, msg.owner, msg.id);
			} else {
				send({
					type: "notice",
					level: "error",
					text: "当前引擎不支持跨页作答，请用 pi 引擎",
					textEn: "Cross-page answering is not supported by the current engine; use the pi engine.",
				});
			}
			break;
		case "set_locale":
			void service.setLocale(clientId, msg.locale);
			break;
		case "check_update":
			void cs.checkUpdate();
			break;
		case "check_updates_all":
			if (deps.hostUpdates) {
				void deps.hostUpdates.checkUpdatesAll({
					cwd: cs.cwd,
					getLang: () => cs.getLang(),
					send: (m) => {
						if (!deps.isClosed()) send(m);
					},
					force: msg.force === true,
				});
			}
			void probeAllEngines(true).then((engines) => {
				if (!deps.isClosed()) send({ type: "engines_status", engines });
			});
			break;
		case "check_plugin_updates":
			if (deps.hostUpdates) {
				void deps.hostUpdates.checkPluginUpdates({
					getLang: () => cs.getLang(),
					send: (m) => {
						if (!deps.isClosed()) send(m);
					},
					manual: true,
				});
			}
			break;
		case "restart_service": {
			if (!deps.supervisor()) {
				send({
					type: "notice",
					level: "error",
					text: "当前实例不是由 pi-web-ui 服务启动的（前台运行），无法自动重启；请在终端里重启，或先用 pi-web-ui server install 安装服务。",
					textEn:
						"This instance runs in the foreground, not as a pi-web-ui service — nothing would bring it back. Restart it in its terminal, or install the service with `pi-web-ui server install`.",
				});
				break;
			}
			send({
				type: "notice",
				level: "info",
				text: "正在重启服务…页面会在服务恢复后自动重连，进行中的对话会自动恢复并继续。",
				textEn:
					"Restarting the service… this page reconnects once it is back; running conversations resume automatically.",
			});
			try {
				service.recordInterruptedRuns();
			} catch {}
			setTimeout(() => void deps.scheduleQuit(), 400);
			break;
		}
		case "mark_session_read":
			unifiedSessionIndex.markUnreadKeys(msg.keys, false);
			break;
		default: {
			const raw = (msg as unknown as { type?: unknown }).type;
			const name = typeof raw === "string" ? raw : String(raw);
			const r = recordUnknownWsType(name);
			if (r.warn) wsLog.warn("unknown_message_type", { name, count: r.count });
			break;
		}
	}
}
