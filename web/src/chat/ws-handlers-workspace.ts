import { CANVAS_LIST_EVENT } from "../canvas-mentions";
import { receiveCompactedMessages } from "../compacted-history-state";
import { receiveTurnDiff } from "../turn-diff-state";
import { openFilePreview, openFolderInBrowser } from "../file-preview-bridge";
import { handleNativeCliEvent, resolveNativeCliControlResult } from "../native-cli-events";
import { dispatchRemoteSshMessage } from "../remote-ssh-client";
import type { ServerMessage } from "../types";
import type { WsMessageHandler } from "./ws-dispatch-types";

type MsgOf<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

const handleRemoteSsh: WsMessageHandler = (raw) => {
	dispatchRemoteSshMessage(
		raw as Extract<
			ServerMessage,
			{
				type:
					| "remote_ssh_probe_result"
					| "remote_ssh_list_dir_result"
					| "remote_ssh_install_result"
					| "remote_ssh_profiles_result";
			}
		>,
	);
};

export const workspaceWsHandlers: Record<string, WsMessageHandler> = {
	sandbox_diff: (raw, ctx) => {
		ctx.dispatch({ type: "sandbox_diff", diff: (raw as MsgOf<"sandbox_diff">).diff });
	},

	files: (raw, ctx) => {
		ctx.dispatch({ type: "files", files: raw as MsgOf<"files"> });
	},

	canvas_list_result: (raw) => {
		window.dispatchEvent(new CustomEvent(CANVAS_LIST_EVENT, { detail: raw }));
	},

	file_upload_result: (raw) => {
		window.dispatchEvent(new CustomEvent("pi:file-upload-result", { detail: raw }));
	},

	file_changed: (raw, ctx) => {
		ctx.dispatch({ type: "file_changed", path: (raw as MsgOf<"file_changed">).path });
	},

	file_content: (raw, ctx) => {
		ctx.dispatch({ type: "file_content", content: raw as MsgOf<"file_content"> });
	},

	open_path_result: (raw) => {
		const msg = raw as MsgOf<"open_path_result">;
		// 服务端解析 Markdown 链接目标后，文件打开预览，目录切到右侧文件面板对应路径
		if (msg.kind === "file") {
			const lineMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(msg.path);
			const cleanPath = lineMatch ? msg.path.slice(0, lineMatch.index) : msg.path;
			const startLine = lineMatch ? Number(lineMatch[1]) : undefined;
			const endLine = lineMatch?.[2] ? Number(lineMatch[2]) : undefined;
			openFilePreview({ path: cleanPath, name: msg.name, startLine, endLine });
		} else if (msg.kind === "dir") {
			if (!openFolderInBrowser(msg.path)) {
				window.dispatchEvent(new CustomEvent("pi-open-dir", { detail: { path: msg.path } }));
			}
		}
	},

	scm_data: (raw, ctx) => {
		ctx.dispatch({ type: "scm_data", data: raw });
	},

	search_files_result: (raw, ctx) => {
		const msg = raw as MsgOf<"search_files_result">;
		ctx.dispatch({
			type: "file_search_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				results: msg.results,
				truncated: msg.truncated,
			},
		});
	},

	session_search_results: (raw, ctx) => {
		const msg = raw as MsgOf<"session_search_results">;
		ctx.dispatch({
			type: "session_search_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				results: msg.results,
			},
		});
	},

	scm_changed: (_raw, ctx) => {
		ctx.dispatch({ type: "scm_changed" });
	},

	path_completions: (raw, ctx) => {
		ctx.dispatch({ type: "path_completions", completions: (raw as MsgOf<"path_completions">).completions });
	},

	compacted_messages_result: (raw) => {
		receiveCompactedMessages(raw as MsgOf<"compacted_messages_result">);
	},

	turn_diff_result: (raw) => {
		receiveTurnDiff(raw as MsgOf<"turn_diff_result">);
	},

	native_cli_event: (raw) => {
		handleNativeCliEvent(raw as MsgOf<"native_cli_event">);
	},

	terminal_cli_control_result: (raw) => {
		resolveNativeCliControlResult(raw as MsgOf<"terminal_cli_control_result">);
	},

	terminal_cli_paste_result: (raw, ctx) => {
		ctx.dispatch({ type: "terminal_cli_paste_result", result: raw as MsgOf<"terminal_cli_paste_result"> });
	},

	terminal_output: (raw, ctx) => {
		const msg = raw as MsgOf<"terminal_output">;
		ctx.bridgeRef.current.write(
			msg.conversationId ?? "",
			msg.terminalId,
			msg.data,
			msg.reset,
			msg.ownerKind ?? "client",
		);
	},

	terminal_exit: (raw, ctx) => {
		const msg = raw as MsgOf<"terminal_exit">;
		ctx.dispatch({
			type: "terminal_exit",
			conversationId: msg.conversationId,
			ownerKind: msg.ownerKind,
			terminalId: msg.terminalId,
			exitCode: msg.exitCode,
		});
	},

	terminal_list: (raw, ctx) => {
		const msg = raw as MsgOf<"terminal_list">;
		ctx.bridgeRef.current.reconcile(msg.conversationId ?? ctx.chatApi.current.chat.activeConversationId, msg.terminals);
		ctx.dispatch({
			type: "terminal_list",
			conversationId: msg.conversationId,
			terminals: msg.terminals,
		});
	},

	remote_ssh_probe_result: handleRemoteSsh,
	remote_ssh_list_dir_result: handleRemoteSsh,
	remote_ssh_install_result: handleRemoteSsh,
	remote_ssh_profiles_result: handleRemoteSsh,
};
