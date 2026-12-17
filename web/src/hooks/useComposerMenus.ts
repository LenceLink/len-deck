import { useEffect, useRef, useState } from "react";
import type { FileSearchResult, SlashCommandInfo } from "../types";
import type { GroupBotConversation, GroupDevice } from "../device-group-messages";
import type { Translate } from "../i18n";
import { appSend } from "../app-globals";
import { mapCanvasHits, searchCanvasMentions } from "../canvas-mentions";
import { getLastBrowserControlPages, pokeBrowserControl } from "../browser-control";
import { getPluginComposerProvider, listPluginComposerProviders } from "../plugin-host";
import { groupConversationHits } from "../device-group-messages";
import { nextSearchReqId } from "../search-req-id";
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

const AT_FILE_SEARCH_DEBOUNCE_MS = 200;

export type ComposerMenu =
	{ kind: "slash"; items: SlashCommandInfo[] } | { kind: "at"; start: number; end: number; items: AtHit[] };

export interface ComposerMenusParams {
	ready: boolean;
	groupDevices?: readonly GroupDevice[];
	groupConversations: readonly GroupBotConversation[];
	allSlashCommands: SlashCommandInfo[];
	slashCommands: SlashCommandInfo[];
	slashDesc: (c: SlashCommandInfo) => string;
	t: Translate;
	onSearchFiles?: (reqId: number, query: string) => void;
	capabilities: { pageRef?: boolean };
	fileSearch?: { reqId: number; ok: boolean; results: FileSearchResult[] } | null;
}

/** 输入框斜杠/@ 补全菜单状态、文件搜索防抖与候选刷新（原 ChatInput 内联逻辑原样抽离）。 */
export function useComposerMenus({
	ready,
	groupDevices,
	groupConversations,
	allSlashCommands,
	slashCommands,
	slashDesc,
	t,
	onSearchFiles,
	capabilities,
	fileSearch,
}: ComposerMenusParams) {
	const [menu, setMenu] = useState<ComposerMenu | null>(null);
	const [menuIndex, setMenuIndex] = useState(0);
	const atReqRef = useRef(0);
	const fileWaiters = useRef(new Map<number, (v: unknown) => void>());
	const fileSearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const fileSearchAbortRef = useRef<AbortController | null>(null);
	const menuTextRef = useRef("");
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

	useEffect(() => {
		if (!fileSearch || !fileSearch.ok) return;
		const resolve = fileWaiters.current.get(fileSearch.reqId);
		if (!resolve) return;
		fileWaiters.current.delete(fileSearch.reqId);
		resolve(fileSearch.results ?? []);
	}, [fileSearch]);
	const updateCompletions = (value: string) => refreshMenus(value, null);
	return {
		menu,
		setMenu,
		menuIndex,
		setMenuIndex,
		atReqRef,
		menuTextRef,
		cancelPendingFileSearch,
		refreshMenus,
		updateCompletions,
	};
}
