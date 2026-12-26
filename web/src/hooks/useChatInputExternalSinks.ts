import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { detectTouchFirstDevice } from "../touch-device";
import { mergeRecalledDraft, shouldConfirmTemplateFill } from "../composer-draft";
import {
	registerDraftSink,
	registerFocusSink,
	registerInsertSink,
	registerRemoveMentionSink,
} from "../composer-bridge";
import { shouldSkipInsertion } from "../composer-insert";
import { insertGroupMember, type GroupMemberReference } from "../group-member-reference";
import { subscribeBotReference } from "../bot-reference";
import type { GroupDevice } from "../device-group-messages";
import { isImeComposingKey } from "../ime-guard";

const IS_TOUCH = detectTouchFirstDevice();

/** 补全菜单槽位：两个 hook 只置空菜单，不关心具体形状。 */
type MenuState = null;

export interface ChatInputExternalSinksParams {
	groupDevices?: readonly GroupDevice[];
	recallDrafts?: { text: string; seq: number }[];
	/** 消费回填草稿后通知父级移除已消费项，避免组件卸载重挂载后 lastRecallSeqRef 归零导致重复回填 */
	onRecallDraftsConsumed?: (maxSeq: number) => void;
	/** 输入框文本唯一写入口：同步 text state 与全部镜像 ref，persist=true 时排草稿落盘 */
	applyComposerText: (next: string, opts?: { persist?: boolean }) => void;
	setMenu: (value: MenuState) => void;
	setPendingFill: Dispatch<SetStateAction<string | null>>;
	setShowHelp: Dispatch<SetStateAction<boolean>>;
	/** 帮助面板是否打开（Esc 监听开关） */
	showHelp: boolean;
	/** 待用户确认的模板填词（非 null 时 Esc 取消填词） */
	pendingFill: string | null;
	taRef: { current: HTMLTextAreaElement | null };
	textRef: { current: string };
	lastTextRef: { current: string };
	draftRef: { current: string };
	historyIndexRef: { current: number };
	lastRecallSeqRef: { current: number };
	groupReferences: { current: GroupMemberReference[] };
	groupReferenceText: { current: string };
}

/**
 * 输入框的「外部槽位 + 事件桥接」副作用集中处（纯结构搬运，行为与原先内联在 ChatInput 时一致）：
 * recallDrafts 回填、draft/focus/insert/removeMention 四个 sink 注册、Bot 引用订阅、
 * 快捷填词 `pi-web:fill` 事件、帮助/待确认填词的 Esc 键盘监听。
 *
 * 副作用顺序必须保持在草稿同步（useChatInputDraftSync）之前：recallDrafts 回填与草稿恢复
 * 在同一轮挂载里都会 setText，顺序一旦颠倒，恢复的旧草稿会先被回填内容合并掉。
 */
export function useChatInputExternalSinks(params: ChatInputExternalSinksParams): void {
	const {
		groupDevices,
		recallDrafts,
		onRecallDraftsConsumed,
		applyComposerText,
		setMenu,
		setPendingFill,
		setShowHelp,
		showHelp,
		pendingFill,
		taRef,
		textRef,
		lastTextRef,
		draftRef,
		historyIndexRef,
		lastRecallSeqRef,
		groupReferences,
		groupReferenceText,
	} = params;
	// 写入口每次 render 重建，副作用里通过 ref 取最新闭包，避免把 hook 依赖改成每次重注册
	const applyComposerTextRef = useRef(applyComposerText);
	applyComposerTextRef.current = applyComposerText;
	const onRecallDraftsConsumedRef = useRef(onRecallDraftsConsumed);
	onRecallDraftsConsumedRef.current = onRecallDraftsConsumed;

	useEffect(() => {
		if (!recallDrafts || recallDrafts.length === 0) return;
		const pending = recallDrafts.filter((d) => d.text && d.seq > lastRecallSeqRef.current);
		if (pending.length === 0) return;
		const maxSeq = pending[pending.length - 1].seq;
		lastRecallSeqRef.current = maxSeq;
		setMenu(null);
		const next = pending.reduce((acc, d) => mergeRecalledDraft(acc, d.text), textRef.current);
		applyComposerTextRef.current(next, { persist: true });
		onRecallDraftsConsumedRef.current?.(maxSeq);
		historyIndexRef.current = -1;
		draftRef.current = "";
		requestAnimationFrame(() => {
			const ta = taRef.current;
			if (!ta) return;
			// 触屏设备撤回/停止回填草稿时不主动唤起虚拟键盘，桌面端保留回焦
			if (!IS_TOUCH) ta.focus();
			ta.selectionStart = ta.selectionEnd = ta.value.length;
		});
	}, [recallDrafts]);

	useEffect(() => {
		if (groupDevices) return;
		registerDraftSink((incoming) => {
			setMenu(null);
			const next = mergeRecalledDraft(textRef.current, incoming);
			applyComposerTextRef.current(next, { persist: true });
			historyIndexRef.current = -1;
			draftRef.current = "";
			requestAnimationFrame(() => {
				const ta = taRef.current;
				if (!ta) return;
				if (!IS_TOUCH) ta.focus();
				ta.selectionStart = ta.selectionEnd = ta.value.length;
			});
		});
		return () => registerDraftSink(null);
	}, []);

	useEffect(() => {
		registerFocusSink(() => {
			if (!IS_TOUCH) {
				requestAnimationFrame(() => {
					taRef.current?.focus();
				});
			}
		});
		return () => registerFocusSink(null);
	}, []);

	useEffect(() => {
		if (groupDevices) return;
		registerInsertSink((textToInsert) => {
			// 只有 @ 提及才去重：同一条引用（浏览器标签页 / 终端选段）插第二次也是用户要的
			if (shouldSkipInsertion(textRef.current, textToInsert)) return;
			const ta = taRef.current;
			const current = textRef.current;
			if (!ta) {
				applyComposerTextRef.current(current + (current && !current.endsWith(" ") ? " " : "") + textToInsert, {
					persist: true,
				});
				return;
			}
			const start = ta.selectionStart ?? current.length;
			const end = ta.selectionEnd ?? current.length;
			const needsPrefixSpace = start > 0 && !/[\s([{]$/.test(current.slice(0, start));
			const prefix = needsPrefixSpace ? " " : "";
			const insert = prefix + textToInsert;
			const next = current.slice(0, start) + insert + current.slice(end);
			// 走统一写入口：同步全部镜像 ref 并排草稿落盘，避免草稿恢复拿旧 textMirrorRef 把引用盖掉
			applyComposerTextRef.current(next, { persist: true });
			const newCursor = start + insert.length;
			const hasPreviewOverlay = typeof document !== "undefined" && Boolean(document.querySelector(".fp-overlay"));
			requestAnimationFrame(() => {
				// 移动端触屏或文件预览浮层仍打开时不主动 focus，避免误唤醒系统输入法或抢走弹层焦点
				if (!IS_TOUCH && !hasPreviewOverlay) {
					ta.focus();
				}
				ta.selectionStart = ta.selectionEnd = newCursor;
			});
		});
		return () => registerInsertSink(null);
	}, []);

	useEffect(() => {
		if (groupDevices) return;
		registerRemoveMentionSink((mention) => {
			const special = new Set([
				".",
				"*",
				"+",
				"?",
				"^",
				"$",
				"{",
				"}",
				"(",
				")",
				"|",
				"[",
				"]",
				String.fromCharCode(92),
			]);
			const escaped = mention
				.split("")
				.map((ch) => (special.has(ch) ? String.fromCharCode(92) + ch : ch))
				.join("");
			const regex = new RegExp("(^|\\s)" + escaped + "(?:\\s|$)", "g");
			let next = textRef.current.replace(regex, (m, p) => (p === " " ? " " : ""));
			next = next.replace(/ {2,}/g, " ").trim();
			applyComposerTextRef.current(next, { persist: true });
		});
		return () => registerRemoveMentionSink(null);
	}, []);

	// 「引用到对话」：左栏智能体右键 → 把这个 Bot 作为 @ 目标塞进输入框。
	// 群组房间里必须落成成员 chip（`@名字(id)`），否则 @ 不是发送目标；主对话里就是一句普通文本。
	useEffect(
		() =>
			subscribeBotReference((bot) => {
				const member = groupDevices?.find((device) => device.id === bot.botId || device.name === bot.name);
				const ta = taRef.current;
				const current = textRef.current;
				const start = ta?.selectionStart ?? current.length;
				const end = ta?.selectionEnd ?? current.length;
				const next = member ? insertGroupMember(current, start, member) : undefined;
				const token = `@${bot.name}`;
				const prefix = start > 0 && !/[\s([{]$/.test(current.slice(0, start)) ? " " : "";
				const insert = next ? next.text.slice(start, next.cursor) : `${prefix}${token} `;
				const resolved = next ?? {
					text: current.slice(0, start) + insert + current.slice(end),
					cursor: start + insert.length,
				};
				if (member) {
					groupReferences.current = [
						...groupReferences.current,
						{ start: resolved.cursor - member.name.length - 2, end: resolved.cursor - 1, member },
					];
					groupReferenceText.current = resolved.text;
				}
				applyComposerTextRef.current(resolved.text, { persist: true });
				requestAnimationFrame(() => {
					if (!IS_TOUCH) taRef.current?.focus();
					taRef.current?.setSelectionRange(resolved.cursor, resolved.cursor);
				});
			}),
		[groupDevices],
	);

	useEffect(() => {
		if (groupDevices) return;
		const onFill = (e: Event) => {
			const detail = (e as CustomEvent<string>).detail;
			if (typeof detail !== "string") return;
			if (shouldConfirmTemplateFill(lastTextRef.current, detail)) {
				setPendingFill(detail);
				return;
			}
			setMenu(null);
			applyComposerTextRef.current(detail, { persist: true });
			if (!IS_TOUCH) taRef.current?.focus();
		};
		window.addEventListener("pi-web:fill", onFill);
		return () => window.removeEventListener("pi-web:fill", onFill);
	}, []);

	useEffect(() => {
		if (!showHelp && pendingFill === null) return;
		const onKey = (e: KeyboardEvent) => {
			if (isImeComposingKey(e)) return;
			if (e.key === "Escape") {
				if (pendingFill !== null) {
					setPendingFill(null);
					if (!IS_TOUCH) requestAnimationFrame(() => taRef.current?.focus());
				} else {
					setShowHelp(false);
				}
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [showHelp, pendingFill]);
}
