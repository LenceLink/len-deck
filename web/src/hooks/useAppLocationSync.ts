import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { getClientId } from "../chat/chat-storage";
import { subscribeNotificationClicks } from "../notify";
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
	const awaitingHashSessionRef = useRef<string | null>(null);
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
				const isAlreadyActive =
					activeSessionIdRef.current === parsed.sessionId ||
					(activeSessionIdRef.current &&
						parsed.sessionId &&
						(activeSessionIdRef.current.includes(parsed.sessionId) ||
							parsed.sessionId.includes(activeSessionIdRef.current)));
				if (!isAlreadyActive) {
					awaitingHashSessionRef.current = parsed.sessionId;
					setView("chat");
					send({ type: "switch_session", path: "", sessionId: parsed.sessionId });
				}
			}
		};
		applyFromLocation();
		window.addEventListener("hashchange", applyFromLocation);
		window.addEventListener("popstate", applyFromLocation);
		const unsubscribeNotifications = subscribeNotificationClicks((url) => {
			window.history.replaceState(null, "", url);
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
			window.history.replaceState(null, "", localUrl.href);
			send(request);
		};
		window.addEventListener(MOBILE_NOTIFICATION_OPEN, open);
		open();
		return () => window.removeEventListener(MOBILE_NOTIFICATION_OPEN, open);
	}, [ready, pushNotice, send]);

	useEffect(() => {
		const awaiting = awaitingHashSessionRef.current;
		if (!awaiting) return;
		const notFound = notices.some((n) => n.text.includes(awaiting) && SESSION_NOT_FOUND_RE.test(n.text));
		if (notFound) {
			awaitingHashSessionRef.current = null;
			setUrlJump(null);
			if (activeSessionId) {
				const nextHash = formatSessionHash({ sessionId: activeSessionId });
				if (window.location.hash !== nextHash) {
					window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${nextHash}`);
				}
			}
		}
	}, [notices, activeSessionId]);

	useEffect(() => {
		if (!ready || !activeSessionId) return;
		if (pendingHashSessionRef.current) {
			const wantSid = pendingHashSessionRef.current;
			pendingHashSessionRef.current = null;
			const isAlreadyActive =
				wantSid === activeSessionId ||
				(wantSid && activeSessionId && (wantSid.includes(activeSessionId) || activeSessionId.includes(wantSid)));
			setActiveGroupId(null);
			setView("chat");
			if (!isAlreadyActive) {
				awaitingHashSessionRef.current = wantSid;
				send({ type: "switch_session", path: "", sessionId: wantSid });
				return;
			}
		}
		if (awaitingHashSessionRef.current) {
			const matchesAwaiting =
				activeSessionId === awaitingHashSessionRef.current ||
				(activeSessionId &&
					awaitingHashSessionRef.current &&
					(activeSessionId.includes(awaitingHashSessionRef.current) ||
						awaitingHashSessionRef.current.includes(activeSessionId)));
			if (matchesAwaiting) {
				awaitingHashSessionRef.current = null;
			} else {
				return;
			}
		}
		const currentParsed = parseSessionHash(window.location.hash);
		const keepMsgId = currentParsed?.sessionId === activeSessionId ? currentParsed.messageId : undefined;
		const nextHash = formatSessionHash({
			sessionId: activeSessionId,
			...(keepMsgId ? { messageId: keepMsgId } : {}),
		});
		if (window.location.hash !== nextHash) {
			window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${nextHash}`);
		}
	}, [ready, activeSessionId, send]);

	return { searchJump, setSearchJump, urlJump, setUrlJump };
}
