import { phoneHost } from "../phone-control";
import { confirmQuestionAnswer } from "../question-answer-relay";
import { resolveQueueRemoveAck } from "../queue-remove-ack";
import { receiveToolInfo } from "../tool-info-state";
import { receiveToolPrompt } from "../tool-prompt-state";
import { emitTuiOverlayRender, resetTuiOverlayRender } from "../tui-overlay-bridge";
import { updateHostTelemetry } from "../host-telemetry-store";
import { syncServerClock } from "../server-clock";
import type { ServerMessage } from "../types";
import type { WsMessageHandler } from "./ws-dispatch-types";

type MsgOf<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

export const interactionWsHandlers: Record<string, WsMessageHandler> = {
	tool_info: (raw) => {
		receiveToolInfo(raw as MsgOf<"tool_info">);
	},

	tool_prompt: (raw) => {
		receiveToolPrompt(raw as MsgOf<"tool_prompt">);
	},

	heartbeat: (raw) => {
		const msg = raw as MsgOf<"heartbeat">;
		syncServerClock(msg.serverNow, msg.latencyMs);
		if (msg.hostMetrics || typeof msg.latencyMs === "number") {
			// 心跳高频写入模块级外部存储，不再 dispatch 进顶层 reducer 触发整树重渲染
			updateHostTelemetry({
				hostMetrics: msg.hostMetrics,
				latencyMs: typeof msg.latencyMs === "number" ? msg.latencyMs : undefined,
			});
		}
	},

	queue_remove_result: (raw, ctx) => {
		const msg = raw as MsgOf<"queue_remove_result">;
		resolveQueueRemoveAck(msg.reqId, msg.ok);
		if (!msg.ok) {
			ctx.dispatch({ type: "optimistic_queue_remove_rejected", kind: msg.kind });
		}
	},

	widgets: (raw, ctx) => {
		ctx.dispatch({ type: "widgets", widgets: (raw as MsgOf<"widgets">).widgets });
	},

	statuses: (raw, ctx) => {
		ctx.dispatch({ type: "statuses", statuses: (raw as MsgOf<"statuses">).statuses });
	},

	dialog: (raw, ctx) => {
		const msg = raw as MsgOf<"dialog">;
		ctx.dispatch({
			type: "dialog",
			dialog: {
				id: msg.id,
				kind: msg.kind,
				title: msg.title,
				args: msg.args,
				code: msg.code,
			},
		});
	},

	dialog_closed: (_raw, ctx) => {
		ctx.dispatch({ type: "dialog", dialog: null });
	},

	tui_overlay_open: (raw, ctx) => {
		const msg = raw as MsgOf<"tui_overlay_open">;
		resetTuiOverlayRender(msg.id);
		ctx.dispatch({
			type: "tui_overlay",
			overlay: {
				id: msg.id,
				title: msg.title,
				cols: msg.cols,
				rows: msg.rows,
				initialAnsi: msg.initialAnsi,
			},
		});
	},

	tui_overlay_render: (raw) => {
		const msg = raw as MsgOf<"tui_overlay_render">;
		emitTuiOverlayRender(msg.id, msg.ansi);
	},

	tui_overlay_close: (_raw, ctx) => {
		resetTuiOverlayRender();
		ctx.dispatch({ type: "tui_overlay", overlay: null });
	},

	global_interactions: (raw, ctx) => {
		ctx.dispatch(raw as MsgOf<"global_interactions">);
	},

	question_pending: (raw, ctx) => {
		const msg = raw as MsgOf<"question_pending">;
		if (msg.global) {
			ctx.dispatch({ type: "global_question", id: msg.id, owner: msg.owner, question: msg });
			return;
		}
		ctx.questionSourceRef.current = "live";
		ctx.dispatch({
			type: "question",
			question: {
				id: msg.id,
				...(msg.deadline !== undefined ? { deadline: msg.deadline } : {}),
				questions: msg.questions,
				...(msg.conversationId !== undefined ? { conversationId: msg.conversationId } : {}),
				...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
			},
		});
	},

	tool_approval_pending: (raw, ctx) => {
		const msg = raw as MsgOf<"tool_approval_pending">;
		if (msg.global) {
			ctx.dispatch({ type: "global_approval", id: msg.id, owner: msg.owner, approval: msg });
			return;
		}
		ctx.dispatch({
			type: "tool_approval",
			approval: {
				id: msg.id,
				toolCallId: msg.toolCallId,
				toolName: msg.toolName,
				params: msg.params,
				reason: msg.reason,
				reasonEn: msg.reasonEn,
				...(msg.category ? { category: msg.category } : {}),
				...(msg.hits ? { hits: msg.hits } : {}),
				...(msg.parentTool ? { parentTool: msg.parentTool } : {}),
				...(msg.conversationId !== undefined ? { conversationId: msg.conversationId } : {}),
				...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
				...(msg.scopeless ? { scopeless: true } : {}),
				...(msg.disableEdit ? { disableEdit: true } : {}),
			},
		});
	},

	tool_approval_resolved: (raw, ctx) => {
		const msg = raw as MsgOf<"tool_approval_resolved">;
		if (msg.global) {
			ctx.dispatch({ type: "global_approval", id: msg.id, owner: msg.owner });
			return;
		}
		ctx.dispatch({ type: "tool_approval", approval: null, resolvedId: msg.id });
	},

	question_retracted: (raw, ctx) => {
		const msg = raw as MsgOf<"question_retracted">;
		confirmQuestionAnswer(msg.id, msg.owner);
		ctx.dispatch({ type: "question_queue_answered", id: msg.id, owner: msg.owner });
		if (msg.global) {
			ctx.dispatch({ type: "global_question", id: msg.id, owner: msg.owner });
			return;
		}
		if (ctx.chatApi.current.chat.remoteQuestion?.id === msg.id) {
			ctx.dispatch({ type: "remote_question", question: null });
		}
		const cur = ctx.chatApi.current.chat.question;
		if (cur && cur.id === msg.id) {
			ctx.answeredQuestionsRef.current.add(msg.id);
			if (ctx.answeredQuestionsRef.current.size > 64) {
				const oldest = ctx.answeredQuestionsRef.current.values().next().value;
				if (oldest !== undefined) ctx.answeredQuestionsRef.current.delete(oldest);
			}
			ctx.questionSourceRef.current = "live";
			ctx.dispatch({ type: "question", question: null });
		}
	},

	question_queue: (raw, ctx) => {
		ctx.dispatch({ type: "question_queue", questions: (raw as MsgOf<"question_queue">).questions });
	},

	elsewhere_question: (raw, ctx) => {
		const msg = raw as MsgOf<"elsewhere_question">;
		ctx.dispatch({
			type: "remote_question",
			question: {
				owner: msg.owner,
				convId: msg.convId,
				id: msg.id,
				questions: msg.questions,
				...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
			},
		});
	},

	page_request: (raw, ctx) => {
		const msg = raw as MsgOf<"page_request">;
		void (async () => {
			const host = (
				window as unknown as {
					__piWebUiHost?: {
						pageCall?: (opts: {
							op: string;
							args?: Record<string, unknown>;
							target?: string;
							timeoutMs?: number;
						}) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
					};
				}
			).__piWebUiHost;
			let res: { ok: boolean; result?: unknown; error?: string };
			if (!host?.pageCall) {
				res = { ok: false, error: ctx.t("pageBridgeUnavailable") };
			} else {
				try {
					res = await host.pageCall({
						op: msg.op,
						...(msg.args === undefined ? {} : { args: msg.args }),
						...(msg.target ? { target: msg.target } : {}),
						timeoutMs: msg.timeoutMs,
					});
				} catch (err) {
					res = { ok: false, error: err instanceof Error ? err.message : String(err) };
				}
			}
			ctx.send({
				type: "page_response",
				id: msg.id,
				ok: res.ok === true,
				...(res.ok === true
					? res.result === undefined
						? {}
						: { result: res.result }
					: { error: res.error ?? ctx.t("pageActionFailed") }),
			});
		})();
	},

	phone_request: (raw, ctx) => {
		const msg = raw as MsgOf<"phone_request">;
		void (async () => {
			const call = phoneHost();
			let res: { ok: boolean; result?: unknown; error?: string };
			if (!call) {
				res = { ok: false, error: ctx.t("phoneBridgeUnavailable") };
			} else {
				try {
					res = await call({
						op: msg.op,
						...(msg.args === undefined ? {} : { args: msg.args }),
						timeoutMs: msg.timeoutMs,
					});
				} catch (err) {
					res = { ok: false, error: err instanceof Error ? err.message : String(err) };
				}
			}
			ctx.send({
				type: "phone_response",
				id: msg.id,
				ok: res.ok === true,
				...(res.ok === true
					? res.result === undefined
						? {}
						: { result: res.result }
					: { error: res.error ?? ctx.t("phoneActionFailed") }),
			});
		})();
	},
};
