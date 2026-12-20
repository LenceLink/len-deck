/**
 * 宿主命令上下文（HostCommandContext）纯类型契约。
 *
 * 背景（架构重构 10.2b）：`server/routes/dispatch/*` 的域处理器原先直接吃胖契约 `DispatchSession`
 * （近 200 个成员），而单个域实际只用到其中极少数能力。这里把「派发一条宿主命令所需的最小宿主能力」
 * 单独抽成契约：域处理器只依赖 `HostCommandContext`，由派发点适配一次（见
 * `server/routes/dispatch/host-command-bus.ts`），域与引擎实现因此解耦。
 *
 * 边界：本文件只放纯类型，零运行时依赖；禁止 import 任何服务模块（agent-service / index / universal / dsh）。
 */

import type { ClientMessage, PromptAttachment, ServerMessage } from "../protocol.js";

/** 宿主命令所需的最小会话形状：对象身份（工作区命令队列的键）与统一提示通道。 */
export interface HostCommandSession {
	/** 统一提示通道：域处理器把失败翻译成用户可读的中英双语提示。 */
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
}

/** 工作区命令入队选项（与 `server/workspace-queue.ts` 的 `WorkspaceCommandOptions` 结构一致）。 */
export interface HostWorkspaceCommandOptions {
	/** 单条命令超时时间（毫秒）；<= 0 表示不设超时。 */
	timeoutMs?: number;
	/** 命令超时或异常时的诊断标签。 */
	label?: string;
}

/**
 * 原生 CLI 粘贴上下文（与 `server/native-cli.ts` 的 `NativeCliPasteContext` 结构兼容）。
 * 在契约层按结构声明，避免纯类型文件反向 import 服务模块。
 */
export interface HostNativeCliPasteContext {
	clientId: string;
	dataDir?: string;
	settings: { chatUploadMaxMb?: number; workspaceUploadMaxMb?: number; folderUploadMaxMb?: number };
	send: (message: ServerMessage) => void;
	materializeAttachments?: (
		attachments: PromptAttachment[],
		conversationId?: string,
		pasteText?: string,
	) => Promise<PromptAttachment[]>;
}

/**
 * 宿主命令上下文：一条宿主命令能用到的最小宿主能力集合。
 *
 * `TSession` 由各域自行收窄（例如沙盒域取 `SandboxSession & HostCommandSession`），
 * 既避免把 8 个能力切片全部压进派发层，也避免域处理器反向依赖会话实现。
 */
export interface HostCommandContext<TSession extends HostCommandSession = HostCommandSession> {
	/** 会话对象（同时是工作区命令队列的键，必须与派发前的会话是同一个引用）。 */
	readonly session: TSession;
	/**
	 * 域回包通道。仅需要主动回包的域（如 SCM 的 `scm_data`）才接线；未接线时为 `undefined`，
	 * 域处理器必须自行判空，禁止用空实现兜底——那会把「漏接线」伪装成「已回复」。
	 */
	readonly send?: (message: ServerMessage) => void;
	/** 统一提示通道（适配层委托给 `session.emitNotice`，域处理器优先用这个入口）。 */
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	/**
	 * 原生 CLI 粘贴上下文。仅终端域接线；未接线时为 `undefined`，
	 * 依赖它的 `terminal_cli_control` / `terminal_cli_paste` 必须按原有语义直接认领返回。
	 */
	readonly nativeCliPaste?: HostNativeCliPasteContext;
	/**
	 * 工作区命令入队。唯一实现仍是 `server/workspace-queue.ts`（按会话 FIFO），
	 * 保证「切工作区 → 建会话 → 沙盒切换」的先后语义不因迁域而改变。
	 */
	enqueueWorkspaceCommand<T>(
		run: (signal: AbortSignal) => Promise<T> | T,
		options?: HostWorkspaceCommandOptions,
	): Promise<T>;
}

/** 宿主命令处理器：认领并处理该消息返回 `true`；与本域无关返回 `false` 交给下一个域。 */
export type HostCommandHandler<TSession extends HostCommandSession = HostCommandSession> = (
	msg: ClientMessage,
	ctx: HostCommandContext<TSession>,
) => boolean;
