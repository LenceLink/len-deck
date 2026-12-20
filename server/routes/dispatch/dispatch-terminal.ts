/** 终端 / 原生 CLI 域消息处理（架构重构 10.2b：宿主命令总线）。 */
import type {
	HostCommandContext,
	HostCommandHandler,
	HostCommandSession,
} from "../../contracts/host-command-context.js";
import type { DispatchSession, TerminalSession } from "../../engine-service.js";
import { prepareRemoteNativeCliPaste } from "../../native-cli-remote-files.js";
import { remoteNativeCliCleanupQueue } from "../../native-cli-remote-cleanup.js";
import { prepareNativeCliPaste, type NativeCliPasteContext } from "../../native-cli.js";
import type { ClientMessage } from "../../protocol.js";
import { getGlobalRemoteSshService, isRemoteWorkspaceUri, type RemoteSshService } from "../../remote-ssh-service.js";
import { buildHostCommandContext, dispatchHostCommand } from "./host-command-bus.js";

/** 终端域会话切片：只声明本域真正用到的能力。 */
export type TerminalCommandSession = TerminalSession & HostCommandSession;
/** 终端域宿主命令上下文。 */
export type TerminalCommandContext = HostCommandContext<TerminalCommandSession>;

/** 处理终端 / 原生 CLI 域命令：认领返回 `true`，与本域无关返回 `false`。 */
export function handleTerminalCommand(msg: ClientMessage, ctx: TerminalCommandContext): boolean {
	const cs = ctx.session;
	switch (msg.type) {
		case "terminal_attach": {
			const tm = cs.findTerminalManager
				? cs.findTerminalManager(msg.terminalId, msg.conversationId, msg.ownerKind)
				: msg.ownerKind === "client"
					? cs.getUserTerminalManager?.()
					: cs.getTerminalManager(msg.conversationId);
			tm?.attach?.(msg.terminalId, msg.cols, msg.rows);
			return true;
		}
		case "terminal_create": {
			const isAgentBash = msg.agentBash === true;
			const conversationOwned = msg.ownerKind === "conversation" || isAgentBash;
			const cli = conversationOwned ? cs.getNativeCliConversation?.(msg.conversationId) : undefined;
			if (
				msg.ownerKind === "conversation" &&
				!isAgentBash &&
				(!msg.conversationId || cli?.terminalId !== msg.terminalId)
			) {
				// 与原实现一致：只有接线了粘贴上下文（即带 send）时才提示，未接线不伪造回包。
				ctx.nativeCliPaste?.send({
					type: "notice",
					level: "error",
					text: "CLI 终端不属于该对话",
					textEn: "CLI terminal does not belong to this conversation",
				});
				return true;
			}
			const nativeCli = cli?.terminalId === msg.terminalId ? cli.config : msg.nativeCli;
			const tm = conversationOwned
				? cs.getTerminalManager(msg.conversationId)
				: (cs.getUserTerminalManager?.() ?? cs.getTerminalManager(msg.conversationId));
			if (tm) {
				const createOpts =
					msg.locale !== undefined || msg.agentBash !== undefined || nativeCli !== undefined
						? {
								locale: msg.locale,
								agentBash: msg.agentBash,
								...(nativeCli !== undefined ? { nativeCli } : {}),
							}
						: undefined;
				const create = nativeCli && tm.createNativeCli ? tm.createNativeCli.bind(tm) : tm.create.bind(tm);
				void create(
					msg.terminalId,
					cli ? cs.getTerminalCwd(msg.conversationId) : msg.cwd,
					msg.cols,
					msg.rows,
					cs.getTerminalCwd(msg.conversationId),
					msg.title,
					createOpts,
				);
			}
			return true;
		}
		case "terminal_cli_control": {
			const pasteCtx = ctx.nativeCliPaste;
			if (!pasteCtx) return true;
			void (async () => {
				try {
					if (
						typeof msg.requestId !== "string" ||
						!msg.requestId ||
						msg.requestId.length > 128 ||
						/[\x00-\x1f\x7f-\x9f]/.test(msg.requestId)
					)
						throw new Error("Invalid CLI control request ID");
					if (
						msg.ownerKind !== "conversation" ||
						typeof msg.conversationId !== "string" ||
						!["detach", "reconnect", "stop"].includes(msg.action)
					)
						throw new Error("Invalid CLI control target or action");
					const cli = cs.getNativeCliConversation?.(msg.conversationId);
					if (!cli || cli.terminalId !== msg.terminalId || !cs.controlNativeCli)
						throw new Error("CLI terminal does not belong to this conversation");
					await cs.controlNativeCli(msg.conversationId, msg.terminalId, msg.action);
					pasteCtx.send({
						type: "terminal_cli_control_result",
						requestId: msg.requestId,
						terminalId: msg.terminalId,
						conversationId: msg.conversationId,
						ok: true,
					});
				} catch (error) {
					pasteCtx.send({
						type: "terminal_cli_control_result",
						requestId: msg.requestId,
						terminalId: msg.terminalId,
						conversationId: msg.conversationId,
						ok: false,
						error: (error as Error).message,
					});
				}
			})();
			return true;
		}
		case "terminal_cli_paste": {
			const pasteCtx = ctx.nativeCliPaste;
			if (!pasteCtx) return true;
			void (async () => {
				let cleanup: (() => Promise<void>) | undefined;
				let cleanupRetained = false;
				let stagedPaths: readonly string[] | undefined;
				let remoteService: RemoteSshService | null = null;
				let remoteCwd: string | undefined;
				try {
					if (
						typeof msg.requestId !== "string" ||
						!msg.requestId ||
						msg.requestId.length > 128 ||
						/[\x00-\x1f\x7f-\x9f]/.test(msg.requestId)
					)
						throw new Error("Invalid native CLI paste request ID");
					const tm = cs.findTerminalManager
						? cs.findTerminalManager(msg.terminalId, msg.conversationId, msg.ownerKind)
						: msg.ownerKind === "client"
							? cs.getUserTerminalManager?.()
							: cs.getTerminalManager(msg.conversationId);
					const captured = tm?.captureNativeCliPasteTarget?.(msg.terminalId);
					const target = captured ?? tm?.getNativeCliTerminal?.(msg.terminalId);
					if (!target) throw new Error("Native CLI terminal not found or its process has exited");
					if (msg.attachments !== undefined && (!Array.isArray(msg.attachments) || msg.attachments.length > 32))
						throw new Error("Invalid native CLI attachments (max 32)");
					if (pasteCtx.materializeAttachments && !captured)
						throw new Error("Native CLI process identity cannot be captured");
					const attachments = pasteCtx.materializeAttachments
						? await pasteCtx.materializeAttachments(msg.attachments ?? [], msg.conversationId, msg.data)
						: msg.attachments;
					if (captured?.signal?.aborted)
						throw new Error("Native CLI terminal exited or was restarted before this prompt was ready");
					let text: string;
					if (isRemoteWorkspaceUri(target.cwd)) {
						remoteCwd = target.cwd;
						remoteService = getGlobalRemoteSshService();
						if (!remoteService || !captured?.retainCleanup) throw new Error("Remote CLI file service is unavailable");
						const service = remoteService;
						const prepared = await prepareRemoteNativeCliPaste(
							{
								cwd: target.cwd,
								clientId: pasteCtx.clientId,
								dataDir: pasteCtx.dataDir,
								settings: pasteCtx.settings,
								service,
								signal: captured.signal,
								onCleanupFailure: (paths) => remoteNativeCliCleanupQueue.enqueue(service, target.cwd, paths),
							},
							msg.data,
							attachments ?? [],
						);
						text = prepared.text;
						stagedPaths = prepared.paths;
						cleanup = async () => {
							try {
								await prepared.dispose();
							} catch {
								remoteNativeCliCleanupQueue.enqueue(service, target.cwd, prepared.paths);
							}
						};
					} else text = prepareNativeCliPaste(msg.data, attachments, target.cwd, pasteCtx);
					if (cleanup) {
						cleanupRetained = captured!.retainCleanup!(cleanup, stagedPaths);
						if (!cleanupRetained) throw new Error("Native CLI exited before uploaded references could be retained");
					}
					const pasted = captured ? captured.paste(text) : tm?.pasteNativeCli?.(msg.terminalId, text);
					if (!pasted) {
						cleanupRetained = false;
						throw new Error("Native CLI terminal exited or was restarted before this prompt was ready");
					}
					pasteCtx.send({
						type: "terminal_cli_paste_result",
						requestId: msg.requestId,
						terminalId: msg.terminalId,
						ok: true,
					});
				} catch (err) {
					const paths = (err as { paths?: unknown }).paths;
					if (remoteService && remoteCwd && Array.isArray(paths) && paths.every((path) => typeof path === "string"))
						remoteNativeCliCleanupQueue.enqueue(remoteService, remoteCwd, paths);
					pasteCtx.send({
						type: "terminal_cli_paste_result",
						requestId: msg.requestId,
						terminalId: msg.terminalId,
						ok: false,
						error: (err as Error).message,
					});
				} finally {
					if (cleanup && !cleanupRetained) await cleanup();
				}
			})();
			return true;
		}
		case "terminal_input": {
			const tm = cs.findTerminalManager
				? cs.findTerminalManager(msg.terminalId, msg.conversationId, msg.ownerKind)
				: cs.getTerminalManager(msg.conversationId);
			tm?.input(msg.terminalId, msg.data);
			return true;
		}
		case "terminal_resize": {
			const tm = cs.findTerminalManager
				? cs.findTerminalManager(msg.terminalId, msg.conversationId, msg.ownerKind)
				: cs.getTerminalManager(msg.conversationId);
			tm?.resize(msg.terminalId, msg.cols, msg.rows);
			return true;
		}
		case "terminal_kill": {
			const tm = cs.findTerminalManager
				? cs.findTerminalManager(msg.terminalId, msg.conversationId, msg.ownerKind)
				: cs.getTerminalManager(msg.conversationId);
			tm?.kill(msg.terminalId);
			return true;
		}
		case "rename_terminal": {
			const tm = cs.findTerminalManager
				? cs.findTerminalManager(msg.terminalId, msg.conversationId, msg.ownerKind)
				: cs.getTerminalManager(msg.conversationId);
			tm?.rename(msg.terminalId, msg.title);
			return true;
		}
		case "run_command": {
			const tm = cs.getUserTerminalManager?.() ?? cs.getTerminalManager(msg.conversationId);
			tm?.runCommand(msg.terminalId, msg.command, msg.cols, msg.rows, cs.getTerminalCwd(msg.conversationId));
			return true;
		}
		default:
			return false;
	}
}

/** 终端域处理器注册表（宿主命令总线按序尝试）。 */
export const TERMINAL_HOST_COMMAND_HANDLERS: readonly HostCommandHandler<TerminalCommandSession>[] = [
	handleTerminalCommand,
];

/** 兼容包装：保留原签名，内部统一走宿主命令总线派发（原生 CLI 粘贴上下文经总线透传）。 */
export function handleTerminalMessage(
	msg: ClientMessage,
	cs: DispatchSession,
	context?: NativeCliPasteContext,
): boolean {
	return dispatchHostCommand(
		msg,
		buildHostCommandContext(cs, {
			...(context ? { send: context.send, nativeCliPaste: context } : {}),
		}),
		TERMINAL_HOST_COMMAND_HANDLERS,
	);
}
