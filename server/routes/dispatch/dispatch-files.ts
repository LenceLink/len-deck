/** 文件 / SCM / 后台服务域消息处理（架构重构 10.2b：宿主命令总线）。 */
import type {
	HostCommandContext,
	HostCommandHandler,
	HostCommandSession,
} from "../../contracts/host-command-context.js";
import type { CoreSession, FileSession, SandboxSession } from "../../contracts/session-slices.js";
import type { DispatchSession, TerminalSession } from "../../engine-service.js";
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import { SANDBOX_HOST_COMMAND_HANDLERS } from "./dispatch-sandbox.js";
import { buildHostCommandContext, dispatchHostCommand } from "./host-command-bus.js";

/** 文件域会话切片：只声明本域真正用到的能力。 */
export type FileCommandSession = FileSession & Pick<CoreSession, "setCwd" | "setWorkspaceRoots"> & HostCommandSession;
/** 文件域宿主命令上下文。 */
export type FileCommandContext = HostCommandContext<FileCommandSession>;

/** SCM 与工作树域会话切片。 */
export type ScmCommandSession = Pick<FileSession, "scmQuery" | "scmGenCommitMessage"> &
	SandboxSession &
	HostCommandSession;
/** SCM 与工作树域宿主命令上下文。 */
export type ScmCommandContext = HostCommandContext<ScmCommandSession>;

/** 后台服务域会话切片。 */
export type BgServerCommandSession = TerminalSession & HostCommandSession;
/** 后台服务域宿主命令上下文。 */
export type BgServerCommandContext = HostCommandContext<BgServerCommandSession>;

/** 处理文件域命令：认领返回 `true`，与本域无关返回 `false`。 */
export function handleFileCommand(msg: ClientMessage, ctx: FileCommandContext): boolean {
	const cs = ctx.session;
	switch (msg.type) {
		case "list_files":
			void cs.listFiles(msg.path);
			return true;
		case "search_files":
			void cs.searchFiles(msg.query, msg.reqId, msg.scope);
			return true;
		case "read_file":
			void cs.readFile(msg.path);
			return true;
		case "open_path":
			void (cs as unknown as { openPath?: (p: string) => Promise<void> }).openPath?.(msg.path);
			return true;
		case "write_file":
			void cs.writeFile(msg.path, msg.text);
			return true;
		case "upload_file":
			void cs.uploadFile(msg.dirPath, msg.name, msg.data, msg.uploadId);
			return true;
		case "file_create":
			void cs.createEntry(msg.dir, msg.name, msg.kind);
			return true;
		case "file_rename":
			void cs.renameEntry(msg.path, msg.newName);
			return true;
		case "file_delete":
			void cs.deleteEntry(msg.path);
			return true;
		case "file_copy":
			void cs.copyEntry(msg.src, msg.destDir, msg.move);
			return true;
		case "file_reveal":
			void cs.revealEntry(msg.path);
			return true;
		case "file_open_default":
			void cs.openDefaultEntry(msg.path);
			return true;
		case "complete_path":
			void cs.completePath(msg.path);
			return true;
		case "make_dir":
			// 新建目录并设为工作区 = 一次工作区绑定，入队保持与后续建会话/切会话的先后顺序。
			if (msg.setAsCwd === true) {
				void ctx
					.enqueueWorkspaceCommand(
						async () => {
							await cs.makeDir(msg.path, true);
						},
						{ label: "make_dir" },
					)
					.catch((err) => {
						ctx.emitNotice(
							"error",
							`创建目录失败：${(err as Error).message}`,
							`Failed to create directory: ${(err as Error).message}`,
						);
					});
			} else {
				void Promise.resolve(cs.makeDir(msg.path, false)).catch((err) => {
					const message = err instanceof Error ? err.message : String(err ?? "unknown error");
					ctx.emitNotice("error", `创建目录失败：${message}`, `Failed to create directory: ${message}`);
				});
			}
			return true;
		case "set_cwd":
			// 入队（见 workspace-queue）：后续工作区命令（建会话 / 切会话）会等它落定，不会拿旧 cwd 开工。
			// DSH / 跨引擎切目录可能伴随底层 runtime 重启，超时放宽到 180s 避免被默认 60s 误杀。
			void ctx
				.enqueueWorkspaceCommand(
					async () => {
						await cs.setCwd(msg.path);
					},
					{ label: "set_cwd", timeoutMs: 180_000 },
				)
				.catch((err) => {
					ctx.emitNotice(
						"error",
						`切换工作目录失败：${(err as Error).message}`,
						`Failed to switch workspace: ${(err as Error).message}`,
					);
				});
			return true;
		case "set_workspace_roots":
			// 纳入工作区命令队列，确保在 set_cwd 落定后再针对目标工作目录保存额外根目录
			void ctx
				.enqueueWorkspaceCommand(
					async () => {
						await cs.setWorkspaceRoots(msg.roots);
					},
					{ label: "set_workspace_roots" },
				)
				.catch((err) => {
					ctx.emitNotice(
						"error",
						`设置额外工作区根失败：${(err as Error).message}`,
						`Failed to set workspace roots: ${(err as Error).message}`,
					);
				});
			return true;
		default:
			return false;
	}
}

/** 文件域处理器注册表（宿主命令总线按序尝试）。 */
export const FILE_HOST_COMMAND_HANDLERS: readonly HostCommandHandler<FileCommandSession>[] = [handleFileCommand];

/** 处理 SCM 与工作树域命令：认领返回 `true`，与本域无关返回 `false`。 */
export function handleScmCommand(msg: ClientMessage, ctx: ScmCommandContext): boolean {
	const cs = ctx.session;
	switch (msg.type) {
		case "scm_status":
			void cs.scmQuery("status", msg.reqId);
			return true;
		case "scm_history":
			void cs.scmQuery("history", msg.reqId);
			return true;
		case "scm_filediff":
			void cs.scmQuery("filediff", msg.reqId, { path: msg.path });
			return true;
		case "scm_commit":
			void cs.scmQuery("commit", msg.reqId, { hash: msg.hash });
			return true;
		case "scm_commitmsg":
			if (typeof cs.scmGenCommitMessage === "function") {
				void cs.scmGenCommitMessage(msg.reqId);
			} else {
				// 未接线 send 时不伪造回包；接线时按原格式回执失败结果。
				ctx.send?.({
					type: "scm_data",
					reqId: msg.reqId,
					kind: "commitmsg",
					ok: false,
					error: "当前引擎不支持 AI 生成提交信息（请用 pi 引擎）/ AI commit messages need the pi engine",
				});
			}
			return true;
		case "refresh_worktrees":
			void cs.sandbox?.refreshWorktreeInfo?.();
			return true;
		case "switch_worktree":
			void cs.sandbox?.switchWorktree?.(msg.path);
			return true;
		case "remove_worktree":
			void cs.sandbox?.removeWorktree?.(msg.path, msg.force);
			return true;
		default:
			return false;
	}
}

/** SCM 与工作树域处理器注册表（宿主命令总线按序尝试）。 */
export const SCM_HOST_COMMAND_HANDLERS: readonly HostCommandHandler<ScmCommandSession>[] = [handleScmCommand];

/** 处理后台服务域命令：认领返回 `true`，与本域无关返回 `false`。 */
export function handleBgServerCommand(msg: ClientMessage, ctx: BgServerCommandContext): boolean {
	const t = ctx.session.terminals;
	switch (msg.type) {
		case "kill_background_server":
			void t.killBackgroundServer(msg.port, msg.taskId);
			return true;
		case "kill_background_servers":
			void t.killAllBackgroundServers();
			return true;
		case "list_bg_servers":
			void t.listBgServers();
			return true;
		case "project_scripts":
			t.listProjectScripts?.(msg.cwd);
			return true;
		case "start_bg_script":
			t.startBgScript?.(msg.script, msg.cwd);
			return true;
		case "restart_bg_job":
			t.restartBgJob?.(msg.taskId);
			return true;
		case "set_bg_keep":
			t.setBackgroundKeep(msg.port, msg.keep);
			return true;
		case "clean_bg_leftovers":
			void t.cleanBackgroundLeftovers((msg as { minutes?: number }).minutes);
			return true;
		default:
			return false;
	}
}

/** 后台服务域处理器注册表（宿主命令总线按序尝试）。 */
export const BG_SERVER_HOST_COMMAND_HANDLERS: readonly HostCommandHandler<BgServerCommandSession>[] = [
	handleBgServerCommand,
];

/**
 * 兼容包装：保留原签名，内部统一走宿主命令总线派发。
 * 先派发沙盒域再派发文件域，保持与抽离前一致的认领顺序。
 */
export function handleFileMessage(msg: ClientMessage, cs: DispatchSession): boolean {
	const ctx = buildHostCommandContext(cs);
	if (dispatchHostCommand(msg, ctx, SANDBOX_HOST_COMMAND_HANDLERS)) return true;
	return dispatchHostCommand(msg, ctx, FILE_HOST_COMMAND_HANDLERS);
}

/** 兼容包装：保留原签名，内部统一走宿主命令总线派发。 */
export function handleScmMessage(msg: ClientMessage, cs: DispatchSession, send: (msg: ServerMessage) => void): boolean {
	return dispatchHostCommand(msg, buildHostCommandContext(cs, { send }), SCM_HOST_COMMAND_HANDLERS);
}

/** 兼容包装：保留原签名，内部统一走宿主命令总线派发。 */
export function handleBgServerMessage(msg: ClientMessage, cs: DispatchSession): boolean {
	return dispatchHostCommand(msg, buildHostCommandContext(cs), BG_SERVER_HOST_COMMAND_HANDLERS);
}
