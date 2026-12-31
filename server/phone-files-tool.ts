import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { PHONE_FILES_TOOL_NAME } from "../shared/tool-names.js";
import { PHONE_FILES_APPROVAL_GROUPS, phoneFilesOpRulePattern } from "../shared/phone-approval-groups.js";

export { PHONE_FILES_APPROVAL_GROUPS, phoneFilesOpRulePattern };
import { formatPhoneCallResult, normalizePhoneCallTimeoutMs, type PhoneCallResult } from "./phone-tool.js";

/** `op` 的枚举：与手机壳的 `files_*` 桥一一对应。 */
export const PHONE_FILES_OPS = ["roots", "list", "read", "write", "mkdir", "delete", "rename"] as const;

type PhoneFilesOp = (typeof PHONE_FILES_OPS)[number];

/** 只读档：查看授权目录、列目录、读文件，不会改变手机文件。 */
export const PHONE_FILES_READ_OPS = ["roots", "list", "read"] as const;

/** 修改档：写文件、新建目录、删除、重命名，每次都要用户审批（按 `PHONE_FILES_APPROVAL_GROUPS` 分档）。 */
export const PHONE_FILES_CONTROL_OPS = ["write", "mkdir", "delete", "rename"] as const;

const PHONE_FILES_ARG_KEYS = ["root", "path", "content", "append", "newName", "maxBytes"] as const;

export function collectPhoneFilesArgs(params: Record<string, unknown>): Record<string, unknown> {
	const args: Record<string, unknown> = {};
	for (const key of PHONE_FILES_ARG_KEYS) {
		if (params[key] !== undefined) args[key] = params[key];
	}
	return args;
}

export function formatPhoneFilesError(op: string, error: string): string {
	return [
		`phone_files "${op}" failed: ${error}`,
		`phone_files "${op}" 失败：${error}`,
		'Next: op:"roots" lists authorized folders. If it is empty, ask the user to add one in the phone app: Settings → Phone files.',
		'下一步：op:"roots" 会列出已授权目录；为空就请用户在手机 App 的「设置 → 手机文件」里添加目录，不要反复重试。',
	].join("\n");
}

export function makePhoneFilesTool(
	clientSession: {
		phoneCall: (
			req: { op: string; args?: Record<string, unknown>; timeoutMs: number },
			sig: { aborted?: boolean },
			conversationId?: string,
		) => Promise<PhoneCallResult>;
	},
	ownerId?: string,
): ToolDefinition {
	return {
		name: PHONE_FILES_TOOL_NAME,
		label: "Phone files",
		description:
			"Browse and edit files in folders the user explicitly authorized on this Android phone through the Storage Access Framework. Read ops (roots/list/read) run freely; write/mkdir/delete/rename each prompt the user for approval first.",
		promptSnippet: "read and edit files in user-authorized Android phone folders (SAF)",
		promptGuidelines: [
			"Use phone_files only when the user asks to work with files on their phone; call roots first and use the returned root id and relative paths.",
			"If roots is empty, ask the user to add a folder in the phone app under Settings → Phone files; do not guess a root id.",
			"Read ops (roots/list/read) are free; write, mkdir, delete and rename each need the user's approval.",
			"Read a file before overwriting it, and prefer append when adding to an existing file.",
			"Do not use phone_files for large binary files; use the attachment upload flow instead.",
		],
		parameters: Type.Object({
			op: Type.Unsafe<PhoneFilesOp>({
				type: "string",
				enum: [...PHONE_FILES_OPS],
				description:
					"roots | list(root?,path?) | read(root,path,maxBytes?) | write(root,path,content,append?) | mkdir(root,path) | delete(root,path) | rename(root,path,newName)",
			}),
			root: Type.Optional(Type.String()),
			path: Type.Optional(Type.String()),
			content: Type.Optional(Type.String()),
			append: Type.Optional(Type.Boolean()),
			newName: Type.Optional(Type.String()),
			maxBytes: Type.Optional(Type.Number()),
			timeoutMs: Type.Optional(Type.Number()),
		}),
		execute: async (_id: string, params: unknown, signal: AbortSignal | undefined): Promise<unknown> => {
			const p = (params ?? {}) as Record<string, unknown>;
			const op = typeof p.op === "string" ? p.op.trim() : "";
			if (!op) {
				throw new Error(
					'phone_files requires a non-empty `op` (e.g. "roots", "list").\nphone_files 需要非空的 op（如 roots/list）。',
				);
			}
			const args = collectPhoneFilesArgs(p);
			const resolved = await clientSession.phoneCall(
				{ op: `files_${op}`, args, timeoutMs: normalizePhoneCallTimeoutMs(p.timeoutMs) },
				{ aborted: signal?.aborted },
				ownerId,
			);
			if (!resolved.ok) throw new Error(formatPhoneFilesError(op, resolved.error));
			return {
				content: [{ type: "text", text: formatPhoneCallResult(resolved.result) }],
				details: { op, args, result: resolved.result },
			} as never;
		},
	} as unknown as ToolDefinition;
}
