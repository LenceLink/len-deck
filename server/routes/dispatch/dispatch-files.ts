/** 文件 / SCM / 后台服务域消息处理。 */
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import type { DispatchSession } from "../../engine-service.js";
import { runWorkspaceCommand } from "../../workspace-queue.js";

export function handleFileMessage(msg: ClientMessage, cs: DispatchSession): boolean {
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
			void (
				cs as unknown as {
					openPath?: (p: string) => Promise<void>;
					files?: { openPath?: (p: string) => Promise<void> };
				}
			).openPath?.(msg.path);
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
				void runWorkspaceCommand(cs, async () => {
					try {
						await cs.makeDir(msg.path, true);
					} catch (err) {
						cs.emitNotice(
							"error",
							`创建目录失败：${(err as Error).message}`,
							`Failed to create directory: ${(err as Error).message}`,
						);
					}
				});
			} else void cs.makeDir(msg.path, false);
			return true;
		case "set_cwd":
			// 入队（见 workspace-queue）：后续工作区命令（建会话 / 切会话）会等它落定，不会拿旧 cwd 开工。
			void runWorkspaceCommand(cs, async () => {
				try {
					await cs.setCwd(msg.path);
				} catch (err) {
					cs.emitNotice(
						"error",
						`切换工作目录失败：${(err as Error).message}`,
						`Failed to switch workspace: ${(err as Error).message}`,
					);
				}
			});
			return true;
		case "set_workspace_roots":
			// 纳入工作区命令队列，确保在 set_cwd 落定后再针对目标工作目录保存额外根目录
			void runWorkspaceCommand(cs, async () => {
				try {
					await cs.setWorkspaceRoots(msg.roots);
				} catch (err) {
					cs.emitNotice(
						"error",
						`设置额外工作区根失败：${(err as Error).message}`,
						`Failed to set workspace roots: ${(err as Error).message}`,
					);
				}
			});
			return true;
		case "create_sandbox":
			// 沙盒创建末尾会 setCwd（工作区换到沙盒里），所以它在队列里占位，后续建会话排在它之后。
			void runWorkspaceCommand(cs, async () => {
				try {
					await cs.createSandbox?.({
						name: msg.name,
						sourcePath: msg.sourcePath,
						ephemeral: msg.ephemeral,
					});
				} catch (err) {
					cs.emitNotice(
						"error",
						`创建沙盒失败：${(err as Error).message}`,
						`Failed to create sandbox: ${(err as Error).message}`,
					);
				}
			});
			return true;
		case "reset_sandbox":
			void runWorkspaceCommand(cs, () => cs.resetSandbox?.(msg.path));
			return true;
		case "persist_sandbox":
			void runWorkspaceCommand(cs, () => cs.persistSandbox?.(msg.path));
			return true;
		case "promote_sandbox":
			void runWorkspaceCommand(cs, () => cs.promoteSandbox?.(msg.targetPath, msg.path, msg.switchToTarget));
			return true;
		case "diff_sandbox":
			void cs.diffSandbox?.(msg.path, msg.requestId);
			return true;
		case "apply_sandbox_to_source":
			void cs.applySandboxToSource?.(msg.path, msg.expectedRevision);
			return true;
		case "destroy_sandbox":
			void cs.destroySandbox?.(msg.path);
			return true;
		default:
			return false;
	}
}

export function handleScmMessage(msg: ClientMessage, cs: DispatchSession, send: (msg: ServerMessage) => void): boolean {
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
				send({
					type: "scm_data",
					reqId: msg.reqId,
					kind: "commitmsg",
					ok: false,
					error: "当前引擎不支持 AI 生成提交信息（请用 pi 引擎）/ AI commit messages need the pi engine",
				});
			}
			return true;
		case "refresh_worktrees":
			void cs.refreshWorktreeInfo?.();
			return true;
		case "switch_worktree":
			void cs.switchWorktree?.(msg.path);
			return true;
		case "remove_worktree":
			void cs.removeWorktree?.(msg.path, msg.force);
			return true;
		default:
			return false;
	}
}

export function handleBgServerMessage(msg: ClientMessage, cs: DispatchSession): boolean {
	switch (msg.type) {
		case "kill_background_server":
			void cs.killBackgroundServer(msg.port, msg.taskId);
			return true;
		case "kill_background_servers":
			void cs.killAllBackgroundServers();
			return true;
		case "list_bg_servers":
			void cs.listBgServers();
			return true;
		case "project_scripts":
			cs.listProjectScripts?.(msg.cwd);
			return true;
		case "start_bg_script":
			cs.startBgScript?.(msg.script, msg.cwd);
			return true;
		case "restart_bg_job":
			cs.restartBgJob?.(msg.taskId);
			return true;
		case "set_bg_keep":
			cs.setBackgroundKeep(msg.port, msg.keep);
			return true;
		case "clean_bg_leftovers":
			void cs.cleanBackgroundLeftovers((msg as { minutes?: number }).minutes);
			return true;
		default:
			return false;
	}
}
