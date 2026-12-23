import type { AgentEventSink } from "../driver-base.js";
import { AcpRpcError, type AcpConnection } from "./connection.js";
import {
	extractAcpToolArgs,
	extractAcpToolName,
	extractAcpToolOutput,
	pickAcpPermissionOption,
} from "./protocol-helpers.js";
import type {
	AcpAvailableCommand,
	AcpInitializeResult,
	AcpPermissionOption,
	AcpPermissionRequestParams,
} from "./types.js";
export interface AcpUpdateContext {
	readonly sessionId: string;
	readonly replaying: boolean;
	readonly sink: AgentEventSink;
}
export interface AcpRequestContext {
	readonly connection: AcpConnection;
	readonly sessionId: string;
	readonly sink: AgentEventSink;
}
export interface AcpNegotiatedCapabilities {
	loadSession: boolean;
	resumeSession: boolean;
	forkSession: boolean;
	closeSession: boolean;
	listSessions: boolean;
	steer: boolean;
	imagePrompt: boolean;
	audioPrompt: boolean;
	embeddedContext: boolean;
	mcpHttp: boolean;
	mcpSse: boolean;
	authMethodId: string | undefined;
}
export interface AcpAdapterFlavor {
	/** 从工具更新载荷提取工具名（默认 `extractAcpToolName`）。 */
	extractToolName?: (update: Record<string, any>) => string;
	/** 从工具更新载荷提取参数（默认 `extractAcpToolArgs`；审批场景额外传 `callId` 供缓存兜底）。 */
	extractToolArgs?: (update: Record<string, any>, callId?: string) => Record<string, unknown>;
	/** 从工具更新载荷提取输出/错误（默认 `extractAcpToolOutput`）。 */
	extractToolOutput?: (update: Record<string, any>, driverLabel: string) => { output?: string; error?: string };
	/** 自定义权限选项选择（默认 `pickAcpPermissionOption`）。 */
	pickPermissionOption?: (
		options: readonly AcpPermissionOption[] | undefined,
		decision: "approve" | "edit" | "deny",
	) => string | undefined;
	/** 为 true 时审批回调传入 `disableEdit: true`，隐藏编辑入口。 */
	disableApprovalEdit?: boolean;
	/** 判断 `elicitation/create` 是否为异步问卷（原回合已结束、需后续追发 prompt）。 */
	isAsyncElicitation?: (params: Record<string, any> | undefined) => boolean;
	/** 为 true 时切换/新建会话必须销毁重建干净进程，不复用已绑定其他会话的连接。 */
	requireCleanProcessOnSessionSwitch?: boolean;
	/** 为 true 时自动处理工作区内 `fs/read_text_file` 与 `fs/write_text_file` 请求。 */
	enableWorkspaceFsRpc?: boolean;
	/** 在通用协商结果上做增量修正（例如方言私有声明字段）。 */
	detectCapabilities?: (initResult: AcpInitializeResult, base: AcpNegotiatedCapabilities) => AcpNegotiatedCapabilities;
	/** 优先拦截 `session/request_permission`，返回 `{ handled: true, result }` 表示接管。 */
	interceptPermissionRequest?: (
		params: AcpPermissionRequestParams,
		ctx: AcpRequestContext,
	) => Promise<{ handled: true; result: unknown } | { handled: false }>;
	/** 接管 `tool_call` / `tool_call_update` 更新，返回 true 时跳过基类默认分发。 */
	handleToolUpdate?: (update: Record<string, any>, ctx: AcpUpdateContext) => boolean;
	/** 收到 `usage_update` 时的额外回调（基类已更新 contextWindow）。 */
	onUsageUpdate?: (update: Record<string, any>, ctx: AcpUpdateContext) => void;
	/** 收到 `agent_message_chunk` 文本增量时的只读观察回调（用于增量对账，不拦截默认 sink 投递）。 */
	onTextDelta?: (text: string, ctx: AcpUpdateContext) => void;
}
export const DEFAULT_ACP_FLAVOR: Readonly<AcpAdapterFlavor> = Object.freeze({});
/** 从 `initialize` 结果推导通用能力（兼容 camelCase / snake_case），并应用方言增量修正。 */
export function negotiateAcpCapabilities(
	initResult: AcpInitializeResult,
	flavor?: AcpAdapterFlavor,
): AcpNegotiatedCapabilities {
	const caps = initResult.agentCapabilities ?? {};
	const sessionCaps = caps.sessionCapabilities ?? caps.session_capabilities;
	const promptCaps = caps.promptCapabilities ?? (caps as any).prompt_capabilities;
	const mcpCaps = caps.mcpCapabilities ?? (caps as any).mcp_capabilities;
	const meta = caps._meta as Record<string, any> | undefined;
	const firstAuth = initResult.authMethods?.[0] as { id?: unknown } | undefined;
	const base: AcpNegotiatedCapabilities = {
		// 未显式声明为 false 时默认允许 load，兼容不声明能力的旧适配器
		loadSession: caps.loadSession !== false && caps.load_session !== false,
		resumeSession: Boolean(sessionCaps?.resume),
		forkSession: Boolean(sessionCaps?.fork),
		closeSession: Boolean(sessionCaps?.close),
		listSessions: Boolean(sessionCaps?.list),
		steer: Boolean(sessionCaps?.steer || meta?.steer || meta?.sessionSteering),
		imagePrompt: Boolean(promptCaps?.image),
		audioPrompt: Boolean(promptCaps?.audio),
		embeddedContext: Boolean(promptCaps?.embeddedContext ?? (promptCaps as any)?.embedded_context),
		mcpHttp: Boolean(mcpCaps?.http),
		mcpSse: Boolean(mcpCaps?.sse),
		authMethodId: typeof firstAuth?.id === "string" ? firstAuth.id : undefined,
	};
	return flavor?.detectCapabilities ? flavor.detectCapabilities(initResult, base) : base;
}
/** 判定会话打开类请求的错误是否属于 -32000 精确认证错误且已声明认证方式。 */
export function isAcpAuthRetryError(error: unknown, authMethodId: string | undefined): boolean {
	const authError = /(authentication|unauthenticated|login required|not logged in|auth required)/i;
	return (
		error instanceof AcpRpcError && error.code === -32000 && authError.test(error.message) && Boolean(authMethodId)
	);
}
export function isMismatchedAcpSession(incomingSessionId: unknown, expectedSessionId: string): boolean {
	return (
		typeof incomingSessionId === "string" &&
		incomingSessionId.length > 0 &&
		expectedSessionId.length > 0 &&
		incomingSessionId !== expectedSessionId
	);
}
export function formatFlavorPermissionResponse(
	params: AcpPermissionRequestParams,
	decision: "approve" | "edit" | "deny" | "cancel",
	flavor: AcpAdapterFlavor,
): { outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } } {
	if (decision === "cancel") return { outcome: { outcome: "cancelled" } };
	const optionId = flavor.pickPermissionOption
		? flavor.pickPermissionOption(params.options, decision)
		: pickAcpPermissionOption(params.options, decision);
	if (!optionId) return { outcome: { outcome: "cancelled" } };
	return { outcome: { outcome: "selected", optionId } };
}
/** 权限请求处理所需的最小运行态视图（审批条目结构由会话槽位导出）。 */
export interface AcpPermissionRunLike {
	connection: AcpConnection;
	sessionId: string;
	pendingApprovals: Map<
		string,
		{ params: AcpPermissionRequestParams; resolve: (decision: "approve" | "edit" | "deny" | "cancel") => void }
	>;
}
/** 处理 `session/request_permission`：跨会话拒绝 → 方言拦截 → autoPick → 宿主审批回调。 */
export async function handleAcpPermissionRequest(
	params: AcpPermissionRequestParams,
	reqCtx: AcpRequestContext,
	flavor: AcpAdapterFlavor,
	sink: AgentEventSink,
	run: AcpPermissionRunLike,
	currentPermissionMode: (() => string) | undefined,
	nextApprovalId: () => number,
): Promise<unknown> {
	// 跨会话权限请求直接拒绝，绝不自动批准旧会话权限
	if (isMismatchedAcpSession(params?.sessionId, run.sessionId)) return { outcome: { outcome: "cancelled" } };
	const intercepted = await flavor.interceptPermissionRequest?.(params, reqCtx);
	if (intercepted?.handled) return intercepted.result;
	if (currentPermissionMode?.() === "autoPick") return formatFlavorPermissionResponse(params, "approve", flavor);
	if (!sink.supportsApproval || typeof sink.onApprovalRequest !== "function") {
		return formatFlavorPermissionResponse(params, "cancel", flavor);
	}
	const controller = run.connection.createQuestionController();
	if (controller.signal.aborted) {
		run.connection.finishQuestionController(controller);
		return formatFlavorPermissionResponse(params, "cancel", flavor);
	}
	const requestId = `acp-perm-${nextApprovalId()}`;
	const toolCall = params.toolCall ?? {};
	const toolName = (flavor.extractToolName ?? extractAcpToolName)(toolCall);
	const callId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : undefined;
	const toolArgs = (flavor.extractToolArgs ?? extractAcpToolArgs)(toolCall, callId);
	const decision = await new Promise<"approve" | "edit" | "deny" | "cancel">((resolve) => {
		const done = (value: "approve" | "edit" | "deny" | "cancel") => {
			controller.signal.removeEventListener("abort", onAbort);
			run.pendingApprovals.delete(requestId);
			resolve(value);
		};
		const onAbort = () => done("cancel");
		controller.signal.addEventListener("abort", onAbort, { once: true });
		run.pendingApprovals.set(requestId, { params, resolve: done });
		sink.onApprovalRequest!(requestId, toolName, toolArgs, {
			...(Array.isArray(params.options) ? { suggestions: params.options } : {}),
			...(flavor.disableApprovalEdit ? { disableEdit: true } : {}),
		});
	});
	run.connection.finishQuestionController(controller);
	return formatFlavorPermissionResponse(params, decision, flavor);
}
export interface AcpToolUpdateState {
	started: Set<string>;
	ended: Set<string>;
}
/**
 * 默认工具更新分发：优先方言 `handleToolUpdate` 接管，否则按方言提取器派发工具开始/参数/输出/结束。
 * 返回 true 表示该更新已被方言接管。
 */
export function dispatchAcpToolUpdate(
	update: Record<string, any>,
	kind: "tool_call" | "tool_call_update",
	ctx: AcpUpdateContext,
	flavor: AcpAdapterFlavor,
	driverLabel: string,
	state: AcpToolUpdateState,
): boolean {
	if (flavor.handleToolUpdate?.(update, ctx) === true) return true;
	const id = String(update.toolCallId ?? "");
	const extractName = flavor.extractToolName ?? extractAcpToolName;
	const extractArgs = flavor.extractToolArgs ?? extractAcpToolArgs;
	if (kind === "tool_call") {
		if (id && !state.started.has(id)) {
			state.started.add(id);
			ctx.sink.onToolStart(id, extractName(update), extractArgs(update));
		}
		return false;
	}
	const nextArgs = extractArgs(update);
	const nextName = extractName(update);
	if (id && !state.started.has(id)) {
		state.started.add(id);
		ctx.sink.onToolStart(id, nextName, nextArgs);
	} else if (id && Object.keys(nextArgs).length > 0 && typeof ctx.sink.onToolArgsUpdate === "function") {
		ctx.sink.onToolArgsUpdate(id, nextArgs, nextName);
	}
	const extractOutput = flavor.extractToolOutput ?? extractAcpToolOutput;
	if (id && (update.status === "completed" || update.status === "failed") && !state.ended.has(id)) {
		state.ended.add(id);
		ctx.sink.onToolEnd(id, extractOutput(update, driverLabel));
	} else if (id && !state.ended.has(id) && typeof ctx.sink.onToolUpdate === "function") {
		const partial = extractOutput(update, driverLabel);
		if (partial.output) ctx.sink.onToolUpdate(id, partial.output);
	}
	return false;
}
export function parseAcpAvailableCommands(raw: unknown[]): AcpAvailableCommand[] {
	return raw
		.filter((command: any) => typeof command?.name === "string" && command.name.trim())
		.map((command: any) => ({
			name: String(command.name),
			...(typeof command.description === "string" ? { description: command.description } : {}),
			...(command.input && typeof command.input === "object" ? { input: command.input } : {}),
		}));
}
export function parseAcpPlanEntries(entries: unknown[]): Array<{ content: string; status: string; priority?: string }> {
	return entries
		.filter((item: any) => item && typeof item === "object" && typeof item.content === "string")
		.map((item: any) => ({
			content: String(item.content),
			status: String(item.status ?? "pending"),
			...(typeof item.priority === "string" ? { priority: item.priority } : {}),
		}));
}
