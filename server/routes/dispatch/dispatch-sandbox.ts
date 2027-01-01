/**
 * 沙盒域消息处理（架构重构 10.2b 宿主命令总线单域试点）。
 *
 * 从 `dispatch-files.ts` 原样迁出 7 个沙盒命令，行为保持不变：
 *   - 会改工作区绑定的命令（create / reset / persist / promote）照旧进工作区命令队列，
 *     与 `set_cwd` / `new_chat` 共享同一条按会话 FIFO 链；
 *   - `diff_sandbox` / `apply_sandbox_to_source` / `destroy_sandbox` 只读或自管生命周期，直接派发。
 *
 * 差异仅在依赖面：处理器只吃 `HostCommandContext`（宿主命令总线）而非胖契约 `DispatchSession`。
 */

import type {
	HostCommandContext,
	HostCommandHandler,
	HostCommandSession,
} from "../../contracts/host-command-context.js";
import type { SandboxSession } from "../../contracts/session-slices.js";
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import { buildUnsupportedCapabilityNotice } from "../../domains/session-capability.js";

const SANDBOX_DESC = {
	capability: "sandboxes",
	code: "sandboxes",
	labelZh: "沙盒工作区",
	labelEn: "sandbox workspaces",
} as const;

/** 沙盒域会话切片：只声明本域真正用到的能力。 */
export type SandboxCommandSession = SandboxSession & HostCommandSession;

/** 沙盒域宿主命令上下文。 */
export type SandboxCommandContext = HostCommandContext<SandboxCommandSession>;

/** 处理沙盒域命令：认领返回 `true`，与本域无关返回 `false`。 */
export function handleSandboxMessage(msg: ClientMessage, ctx: SandboxCommandContext): boolean {
	const sandbox = ctx.session.sandbox;
	const emitUnsupported = () => {
		const notice: ServerMessage = buildUnsupportedCapabilityNotice(SANDBOX_DESC);
		if (notice.type === "notice") {
			ctx.emitNotice(notice.level, notice.text, notice.textEn);
		}
	};
	switch (msg.type) {
		case "create_sandbox":
			if (!sandbox) {
				emitUnsupported();
				return true;
			}
			// 沙盒创建末尾会 setCwd（工作区换到沙盒里），所以它在队列里占位，后续建会话排在它之后。
			void ctx.enqueueWorkspaceCommand(async () => {
				try {
					await sandbox.create({
						name: msg.name,
						sourcePath: msg.sourcePath,
						ephemeral: msg.ephemeral,
					});
				} catch (err) {
					ctx.emitNotice(
						"error",
						`创建沙盒失败：${(err as Error).message}`,
						`Failed to create sandbox: ${(err as Error).message}`,
					);
				}
			});
			return true;
		case "reset_sandbox":
			if (!sandbox) {
				emitUnsupported();
				return true;
			}
			void ctx.enqueueWorkspaceCommand(() => sandbox.reset(msg.path));
			return true;
		case "persist_sandbox":
			if (!sandbox) {
				emitUnsupported();
				return true;
			}
			void ctx.enqueueWorkspaceCommand(() => sandbox.persist(msg.path));
			return true;
		case "promote_sandbox":
			if (!sandbox) {
				emitUnsupported();
				return true;
			}
			void ctx.enqueueWorkspaceCommand(() => sandbox.promote(msg.targetPath, msg.path, msg.switchToTarget));
			return true;
		case "diff_sandbox":
			if (!sandbox) {
				emitUnsupported();
				return true;
			}
			void sandbox.diff(msg.path, msg.requestId);
			return true;
		case "apply_sandbox_to_source":
			if (!sandbox) {
				emitUnsupported();
				return true;
			}
			void sandbox.applyToSource(msg.path, msg.expectedRevision);
			return true;
		case "destroy_sandbox":
			if (!sandbox) {
				emitUnsupported();
				return true;
			}
			void sandbox.destroy(msg.path);
			return true;
		default:
			return false;
	}
}

/** 沙盒域处理器注册表（宿主命令总线按序尝试）。 */
export const SANDBOX_HOST_COMMAND_HANDLERS: readonly HostCommandHandler<SandboxCommandSession>[] = [
	handleSandboxMessage,
];
