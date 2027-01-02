import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { getClientId } from "../chat/chat-storage";
import { subscribeNotificationClicks } from "../notify";
import { opaquePortalEnvironment } from "../portal-environment";
import { formatSessionHash, parseSessionHash } from "../session-url";
import {
	consumeMobileNotificationTarget,
	hasPendingMobileNotificationTarget,
	isMobileRuntime,
	MOBILE_NOTIFICATION_OPEN,
	mobileNotificationRequest,
	type MobileNotificationTarget,
} from "../mobile-runtime";
import type { ClientMessage } from "../types";

/**
 * 安全更新地址栏 URL/hash：
 * 在无 `allow-same-origin` 的沙箱门户（opaque origin）内调用 `history.replaceState`
 * 会抛出 SecurityError 触发全局错误边界；改为通过父 wrapper 的 `device-session-hash`
 * postMessage 通道同步会话 hash，普通环境也做 try/catch 兜底。
 */
function safeReplaceHistoryUrl(url: string): void {
	if (opaquePortalEnvironment || window.location.origin === "null") {
		const hashIdx = url.indexOf("#");
		const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
		const sessionHashMatch = /^#s=[a-zA-Z0-9_-]{1,256}/.exec(hash);
		if (sessionHashMatch) {
			try {
				window.parent.postMessage({ type: "device-session-hash", hash: sessionHashMatch[0] }, "*");
			} catch {}
		}
		return;
	}
	try {
		window.history.replaceState(null, "", url);
	} catch {}
}

/**
 * 服务端「未找到会话」通知的两种语言前缀：用来识别回滚时机，属数据而非界面文案，
 * 所以用正则字面量表达（通知由服务端按自己的语言发出，前端只做匹配、不展示匹配结果）。
 */
const SESSION_NOT_FOUND_RE = /未找到会话|[Ss]ession not found/;

/** 搜索跳转目标（全局搜索点一条结果时写入，15s 后自动清空） */
export interface SearchJump {
	path: string;
	role: string;
	timestamp: number;
}

/** 正在等待由 URL hash 触发的 switch_session 落地状态 */
export interface AwaitingHashSession {
	/** hash 指定要切换的目标会话 ID */
	target: string;
	/** 发出 switch_session 时当前活跃会话 ID，用来识别用户是否在等待期间切到了其他/新会话 */
	fromSessionId: string;
}

/** 两个会话 ID 是否指向同一会话（兼容前缀/子串形式） */
export function isSameSessionId(a: string, b: string): boolean {
	if (!a || !b) return false;
	return a === b || a.includes(b) || b.includes(a);
}

/**
 * 核对「正在等待 hash 触发的 switch_session 落地」状态：
 * - 命中目标会话：等待完成，放行 hash 同步；
 * - 活跃会话已变更为除原会话外的其他会话（如用户主动新建或切换了会话）：取消过期等待并放行新会话回写 hash；
 * - 仍停留在发起跳转时的原会话：继续等待，避免提前把目标 hash 覆写回旧会话。
 */
export function reconcileAwaitingHashSession(
	awaiting: AwaitingHashSession | null,
	activeSessionId: string,
): { nextAwaiting: AwaitingHashSession | null; shouldHoldHash: boolean; cancelled: boolean } {
	if (!awaiting) {
		return { nextAwaiting: null, shouldHoldHash: false, cancelled: false };
	}
	if (isSameSessionId(activeSessionId, awaiting.target)) {
		return { nextAwaiting: null, shouldHoldHash: false, cancelled: false };
	}
	if (activeSessionId && awaiting.fromSessionId && !isSameSessionId(activeSessionId, awaiting.fromSessionId)) {
		return { nextAwaiting: null, shouldHoldHash: false, cancelled: true };
	}
	return { nextAwaiting: awaiting, shouldHoldHash: true, cancelled: false };
}

/** URL hash 跳转目标（#session=…&message=… 解析而来） */
export interface UrlJump {
	sessionId: string;
	messageId: string;
}

/** 入参全部由 App.tsx 注入：本 hook 不反向依赖入口组件 */
export interface AppLocationSyncParams {
	/** 引擎是否就绪（未就绪时 hash 里的会话先挂起，等就绪再切） */
	ready: boolean;
	/** 当前活跃会话 ID */
	activeSessionId: string;
	/** 当前 notice 列表，用于识别「未找到会话」并回滚 hash（依赖数组直接用该引用，与原实现一致） */
	notices: { text: string }[];
	/** 向服务端发送协议消息（switch_session / 移动端通知打开） */
	send: (msg: ClientMessage) => void;
	/** 全局 Notice 推送（通知目标失效时给 warning） */
	pushNotice: (level: "info" | "warning" | "error", text: string) => void;
	/** 切换主视图（跳转会话时切回 chat） */
	setView: (view: "chat" | "devices") => void;
	/** 设置当前打开的群组（通知点击 / 跳转会话时清空） */
	setActiveGroupId: Dispatch<SetStateAction<string | null>>;
}

export interface AppLocationSyncResult {
	searchJump: SearchJump | null;
	setSearchJump: Dispatch<SetStateAction<SearchJump | null>>;
	urlJump: UrlJump | null;
	setUrlJump: Dispatch<SetStateAction<UrlJump | null>>;
}

export function useAppLocationSync({
	ready,
	activeSessionId,
	notices,
	send,
	pushNotice,
	setView,
	setActiveGroupId,
}: AppLocationSyncParams): AppLocationSyncResult {
	const [searchJump, setSearchJump] = useState<SearchJump | null>(null);
	useEffect(() => {
		if (!searchJump) return;
		const timer = setTimeout(() => setSearchJump(null), 15_000);
		return () => clearTimeout(timer);
	}, [searchJump]);

	const [urlJump, setUrlJump] = useState<UrlJump | null>(null);
	const pendingHashSessionRef = useRef<string | null>(null);
	const awaitingHashSessionRef = useRef<AwaitingHashSession | null>(null);
	// 事件回调里读 ref 拿最新值，避免闭包捕获旧 state
	const activeSessionIdRef = useRef(activeSessionId);
	activeSessionIdRef.current = activeSessionId;
	const readyRef = useRef(ready);
	readyRef.current = ready;

	useEffect(() => {
		const applyFromLocation = () => {
			if (hasPendingMobileNotificationTarget()) return;
			const parsed = parseSessionHash(window.location.hash);
			if (!parsed) return;
			if (parsed.messageId) {
				setUrlJump({ sessionId: parsed.sessionId, messageId: parsed.messageId });
			} else {
				setUrlJump(null);
			}
			if (!readyRef.current || !activeSessionIdRef.current) {
				pendingHashSessionRef.current = parsed.sessionId;
			} else {
				const isAlreadyActive = isSameSessionId(activeSessionIdRef.current, parsed.sessionId);
				if (!isAlreadyActive) {
					awaitingHashSessionRef.current = {
						target: parsed.sessionId,
						fromSessionId: activeSessionIdRef.current,
					};
					setView("chat");
					send({ type: "switch_session", path: "", sessionId: parsed.sessionId });
				}
			}
		};
		applyFromLocation();
		window.addEventListener("hashchange", applyFromLocation);
		window.addEventListener("popstate", applyFromLocation);
		const unsubscribeNotifications = subscribeNotificationClicks((url) => {
			safeReplaceHistoryUrl(url);
			setActiveGroupId(null);
			setView("chat");
			applyFromLocation();
		});
		return () => {
			window.removeEventListener("hashchange", applyFromLocation);
			window.removeEventListener("popstate", applyFromLocation);
			unsubscribeNotifications();
		};
	}, [send]);

	const lastMobileNotificationRef = useRef<string | null>(null);
	useEffect(() => {
		if (!isMobileRuntime() || !ready) return;
		const open = (event?: Event) => {
			const target =
				consumeMobileNotificationTarget() ??
				((event as CustomEvent | undefined)?.detail as MobileNotificationTarget | undefined);
			if (!target || (target.eventId && target.eventId === lastMobileNotificationRef.current)) return;
			const request = mobileNotificationRequest(target, getClientId());
			if (!request) {
				pushNotice("warning", "The notification no longer identifies an open conversation.");
				return;
			}
			lastMobileNotificationRef.current = target.eventId;
			pendingHashSessionRef.current = null;
			awaitingHashSessionRef.current = null;
			setUrlJump(null);
			setActiveGroupId(null);
			setView("chat");
			const localUrl = new URL(window.location.href);
			localUrl.searchParams.delete("token");
			localUrl.searchParams.delete("view");
			localUrl.hash = "";
			safeReplaceHistoryUrl(localUrl.href);
			send(request);
		};
		window.addEventListener(MOBILE_NOTIFICATION_OPEN, open);
		open();
		return () => window.removeEventListener(MOBILE_NOTIFICATION_OPEN, open);
	}, [ready, pushNotice, send]);

	useEffect(() => {
		const awaiting = awaitingHashSessionRef.current;
		if (!awaiting) return;
		const notFound = notices.some((n) => n.text.includes(awaiting.target) && SESSION_NOT_FOUND_RE.test(n.text));
		if (notFound) {
			awaitingHashSessionRef.current = null;
			setUrlJump(null);
			if (activeSessionId) {
				const nextHash = formatSessionHash({ sessionId: activeSessionId });
				if (window.location.hash !== nextHash) {
					safeReplaceHistoryUrl(`${window.location.pathname}${window.location.search}${nextHash}`);
				}
			}
		}
	}, [notices, activeSessionId]);

	useEffect(() => {
		if (!ready || !activeSessionId) return;
		if (pendingHashSessionRef.current) {
			const wantSid = pendingHashSessionRef.current;
			pendingHashSessionRef.current = null;
			const isAlreadyActive = isSameSessionId(wantSid, activeSessionId);
			setActiveGroupId(null);
			setView("chat");
			if (!isAlreadyActive) {
				awaitingHashSessionRef.current = { target: wantSid, fromSessionId: activeSessionId };
				send({ type: "switch_session", path: "", sessionId: wantSid });
				return;
			}
		}
		const reconciled = reconcileAwaitingHashSession(awaitingHashSessionRef.current, activeSessionId);
		awaitingHashSessionRef.current = reconciled.nextAwaiting;
		if (reconciled.cancelled) {
			setUrlJump(null);
		}
		if (reconciled.shouldHoldHash) {
			return;
		}
		const currentParsed = parseSessionHash(window.location.hash);
		const keepMsgId = currentParsed?.sessionId === activeSessionId ? currentParsed.messageId : undefined;
		const nextHash = formatSessionHash({
			sessionId: activeSessionId,
			...(keepMsgId ? { messageId: keepMsgId } : {}),
		});
		if (window.location.hash !== nextHash) {
			safeReplaceHistoryUrl(`${window.location.pathname}${window.location.search}${nextHash}`);
		}
	}, [ready, activeSessionId, send]);

	return { searchJump, setSearchJump, urlJump, setUrlJump };
}
