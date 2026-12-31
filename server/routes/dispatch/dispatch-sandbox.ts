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
import type { ClientMessage } from "../../protocol.js";
import { invokeSessionCapability } from "../../domains/session-capability.js";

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
	const cs = ctx.session;
	const emitNotice = (notice: { type: string; level?: string; text?: string; textEn?: string }) => {
		if (notice.type === "notice" && typeof notice.text === "string") {
			ctx.emitNotice((notice.level as "info" | "warning" | "error") ?? "warning", notice.text, notice.textEn);
		}
	};
	switch (msg.type) {
		case "create_sandbox":
			if (typeof cs.createSandbox !== "function") {
				invokeSessionCapability(cs, "createSandbox", SANDBOX_DESC, emitNotice, () => undefined);
				return true;
			}
			// 沙盒创建末尾会 setCwd（工作区换到沙盒里），所以它在队列里占位，后续建会话排在它之后。
			void ctx.enqueueWorkspaceCommand(async () => {
				try {
					await cs.createSandbox?.({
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
			if (typeof cs.resetSandbox !== "function") {
				invokeSessionCapability(cs, "resetSandbox", SANDBOX_DESC, emitNotice, () => undefined);
				return true;
			}
			void ctx.enqueueWorkspaceCommand(() => cs.resetSandbox?.(msg.path));
			return true;
		case "persist_sandbox":
			if (typeof cs.persistSandbox !== "function") {
				invokeSessionCapability(cs, "persistSandbox", SANDBOX_DESC, emitNotice, () => undefined);
				return true;
			}
			void ctx.enqueueWorkspaceCommand(() => cs.persistSandbox?.(msg.path));
			return true;
		case "promote_sandbox":
			if (typeof cs.promoteSandbox !== "function") {
				invokeSessionCapability(cs, "promoteSandbox", SANDBOX_DESC, emitNotice, () => undefined);
				return true;
			}
			void ctx.enqueueWorkspaceCommand(() => cs.promoteSandbox?.(msg.targetPath, msg.path, msg.switchToTarget));
			return true;
		case "diff_sandbox": {
			const res = invokeSessionCapability(cs, "diffSandbox", SANDBOX_DESC, emitNotice, (fn) =>
				fn.call(cs, msg.path, msg.requestId),
			);
			if (res.supported) void res.result;
			return true;
		}
		case "apply_sandbox_to_source": {
			const res = invokeSessionCapability(cs, "applySandboxToSource", SANDBOX_DESC, emitNotice, (fn) =>
				fn.call(cs, msg.path, msg.expectedRevision),
			);
			if (res.supported) void res.result;
			return true;
		}
		case "destroy_sandbox": {
			const res = invokeSessionCapability(cs, "destroySandbox", SANDBOX_DESC, emitNotice, (fn) =>
				fn.call(cs, msg.path),
			);
			if (res.supported) void res.result;
			return true;
		}
		default:
			return false;
	}
}

/** 沙盒域处理器注册表（宿主命令总线按序尝试）。 */
export const SANDBOX_HOST_COMMAND_HANDLERS: readonly HostCommandHandler<SandboxCommandSession>[] = [
	handleSandboxMessage,
];
