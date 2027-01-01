/**
 * Pi 问卷、页面调用、手机操控与视觉桥交互通道（Layer 3）。
 *
 * 承载 `askUser`、`resolveQuestion`、`pageCall`、`phoneCall`、`settlePendingsForConv`、
 * `transcribeToolImage` 及其取消/快照投影逻辑。
 */

import { parseModelSpec } from "../attachments.js";
import { normalizePageCallTimeoutMs, type PageCallRequest, type PageCallResult } from "../browser-page-tool.js";
import { isPseudoClientId } from "../client-id-utils.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { conversationCommunication } from "../conversation-communication.js";
import { sameCwd } from "../orphan-manager.js";
import { PendingQuestion, type QuestionResult } from "../pending-question.js";
import { normalizePhoneCallTimeoutMs, type PhoneCallResult } from "../phone-tool.js";
import type { QuestionAnswer, UiQuestion, UiState } from "../protocol.js";
import { ASK_USER_QUESTION_TOOL_NAME } from "../tool-manager.js";
import { buildVisionBridgePrompt, findVisionModels, transcribeImages } from "../vision-bridge.js";
import type { PiPendingPageCallEntry, PiPendingPhoneCallEntry } from "./pi-session-core.js";
import { cachedPiSessionCoreDeps, extendPiSessionCore, type PiSessionCore } from "./pi-session-core.js";

/** 页面调用挂起项（复用 Layer 1 结构定义） */
export type PendingPageCallEntry = PiPendingPageCallEntry;

/** 手机操控挂起项（复用 Layer 1 结构定义） */
export type PendingPhoneCallEntry = PiPendingPhoneCallEntry;

/** 交互通道桥依赖接口 */
export interface PiInteractionBridgeDeps extends PiSessionCore {
	sinksSize: () => number;
	nextPageSeq: () => number;
	nextPhoneSeq: () => number;
	getActiveConv: () => Conversation | undefined;
	notifyUserQuestion: (request: PendingQuestion) => void;
	questionsChanged: () => void;
	scheduleSubagentCompletionNotice: (conv: Conversation) => void;
	parentExecution: (conv: Conversation) => { conv: Conversation } | undefined;
	escalateChildConsults: (parentId: string) => void;
	communicate: (convId: string, action: string, args: Record<string, unknown>) => Promise<unknown>;
}

/** 发起用户问卷 */
export function runPiAskUser(
	deps: PiInteractionBridgeDeps,
	questions: UiQuestion[],
	sig: {
		aborted?: boolean;
		addEventListener?: AbortSignal["addEventListener"];
		removeEventListener?: AbortSignal["removeEventListener"];
	},
	conversationId = deps.getActiveId(),
): Promise<QuestionResult> {
	if (sig?.aborted || deps.isDisposed()) return Promise.reject(new Error("ask_user_question aborted"));
	const settings = deps.getSettings();
	if (
		settings.questionnaireEnabled === false ||
		(settings.disabledAgentTools ?? []).includes(ASK_USER_QUESTION_TOOL_NAME)
	) {
		return Promise.reject(new Error("Questionnaire is disabled"));
	}
	const conv = deps.convs.get(conversationId);
	const unattended = conv?.isSubagent || isPseudoClientId(deps.getClientId() ?? "");
	const request = new PendingQuestion(
		questions,
		conversationId,
		"user",
		unattended ? (settings.questionTimeoutSeconds ?? 240) : 0,
		sig as AbortSignal,
	);
	runPiRegisterQuestion(deps, request);
	deps.questionsChanged();
	return request.promise;
}

/** 注册问卷请求并绑定关闭回调 */
export function runPiRegisterQuestion(deps: PiInteractionBridgeDeps, request: PendingQuestion): void {
	if (request.settled) return;
	deps.pendingQuestions.set(request.id, request);
	deps.notifyUserQuestion(request);
	request.onSettled = () => {
		deps.pendingQuestions.delete(request.id);
		deps.emit({ type: "question_retracted", id: request.id, owner: deps.getClientId() });
		deps.questionsChanged();
		const source = deps.convs.get(request.conversationId);
		if (source?.notifyOnDone === "manual") deps.scheduleSubagentCompletionNotice(source);
	};
}

/** 根据实时会话树计算问卷的导航归属 */
export function runPiGetQuestionNavigation(
	deps: PiInteractionBridgeDeps,
	id: string,
): { conversationId: string; rootConversationId: string; cwd: string } | null {
	const request = deps.pendingQuestions.get(id);
	if (!request || request.settled || request.audience !== "user") return null;
	const conv = deps.convs.get(request.conversationId);
	if (!conv) return null;
	let root = conv;
	const seen = new Set<Conversation>();
	while (root.parentId && !seen.has(root)) {
		seen.add(root);
		const parent = deps.parentExecution(root)?.conv;
		if (!parent || !sameCwd(parent.cwd, conv.cwd)) break;
		root = parent;
	}
	return { conversationId: conv.id, rootConversationId: root.id, cwd: conv.cwd };
}

/** 解决一条待回答的用户问卷 */
export function runPiResolveQuestion(
	deps: PiInteractionBridgeDeps,
	id: string,
	answers: QuestionAnswer[],
	cancelled?: boolean,
	cancelReason?: string,
): boolean {
	const pending = deps.pendingQuestions.get(id);
	if (!pending || pending.settled || pending.audience !== "user") return false;
	if (cancelled) {
		pending.resolve(cancelReason?.trim() ? { cancelled: true, reason: cancelReason.trim() } : null);
	} else {
		pending.resolve(answers);
	}
	return true;
}

/** 查找指定会话中待回答的用户问卷 */
export function findPendingUserQuestion(
	pendingQuestions: Map<string, PendingQuestion>,
	conversationId: string,
): PendingQuestion | undefined {
	for (const question of pendingQuestions.values()) {
		if (
			question.audience === "user" &&
			!question.settled &&
			(question.conversationId === undefined || question.conversationId === conversationId)
		) {
			return question;
		}
	}
	return undefined;
}

/** 投影单会话待回答问卷快照 */
export function pendingQuestionForSnapshot(
	deps: PiInteractionBridgeDeps,
	conversation = deps.getActiveConv(),
): UiState["pendingQuestion"] {
	if (!conversation) return null;
	const question = findPendingUserQuestion(deps.pendingQuestions, conversation.id);
	if (!question) return null;
	const conv = question.conversationId !== undefined ? deps.convs.get(question.conversationId) : deps.getActiveConv();
	const conversationTitle = conv?.title;
	return {
		id: question.id,
		questions: question.questions,
		...(question.deadline !== undefined ? { deadline: question.deadline } : {}),
		...(question.conversationId !== undefined ? { conversationId: question.conversationId } : {}),
		...(conversationTitle ? { conversationTitle } : {}),
	};
}

/** 清理单个对话关联的所有挂起交互（通信/子代理咨询/问卷/审批/手机/页面调用） */
export function runPiSettlePendingsForConv(deps: PiInteractionBridgeDeps, convId: string): void {
	const endpoint = deps.convs.get(convId);
	if (endpoint) {
		for (const request of conversationCommunication.incomingRequests(endpoint)) {
			void deps.communicate(endpoint.id, "escalate", { requestId: request.requestId }).catch(() => {});
		}
		conversationCommunication.cancel(endpoint);
	}
	deps.escalateChildConsults(convId);
	for (const [id, q] of deps.pendingQuestions) {
		if (q.conversationId !== convId) continue;
		deps.pendingQuestions.delete(id);
		try {
			q.resolve(null);
		} catch {}
	}
	const conv = deps.convs.get(convId);
	if (conv?.pendingApprovals && conv.pendingApprovals.size > 0) {
		for (const [id, a] of conv.pendingApprovals) {
			try {
				a.resolve({ decision: "deny", reason: "运行已停止" });
			} catch {}
			deps.emit({ type: "tool_approval_resolved", id });
		}
		conv.pendingApprovals.clear();
	}
	for (const [id, p] of deps.pendingPhoneCalls) {
		if (p.conversationId !== convId) continue;
		deps.pendingPhoneCalls.delete(id);
		clearTimeout(p.timer);
		try {
			p.resolve({ ok: false, error: "会话已重置或停止，挂起中的手机操控已取消。" });
		} catch {}
	}
	for (const [id, p] of deps.pendingPageCalls) {
		if (p.conversationId !== convId) continue;
		deps.pendingPageCalls.delete(id);
		clearTimeout(p.timer);
		try {
			p.resolve({ ok: false, error: "会话已重置或停止，挂起中的页面调用已取消。" });
		} catch {}
	}
}

/** 取消所有挂起问卷 */
export function runPiCancelPendingQuestions(deps: PiInteractionBridgeDeps): void {
	for (const id of deps.convs.keys()) deps.escalateChildConsults(id);
	for (const [, p] of deps.pendingQuestions) p.resolve(null);
	deps.pendingQuestions.clear();
}

/** 视觉桥转写工具图片 */
export async function runPiTranscribeToolImage(
	deps: PiInteractionBridgeDeps,
	image: { data: string; mimeType: string },
	signal?: AbortSignal,
): Promise<{ text?: string; reason?: string }> {
	const settings = deps.getSettings();
	if (settings.visionBridgeEnabled === false) {
		return { reason: "视觉桥已在设置里关闭（设置 → 视觉桥）" };
	}
	const runtime = deps.getActiveConv()?.session?.modelRuntime;
	if (!runtime) return { reason: "拿不到模型运行时" };
	const lang = deps.getLang();
	let chosen = findVisionModels(runtime)[0] ?? null;
	const pref = settings.visionBridgeModel;
	if (pref) {
		const spec = parseModelSpec(pref);
		if (spec) {
			const pm = runtime.getModel(spec.provider, spec.id);
			if (pm?.input?.includes("image")) {
				chosen = { provider: spec.provider, id: spec.id, label: `${pm.name ?? pm.id} (${spec.provider})` };
			}
		}
	}
	if (!chosen) return { reason: "没有可用的视觉模型（在模型配置里加一个支持图片的模型即可）" };
	const model = runtime.getModel(chosen.provider, chosen.id);
	if (!model) return { reason: "视觉模型已不可用" };
	try {
		const text = await transcribeImages(
			runtime,
			[{ data: image.data, mimeType: image.mimeType, name: "page-shot.jpg" }],
			{
				model,
				...(signal ? { signal } : {}),
				lang,
				systemPrompt: buildVisionBridgePrompt(settings.visionBridgePromptMode, settings.visionBridgePrompt, lang),
			},
		);
		return text.trim() ? { text } : { reason: "视觉桥返回了空转写" };
	} catch (err) {
		return { reason: `视觉桥转写失败：${err instanceof Error ? err.message : String(err)}` };
	}
}

/** 挂载浏览器页面调用超时定时器 */
export function armPageCallTimeout(
	pendingPageCalls: Map<string, PendingPageCallEntry>,
	id: string,
	resolve: (r: PageCallResult) => void,
	timeoutMs: number,
): ReturnType<typeof setTimeout> {
	return setTimeout(() => {
		if (pendingPageCalls.delete(id)) {
			resolve({
				ok: false,
				error: `${Math.round(timeoutMs / 1000)} 秒内没有收到浏览器响应（timeout ${timeoutMs}ms）。请确认 pi-web-ui 页面已打开且 page-picker 扩展已启用。`,
			});
		}
	}, timeoutMs);
}

/** 发起浏览器页面调用 */
export function runPiPageCall(
	deps: PiInteractionBridgeDeps,
	req: PageCallRequest,
	sig: { aborted?: boolean },
	conversationId?: string,
): Promise<PageCallResult> {
	return new Promise((resolve) => {
		if (sig?.aborted || deps.isDisposed()) {
			resolve({ ok: false, error: "页面调用已中止（browser_page aborted）。" });
			return;
		}
		if (deps.sinksSize() === 0) {
			resolve({
				ok: false,
				error:
					"没有已连接的 pi-web-ui 页面（no browser connected）。请打开 pi-web-ui 页面，并确认 page-picker 扩展已启用且已与该页面配对。",
			});
			return;
		}
		const id = `p-${deps.nextPageSeq()}`;
		const timeoutMs = normalizePageCallTimeoutMs(req.timeoutMs);
		const timer = armPageCallTimeout(deps.pendingPageCalls, id, resolve, timeoutMs);
		deps.pendingPageCalls.set(id, { resolve, timer, conversationId, req, timeoutMs });
		deps.emit({ type: "page_request", id, op: req.op, args: req.args, target: req.target, timeoutMs });
	});
}

/** 发起手机操控调用 */
export function runPiPhoneCall(
	deps: PiInteractionBridgeDeps,
	req: { op: string; args?: Record<string, unknown>; timeoutMs?: number },
	sig: { aborted?: boolean },
	conversationId?: string,
): Promise<PhoneCallResult> {
	return new Promise((resolve) => {
		if (sig?.aborted || deps.isDisposed()) {
			resolve({ ok: false, error: "手机操控已中止（phone aborted）。" });
			return;
		}
		if (deps.sinksSize() === 0) {
			resolve({
				ok: false,
				error: "没有已连接的手机客户端（no phone connected）。请在手机上打开 pi，并确认无障碍服务已开启。",
			});
			return;
		}
		const id = `ph-${deps.nextPhoneSeq()}`;
		const timeoutMs = normalizePhoneCallTimeoutMs(req.timeoutMs);
		const timer = setTimeout(() => {
			if (deps.pendingPhoneCalls.delete(id)) {
				resolve({
					ok: false,
					error: `${Math.round(timeoutMs / 1000)} 秒内没有收到手机响应（timeout ${timeoutMs}ms）。请确认 pi 手机端在前台且无障碍服务已开启。`,
				});
			}
		}, timeoutMs);
		timer.unref?.();
		deps.pendingPhoneCalls.set(id, { resolve, timer, conversationId, timeoutMs });
		deps.emit({ type: "phone_request", id, op: req.op, args: req.args, timeoutMs });
	});
}

/** 兑现手机操控调用 */
export function runPiResolvePhoneCall(
	deps: PiInteractionBridgeDeps,
	id: string,
	ok: boolean,
	result?: unknown,
	error?: string,
	conversationId?: string,
): void {
	const pending = deps.pendingPhoneCalls.get(id);
	if (!pending) return;
	if (conversationId && pending.conversationId !== conversationId)
		throw new Error("Phone request does not belong to the shared conversation");
	deps.pendingPhoneCalls.delete(id);
	clearTimeout(pending.timer);
	pending.resolve(
		ok ? { ok: true, result } : { ok: false, error: error?.trim() || "手机操作失败（no error message）" },
	);
}

/** 兑现浏览器页面调用 */
export function runPiResolvePageCall(
	deps: PiInteractionBridgeDeps,
	id: string,
	ok: boolean,
	result?: unknown,
	error?: string,
	conversationId?: string,
): void {
	const pending = deps.pendingPageCalls.get(id);
	if (!pending) return;
	if (conversationId && pending.conversationId !== conversationId)
		throw new Error("Page request does not belong to the shared conversation");
	deps.pendingPageCalls.delete(id);
	clearTimeout(pending.timer);
	pending.resolve(
		ok
			? { ok: true, result }
			: { ok: false, error: error?.trim() || "浏览器操作失败（no error message from the page）" },
	);
}

/** 取消所有挂起的浏览器页面调用 */
export function runPiCancelPendingPageCalls(pendingPageCalls: Map<string, PendingPageCallEntry>): void {
	for (const [, p] of pendingPageCalls) {
		clearTimeout(p.timer);
		p.resolve({ ok: false, error: "会话已关闭，挂起中的页面调用被取消（conversation closed）。" });
	}
	pendingPageCalls.clear();
}

/** 取消所有挂起的手机操控调用 */
export function runPiCancelPendingPhoneCalls(pendingPhoneCalls: Map<string, PendingPhoneCallEntry>): void {
	for (const [, p] of pendingPhoneCalls) {
		clearTimeout(p.timer);
		p.resolve({ ok: false, error: "会话已关闭，挂起中的手机操控被取消（conversation closed）。" });
	}
	pendingPhoneCalls.clear();
}

const interactionBridgeCache = new WeakMap<object, PiInteractionBridgeDeps>();

/** 构造交互通道桥协作者依赖（宿主属性由 PiSessionCore getter 实时透传） */
export function createPiInteractionBridgeDeps(core: PiSessionCore, host: any): PiInteractionBridgeDeps {
	return cachedPiSessionCoreDeps(interactionBridgeCache, host, () => {
		const specific: Partial<PiInteractionBridgeDeps> = {
			sinksSize: () => host.sinks.size,
			nextPageSeq: () => ++host.pageSeq,
			nextPhoneSeq: () => ++host.phoneSeq,
			getActiveConv: () => host.conv,
			notifyUserQuestion: (request) => host.notifyUserQuestion(request),
			questionsChanged: () => host.questionsChanged(),
			scheduleSubagentCompletionNotice: (conv) => host.scheduleSubagentCompletionNotice(conv),
			parentExecution: (conv) => host.parentExecution(conv),
			escalateChildConsults: (parentId) => host.escalateChildConsults(parentId),
			communicate: (convId, action, args) => host.communicate(convId, action, args),
		};
		return extendPiSessionCore<PiInteractionBridgeDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}
