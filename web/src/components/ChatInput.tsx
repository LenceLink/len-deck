import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { shouldCompensateComposerGrowth } from "./use-chat-scroll";
import type { SlashCommandInfo } from "../types";
import { getLiveMessagesSnapshot } from "../messages-store";
import { isZhLocale, useT, useI18n } from "../i18n";
import { appSend, useAppField, useIsDsh, useEngineCapabilities } from "../app-globals";
import { mapCanvasHits, searchCanvasMentions } from "../canvas-mentions";
import { applyTemplateFill, type TemplateFillChoice } from "../composer-draft";
import { goalMaterialsOf, sendBlockedReason } from "../composer-gate";
import { setGoalCompose, setGoalPlan, useGoalCompose, useGoalPlan, useGoalRefine } from "../goal-compose";

import { isRasterImage } from "../image-paste";
import { collectClipboardFiles } from "../clipboard-files";
import { recordModelUsage } from "../model-usage";
import { pushPromptHistory } from "../prompt-history";
import { filterSlashCommands } from "../slash-filter";
import {
	mapFileHits,
	mapPageHits,
	mapSkillHits,
	matchAtToken,
	mergeAtHits,
	normalizeAtHits,
	type AtHit,
} from "../at-mention";
import { getLastBrowserControlPages, pokeBrowserControl } from "../browser-control";
import { getPluginComposerProvider, listPluginComposerProviders } from "../plugin-host";
import { detectTouchFirstDevice } from "../touch-device";
import { useEffectiveSendKey } from "../composer-keys";

import { projectNameFromCwd } from "../title-settings";
import { copyTextToClipboard } from "../use-copy-feedback";
import { useImeCompositionGuard } from "../use-ime-composition-guard";
import { nextSearchReqId } from "../search-req-id";
import { DRAFT_TEXT_CAP, GLOBAL_DRAFT_LOCAL_KEY, persistLocalDraft } from "../composer-local-draft";
import { hasPendingFileUploads, mapChatAttachmentToPrompt, preparePromptAttachmentsForSend } from "../chat-upload";
import { getClientId } from "../chat/chat-storage";

import { useChatInputExternalSinks } from "../hooks/useChatInputExternalSinks";
import { useChatInputDraftSync } from "../hooks/useChatInputDraftSync";
import { groupConversationHits, groupMessageTargets } from "../device-group-messages";
import {
	insertGroupMember,
	registerGroupMemberSink,
	updateGroupMemberReferences,
	serializeGroupMemberReferences,
	groupReferenceDestination,
	type GroupMemberReference,
} from "../group-member-reference";
import { useTemplates } from "./PromptTemplates";
import { availableTemplateCommands, expandTemplateCommand, normalizeTemplateCommand } from "../template-commands";

import { FiTarget } from "react-icons/fi";
import type { ChatInputProps } from "./chat-input/types";
import { ChatInputAttachmentsBar } from "./chat-input/ChatInputAttachmentsBar";
import { ChatInputAutocomplete, ChatInputSlashHelp } from "./chat-input/ChatInputAutocomplete";
import { ChatInputToolbar } from "./chat-input/ChatInputToolbar";
import { useComposerKeyDown } from "./chat-input/useComposerKeyDown";

const IS_TOUCH = detectTouchFirstDevice();

const COMPOSER_MIN_H = 40;
const COMPOSER_MAX_H = 320;
const COMPOSER_H_KEY = "pi-web-ui:composer-height";
/** @ 提及文件搜索的防抖窗口：输入每变一次都打一轮服务端全库搜索太浪费。 */
const AT_FILE_SEARCH_DEBOUNCE_MS = 200;

function getComposerSafeMaxH(): number {
	if (typeof window === "undefined") return COMPOSER_MAX_H;
	return Math.max(160, Math.min(COMPOSER_MAX_H, Math.floor(window.innerHeight * 0.42)));
}

export const ChatInput = memo(function ChatInput({
	groupDevices,
	groupReady,
	groupPrimaryBotName,
	groupConversationError,
	groupConversations = [],
	onGroupSend,
	onAbort,
	streaming,
	planMode,
	hasMessages,
	slashCommands,
	modelState,
	models,
	modelsLoading,
	attachments,
	onRemoveAttachment,
	onAnnotateImage,
	onAddImageFiles,
	onAddLocalFiles,
	onAddPathAttachment,
	fileSearch,
	onSearchFiles,
	onNotice,
	onSent,
	onManageModels,
	providerKeys,
	providers,
	defaultModel,
	quickPhrases,
	quickPhrasesEnabled,
	recallDrafts,
	composerLeading,
	composerActions,
	onUiAction,
	dshPermCurrent,
	claudePermCurrent,
	claudePermModes,
	dshPermOptions,
	dshPermDefault,
	dshPreset,
	dshPresets,
	dshPresetDefault,
	dshBlank,
	conversationId,
	sessionDraft,
	sessionId,
	preserveDraftAcrossConversations = true,
	agySteerOnSend = true,
	goal,
	goalModeEnabled = true,
}: ChatInputProps) {
	const t = useT();
	const localReady = useAppField("ready");
	const ready = groupDevices ? Boolean(groupReady) : localReady;
	const isDsh = useIsDsh();
	const engine = useAppField("engine");
	const capabilities = useEngineCapabilities();
	const effectivePlanMode = Boolean(planMode && capabilities.planMode);
	const goalCompose = useGoalCompose();
	const goalRefine = useGoalRefine();
	const goalPlan = useGoalPlan();
	const goalActive = Boolean(goal?.goal) || Boolean(goal?.wizard?.active);
	const goalMode = !groupDevices && goalModeEnabled && goalCompose && !goalActive;
	const { locale } = useI18n();
	const effectiveSendKey = useEffectiveSendKey(IS_TOUCH);
	const isModEnter = effectiveSendKey === "mod-enter";
	const cwd = useAppField("cwd");
	const idleProjectName = projectNameFromCwd(cwd || "") || "pi";
	const { openPicker, templates } = useTemplates();
	const commandTemplates = availableTemplateCommands(templates, slashCommands);
	const allSlashCommands: SlashCommandInfo[] = [
		...slashCommands,
		...commandTemplates.map((tpl) => ({
			name: normalizeTemplateCommand(tpl.command ?? ""),
			description: tpl.desc || tpl.title,
			source: "prompt" as const,
		})),
	];
	const slashDesc = (c: SlashCommandInfo) =>
		!isZhLocale(locale) && c.descriptionEn ? c.descriptionEn : (c.description ?? "");
	const slashHint = (c: SlashCommandInfo) =>
		!isZhLocale(locale) && c.argumentHintEn ? c.argumentHintEn : (c.argumentHint ?? "");
	const [text, setText] = useState("");
	const [composerH, setComposerH] = useState<number | null>(() => {
		try {
			const v = Number(localStorage.getItem(COMPOSER_H_KEY));
			if (Number.isFinite(v) && v > COMPOSER_MIN_H + 4) {
				return Math.min(v, COMPOSER_MAX_H);
			}
		} catch {}
		return null;
	});
	const dragResizeRef = useRef<{ startY: number; startH: number; next: number | null } | null>(null);
	type ComposerMenu =
		{ kind: "slash"; items: SlashCommandInfo[] } | { kind: "at"; start: number; end: number; items: AtHit[] };
	const [menu, setMenu] = useState<ComposerMenu | null>(null);
	const [menuIndex, setMenuIndex] = useState(0);
	const atReqRef = useRef(0);
	const fileWaiters = useRef(new Map<number, (v: unknown) => void>());
	const fileSearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const fileSearchAbortRef = useRef<AbortController | null>(null);
	const menuTextRef = useRef("");
	const [showHelp, setShowHelp] = useState(false);
	const [helpWidth, setHelpWidth] = useState<number | undefined>(undefined);
	const taRef = useRef<HTMLTextAreaElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const historyIndexRef = useRef(-1);
	const draftRef = useRef("");
	const [groupPlanOnly, setGroupPlanOnly] = useState(false);
	const lastRecallSeqRef = useRef(0);
	const textRef = useRef("");
	textRef.current = text;
	// 上提声明：外部槽位 hook 需要在草稿恢复之前拿到这两份状态，声明提前不改变行为
	const lastTextRef = useRef(text);
	const [pendingFill, setPendingFill] = useState<string | null>(null);
	const DRAFT_SAVE_DEBOUNCE_MS = 2000;
	const draftSessionKey = sessionId ? `${conversationId ?? ""}${sessionId}` : null;
	const draftLocalKey = preserveDraftAcrossConversations
		? GLOBAL_DRAFT_LOCAL_KEY
		: draftSessionKey && sessionId
			? `pi-web-ui:composer-draft:${sessionId}`
			: null;
	const textMirrorRef = useRef("");
	const lastEditTsRef = useRef(0);
	const touchedRef = useRef(false);
	const appliedDraftTsRef = useRef(0);
	const globalDraftLoadedRef = useRef(false);
	const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const draftScopeRef = useRef<string | null>(null);
	const pendingCarryOverRef = useRef<{ text: string; userEditedAfterSwitch: boolean } | null>(null);
	const preserveAcrossRef = useRef(preserveDraftAcrossConversations);
	preserveAcrossRef.current = preserveDraftAcrossConversations;
	const imeGuard = useImeCompositionGuard();

	// 草稿落盘规则：群聊中、或开启跨会话保留草稿时不向服务端发 draft_update（仅存本地）
	const persistComposerDraft = (sid: string, localKey: string, text: string, ts: number) =>
		persistLocalDraft(sid, localKey, text, ts, !groupDevices && !preserveAcrossRef.current, appSend);

	const flushComposerDraft = () => {
		if (draftTimerRef.current) {
			clearTimeout(draftTimerRef.current);
			draftTimerRef.current = null;
		}
		if (!touchedRef.current || !draftSessionKey || !draftLocalKey || !sessionId || !connected) return;
		persistComposerDraft(sessionId, draftLocalKey, textMirrorRef.current, lastEditTsRef.current);
	};

	const selectedGroupDevices = useRef(new Set<string>());
	const groupReferences = useRef<GroupMemberReference[]>([]);
	const groupReferenceText = useRef("");
	const noteComposerEdit = (value: string) => {
		if (groupDevices) {
			groupReferences.current = updateGroupMemberReferences(groupReferenceText.current, value, groupReferences.current);
			groupReferenceText.current = value;
			const present = new Set(groupMessageTargets(value, groupDevices));
			for (const id of selectedGroupDevices.current) if (!present.has(id)) selectedGroupDevices.current.delete(id);
		}
		textMirrorRef.current = value;
		touchedRef.current = true;
		lastEditTsRef.current = Date.now();
		if (draftLocalKey) {
			const capped = value.slice(0, DRAFT_TEXT_CAP);
			try {
				if (capped.trim())
					localStorage.setItem(draftLocalKey, JSON.stringify({ text: capped, ts: lastEditTsRef.current }));
				else localStorage.removeItem(draftLocalKey);
			} catch {}
		}
		if (draftSessionKey && sessionId && connected) {
			if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
			const sid = sessionId;
			const localKey = draftLocalKey;
			const ts = lastEditTsRef.current;
			const scope = draftSessionKey;
			draftTimerRef.current = setTimeout(() => {
				draftTimerRef.current = null;
				if (scope !== draftScopeRef.current || !localKey) return;
				persistComposerDraft(sid, localKey, textMirrorRef.current, ts);
			}, DRAFT_SAVE_DEBOUNCE_MS);
		}
	};

	/**
	 * 输入框文本的唯一写入口：`text` state 与镜像 ref（`textRef` / `textMirrorRef` / `menuTextRef`）必须同步，
	 * 否则草稿落盘与 @ 菜单快照会读到上一帧的文本（回填 / 补全 / 清空后互相覆盖）。
	 * `persist` 为真时走 `noteComposerEdit`：打编辑时间戳、置 touched、排草稿落盘。
	 */
	const applyComposerText = (next: string, opts?: { persist?: boolean }) => {
		textRef.current = next;
		textMirrorRef.current = next;
		menuTextRef.current = next;
		setText(next);
		if (opts?.persist) noteComposerEdit(next);
	};

	// 外部槽位与事件桥接（recallDrafts 回填 / draft·focus·insert·removeMention sink / Bot 引用 / 快捷填词 / Esc）：
	// 必须先于下面的草稿同步 hook 调用，否则草稿恢复会把回填内容盖掉
	useChatInputExternalSinks({
		groupDevices,
		recallDrafts,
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
	});
	useEffect(() => {
		groupReferences.current = [];
		groupReferenceText.current = textRef.current;
		if (!groupDevices || !sessionId?.startsWith("device-group:")) return;
		return registerGroupMemberSink(sessionId.slice("device-group:".length), (member) => {
			const existing = groupReferences.current.find((ref) => ref.member.id === member.id);
			if (existing) {
				if (!IS_TOUCH) taRef.current?.focus();
				return;
			}
			const ta = taRef.current;
			const next = insertGroupMember(textRef.current, ta?.selectionStart ?? textRef.current.length, member);
			groupReferences.current = updateGroupMemberReferences(textRef.current, next.text, groupReferences.current);
			groupReferences.current.push({ start: next.cursor - member.name.length - 2, end: next.cursor - 1, member });
			groupReferenceText.current = next.text;
			applyComposerText(next.text);
			requestAnimationFrame(() => {
				if (!IS_TOUCH) taRef.current?.focus();
				taRef.current?.setSelectionRange(next.cursor, next.cursor);
			});
		});
	}, [sessionId, Boolean(groupDevices)]);

	const handleTextChange = (value: string, cursor: number | null) => {
		historyIndexRef.current = -1;
		applyComposerText(value, { persist: true });
		refreshMenus(value, cursor);
	};

	const SOURCE_LABEL: Record<SlashCommandInfo["source"], string> = {
		builtin: t("slashBuiltin"),
		extension: t("slashExtension"),
		prompt: t("slashPrompt"),
		skill: t("slashSkill"),
		plugin: t("slashPlugin"),
	};

	/**
	 * 取消上一轮未完成的 @ 文件搜索：清定时器 + abort。
	 * `onSearchFiles` 是 WS 单向下发（服务端没有取消通道），signal 在这里的职责是「作废前一次等待」：
	 * 中止即按空结果收尾，服务端迟到的回执找不到 waiter 就被丢弃，不会再往新菜单里塞旧结果。
	 */
	const cancelPendingFileSearch = () => {
		if (fileSearchTimerRef.current) {
			clearTimeout(fileSearchTimerRef.current);
			fileSearchTimerRef.current = null;
		}
		fileSearchAbortRef.current?.abort();
		fileSearchAbortRef.current = null;
	};

	const debouncedFileSearch = (query: string): Promise<unknown> => {
		cancelPendingFileSearch();
		const controller = new AbortController();
		fileSearchAbortRef.current = controller;
		const { signal } = controller;
		return new Promise((resolve) => {
			fileSearchTimerRef.current = setTimeout(() => {
				fileSearchTimerRef.current = null;
				if (signal.aborted) {
					resolve([]);
					return;
				}
				void searchBuiltinFiles(query, signal).then(resolve);
			}, AT_FILE_SEARCH_DEBOUNCE_MS);
		});
	};

	const refreshMenus = (value: string, cursor: number | null) => {
		menuTextRef.current = value;
		// 菜单重算即意味着输入已变：上一轮文件搜索的结果对新菜单已无用，先作废再排新的
		cancelPendingFileSearch();
		const m = value.match(/^\/([^\s]*)$/);
		if (m && ready && !groupDevices) {
			const prefix = m[1].toLowerCase();
			const matches = filterSlashCommands(allSlashCommands, prefix);
			setMenu(matches.length > 0 ? { kind: "slash", items: matches } : null);
			setMenuIndex(0);
			return;
		}
		if (cursor === null || !ready) {
			setMenu(null);
			return;
		}
		const tok = matchAtToken(value, cursor);
		if (!tok) {
			setMenu(null);
			return;
		}
		if (groupDevices) {
			const items = groupConversationHits(groupDevices, groupConversations, tok.query, t);
			setMenu(items.length ? { kind: "at", start: tok.start, end: cursor, items } : null);
			setMenuIndex(0);
			return;
		}
		let ids: { id: string; label: string }[] = [];
		try {
			ids = listPluginComposerProviders();
		} catch {
			ids = [];
		}
		const req = ++atReqRef.current;
		const snapshot = value;
		const start = tok.start;
		const query = tok.query;
		const end = start + 1 + query.length;
		const jobs: { id: string; label: string; run: () => Promise<unknown> }[] = ids.map((p) => ({
			id: p.id,
			label: p.label,
			run: () => {
				let search: ((q: string) => Promise<unknown>) | undefined;
				try {
					search = getPluginComposerProvider(p.id)?.search as ((q: string) => Promise<unknown>) | undefined;
				} catch {
					search = undefined;
				}
				if (typeof search !== "function") return Promise.resolve([]);
				return search(query);
			},
		}));
		jobs.push({
			id: "host:canvases",
			label: t("canvasTab"),
			run: async () =>
				mapCanvasHits(await searchCanvasMentions(() => appSend({ type: "canvas_list" })), query, t("canvasTab")),
		});
		if (query && typeof onSearchFiles === "function") {
			jobs.push({ id: "host:files", label: t("openFiles"), run: () => debouncedFileSearch(query) });
		}
		let immediatePages: AtHit[] = [];
		if (capabilities.pageRef) {
			pokeBrowserControl(t);
			immediatePages = mapPageHits(t("browserControl"), getLastBrowserControlPages(), query);
			jobs.push({
				id: "host:pages",
				label: t("browserControl"),
				run: () => Promise.resolve(immediatePages),
			});
		}
		if (jobs.length === 0) {
			setMenu(null);
			return;
		}
		const skillItems = mapSkillHits(t("slashSkill"), slashCommands, query, 15, slashDesc);
		const eagerItems = mergeAtHits({ pages: immediatePages, skills: skillItems }, query, 30);
		let eagerRendered = false;
		if (eagerItems.length > 0) {
			eagerRendered = true;
			setMenu({ kind: "at", start, end, items: eagerItems });
			setMenuIndex(0);
		}
		void Promise.allSettled(
			jobs.map((j) =>
				Promise.race([
					j.run(),
					new Promise<never>((_, reject) => setTimeout(() => reject(new Error("at-mention timeout")), 2000)),
				]),
			),
		).then((results) => {
			if (atReqRef.current !== req || menuTextRef.current !== snapshot) return;
			const canvasItems: AtHit[] = [];
			const pageItems: AtHit[] = [];
			const fileItems: AtHit[] = [];
			const pluginItems: AtHit[] = [];
			results.forEach((r, i) => {
				if (r.status !== "fulfilled") return;
				if (jobs[i].id === "host:pages" && Array.isArray(r.value)) pageItems.push(...(r.value as AtHit[]));
				else if (jobs[i].id === "host:canvases" && Array.isArray(r.value)) canvasItems.push(...(r.value as AtHit[]));
				else if (jobs[i].id === "host:files") fileItems.push(...mapFileHits(jobs[i].label, r.value));
				else pluginItems.push(...normalizeAtHits(jobs[i].id, jobs[i].label, r.value));
			});
			const items = mergeAtHits(
				{ canvases: canvasItems, pages: pageItems, skills: skillItems, files: fileItems, plugins: pluginItems },
				query,
				30,
			);
			setMenu(items.length > 0 ? { kind: "at", start, end, items } : null);
			if (!eagerRendered && items.length > 0) {
				setMenuIndex(0);
			}
		});
	};

	const searchBuiltinFiles = (query: string, signal?: AbortSignal): Promise<unknown> => {
		if (typeof onSearchFiles !== "function" || signal?.aborted) return Promise.resolve([]);
		const reqId = nextSearchReqId();
		return new Promise((resolve) => {
			// 收尾必须只生效一次：回执 / 中止 / 超时三者谁先到谁结算，后来的直接忽略
			const finish = (value: unknown) => {
				if (fileWaiters.current.get(reqId) !== finish) return;
				fileWaiters.current.delete(reqId);
				resolve(value);
			};
			fileWaiters.current.set(reqId, finish);
			signal?.addEventListener("abort", () => finish([]), { once: true });
			try {
				onSearchFiles(reqId, query);
			} catch {
				fileWaiters.current.delete(reqId);
				resolve([]);
				return;
			}
			setTimeout(() => finish([]), 3000);
		});
	};

	// 卸载时收尾：定时器与未完成的搜索等待一并作废，避免 setState 落在已卸挂的组件上
	useEffect(() => () => cancelPendingFileSearch(), []);

	// 补全菜单打开时点击外部关闭；菜单内与输入框内不处理，保证候选项点击仍能正常插入
	useEffect(() => {
		if (!menu) return;
		const onPointerDown = (e: PointerEvent) => {
			const target = e.target;
			if (!(target instanceof Node)) return;
			if (menuRef.current?.contains(target)) return;
			if (taRef.current?.contains(target)) return;
			setMenu(null);
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => document.removeEventListener("pointerdown", onPointerDown, true);
	}, [menu]);

	// 跨会话草稿同步 / 恢复与目标撰写态自动退出：必须放在 refreshMenus 之后（hook 入参直接引用它）
	// 且在外部槽位 hook 之后调用，保持「回填 → 草稿恢复」的副作用顺序
	useChatInputDraftSync({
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
	});

	useEffect(() => {
		if (!fileSearch || !fileSearch.ok) return;
		const resolve = fileWaiters.current.get(fileSearch.reqId);
		if (!resolve) return;
		fileWaiters.current.delete(fileSearch.reqId);
		resolve(fileSearch.results ?? []);
	}, [fileSearch]);

	const updateCompletions = (value: string) => refreshMenus(value, null);

	useEffect(() => {
		const el = menuRef.current?.querySelector(".slash-item.active");
		el?.scrollIntoView({ block: "nearest" });
	}, [menuIndex, menu]);

	const acceptSlash = (cmd?: SlashCommandInfo) => {
		const list = menu?.kind === "slash" ? menu.items : [];
		const pick = cmd ?? list[menuIndex % Math.max(list.length, 1)];
		if (!pick) {
			setMenu(null);
			return;
		}
		const m = text.match(/^\/([^\s]*)([\s\S]*)$/);
		const rest = m ? m[2] : "";
		const next = `/${pick.name} ${rest}`;
		applyComposerText(next, { persist: true });
		setMenu(null);
		taRef.current?.focus();
	};

	const acceptAt = (hit?: AtHit, start?: number) => {
		const cur = menu?.kind === "at" ? menu : null;
		const list = cur?.items ?? [];
		const pick = hit ?? list[menuIndex % Math.max(list.length, 1)];
		const at = start ?? cur?.start;
		if (!pick || at === undefined) {
			setMenu(null);
			return;
		}
		const ta = taRef.current;
		const cursor = ta ? (ta.selectionStart ?? text.length) : text.length;
		const replaceEnd = cur?.end !== undefined && cur.end >= at ? cur.end : cursor;
		const atts = pick.attachments ?? [];
		const conversation =
			pick.providerId === "host:group-conversations"
				? groupConversations.find((item) => item.id === pick.hint)
				: undefined;
		const groupMember = groupDevices?.find((member) =>
			pick.providerId === "host:group-devices" ? member.id === pick.hint : member.id === conversation?.botId,
		);
		const rawText = pick.text ?? (groupMember ? `@${groupMember.name}` : pick.title);
		if (groupDevices && pick.providerId === "host:group-devices" && pick.hint)
			selectedGroupDevices.current.add(pick.hint);
		const insert = atts.length > 0 && !rawText.startsWith("@") ? `@${rawText} ` : `${rawText} `;
		const next = `${text.slice(0, at)}${insert}${text.slice(replaceEnd)}`;
		applyComposerText(next, { persist: true });
		if (groupMember)
			groupReferences.current.push({
				start: at,
				end: at + rawText.length,
				member: groupMember,
				conversationId: conversation?.id,
			});
		setMenu(null);
		for (const a of atts) {
			try {
				onAddPathAttachment?.({
					path: a.path,
					name: a.name ?? a.path.split("/").pop() ?? a.path,
					...(a.mode ? { mode: a.mode } : { mode: "reference" as const }),
					...(typeof a.isDir === "boolean" ? { isDir: a.isDir } : {}),
					...(a.lines ? { lines: a.lines } : {}),
					silent: true,
				});
			} catch {}
		}
		requestAnimationFrame(() => {
			const el = taRef.current;
			if (!el) return;
			el.focus();
			el.selectionStart = el.selectionEnd = at + insert.length;
		});
	};

	const acceptMenu = (item?: SlashCommandInfo | AtHit) => {
		if (!menu) return;
		if (menu.kind === "slash") acceptSlash(item as SlashCommandInfo | undefined);
		else acceptAt(item as AtHit | undefined, menu.start);
	};

	const copyLastAssistant = async () => {
		const msgs = getLiveMessagesSnapshot().messages;
		const last = [...msgs]
			.reverse()
			.find((m) => m.role === "assistant" && m.content.some((b) => b.type === "text" && (b as { text?: string }).text));
		const textToCopy = last?.content
			.filter((b) => b.type === "text")
			.map((b) => (b as { text: string }).text)
			.join("\n");
		if (!textToCopy) {
			onNotice("warning", t("slashCopyEmpty"));
			return;
		}
		const ok = await copyTextToClipboard(textToCopy);
		if (ok) {
			onNotice("info", t("slashCopied"));
		} else {
			onNotice("error", t("slashCopyFailed"));
		}
	};

	const handleFiles = (files: FileList | File[] | null) => {
		if (groupDevices) return;
		if (!files || files.length === 0) {
			onNotice("warning", t("foldersNotSupported"));
			return;
		}
		const images = Array.from(files).filter((f) => isRasterImage(f.type));
		const others = Array.from(files).filter((f) => !isRasterImage(f.type));
		const noVision = currentModelNoVision();
		if (images.length > 0 && noVision) {
			onNotice("warning", noVision);
		} else if (images.length > 0) {
			onAddImageFiles(images);
		}
		if (others.length > 0) onAddLocalFiles(others);
	};

	const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
		const files = collectClipboardFiles(e.clipboardData?.items, e.clipboardData?.files);
		if (files.length === 0) return;
		e.preventDefault();
		handleFiles(files);
	};

	const currentModelNoVision = (): string | null => {
		const m = modelState?.model;
		if (!m?.id) return null;
		const info = models.find((x) => x.id === m.id);
		return info && info.vision === false ? t("modelNoVision", { name: info.name }) : null;
	};

	const connected = ready;
	const sessionReady = ready && Boolean(sessionId);

	const canSteer = Boolean(
		capabilities.steer !== false &&
		!isDsh &&
		((engine !== "agy-acp" && engine !== "agy-quick" && engine !== "agy") || agySteerOnSend),
	);
	// 目标靶心按钮：保留在主组件渲染（并作为节点下传给工具栏），保证 buttons 结构单源。
	const showGoalToggle = !groupDevices && goalModeEnabled && !goalActive;
	const goalToggle = showGoalToggle ? (
		<button
			type="button"
			className="btn goal-toggle"
			title={goalMode ? t("goalSendTip") : t("goalComposeEnter")}
			aria-label={t("goalComposeEnter")}
			aria-pressed={goalMode}
			disabled={!connected}
			onClick={() => {
				setGoalCompose(!goalCompose);
				if (!IS_TOUCH) requestAnimationFrame(() => taRef.current?.focus());
			}}
		>
			<FiTarget />
		</button>
	) : null;

	useEffect(() => {
		lastTextRef.current = text;
	}, [text]);
	useEffect(() => {
		if (!groupDevices && /^\/[^\s]*$/.test(lastTextRef.current)) updateCompletions(lastTextRef.current);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [slashCommands]);

	const resolvePendingFill = (choice: TemplateFillChoice) => {
		const incoming = pendingFill;
		setPendingFill(null);
		if (incoming === null) return;
		const next = applyTemplateFill(lastTextRef.current, incoming, choice);
		if (next !== null) {
			setMenu(null);
			applyComposerText(next);
		}
		if (!IS_TOUCH) requestAnimationFrame(() => taRef.current?.focus());
	};

	const placeholderText = groupDevices
		? groupPrimaryBotName
			? t("chatInputGroupPlaceholderWithBot", { name: groupPrimaryBotName })
			: t("chatInputGroupPlaceholder")
		: connected
			? streaming
				? isDsh
					? t(IS_TOUCH ? "placeholderStreamingQueuedMobile" : "placeholderStreamingQueued")
					: t(IS_TOUCH ? "placeholderStreamingMobile" : "placeholderStreaming")
				: goalMode
					? t("goalBarPlaceholder")
					: effectivePlanMode
						? t(IS_TOUCH ? "placeholderPlanModeMobile" : "placeholderPlanMode")
						: IS_TOUCH
							? t("placeholderIdleMobile", { name: idleProjectName })
							: isModEnter
								? t("placeholderIdleMod", { name: idleProjectName })
								: t("placeholderIdle", { name: idleProjectName })
			: t("placeholderConnecting");

	const composerRef = useRef<HTMLDivElement>(null);
	const syncTextareaHeight = useCallback(() => {
		const ta = taRef.current;
		const box = composerRef.current;
		if (!ta || !box) return;
		const list = ta.closest("main")?.querySelector<HTMLElement>(".messages");
		const hBefore = box.getBoundingClientRect().height;
		const stBefore = list?.scrollTop ?? 0;

		const maxCap = getComposerSafeMaxH();
		ta.style.maxHeight = `${maxCap}px`;
		const isManualFixed = composerH != null && composerH > COMPOSER_MIN_H + 4;
		// 测量 naturalH 期间临时锁定容器 minHeight，防止 textarea 塌缩导致 .messages 变高钳位 scrollTop
		const prevBoxMinH = box.style.minHeight;
		if (hBefore > 0) box.style.minHeight = `${hBefore}px`;
		let naturalH = 0;
		let h = COMPOSER_MIN_H;
		try {
			ta.style.height = "auto";
			naturalH = ta.scrollHeight;
			if (isManualFixed) {
				h = Math.min(composerH, maxCap);
			} else {
				h = Math.min(Math.max(naturalH, COMPOSER_MIN_H), maxCap);
			}
			ta.style.height = `${h}px`;
		} finally {
			box.style.minHeight = prevBoxMinH;
		}
		ta.style.overflowY = naturalH > h ? "auto" : "hidden";

		if (list) {
			const grew = box.getBoundingClientRect().height - hBefore;
			if (shouldCompensateComposerGrowth(grew, list, stBefore)) list.scrollTop = stBefore + grew;
		}
	}, [text, composerH]);

	useLayoutEffect(() => {
		syncTextareaHeight();
	}, [syncTextareaHeight]);

	useEffect(() => {
		const ta = taRef.current;
		if (!ta || typeof ResizeObserver === "undefined") return;
		let lastWidth = Math.round(ta.getBoundingClientRect().width);
		const ro = new ResizeObserver((entries) => {
			const w = Math.round(entries[0]?.contentRect.width ?? ta.getBoundingClientRect().width);
			if (w === lastWidth) return;
			lastWidth = w;
			syncTextareaHeight();
		});
		ro.observe(ta);
		return () => ro.disconnect();
	}, [syncTextareaHeight]);

	const attachRowRef = useRef<HTMLDivElement>(null);
	const quickRowRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const attachEl = attachRowRef.current;
		const quickEl = quickRowRef.current;
		const root = document.documentElement;
		if (!attachEl && !quickEl) {
			root.style.removeProperty("--quick-row-h");
			return;
		}
		const apply = () => {
			const ah = attachEl ? attachEl.offsetHeight : 0;
			const qh = quickEl ? quickEl.offsetHeight : 0;
			const gap = attachEl && quickEl ? 6 : 0;
			root.style.setProperty("--quick-row-h", `${ah + gap + qh}px`);
		};
		apply();
		const ro = new ResizeObserver(apply);
		if (attachEl) ro.observe(attachEl);
		if (quickEl) ro.observe(quickEl);
		return () => {
			ro.disconnect();
			root.style.removeProperty("--quick-row-h");
		};
	}, [attachments.length, quickPhrasesEnabled, quickPhrases.length]);

	const buildPromptAttachments = () => attachments.map(mapChatAttachmentToPrompt);

	/**
	 * 目标态的材料：有路径的直接进规格；只有 base64 的随消息瞬态上传，服务端落盘成路径再进规格。
	 * 两者都没有的才给 notice（R6 不静默），但**不拦截发送**。
	 */
	const goalMaterials = (resolvedAttachments = buildPromptAttachments()) => {
		const projection = goalMaterialsOf(resolvedAttachments);
		if (projection.unusable.length > 0) {
			onNotice("warning", t("goalMaterialUnaddressable", { names: projection.unusable.join("、") }));
		}
		return projection;
	};

	const clearDraftAfterConsume = () => {
		if (draftLocalKey) {
			try {
				localStorage.removeItem(draftLocalKey);
			} catch {}
		}
		if (draftTimerRef.current) {
			clearTimeout(draftTimerRef.current);
			draftTimerRef.current = null;
		}
		touchedRef.current = false;
		const now = Date.now();
		appliedDraftTsRef.current = now;
		textMirrorRef.current = "";
		lastEditTsRef.current = 0;
		// 同步清空服务端草稿，避免 steer/排队未走常规开轮路径时切换会话又恢复已发送内容
		if (!groupDevices && !preserveAcrossRef.current && draftSessionKey && sessionId && connected) {
			appSend({ type: "draft_update", sessionId, text: "", ts: now });
		}
	};

	const finishSubmitFocus = () => {
		// 触屏设备发送/排队/插队后主动失焦收起虚拟键盘；桌面端保留回焦方便继续输入。
		if (IS_TOUCH) {
			taRef.current?.blur();
		} else {
			taRef.current?.focus();
		}
	};

	const groupSending = useRef(false);
	const fileUploadingRef = useRef(false);
	const uploadAbortRef = useRef<AbortController | null>(null);
	const latestSessionIdRef = useRef(sessionId);
	latestSessionIdRef.current = sessionId;
	const latestAttachmentsRef = useRef(attachments);
	latestAttachmentsRef.current = attachments;
	useEffect(() => {
		return () => {
			uploadAbortRef.current?.abort();
			uploadAbortRef.current = null;
		};
	}, [sessionId]);
	const attachmentListSig = (list: typeof attachments) => list.map((a) => a.key || a.path || a.name).join("\0");
	const resolveSendAttachments = async (origin: {
		sessionId?: string;
		trimmed: string;
		checkTextUnchanged: boolean;
	}): Promise<ReturnType<typeof buildPromptAttachments> | null> => {
		if (!hasPendingFileUploads(attachments)) {
			return buildPromptAttachments();
		}
		if (fileUploadingRef.current) {
			onNotice("info", isZhLocale(locale) ? "附件正在上传中，请稍候…" : "Uploading attachments, please wait…");
			return null;
		}
		const snapshotAttachments = attachments;
		const originAttachSig = attachmentListSig(snapshotAttachments);
		const controller = new AbortController();
		uploadAbortRef.current = controller;
		fileUploadingRef.current = true;
		try {
			const prepared = await preparePromptAttachmentsForSend(snapshotAttachments, {
				clientId: getClientId(),
				signal: controller.signal,
				onUploaded: (idx, uploaded) => {
					// 多附件部分上传成功时即时回写 uploadPath，避免部分失败重试时重复上传留孤儿
					const target = snapshotAttachments[idx];
					if (target && !target.uploadPath) {
						target.uploadPath = uploaded.uploadPath;
					}
				},
			});
			if (controller.signal.aborted || latestSessionIdRef.current !== origin.sessionId) {
				return null;
			}
			if (
				(origin.checkTextUnchanged && textMirrorRef.current.trim() !== origin.trimmed) ||
				attachmentListSig(latestAttachmentsRef.current) !== originAttachSig
			) {
				onNotice(
					"info",
					isZhLocale(locale)
						? "上传期间内容或附件已变更，请重新点击发送"
						: "Input or attachments changed during upload — please send again",
				);
				return null;
			}
			return prepared;
		} catch (err) {
			if (controller.signal.aborted) return null;
			const detail = err instanceof Error ? err.message : String(err);
			onNotice("error", t("fileUploadFailed", { error: detail }));
			return null;
		} finally {
			if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
			fileUploadingRef.current = false;
		}
	};
	const submit = (queue = false) => {
		const trimmed = text.trim();
		const hasAttach = attachments.length > 0;
		// 目标是一个字符串：目标态下光有附件不算内容（附件只能是目标的材料，不能代替目标）。
		if (!trimmed && (goalMode || !hasAttach)) return;
		if (!connected) {
			onNotice("error", t("netDisconnected"));
			return;
		}
		if (!sessionReady) {
			onNotice("warning", t("sessionInitializingNotice"));
			return;
		}
		if (fileUploadingRef.current) {
			onNotice("info", isZhLocale(locale) ? "附件正在上传中，请稍候…" : "Uploading attachments, please wait…");
			return;
		}
		if (groupDevices) {
			if (!onGroupSend || groupSending.current) return;
			let destination: string | undefined;
			try {
				destination = groupReferenceDestination(groupReferences.current);
			} catch (error) {
				onNotice("error", (error as Error).message);
				return;
			}
			groupSending.current = true;
			const serialized = serializeGroupMemberReferences(text, groupReferences.current);
			void onGroupSend(
				serialized.text.trim(),
				[
					...new Set([
						...serialized.targets,
						...groupMessageTargets(trimmed, groupDevices).filter((id) => selectedGroupDevices.current.has(id)),
					]),
				],
				destination,
				{ planOnly: groupPlanOnly },
			)
				.then((ok) => {
					if (ok && textMirrorRef.current.trim() === trimmed) {
						applyComposerText("");
						selectedGroupDevices.current.clear();
						groupReferences.current = [];
						groupReferenceText.current = "";
						clearDraftAfterConsume();
						onSent();
						finishSubmitFocus();
					}
				})
				.catch((error: unknown) => onNotice("error", String(error)))
				.finally(() => {
					groupSending.current = false;
				});
			return;
		}
		// 执行期护栏：键盘 Enter / 快捷指令可能绕过禁用的按钮，这里再拦一次（与按钮共用同一条判定）。
		const block = sendBlockedReason({
			attachments,
			conversationRefSupported: Boolean(capabilities.conversationRef),
		});
		if (block) {
			onNotice(block.level, t(block.key));
			return;
		}
		if (goalMode) {
			const sendGoal = (resolvedAttachments: ReturnType<typeof buildPromptAttachments>) => {
				const prefsLocked = goal?.locked ?? true;
				const prefsRounds = goal?.maxRounds ?? 0;
				const prefsReview = (goal?.reviewModel ?? "").trim() ? (goal?.reviewModel as string) : "";
				// 附件在目标态不再是死路：能寻址的都作为材料指针带走（issue #962）。
				const { materials, blobs: materialBlobs } = goalMaterials(resolvedAttachments);
				let ok = false;
				if (goalRefine) {
					ok = appSend({
						type: "start_goal_wizard",
						text: trimmed,
						...(prefsReview ? { wizardModel: prefsReview } : {}),
						maxRounds: prefsRounds,
						locked: prefsLocked,
						...(materials.length > 0 ? { materials } : {}),
						...(materialBlobs.length > 0 ? { materialBlobs } : {}),
					});
				} else {
					ok = appSend({
						type: "set_goal",
						goal: trimmed,
						...(prefsReview ? { reviewModel: prefsReview } : {}),
						maxRounds: prefsRounds,
						locked: prefsLocked,
						...(materials.length > 0 ? { materials } : {}),
						...(materialBlobs.length > 0 ? { materialBlobs } : {}),
					});
				}
				if (goalPlan) {
					appSend({ type: "set_plan_mode", enabled: true });
					// 「计划」是一次性修饰（这次发送顺带开计划模式），发送即消费；
					// 否则这个持久偏好会在计划模式已被关掉之后仍然亮着，成为第二个真相源。
					setGoalPlan(false);
				}
				if (ok) {
					if (trimmed) pushPromptHistory(trimmed);
					historyIndexRef.current = -1;
					draftRef.current = "";
					applyComposerText("");
					clearDraftAfterConsume();
					setGoalCompose(false);
					onSent();
					finishSubmitFocus();
				} else {
					onNotice("error", t("netDisconnected"));
				}
			};
			if (hasPendingFileUploads(attachments)) {
				void resolveSendAttachments({ sessionId, trimmed, checkTextUnchanged: true }).then((resolved) => {
					if (resolved) sendGoal(resolved);
				});
			} else {
				sendGoal(buildPromptAttachments());
			}
			return;
		}
		if (trimmed === "/help") {
			const box = taRef.current?.closest(".inputbox")?.getBoundingClientRect();
			setHelpWidth(box?.width);
			setShowHelp(true);
			applyComposerText("");
			clearDraftAfterConsume();
			finishSubmitFocus();
			return;
		}
		if (trimmed === "/copy") {
			applyComposerText("");
			clearDraftAfterConsume();
			finishSubmitFocus();
			void copyLastAssistant();
			return;
		}
		const dispatchPrompt = (resolvedAttachments: ReturnType<typeof buildPromptAttachments>) => {
			if (
				appSend({
					type: "prompt",
					text: expandTemplateCommand(trimmed, commandTemplates),
					queue: queue || (streaming && !goalMode && !canSteer),
					attachments: resolvedAttachments,
				})
			) {
				if (trimmed) pushPromptHistory(trimmed);
				historyIndexRef.current = -1;
				draftRef.current = "";
				applyComposerText("");
				clearDraftAfterConsume();
				onSent();
				const m = modelState?.model;
				if (m) recordModelUsage(`${m.provider}/${m.id}`);
				finishSubmitFocus();
			} else {
				onNotice("error", t("netDisconnected"));
			}
		};
		if (hasPendingFileUploads(attachments)) {
			void resolveSendAttachments({ sessionId, trimmed, checkTextUnchanged: true }).then((resolved) => {
				if (resolved) dispatchPrompt(resolved);
			});
		} else {
			dispatchPrompt(buildPromptAttachments());
		}
	};

	const sendPhrase = (phrase: string, queue = false) => {
		if (groupDevices) return;
		const trimmed = phrase.trim();
		if (!trimmed) return;
		if (!connected) {
			onNotice("error", t("netDisconnected"));
			return;
		}
		if (!sessionReady) {
			onNotice("warning", t("sessionInitializingNotice"));
			return;
		}
		if (fileUploadingRef.current) {
			onNotice("info", isZhLocale(locale) ? "附件正在上传中，请稍候…" : "Uploading attachments, please wait…");
			return;
		}
		// 与 submit() 共用发送门禁，防止快捷短语携带不支持的附件（如对话引用）绕过拦截
		const block = sendBlockedReason({
			attachments,
			conversationRefSupported: Boolean(capabilities.conversationRef),
		});
		if (block) {
			onNotice(block.level, t(block.key));
			return;
		}
		const dispatchPhrase = (resolvedAttachments: ReturnType<typeof buildPromptAttachments>) => {
			if (
				appSend({
					type: "prompt",
					text: trimmed,
					queue: queue || (streaming && !goalMode && !canSteer),
					attachments: resolvedAttachments,
				})
			) {
				if (trimmed) pushPromptHistory(trimmed);
				historyIndexRef.current = -1;
				draftRef.current = "";
				flushComposerDraft();
				onSent();
				const m = modelState?.model;
				if (m) recordModelUsage(`${m.provider}/${m.id}`);
				finishSubmitFocus();
			} else {
				onNotice("error", t("netDisconnected"));
			}
		};
		if (hasPendingFileUploads(attachments)) {
			void resolveSendAttachments({ sessionId, trimmed, checkTextUnchanged: false }).then((resolved) => {
				if (resolved) dispatchPhrase(resolved);
			});
		} else {
			dispatchPhrase(buildPromptAttachments());
		}
	};

	const onKeyDown = useComposerKeyDown({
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
		isTouch: IS_TOUCH,
		effectiveSendKey,
	});

	return (
		<div
			ref={composerRef}
			className="inputbar"
			onDragOver={(e) => {
				e.preventDefault();
			}}
			onDrop={(e) => {
				e.preventDefault();
				e.stopPropagation();
				handleFiles(e.dataTransfer?.files ?? null);
			}}
		>
			{attachments.length > 0 && (
				<ChatInputAttachmentsBar
					attachments={attachments}
					onRemoveAttachment={onRemoveAttachment}
					onAnnotateImage={onAnnotateImage}
					rowRef={attachRowRef}
				/>
			)}
			{menu && menu.items.length > 0 && (
				<ChatInputAutocomplete
					menu={menu}
					menuIndex={menuIndex}
					setMenuIndex={setMenuIndex}
					onAccept={acceptMenu}
					onClose={() => setMenu(null)}
					groupDevices={Boolean(groupDevices)}
					groupConversationError={groupConversationError}
					menuRef={menuRef}
					sourceLabel={SOURCE_LABEL}
					slashDesc={slashDesc}
					slashHint={slashHint}
				/>
			)}
			{pendingFill !== null && (
				<div className="modal-backdrop" onClick={() => resolvePendingFill("cancel")}>
					<div
						className="slash-help"
						role="dialog"
						aria-modal="true"
						aria-label={t("tpl.confirmFillTitle")}
						style={{ maxWidth: 420 }}
						onClick={(e) => e.stopPropagation()}
					>
						<div className="slash-help-head">
							<span>{t("tpl.confirmFillTitle")}</span>
						</div>
						<div className="slash-help-body" style={{ padding: "12px 16px" }}>
							<p style={{ margin: "0 0 14px", lineHeight: 1.5 }}>{t("tpl.confirmFillDesc")}</p>
							<div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
								<button type="button" className="btn" autoFocus onClick={() => resolvePendingFill("cancel")}>
									{t("cancel")}
								</button>
								<button type="button" className="btn" onClick={() => resolvePendingFill("append")}>
									{t("tpl.confirmFillAppend")}
								</button>
								<button type="button" className="btn primary" onClick={() => resolvePendingFill("overwrite")}>
									{t("tpl.confirmFillOverwrite")}
								</button>
							</div>
						</div>
					</div>
				</div>
			)}
			<ChatInputSlashHelp
				showHelp={showHelp}
				helpWidth={helpWidth}
				onClose={() => setShowHelp(false)}
				allSlashCommands={allSlashCommands}
				sourceLabel={SOURCE_LABEL}
				slashDesc={slashDesc}
				slashHint={slashHint}
			/>
			{quickPhrasesEnabled && quickPhrases.length > 0 && (
				<div className="quick-row" aria-label={t("quickPhrases")} ref={quickRowRef}>
					{quickPhrases.map((p) => (
						<button
							key={p}
							type="button"
							className="quick-chip"
							title={`${t("quickPhrasesTip", { text: p })}（${t("quickPhrasesSendTip")}）`}
							disabled={!connected}
							onClick={() => sendPhrase(p)}
							onContextMenu={(e) => {
								e.preventDefault();
								e.stopPropagation();
								sendPhrase(p, true);
							}}
						>
							{p}
						</button>
					))}
				</div>
			)}
			<div className="inputbox" data-pi-anchor="composer">
				<div
					className={`composer-resize${composerH != null && composerH > COMPOSER_MIN_H + 4 ? " is-manual" : ""}`}
					aria-label={
						composerH != null && composerH > COMPOSER_MIN_H + 4 ? t("composerResizeFixed") : t("composerResize")
					}
					role="separator"
					aria-orientation="horizontal"
					aria-valuenow={Math.round(composerH ?? COMPOSER_MIN_H)}
					aria-valuemin={COMPOSER_MIN_H}
					aria-valuemax={COMPOSER_MAX_H}
					onPointerDown={(e) => {
						e.currentTarget.setPointerCapture?.(e.pointerId);
						const cur = taRef.current?.getBoundingClientRect().height;
						dragResizeRef.current = {
							startY: e.clientY,
							startH: typeof cur === "number" && Number.isFinite(cur) ? cur : (composerH ?? COMPOSER_MIN_H),
							next: null,
						};
					}}
					onPointerMove={(e) => {
						const d = dragResizeRef.current;
						if (!d) return;
						const maxCap = getComposerSafeMaxH();
						const next = Math.min(maxCap, Math.max(COMPOSER_MIN_H, d.startH + (d.startY - e.clientY)));
						d.next = next;
						if (next <= COMPOSER_MIN_H + 4) {
							setComposerH(null);
						} else {
							setComposerH(next);
						}
					}}
					onPointerUp={() => {
						const next = dragResizeRef.current?.next;
						dragResizeRef.current = null;
						if (next == null) return;
						try {
							if (next <= COMPOSER_MIN_H + 4) {
								setComposerH(null);
								localStorage.removeItem(COMPOSER_H_KEY);
							} else {
								const rounded = Math.round(next);
								setComposerH(rounded);
								localStorage.setItem(COMPOSER_H_KEY, String(rounded));
							}
						} catch {}
					}}
					onPointerCancel={() => {
						dragResizeRef.current = null;
					}}
					onDoubleClick={() => {
						setComposerH(null);
						try {
							localStorage.removeItem(COMPOSER_H_KEY);
						} catch {}
					}}
				>
					<span className="composer-resize-tip">
						{composerH != null && composerH > COMPOSER_MIN_H + 4 ? t("composerResizeFixed") : t("composerResize")}
					</span>
				</div>
				<input
					ref={fileInputRef}
					type="file"
					multiple
					hidden
					onChange={(e) => {
						handleFiles(e.target.files);
						e.target.value = "";
					}}
				/>
				<textarea
					ref={taRef}
					value={text}
					rows={1}
					placeholder={placeholderText}
					disabled={!connected}
					onChange={(e) => {
						handleTextChange(e.target.value, e.target.selectionStart ?? e.target.value.length);
					}}
					onSelect={(e) => {
						if (menu?.kind === "at") {
							const cur = (e.target as HTMLTextAreaElement).selectionStart;
							if (cur < menu.start || cur > menu.end) {
								setMenu(null);
							}
						}
					}}
					onCompositionEnd={imeGuard.onCompositionEnd}
					onBlur={flushComposerDraft}
					onKeyDown={onKeyDown}
					onPaste={onPaste}
				/>
				{effectivePlanMode && (
					<button
						type="button"
						style={{
							display: "inline-flex",
							alignItems: "center",
							gap: 4,
							fontSize: 11,
							color: "var(--accent, #38bdf8)",
							background: "var(--accent-soft, rgba(56, 189, 248, 0.1))",
							padding: "2px 8px",
							borderRadius: 12,
							position: "absolute",
							right: 12,
							top: 8,
							cursor: "pointer",
							border: "1px solid var(--border, rgba(255, 255, 255, 0.1))",
							zIndex: 2,
						}}
						onClick={() => appSend({ type: "set_plan_mode", enabled: false })}
						title={t("planModeTip")}
					>
						📋 {t("planModeBadge")} <span style={{ marginLeft: 2, opacity: 0.7 }}>✕</span>
					</button>
				)}
				{groupDevices && groupPlanOnly && (
					<button
						type="button"
						style={{
							display: "inline-flex",
							alignItems: "center",
							gap: 4,
							fontSize: 11,
							color: "var(--accent, #38bdf8)",
							background: "var(--accent-soft, rgba(56, 189, 248, 0.1))",
							padding: "2px 8px",
							borderRadius: 12,
							position: "absolute",
							right: 12,
							top: 8,
							cursor: "pointer",
							border: "1px solid var(--border, rgba(255, 255, 255, 0.1))",
							zIndex: 2,
						}}
						onClick={() => setGroupPlanOnly(false)}
						title={t("chatInputGroupPlanModeTip")}
					>
						📋 {t("chatInputGroupPlanMode")} <span style={{ marginLeft: 2, opacity: 0.7 }}>✕</span>
					</button>
				)}
				<ChatInputToolbar
					streaming={streaming}
					goalMode={goalMode}
					goalToggle={goalToggle}
					connected={connected}
					sessionReady={sessionReady}
					canSteer={canSteer}
					isModEnter={isModEnter}
					text={text}
					attachments={attachments}
					conversationRefSupported={Boolean(capabilities.conversationRef)}
					taRef={taRef}
					fileInputRef={fileInputRef}
					onAbort={onAbort}
					submit={submit}
					handleTextChange={handleTextChange}
					groupDevices={groupDevices}
					groupPlanOnly={groupPlanOnly}
					setGroupPlanOnly={setGroupPlanOnly}
					composerActions={composerActions}
					composerLeading={composerLeading}
					onUiAction={onUiAction}
					openPicker={openPicker}
					onNotice={onNotice}
					modelState={modelState}
					models={models}
					modelsLoading={modelsLoading}
					onManageModels={onManageModels}
					providerKeys={providerKeys}
					providers={providers}
					defaultModel={defaultModel}
					claudePermCurrent={claudePermCurrent}
					claudePermModes={claudePermModes}
					dshPermCurrent={dshPermCurrent}
					dshPermOptions={dshPermOptions}
					dshPermDefault={dshPermDefault}
					dshPreset={dshPreset}
					dshPresets={dshPresets}
					dshPresetDefault={dshPresetDefault}
					dshBlank={dshBlank}
					conversationId={conversationId}
				/>
			</div>
		</div>
	);
});
