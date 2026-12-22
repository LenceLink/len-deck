export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const WORKSPACE_UPLOAD_DEFAULT_MB = 2048;
export const WORKSPACE_UPLOAD_MAX_MB = 2048;
export const TASK_REPORT_UPLOAD_JSON_BYTES = 128 * 1024;
export interface UploadLimits {
	chatUploadMaxMb?: number;
	workspaceUploadMaxMb?: number;
	folderUploadMaxMb?: number;
}
/** 规范化上传上限（MB）：默认上限 100 MB；工作区 HTTP 流式上传可传 maxMb=2048。 */
export function normalizeUploadMaxMb(value: unknown, fallback: number, maxMb = 100): number {
	return typeof value === "number" && Number.isFinite(value)
		? Math.max(1, Math.min(maxMb, Math.floor(value)))
		: fallback;
}
export function uploadLimitBytes(settings: UploadLimits, kind: "chat" | "workspace" | "folder"): number {
	const defaults = { chat: 20, workspace: WORKSPACE_UPLOAD_DEFAULT_MB, folder: 32 };
	const caps = { chat: 100, workspace: WORKSPACE_UPLOAD_MAX_MB, folder: 100 };
	return normalizeUploadMaxMb(settings[`${kind}UploadMaxMb`], defaults[kind], caps[kind]) * 1024 * 1024;
}
export const MAX_UPLOAD_BASE64_CHARS = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4;
export const WS_MAX_PAYLOAD_BYTES = MAX_UPLOAD_BASE64_CHARS + 1024 * 1024;

export function isUploadDataTooLong(dataLength: number, capBytes: number = MAX_UPLOAD_BYTES): boolean {
	return dataLength > Math.ceil(capBytes / 3) * 4;
}
