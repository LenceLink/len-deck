/** 输入框草稿的 localStorage 读写纯 helper（不依赖 React，便于单测）；服务端 draft_update 同步仍由调用方负责 */

/** 草稿文本上限：超出部分直接截断，避免超长草稿塞爆 localStorage */
export const DRAFT_TEXT_CAP = 20000;

/** 全局（无会话）草稿的本地键 */
export const GLOBAL_DRAFT_LOCAL_KEY = "pi-web-ui:composer-draft:__global__";

/** 读取本地草稿；格式不合法（缺 text/ts、类型不符、JSON 损坏）一律视为不存在 */
export function readLocalDraft(key: string): { text: string; ts: number } | null {
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return null;
		const o = JSON.parse(raw) as { text?: unknown; ts?: unknown };
		if (typeof o.text !== "string" || !o.text || typeof o.ts !== "number") return null;
		return { text: o.text.slice(0, DRAFT_TEXT_CAP), ts: o.ts };
	} catch {
		return null;
	}
}

/**
 * 写入本地草稿（空内容则清除）。
 * @param syncServer 为真时额外向服务端发 `draft_update`（群聊或跨会话保留草稿时由调用方传 false 关闭）
 */
export function persistLocalDraft(
	sid: string,
	localKey: string,
	text: string,
	ts: number,
	syncServer: boolean,
	appSend: (msg: { type: "draft_update"; sessionId: string; text: string; ts: number }) => unknown,
): void {
	const capped = text.slice(0, DRAFT_TEXT_CAP);
	try {
		if (capped.trim()) localStorage.setItem(localKey, JSON.stringify({ text: capped, ts }));
		else localStorage.removeItem(localKey);
	} catch {}
	if (syncServer) appSend({ type: "draft_update", sessionId: sid, text: capped, ts });
}
