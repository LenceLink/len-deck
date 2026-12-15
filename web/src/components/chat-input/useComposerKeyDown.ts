// 输入框键盘事件：候选上下选择、群组成员/引用退格删除、历史指令上下翻、Enter 发送等。
// 从 ChatInput.tsx 抽离为一个 hook，返回可直接绑定到 textarea 的 onKeyDown 处理器。
import type { KeyboardEvent, RefObject } from "react";
import type { AtHit } from "../../at-mention";
import type { GroupDevice } from "../../device-group-messages";
import type { GroupMemberReference } from "../../group-member-reference";
import { groupMemberDeletion } from "../../group-member-reference";
import { caretVisualLineFlags } from "../../caret-visual-line";
import { resolveBackspaceMention } from "../../chat-input-backspace";
import { resolveEnterAction, type useEffectiveSendKey } from "../../composer-keys";
import { loadPromptHistory } from "../../prompt-history";
import type { SlashCommandInfo } from "../../types";
import type { useImeCompositionGuard } from "../../use-ime-composition-guard";
import type { ChatInputAttachment } from "./types";

type ComposerMenu =
	{ kind: "slash"; items: SlashCommandInfo[] } | { kind: "at"; start: number; end: number; items: AtHit[] };

export function useComposerKeyDown(params: {
	imeGuard: ReturnType<typeof useImeCompositionGuard>;
	menu: ComposerMenu | null;
	setMenuIndex: (updater: (index: number) => number) => void;
	setMenu: (menu: ComposerMenu | null) => void;
	acceptMenu: () => void;
	groupDevices?: readonly GroupDevice[];
	text: string;
	taRef: RefObject<HTMLTextAreaElement | null>;
	groupReferences: RefObject<GroupMemberReference[]>;
	attachments: ChatInputAttachment[];
	applyComposerText: (next: string, opts?: { persist?: boolean }) => void;
	onRemoveAttachment: (path: string) => void;
	historyIndexRef: RefObject<number>;
	draftRef: RefObject<string>;
	updateCompletions: (value: string) => void;
	submit: () => void;
	isTouch: boolean;
	effectiveSendKey: ReturnType<typeof useEffectiveSendKey>;
}): (e: KeyboardEvent<HTMLTextAreaElement>) => void {
	const {
		imeGuard,
		menu,
		setMenuIndex,
		setMenu,
		acceptMenu,
		groupDevices,
		text,
		taRef,
		groupReferences,
		attachments,
		applyComposerText,
		onRemoveAttachment,
		historyIndexRef,
		draftRef,
		updateCompletions,
		submit,
		isTouch,
		effectiveSendKey,
	} = params;

	return (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (imeGuard.isImeKey(e.nativeEvent)) return;
		if (menu && menu.items.length > 0) {
			const len = menu.items.length;
			switch (e.key) {
				case "ArrowDown":
					e.preventDefault();
					setMenuIndex((i) => (i + 1) % len);
					return;
				case "ArrowUp":
					e.preventDefault();
					setMenuIndex((i) => (i - 1 + len) % len);
					return;
				case "Tab":
				case "Enter":
					e.preventDefault();
					acceptMenu();
					return;
				case "Escape":
					e.preventDefault();
					setMenu(null);
					return;
			}
		}

		if (groupDevices && (e.key === "Backspace" || e.key === "Delete") && !e.nativeEvent.isComposing) {
			const ta = taRef.current;
			if (ta) {
				const range = groupMemberDeletion(text, ta.selectionStart, ta.selectionEnd, e.key, groupReferences.current);
				if (range) {
					e.preventDefault();
					const next = text.slice(0, range.start) + text.slice(range.end);
					applyComposerText(next, { persist: true });
					requestAnimationFrame(() => ta.setSelectionRange(range.start, range.start));
					return;
				}
			}
		}
		if (e.key === "Backspace" && !e.ctrlKey && !e.metaKey && !e.altKey) {
			const ta = taRef.current;
			if (ta && ta.selectionStart === ta.selectionEnd && ta.selectionStart > 0) {
				const pos = ta.selectionStart;
				const before = text.slice(0, pos);
				const res = resolveBackspaceMention(before, pos, attachments);
				if (res && res.tokenStart >= 0 && res.tokenStart < pos) {
					e.preventDefault();
					const tokenStart = res.tokenStart;
					const nextText = text.slice(0, tokenStart) + text.slice(pos);
					applyComposerText(nextText, { persist: true });
					requestAnimationFrame(() => {
						if (taRef.current) {
							taRef.current.selectionStart = taRef.current.selectionEnd = tokenStart;
						}
					});
					const hit = res.attachment;
					if (hit) {
						onRemoveAttachment(
							hit.key ??
								(hit.mode === "conversation" ? `conv|${hit.conversationId ?? ""}|${hit.sessionPath ?? ""}` : hit.path),
						);
					}
					return;
				}
			}
		}
		// Global prompt history cycling (issue #68): Up = older, Down = newer.
		if (!groupDevices && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
			if (e.ctrlKey || e.metaKey || e.altKey) return;
			const ta = taRef.current;
			if (!ta) return;
			const isUp = e.key === "ArrowUp";
			const lineFlags = caretVisualLineFlags(ta);
			if (isUp && !lineFlags.first) return;
			if (!isUp && !lineFlags.last) return;
			if (!isUp && historyIndexRef.current === -1) return;
			const history = loadPromptHistory();
			if (history.length === 0) return;
			e.preventDefault();
			if (isUp) {
				if (historyIndexRef.current === -1) {
					draftRef.current = text;
					const idx = history.length - 1;
					historyIndexRef.current = idx;
					const next = history[idx];
					applyComposerText(next, { persist: true });
					updateCompletions(next);
					requestAnimationFrame(() => {
						const el = taRef.current;
						if (el) el.selectionStart = el.selectionEnd = next.length;
					});
				} else if (historyIndexRef.current > 0) {
					const idx = historyIndexRef.current - 1;
					historyIndexRef.current = idx;
					const next = history[idx];
					applyComposerText(next, { persist: true });
					updateCompletions(next);
					requestAnimationFrame(() => {
						const el = taRef.current;
						if (el) el.selectionStart = el.selectionEnd = next.length;
					});
				}
			} else {
				const idx = historyIndexRef.current + 1;
				if (idx < history.length) {
					historyIndexRef.current = idx;
					const next = history[idx];
					applyComposerText(next, { persist: true });
					updateCompletions(next);
					requestAnimationFrame(() => {
						const el = taRef.current;
						if (el) el.selectionStart = el.selectionEnd = next.length;
					});
				} else {
					historyIndexRef.current = -1;
					const draft = draftRef.current;
					applyComposerText(draft, { persist: true });
					updateCompletions(draft);
					requestAnimationFrame(() => {
						const el = taRef.current;
						if (el) el.selectionStart = el.selectionEnd = draft.length;
					});
				}
			}
			return;
		}
		if (e.key === "Escape" && historyIndexRef.current !== -1) {
			e.preventDefault();
			const draft = draftRef.current;
			historyIndexRef.current = -1;
			applyComposerText(draft, { persist: true });
			updateCompletions(draft);
			requestAnimationFrame(() => {
				const el = taRef.current;
				if (el) el.selectionStart = el.selectionEnd = draft.length;
			});
			return;
		}
		const enterAction = resolveEnterAction({
			key: e.key,
			shiftKey: e.shiftKey,
			ctrlKey: e.ctrlKey,
			metaKey: e.metaKey,
			isTouch,
			pref: effectiveSendKey,
		});
		if (enterAction === "send") {
			e.preventDefault();
			submit();
			return;
		}
		if (enterAction === "newline") {
			return;
		}
	};
}
