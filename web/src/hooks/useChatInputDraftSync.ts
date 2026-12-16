import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { detectTouchFirstDevice } from "../touch-device";
import { getLastSessionSwitchTime } from "../composer-bridge";
import { selectDraftToRestore, shouldPreserveDraftOnSwitch } from "../composer-draft";
import { setGoalCompose } from "../goal-compose";
import { DRAFT_TEXT_CAP, GLOBAL_DRAFT_LOCAL_KEY, readLocalDraft } from "../composer-local-draft";

const IS_TOUCH = detectTouchFirstDevice();

/** 补全菜单槽位：本 hook 只置空菜单，不关心具体形状。 */
type MenuState = null;

export interface ChatInputDraftSyncParams {
	goalActive: boolean;
	goalModeEnabled: boolean;
	conversationId?: string;
	sessionId?: string;
	sessionDraft?: { text: string; ts: number } | null;
	hasMessages: boolean;
	ready: boolean;
	/** 会话维度草稿 key（`${conversationId}${sessionId}`），null 表示没有会话 */
	draftSessionKey: string | null;
	/** 本地草稿 key（跨会话保留时为全局 key），null 表示不落本地草稿 */
	draftLocalKey: string | null;
	setText: Dispatch<SetStateAction<string>>;
	setMenu: (value: MenuState) => void;
	refreshMenus: (value: string, cursor: number | null) => void;
	/** 取消上一轮未完成的 @ 文件搜索（清定时器 + abort） */
	cancelPendingFileSearch: () => void;
	atReqRef: { current: number };
	menuTextRef: { current: string };
	/** 草稿落盘（群聊 / 跨会话保留时只存本地） */
	persistComposerDraft: (sid: string, localKey: string, text: string, ts: number) => void;
	taRef: { current: HTMLTextAreaElement | null };
	textMirrorRef: { current: string };
	historyIndexRef: { current: number };
	lastEditTsRef: { current: number };
	touchedRef: { current: boolean };
	appliedDraftTsRef: { current: number };
	globalDraftLoadedRef: { current: boolean };
	draftTimerRef: { current: ReturnType<typeof setTimeout> | null };
	draftScopeRef: { current: string | null };
	pendingCarryOverRef: { current: { text: string; userEditedAfterSwitch: boolean } | null };
	preserveAcrossRef: { current: boolean };
}

/**
 * 输入框的「跨会话草稿同步 / 恢复」与「目标撰写态自动退出」副作用集中处
 * （纯结构搬运，行为与原先内联在 ChatInput 时一致）。
 *
 * 必须在 useChatInputExternalSinks 之后调用：两边的副作用都 setText，
 * 顺序颠倒会让 recallDrafts 回填的内容被草稿恢复覆盖。
 */
export function useChatInputDraftSync(params: ChatInputDraftSyncParams): void {
	const {
		goalActive,
		goalModeEnabled,
		conversationId,
		sessionId,
		sessionDraft,
		hasMessages,
		ready,
		draftSessionKey,
		draftLocalKey,
		setText,
		setMenu,
		refreshMenus,
		cancelPendingFileSearch,
		atReqRef,
		menuTextRef,
		persistComposerDraft,
		taRef,
		textMirrorRef,
		historyIndexRef,
		lastEditTsRef,
		touchedRef,
		appliedDraftTsRef,
		globalDraftLoadedRef,
		draftTimerRef,
		draftScopeRef,
		pendingCarryOverRef,
		preserveAcrossRef,
	} = params;

	// 目标已在跑 / 目标模式不可用 / 换对话时退出撰写态，否则占位符会一直挂着「输入要达成的目标…」
	useEffect(() => {
		if (goalActive || !goalModeEnabled) setGoalCompose(false);
	}, [goalActive, goalModeEnabled]);
	useEffect(() => {
		setGoalCompose(false);
	}, [conversationId]);

	// 换会话前把未落盘的草稿冲刷掉，并记下「切换后是否又被用户改过」供下一个会话决定是否继承
	useEffect(() => {
		const scope = draftSessionKey;
		const sid = sessionId;
		const localKey = draftLocalKey;
		return () => {
			if (draftTimerRef.current) {
				clearTimeout(draftTimerRef.current);
				draftTimerRef.current = null;
			}
			const curText = textMirrorRef.current;
			if (touchedRef.current && curText.trim()) {
				if (scope && sid && localKey) {
					persistComposerDraft(sid, localKey, curText, lastEditTsRef.current);
				}
				const switchTime = getLastSessionSwitchTime();
				const userEditedAfterSwitch = Boolean(switchTime > 0 && lastEditTsRef.current > switchTime);
				pendingCarryOverRef.current = { text: curText, userEditedAfterSwitch };
			} else {
				pendingCarryOverRef.current = null;
			}
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [draftSessionKey]);

	useEffect(() => {
		draftScopeRef.current = draftSessionKey;
		// 切会话时作废上一会话仍在途的 @ 搜索，避免旧异步结果回灌到新会话输入框
		cancelPendingFileSearch();
		atReqRef.current += 1;
		const carryInfo = pendingCarryOverRef.current;
		pendingCarryOverRef.current = null;

		if (preserveAcrossRef.current) {
			// 全局共享草稿模式：切换对话保留当前输入框内容（含已清空状态），不恢复目标对话的旧草稿
			touchedRef.current = Boolean(textMirrorRef.current.trim());
			menuTextRef.current = textMirrorRef.current;
			setMenu(null);
			historyIndexRef.current = -1;
			return;
		}

		const carryText = carryInfo?.text ?? null;
		const userEditedAfterSwitch = carryInfo?.userEditedAfterSwitch ?? false;

		const existingLocal = draftLocalKey ? readLocalDraft(draftLocalKey) : null;
		const hasExistingDraft = Boolean(
			(sessionDraft && sessionDraft.text?.trim() && sessionDraft.ts > 0) ||
			(existingLocal && existingLocal.text?.trim()),
		);

		const shouldPreserve = shouldPreserveDraftOnSwitch(
			carryText,
			userEditedAfterSwitch,
			hasMessages ? 1 : 0,
			hasExistingDraft,
			preserveAcrossRef.current,
		);

		if (shouldPreserve && carryText !== null && draftLocalKey && sessionId) {
			touchedRef.current = true;
			appliedDraftTsRef.current = Date.now();
			textMirrorRef.current = carryText;
			lastEditTsRef.current = appliedDraftTsRef.current;
			setText(carryText);
			if (!hasExistingDraft) {
				persistComposerDraft(sessionId, draftLocalKey, carryText, lastEditTsRef.current);
			}
		} else {
			touchedRef.current = false;
			appliedDraftTsRef.current = 0;
			textMirrorRef.current = "";
			lastEditTsRef.current = 0;
			setText("");
		}
		menuTextRef.current = textMirrorRef.current;
		setMenu(null);
		historyIndexRef.current = -1;
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [draftSessionKey]);

	const prevSessionKeyRef = useRef<string | null>(null);
	useEffect(() => {
		const isNewChat = !hasMessages;
		const sessionChanged = prevSessionKeyRef.current !== null && prevSessionKeyRef.current !== draftSessionKey;
		const isInitialNewChat = prevSessionKeyRef.current === null && isNewChat;
		prevSessionKeyRef.current = draftSessionKey;
		if (ready && !IS_TOUCH && (sessionChanged || isInitialNewChat)) {
			requestAnimationFrame(() => {
				taRef.current?.focus();
			});
		}
	}, [draftSessionKey, hasMessages, ready]);

	useEffect(() => {
		if (!draftLocalKey) return;
		if (preserveAcrossRef.current) {
			if (globalDraftLoadedRef.current || touchedRef.current || textMirrorRef.current !== "") return;
			globalDraftLoadedRef.current = true;
			const local = readLocalDraft(GLOBAL_DRAFT_LOCAL_KEY);
			if (!local) return;
			appliedDraftTsRef.current = local.ts;
			textMirrorRef.current = local.text;
			lastEditTsRef.current = local.ts;
			setText(local.text);
			refreshMenus(local.text, null);
			return;
		}
		if (!draftSessionKey) return;
		if (touchedRef.current) return;
		if (textMirrorRef.current !== "") return;
		const cappedServer =
			sessionDraft && sessionDraft.text
				? { text: sessionDraft.text.slice(0, DRAFT_TEXT_CAP), ts: sessionDraft.ts }
				: null;
		const best = selectDraftToRestore(cappedServer, readLocalDraft(draftLocalKey), appliedDraftTsRef.current);
		if (!best) return;
		appliedDraftTsRef.current = best.ts;
		textMirrorRef.current = best.text;
		lastEditTsRef.current = best.ts;
		setText(best.text);
		refreshMenus(best.text, null);
	});
}
