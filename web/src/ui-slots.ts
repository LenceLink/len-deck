import type {
	UiAlign,
	UiArrangeOp,
	UiSlotCardinality,
	UiSlotSpec,
	UiContribution,
	UiItemKind,
	UiLayoutPrefs,
	UiPluginInfo,
	UiSelectOption,
	UiSlotId,
} from "./types";
import { LP_SECTION_ENTRY_ID } from "./left-sections";
import { excludeBuiltinModules } from "../../server/builtin-modules";
import { isZhLocale } from "./pick-locale";
import { BUILTIN_UI_ITEMS_CHROME } from "./ui-slot-items/chrome";
import { BUILTIN_UI_ITEMS_PANELS } from "./ui-slot-items/panels";
import { BUILTIN_UI_ITEMS_MENUS_SESSION } from "./ui-slot-items/menus-session";
import { BUILTIN_UI_ITEMS_MENUS_FILE } from "./ui-slot-items/menus-file";
import type { BuiltinUiItem } from "./ui-slot-items/types";

export type { BuiltinUiItem } from "./ui-slot-items/types";

export type {
	UiAlign,
	UiArrangeOp,
	UiSlotCardinality,
	UiSlotSpec,
	UiContribution,
	UiItemKind,
	UiLayoutPrefs,
	UiPluginInfo,
	UiSelectOption,
	UiSlotId,
};

export interface UiDiagnostic {
	level: UiDiagnosticLevel;
	pluginId?: string;
	entryId?: string;
	slot?: UiSlotId;
	message: string;
}

type UiDiagnosticLevel = "info" | "warn" | "error";

const UI_ITEM_KINDS: ReadonlySet<string> = new Set([
	"view",
	"action",
	"badge",
	"menu",
	"page",
	"organizer",
	"divider",
	"toggle",
	"input",
	"progress",
	"select",
]);

const KNOWN_WHEN_VALUES: ReadonlySet<string> = new Set([
	"disabled",
	"always",
	"never",
	"file.isDir",
	"file.isFile",
	"session.isRunning",
	"message.hasSelection",
	"search.isSession",
	"search.isProject",
	"search.isFile",
	"search.isFolder",
	"search.isPlugin",
]);

const SLOT_IDS: UiSlotId[] = [
	"topbar.primary",
	"topbar.overflow",
	"notice.actions",
	"leftpanel.sections",
	"leftpanel.projects.actions",
	"leftpanel.project",
	"leftpanel.running.actions",
	"leftpanel.running",
	"leftpanel.history.actions",
	"leftpanel.history",
	"leftpanel.sessions",
	"chat.header",
	"chat.empty",
	"message.actions",
	"goalbar.actions",
	"composer.leading",
	"composer.actions",
	"rightpanel.tabs",
	"bottomdock.tabs",
	"terminal.toolbar",
	"scm.toolbar",
	"bottombar",
	"file.preview.toolbar",
	"contextmenu.topbar",
	"contextmenu.message",
	"contextmenu.session",
	"contextmenu.project",
	"contextmenu.file",
	"contextmenu.search",
	"contextmenu.toolcall",
	"contextmenu.bot",
	"tool.card.footer",
	"settings.pages",
	"tasks.panel",
	"modal.dialog",
	"sidebar.left",
	"sidebar.right",
	"device.group.header",
	"device.group.actions",
	"device.group.workspace",
];

export const UI_SLOT_SPECS: readonly UiSlotSpec[] = SLOT_IDS.map((slot) => ({
	slot,
	cardinality: "list" as const,
}));

function uiSlotCardinality(slot: UiSlotId): UiSlotCardinality {
	return UI_SLOT_SPECS.find((spec) => spec.slot === slot)?.cardinality ?? "list";
}

export function applyUiSlotCardinality<T extends { id: string; hidden: boolean }>(
	entries: readonly T[],
	cardinality: UiSlotCardinality,
): { entries: T[]; winner?: T; conflicts: T[] } {
	if (cardinality === "list") return { entries: [...entries], conflicts: [] };
	const winnerIndex = entries.findIndex((entry) => !entry.hidden);
	if (winnerIndex < 0) return { entries: [...entries], conflicts: [] };
	const conflicts = entries.filter((entry, index) => index !== winnerIndex && !entry.hidden);
	const resolved = entries.map((entry, index) =>
		index === winnerIndex || entry.hidden ? entry : { ...entry, hidden: true },
	);
	return { entries: resolved, winner: entries[winnerIndex], conflicts };
}

/**
 * 宿主内置 UI 条目聚合（纯数据已按 slot 域拆到 web/src/ui-slot-items/，本文件只做汇总）。
 * 顺序保持与拆分前完全一致，条目顺序即同 slot 内的稳定排序依据。
 */
export const BUILTIN_UI_ITEMS: BuiltinUiItem[] = [
	...BUILTIN_UI_ITEMS_CHROME,
	...BUILTIN_UI_ITEMS_PANELS,
	...BUILTIN_UI_ITEMS_MENUS_SESSION,
	...BUILTIN_UI_ITEMS_MENUS_FILE,
];

export const PLUGIN_VIEW_ITEM_ID = "__view";

export const REQUIRED_TOPBAR_ITEM_IDS: ReadonlySet<string> = new Set(["host:settings", "host:history", "host:files"]);

export const HIDDEN_FROM_LAYOUT_ITEM_IDS: ReadonlySet<string> = new Set([
	"host:history",
	"host:files",
	// 左栏「运行的对话 / 历史」两个分区自左栏改版后已并入「最近项目」树（LeftPanel 的 sectionNodes
	// 里 convs / sessions 恒为 null），布局页再给它们开关只会让用户以为能控制，故不再展示。
	"host:lp-running",
	"host:lp-history",
]);

export function pluginViewItemId(pluginId: string): string {
	return `${pluginId}:${PLUGIN_VIEW_ITEM_ID}`;
}

export function isPluginViewItem(entry: { id: string; source: string }): boolean {
	if (!entry.source.startsWith("plugin:")) return false;
	return entry.id === pluginViewItemId(entry.source.slice("plugin:".length));
}

export function setPluginViewPinned(
	layout: UiLayoutPrefs | undefined,
	pluginId: string,
	pinned: boolean,
): UiLayoutPrefs {
	const id = pluginViewItemId(pluginId);
	const hidden = (layout?.hidden ?? []).filter((x) => x !== id);
	const shown = (layout?.shown ?? []).filter((x) => x !== id);
	if (pinned) shown.push(id);
	else hidden.push(id);
	return { ...layout, hidden, shown };
}

export function setPluginViewOrder(layout: UiLayoutPrefs | undefined, pluginIds: readonly string[]): UiLayoutPrefs {
	const pluginItemIds = pluginIds.map(pluginViewItemId);
	const pluginSet = new Set(pluginItemIds);
	const order = (layout?.order ?? []).filter((id) => !pluginSet.has(id));
	return { ...layout, order: [...order, ...pluginItemIds] };
}

const SCREENSHOT_ITEM_ID = "host:composer-screenshot";

/**
 * 权限模式选择器改为占用截图槽位（用户要求「把剪刀按钮换成模式选择」）：
 * - 截图按钮默认永不再显示（旧布局里排过序的也强制隐藏）；
 * - 权限模式条目排到截图原来锚定的位置（模板/附件之后）。
 * 注意必须每轮都执行，不能像下面那样遇到 `order.includes(...)` 就提前返回，否则已排过序的用户不会迁移。
 */
const SCREENSHOT_SLOT_REPLACEMENT_ID = "host:composer-claude-perm";

/**
 * 早期布局快照里没有截图按钮，未登记进 `order` 的条目会排在所有已排序条目之后。
 * 把截图按钮锚定在模板（无模板时锚定附件）之后，老用户也能直接拿到左侧第三个位。
 *
 * 现在截图槽位被权限模式选择器占用：强制隐藏截图、把模式条目补到同一位置。
 */
function migrateScreenshotOrder<T extends UiLayoutPrefs>(src: T): T {
	const order = [...(src.order ?? [])];
	const shown = src.shown ?? [];
	// 用户手动在布局设置里重新勾选过截图时尊重其选择，否则默认隐藏（位置让给权限模式）。
	const hidden = shown.includes(SCREENSHOT_ITEM_ID)
		? (src.hidden ?? [])
		: [...(src.hidden ?? []).filter((id) => id !== SCREENSHOT_ITEM_ID), SCREENSHOT_ITEM_ID];
	if (order.includes(SCREENSHOT_SLOT_REPLACEMENT_ID)) {
		return { ...src, order, hidden };
	}
	const anchor = ["host:composer-templates", "host:composer-upload", SCREENSHOT_ITEM_ID]
		.map((id) => order.indexOf(id))
		.find((index) => index >= 0);
	const next = [...order];
	if (anchor === undefined) next.push(SCREENSHOT_SLOT_REPLACEMENT_ID);
	else next.splice(anchor + 1, 0, SCREENSHOT_SLOT_REPLACEMENT_ID);
	return { ...src, order: next, hidden };
}

const BRAND_ITEM_ID = "host:brand";
const BRAND_OLD_IDS: readonly string[] = ["host:brand-logo", "host:brand-name"];

function migrateBrandLayout<T extends UiLayoutPrefs>(src: T): T {
	const hasOld =
		(src.hidden ?? []).some((id) => BRAND_OLD_IDS.includes(id)) ||
		(src.shown ?? []).some((id) => BRAND_OLD_IDS.includes(id)) ||
		(src.order ?? []).some((id) => BRAND_OLD_IDS.includes(id)) ||
		BRAND_OLD_IDS.some((id) => src.align?.[id] !== undefined) ||
		BRAND_OLD_IDS.some((id) => src.groups?.[id] !== undefined) ||
		BRAND_OLD_IDS.some((id) => src.labels?.[id] !== undefined) ||
		BRAND_OLD_IDS.some((id) => src.slots?.[id] !== undefined);
	if (!hasOld) return src;
	const mapList = (list: string[] | undefined): string[] | undefined => {
		if (!list) return undefined;
		const out: string[] = [];
		for (const id of list) {
			const mapped = BRAND_OLD_IDS.includes(id) ? BRAND_ITEM_ID : id;
			if (!out.includes(mapped)) out.push(mapped);
		}
		return out;
	};
	const foldDict = (
		dict: Record<string, string> | undefined,
		logoFirst: boolean,
	): Record<string, string> | undefined => {
		if (!dict) return undefined;
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(dict)) {
			if (BRAND_OLD_IDS.includes(k)) continue;
			out[k] = v;
		}
		if (out[BRAND_ITEM_ID] === undefined) {
			const picked = logoFirst
				? (dict[BRAND_OLD_IDS[0]!] ?? dict[BRAND_OLD_IDS[1]!])
				: (dict[BRAND_OLD_IDS[1]!] ?? dict[BRAND_OLD_IDS[0]!]);
			if (picked !== undefined) out[BRAND_ITEM_ID] = picked;
		}
		return out;
	};
	const foldAlign = (dict: Record<string, UiAlign> | undefined): Record<string, UiAlign> | undefined => {
		if (!dict) return undefined;
		const out: Record<string, UiAlign> = {};
		for (const [k, v] of Object.entries(dict)) {
			if (BRAND_OLD_IDS.includes(k)) continue;
			out[k] = v;
		}
		if (out[BRAND_ITEM_ID] === undefined) {
			const picked = dict[BRAND_OLD_IDS[0]!] ?? dict[BRAND_OLD_IDS[1]!];
			if (picked !== undefined) out[BRAND_ITEM_ID] = picked;
		}
		return out;
	};
	const foldSlots = (dict: Record<string, UiSlotId> | undefined): Record<string, UiSlotId> | undefined => {
		if (!dict) return undefined;
		const out: Record<string, UiSlotId> = {};
		for (const [k, v] of Object.entries(dict)) {
			if (BRAND_OLD_IDS.includes(k)) continue;
			out[k] = v;
		}
		if (out[BRAND_ITEM_ID] === undefined) {
			const picked = dict[BRAND_OLD_IDS[0]!] ?? dict[BRAND_OLD_IDS[1]!];
			if (picked !== undefined) out[BRAND_ITEM_ID] = picked;
		}
		return out;
	};
	return {
		...src,
		...(src.hidden ? { hidden: mapList(src.hidden) } : {}),
		...(src.shown ? { shown: mapList(src.shown) } : {}),
		...(src.order ? { order: mapList(src.order) } : {}),
		...(src.groups ? { groups: foldDict(src.groups, true) } : {}),
		...(src.labels ? { labels: foldDict(src.labels, false) } : {}),
		...(src.align ? { align: foldAlign(src.align) } : {}),
		...(src.slots ? { slots: foldSlots(src.slots) } : {}),
	};
}

export function withPluginViewItems(plugins: UiPluginInfo[]): UiPluginInfo[] {
	return excludeBuiltinModules(plugins).map((p) => {
		if (p.view === false) return p;
		const items = p.ui?.items ?? [];
		if (items.some((it) => it.id === PLUGIN_VIEW_ITEM_ID)) return p;
		const viewItem: UiContribution = {
			id: PLUGIN_VIEW_ITEM_ID,
			slot: "topbar.primary",
			label: p.name,
			...(p.nameEn ? { labelEn: p.nameEn } : {}),
			...(p.icon ? { icon: p.icon } : {}),
			...(p.iconSvg ? { iconSvg: p.iconSvg } : {}),
			kind: "view",
			view: `plugin:${p.id}`,
			order: 23,
			align: "end",
			hidden: true,
		};
		return {
			...p,
			ui: { items: [...items, viewItem], arrange: p.ui?.arrange ?? [] },
		};
	});
}

export interface UiSlotEntry {
	id: string;
	slot: UiSlotId;
	source: "host" | `plugin:${string}`;
	label: string;
	labelKey?: string;
	labelExplicit?: boolean;
	icon?: string;
	iconSvg?: string;
	hint?: string;
	kind: UiItemKind;
	action?: string;
	view?: string;
	group?: string;
	order: number;
	align: UiAlign;
	hidden: boolean;
	badge?: string;
	checked?: boolean;
	value?: string;
	progress?: number;
	options?: { value: string; label: string }[];
	when?: string[];
	children?: UiSlotEntry[];
	userOverrides: string[];
	arrangedBy: string[];
	movedFrom?: UiSlotId;
}

export function createHostSlotEntry(entry: {
	id: string;
	slot: UiSlotId;
	label: string;
	icon?: string;
	kind?: UiItemKind;
	order?: number;
	when?: string[];
}): UiSlotEntry {
	return {
		id: entry.id,
		slot: entry.slot,
		source: "host",
		label: entry.label,
		icon: entry.icon,
		kind: entry.kind ?? "action",
		order: entry.order ?? 100,
		align: "start",
		hidden: false,
		userOverrides: [],
		arrangedBy: [],
		when: entry.when,
	};
}

interface WorkingEntry extends UiSlotEntry {
	seq: number;
}

type RankMap = Map<string, number>;

function isSlotId(v: unknown): v is UiSlotId {
	return typeof v === "string" && (SLOT_IDS as string[]).includes(v);
}

function pluginLabel(item: UiContribution, zh: boolean): string {
	return zh ? item.label : (item.labelEn ?? item.label);
}

function pluginHint(item: UiContribution, zh: boolean): string | undefined {
	return zh ? (item.hint ?? item.hintEn) : (item.hintEn ?? item.hint);
}

function toChildEntry(
	parentId: string,
	slot: UiSlotId,
	source: `plugin:${string}`,
	item: UiContribution,
	zh: boolean,
): UiSlotEntry {
	const id = `${parentId}#${item.id}`;
	const children = childEntries(id, slot, source, item.children, zh);
	const hint = pluginHint(item, zh);
	const options = toSlotOptions(item.options, zh);
	const progress = clampProgress(item.progress);
	return {
		id,
		slot,
		source,
		label: pluginLabel(item, zh),
		labelExplicit: true,
		...(item.icon ? { icon: item.icon } : {}),
		...(item.iconSvg ? { iconSvg: item.iconSvg } : {}),
		...(hint ? { hint } : {}),
		kind: item.kind ?? "action",
		...(item.action ? { action: item.action } : {}),
		...(item.view ? { view: item.view } : {}),
		...(item.group ? { group: item.group } : {}),
		order: item.order ?? 100,
		align: "start",
		hidden: item.hidden ?? false,
		...(item.badge ? { badge: item.badge } : {}),
		...(typeof item.checked === "boolean" ? { checked: item.checked } : {}),
		...(typeof item.value === "string" ? { value: item.value } : {}),
		...(progress !== undefined ? { progress } : {}),
		...(item.when ? { when: item.when } : {}),
		...(options ? { options } : {}),
		...(children.length > 0 ? { children } : {}),
		userOverrides: [],
		arrangedBy: [],
	};
}

function childEntries(
	parentId: string,
	slot: UiSlotId,
	source: `plugin:${string}`,
	children: UiContribution[] | undefined,
	zh: boolean,
): UiSlotEntry[] {
	if (!children?.length) return [];
	return children
		.map((child, index) => ({ entry: toChildEntry(parentId, slot, source, child, zh), index }))
		.sort((a, b) => (a.entry.order === b.entry.order ? a.index - b.index : a.entry.order - b.entry.order))
		.map((x) => x.entry);
}

function toSlotOptions(
	options: UiSelectOption[] | undefined,
	zh: boolean,
): { value: string; label: string }[] | undefined {
	if (!options?.length) return undefined;
	return options.slice(0, 32).map((o) => ({
		value: o.value,
		label: zh ? (o.label ?? o.labelEn ?? o.value) : (o.labelEn ?? o.label ?? o.value),
	}));
}
function clampProgress(v: unknown): number | undefined {
	if (v === undefined) return undefined;
	const n = Number(v);
	if (!Number.isFinite(n)) return 0;
	return Math.min(100, Math.max(0, n));
}

function toWorkingEntry(
	id: string,
	slot: UiSlotId,
	source: `plugin:${string}`,
	item: UiContribution,
	zh: boolean,
	seq: number,
): WorkingEntry {
	const children = childEntries(id, slot, source, item.children, zh);
	const hint = pluginHint(item, zh);
	const progress = clampProgress(item.progress);
	const options = toSlotOptions(item.options, zh);
	return {
		id,
		slot,
		source,
		label: pluginLabel(item, zh),
		labelExplicit: true,
		...(item.icon ? { icon: item.icon } : {}),
		...(item.iconSvg ? { iconSvg: item.iconSvg } : {}),
		...(hint ? { hint } : {}),
		kind: item.kind ?? (slot === "settings.pages" ? "page" : "action"),
		...(item.action ? { action: item.action } : {}),
		...(item.view ? { view: item.view } : {}),
		...(item.group ? { group: item.group } : {}),
		order: item.order ?? 100,
		align: item.align ?? "start",
		hidden: item.hidden ?? false,
		...(item.badge ? { badge: item.badge } : {}),
		...(typeof item.checked === "boolean" ? { checked: item.checked } : {}),
		...(typeof item.value === "string" ? { value: item.value } : {}),
		...(progress !== undefined ? { progress } : {}),
		...(options ? { options } : {}),
		...(item.when ? { when: item.when } : {}),
		...(children.length > 0 ? { children } : {}),
		userOverrides: [],
		arrangedBy: [],
		seq,
	};
}

function sortEntries(entries: WorkingEntry[], rank: RankMap): WorkingEntry[] {
	return [...entries].sort((a, b) => {
		const ra = rank.get(a.id);
		const rb = rank.get(b.id);
		if (ra !== undefined || rb !== undefined) {
			if (ra !== undefined && rb !== undefined) return ra - rb;
			return ra !== undefined ? -1 : 1;
		}
		if (a.order !== b.order) return a.order - b.order;
		return a.seq - b.seq;
	});
}

function placeTopbarPluginViews(entries: WorkingEntry[], rank: RankMap): WorkingEntry[] {
	const unrankedViews = entries.filter((entry) => isPluginViewItem(entry) && !rank.has(entry.id));
	if (unrankedViews.length === 0) return entries;
	const rest = entries.filter((entry) => !isPluginViewItem(entry) || rank.has(entry.id));
	const anchor =
		["host:git", "host:terminal", "host:chat"]
			.map((id) => rest.findIndex((entry) => entry.id === id))
			.find((index) => index >= 0) ?? -1;
	const panel = rest.findIndex((entry) => entry.id === "host:plugins");
	let insertAt = anchor + 1;
	if (panel >= insertAt) insertAt = panel;
	insertAt = Math.max(0, Math.min(insertAt, rest.length));
	return [...rest.slice(0, insertAt), ...unrankedViews, ...rest.slice(insertAt)];
}

/** 顶栏左右两端固定项：左侧工作树/历史按钮始终最左，右侧文件列表按钮始终最右。 */
function pinTopbarEdges(entries: WorkingEntry[]): WorkingEntry[] {
	const head: WorkingEntry[] = [];
	const middle: WorkingEntry[] = [];
	const tail: WorkingEntry[] = [];
	for (const entry of entries) {
		if (entry.id === "host:history") {
			entry.align = "start";
			head.push(entry);
		} else if (entry.id === "host:files") {
			entry.align = "end";
			tail.push(entry);
		} else {
			middle.push(entry);
		}
	}
	return [...head, ...middle, ...tail];
}

export function buildUiSlots(
	plugins: UiPluginInfo[],
	opts: {
		locale: string;
		t: (key: string) => string;
		disabledPlugins?: string[];
		layout?: UiLayoutPrefs;
		diagnostics?: UiDiagnostic[];
	},
): Record<UiSlotId, UiSlotEntry[]> {
	const zh = isZhLocale(opts.locale);
	const disabled = new Set(opts.disabledPlugins ?? []);
	const layout = migrateScreenshotOrder(migrateBrandLayout(opts.layout ?? {}));
	const diag = (d: Omit<UiDiagnostic, "level"> & { level?: UiDiagnosticLevel }): void => {
		opts.diagnostics?.push({ level: d.level ?? "warn", ...d });
	};

	const byId = new Map<string, WorkingEntry>();
	let seq = 0;

	for (const item of BUILTIN_UI_ITEMS) {
		byId.set(item.id, {
			id: item.id,
			slot: item.slot,
			source: "host",
			label: opts.t(item.labelKey),
			labelKey: item.labelKey,
			...(item.icon ? { icon: item.icon } : {}),
			kind: item.kind,
			...(item.view ? { view: item.view } : {}),
			...(item.group ? { group: item.group } : {}),
			order: item.order ?? 100,
			align: item.align ?? "start",
			hidden: item.hidden ?? false,
			userOverrides: [],
			arrangedBy: [],
			seq: seq++,
		});
	}

	for (const plugin of plugins) {
		if (disabled.has(plugin.id)) {
			const itemCount = plugin.ui?.items?.length ?? 0;
			const arrangeCount = plugin.ui?.arrange?.length ?? 0;
			if (itemCount > 0 || arrangeCount > 0) {
				diag({
					level: "info",
					pluginId: plugin.id,
					message: `plugin "${plugin.id}" is disabled by the user — its ${itemCount} UI item(s) are not rendered`,
				});
			}
			continue;
		}
		if (plugin.error) {
			diag({
				level: "error",
				pluginId: plugin.id,
				message: `plugin "${plugin.id}" failed to activate (${plugin.error}) — its UI items are not rendered`,
			});
			continue;
		}
		const source = `plugin:${plugin.id}` as const;
		for (const item of plugin.ui?.items ?? []) {
			if (!isSlotId(item.slot)) {
				diag({
					pluginId: plugin.id,
					entryId: item.id,
					message: `item "${plugin.id}:${item.id}" declares unknown slot "${String(item.slot)}" — dropped (valid slots: see docs/architecture-plugins.md)`,
				});
				continue;
			}
			if (item.slot === "leftpanel.sections" && item.kind !== "view") {
				diag({
					pluginId: plugin.id,
					entryId: item.id,
					slot: item.slot,
					message: `item "${plugin.id}:${item.id}" targets leftpanel.sections: only kind="view" (a plugin section) is accepted — dropped`,
				});
				continue;
			}
			if (item.kind && !UI_ITEM_KINDS.has(item.kind)) {
				diag({
					pluginId: plugin.id,
					entryId: item.id,
					slot: item.slot,
					message: `item "${plugin.id}:${item.id}" declares unknown kind "${item.kind}" — the render layer falls back to a plain button`,
				});
			}
			if (Array.isArray(item.when)) {
				for (const w of item.when) {
					if (!KNOWN_WHEN_VALUES.has(w))
						diag({
							pluginId: plugin.id,
							entryId: item.id,
							slot: item.slot,
							message: `item "${plugin.id}:${item.id}" declares when:"${w}" which the host does not know — it is ignored (the item still renders)`,
						});
				}
			} else if (item.when !== undefined) {
				diag({
					pluginId: plugin.id,
					entryId: item.id,
					slot: item.slot,
					message: `item "${plugin.id}:${item.id}" has a non-array "when" — ignored`,
				});
			}
			const id = `${plugin.id}:${item.id}`;
			const prev = byId.get(id);
			if (prev) {
				diag({
					pluginId: plugin.id,
					entryId: item.id,
					slot: item.slot,
					message: `item id "${item.id}" is declared more than once — the later declaration wins (order/visibility are inherited from the first)`,
				});
			}
			byId.set(id, toWorkingEntry(id, item.slot, source, item, zh, prev?.seq ?? seq++));
		}
	}

	for (const plugin of plugins) {
		if (plugin.error || disabled.has(plugin.id)) continue;
		for (const op of plugin.ui?.arrange ?? []) {
			const before = byId.get(op.id);
			applyArrange(byId, op, plugin.id);
			if (!before)
				diag({
					pluginId: plugin.id,
					entryId: op.id,
					message: `arrange target "${op.id}" does not exist — op ignored (is the providing plugin installed / not disabled?)`,
				});
		}
	}

	const overrides = new Map<string, string[]>();
	const mark = (id: string, field: string) => {
		const list = overrides.get(id) ?? [];
		if (!list.includes(field)) list.push(field);
		overrides.set(id, list);
	};
	for (const id of layout.hidden ?? []) {
		const entry = byId.get(id);
		if (!entry) continue;
		entry.hidden = true;
		mark(id, "hidden");
	}
	for (const id of layout.shown ?? []) {
		const entry = byId.get(id);
		if (!entry) continue;
		entry.hidden = false;
		mark(id, "hidden");
	}
	for (const [id, group] of Object.entries(layout.groups ?? {})) {
		const entry = byId.get(id);
		if (!entry) continue;
		entry.group = group;
		mark(id, "group");
	}
	for (const [id, align] of Object.entries(layout.align ?? {})) {
		const entry = byId.get(id);
		if (!entry || (align !== "start" && align !== "center" && align !== "end")) continue;
		entry.align = align;
		mark(id, "align");
	}
	for (const [id, label] of Object.entries(layout.labels ?? {})) {
		const entry = byId.get(id);
		if (!entry) continue;
		entry.label = label;
		entry.labelExplicit = true;
		mark(id, "label");
	}
	for (const [id, targetSlot] of Object.entries(layout.slots ?? {})) {
		const entry = byId.get(id);
		if (!entry || !isSlotId(targetSlot)) continue;
		if (entry.slot !== targetSlot) {
			entry.movedFrom = entry.movedFrom ?? entry.slot;
			entry.slot = targetSlot;
			mark(id, "slot");
		}
	}
	for (const id of REQUIRED_TOPBAR_ITEM_IDS) {
		const entry = byId.get(id);
		if (entry) {
			if (!layout.slots?.[id]) {
				entry.slot = "topbar.primary";
			}
			entry.hidden = false;
		}
	}
	const rank: RankMap = new Map();
	(layout.order ?? []).forEach((id, index) => {
		if (!byId.has(id)) return;
		if (!rank.has(id)) rank.set(id, index);
		mark(id, "order");
	});

	for (const id of Object.values(LP_SECTION_ENTRY_ID)) {
		const entry = byId.get(id);
		if (entry && entry.slot !== "leftpanel.sections") {
			diag({ entryId: id, slot: entry.slot, message: `"${id}" must stay in leftpanel.sections — the move is ignored` });
			entry.slot = "leftpanel.sections";
			delete entry.movedFrom;
		}
	}
	const buckets = new Map<UiSlotId, WorkingEntry[]>();
	for (const id of SLOT_IDS) buckets.set(id, []);
	for (const entry of byId.values()) buckets.get(entry.slot)?.push(entry);
	const out = {} as Record<UiSlotId, UiSlotEntry[]>;
	for (const id of SLOT_IDS) {
		const sorted = sortEntries(buckets.get(id) ?? [], rank);
		const placed = id === "topbar.primary" ? pinTopbarEdges(placeTopbarPluginViews(sorted, rank)) : sorted;
		const resolved = applyUiSlotCardinality(placed, uiSlotCardinality(id));
		if (resolved.winner && resolved.conflicts.length > 0) {
			for (const conflict of resolved.conflicts) {
				diag({
					level: "error",
					pluginId: conflict.source.startsWith("plugin:") ? conflict.source.slice("plugin:".length) : undefined,
					entryId: conflict.id,
					slot: id,
					message: `slot "${id}" is single-cardinality; "${resolved.winner.id}" won and "${conflict.id}" was hidden`,
				});
			}
		}
		out[id] = resolved.entries.map((entry) => toSlotEntry(entry, overrides.get(entry.id) ?? []));
	}
	return out;
}

function toSlotEntry(entry: WorkingEntry, userOverrides: string[]): UiSlotEntry {
	const out: UiSlotEntry = { ...entry, userOverrides };
	delete (out as Partial<WorkingEntry>).seq;
	return out;
}

function applyArrange(byId: Map<string, WorkingEntry>, op: UiArrangeOp, pluginId: string): void {
	const entry = byId.get(op.id);
	if (!entry) return;
	let applied = false;
	if (op.hide !== undefined) {
		entry.hidden = op.hide;
		applied = true;
	}
	if (op.group !== undefined) {
		entry.group = op.group;
		applied = true;
	}
	if (op.order !== undefined) {
		entry.order = op.order;
		applied = true;
	}
	if (op.align !== undefined) {
		entry.align = op.align;
		applied = true;
	}
	if (op.label !== undefined) {
		entry.label = op.label;
		entry.labelExplicit = true;
		applied = true;
	}
	if (op.hint !== undefined) {
		entry.hint = op.hint;
		applied = true;
	}
	if (op.icon !== undefined) {
		entry.icon = op.icon;
		applied = true;
	}
	if (op.iconSvg !== undefined) {
		entry.iconSvg = op.iconSvg || undefined;
		applied = true;
	}
	if (op.slot !== undefined && isSlotId(op.slot) && op.slot !== entry.slot) {
		entry.movedFrom = entry.movedFrom ?? entry.slot;
		entry.slot = op.slot;
		applied = true;
	}
	if (applied && entry.source !== `plugin:${pluginId}` && !entry.arrangedBy.includes(pluginId)) {
		entry.arrangedBy.push(pluginId);
	}
}

export function groupByAlign(entries: UiSlotEntry[]): {
	start: UiSlotEntry[];
	center: UiSlotEntry[];
	end: UiSlotEntry[];
} {
	const start: UiSlotEntry[] = [];
	const center: UiSlotEntry[] = [];
	const end: UiSlotEntry[] = [];
	for (const e of entries) {
		if (e.align === "end") end.push(e);
		else if (e.align === "center") center.push(e);
		else start.push(e);
	}
	return { start, center, end };
}

export function splitOverflow(entries: UiSlotEntry[], max: number): { inline: UiSlotEntry[]; overflow: UiSlotEntry[] } {
	const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
	if (limit >= entries.length) return { inline: [...entries], overflow: [] };
	return { inline: entries.slice(0, limit), overflow: entries.slice(limit) };
}

export function restoreUiItem(layout: UiLayoutPrefs | undefined, id: string): UiLayoutPrefs {
	const src = layout ?? {};
	const next: UiLayoutPrefs = {};
	const dropIds = id === BRAND_ITEM_ID ? [id, ...BRAND_OLD_IDS] : [id];
	const hidden = (src.hidden ?? []).filter((x) => !dropIds.includes(x));
	const shown = (src.shown ?? []).filter((x) => !dropIds.includes(x));
	const order = (src.order ?? []).filter((x) => !dropIds.includes(x));
	if (hidden.length > 0) next.hidden = hidden;
	if (shown.length > 0) next.shown = shown;
	if (order.length > 0) next.order = order;
	let groups = omitKey(src.groups, id);
	let labels = omitKey(src.labels, id);
	let align = omitKey(src.align, id);
	let slots = omitKey(src.slots, id);
	if (id === BRAND_ITEM_ID) {
		for (const old of BRAND_OLD_IDS) {
			groups = omitKey(groups, old);
			labels = omitKey(labels, old);
			align = omitKey(align, old);
			slots = omitKey(slots, old);
		}
	}
	if (groups) next.groups = groups;
	if (labels) next.labels = labels;
	if (align) next.align = align;
	if (slots) next.slots = slots;
	if (src.topbarText !== undefined) next.topbarText = src.topbarText;
	if (src.sideDockFloat !== undefined) next.sideDockFloat = src.sideDockFloat;
	return next;
}

export function restoreAllUi(): UiLayoutPrefs {
	return {};
}

function omitKey<T>(rec: Record<string, T> | undefined, key: string): Record<string, T> | undefined {
	if (!rec) return undefined;
	const out: Record<string, T> = {};
	let kept = false;
	for (const [k, v] of Object.entries(rec)) {
		if (k === key) continue;
		out[k] = v;
		kept = true;
	}
	return kept ? out : undefined;
}
