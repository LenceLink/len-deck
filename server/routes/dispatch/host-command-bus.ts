/**
 * 宿主命令总线（架构重构 10.2b）。
 *
 * 职责只有两件：
 *   1. 把具体引擎会话适配成轻量的 `HostCommandContext`（唯一适配点，契约见
 *      `server/contracts/host-command-context.ts`）；
 *   2. 按注册顺序把一条 `ClientMessage` 交给各域处理器，命中即停。
 *
 * 域处理器因此只依赖契约与自身会话切片，不依赖 `DispatchSession` / 具体引擎实现。
 * 本次先以沙盒域（7 个命令）单域试点，跑通门禁后再按序迁移模型/Provider → 文件 → 终端/后台 → 设置。
 */

import type {
	HostCommandContext,
	HostCommandHandler,
	HostCommandSession,
	HostNativeCliPasteContext,
	HostWorkspaceCommandOptions,
} from "../../contracts/host-command-context.js";
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import { runWorkspaceCommand } from "../../workspace-queue.js";

/** 总线适配选项。 */
export interface HostCommandBusOptions {
	/** 域回包通道；只有需要主动回包的域才接线，未接线时上下文里的 `send` 保持 `undefined`。 */
	send?: (message: ServerMessage) => void;
	/** 终端域原生 CLI 粘贴上下文；未接线时上下文里的 `nativeCliPaste` 保持 `undefined`。 */
	nativeCliPaste?: HostNativeCliPasteContext;
}

/**
 * 会话 → 宿主命令上下文。适配是纯装配，不触发任何副作用（不排队、不提示），
 * 因此可以在派发前无条件构造，也可以只接线部分能力。
 */
export function buildHostCommandContext<TSession extends HostCommandSession>(
	session: TSession,
	options: HostCommandBusOptions = {},
): HostCommandContext<TSession> {
	const { send, nativeCliPaste } = options;
	return {
		session,
		...(send ? { send } : {}),
		...(nativeCliPaste ? { nativeCliPaste } : {}),
		// 惰性委托：部分测试假体只实现单个切片方法，未触达提示通道时不得读取 emitNotice。
		emitNotice: (level, text, textEn) => session.emitNotice(level, text, textEn),
		// 透传队列选项（label / timeoutMs），保证 set_cwd 等命令的 180s 超时语义不因迁域丢失。
		enqueueWorkspaceCommand: <T>(run: (signal: AbortSignal) => Promise<T> | T, opts?: HostWorkspaceCommandOptions) =>
			runWorkspaceCommand(session, run, opts),
	};
}

/**
 * 按注册顺序派发一条宿主命令：命中返回 `true`，全部未命中返回 `false`。
 *
 * `handlers` 由调用方按自身会话切片给出（如 `SANDBOX_HOST_COMMAND_HANDLERS`），
 * 这样每个域保持精确的切片类型，总线本身无需知道任何具体域。
 */
export function dispatchHostCommand<TSession extends HostCommandSession>(
	msg: ClientMessage,
	ctx: HostCommandContext<TSession>,
	handlers: readonly HostCommandHandler<TSession>[],
): boolean {
	for (const handler of handlers) {
		if (handler(msg, ctx)) return true;
	}
	return false;
}
