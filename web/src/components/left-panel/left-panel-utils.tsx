import { useCallback, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { Translate } from "../../i18n";
import { parseLpWeights, sashPairs, type LpSectionKey } from "../../left-sections";
import type { ConversationSummary, SessionSummary } from "../../types";
import { normalizeSessionPathKey } from "../../chat/chat-storage";

export function RowMain({
	editing,
	children,
	className,
	title,
	...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { editing: boolean }) {
	if (editing)
		return (
			<div className={`${className ?? ""} renaming`} title={title}>
				{children}
			</div>
		);
	return (
		<button type="button" className={className} title={title} {...rest}>
			{children}
		</button>
	);
}

export type CategoryTag = { key: string; label: string };
export const CHANNEL_PREFIX_RE = /^\[(微信|feishu|飞书|dingtalk|钉钉|wechat|qq|telegram)[^\]]*\]\s*(.*)$/i;

/**
 * 通道前缀是外部桥接工具写进标题的原文（中英文两种写法都会出现），属于数据而非界面文案：
 * 用正则识别后统一映射成字典 key，源码里不再留存中文文案字面量。
 */
const CHANNEL_LABEL_RULES: ReadonlyArray<{ pattern: RegExp; key: Parameters<Translate>[0] }> = [
	{ pattern: /微信|wechat/i, key: "lpChannelWechat" },
	{ pattern: /飞书|feishu/i, key: "lpChannelFeishu" },
	{ pattern: /钉钉|dingtalk/i, key: "lpChannelDingtalk" },
];

export function categorizeTitle(
	rawTitle: string,
	flags: { fork?: boolean; scheduler?: boolean; tui?: boolean },
	t: Translate,
): { cleanTitle: string; categoryTag: CategoryTag | null } {
	const m = rawTitle.match(CHANNEL_PREFIX_RE);
	if (m) {
		const rawCh = m[1]!.toLowerCase();
		const rule = CHANNEL_LABEL_RULES.find((item) => item.pattern.test(rawCh));
		const label = rule ? t(rule.key) : rawCh.toUpperCase();
		return { cleanTitle: m[2]?.trim() || rawTitle, categoryTag: { key: "wechat", label } };
	}
	if (flags.fork) return { cleanTitle: rawTitle, categoryTag: { key: "fork", label: t("lpBadgeFork") } };
	if (flags.scheduler) return { cleanTitle: rawTitle, categoryTag: { key: "scheduler", label: t("lpBadgeScheduler") } };
	if (flags.tui) return { cleanTitle: rawTitle, categoryTag: { key: "tui", label: "TUI" } };
	return { cleanTitle: rawTitle, categoryTag: null };
}

export function formatModified(ts: number): string {
	const d = new Date(ts);
	const now = new Date();
	const sameDay = d.toDateString() === now.toDateString();
	if (sameDay) {
		return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	}
	return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * 项目收起时，钉住的历史行仍然保持展开：钉住就是让它常驻，
 * 否则一收起项目它就从左栏消失，和没钉一样。
 */
export function isPinnedRowVisible(
	isCollapsed: boolean,
	block: { kind: "conversation" | "session"; target: { pinned?: boolean } },
): boolean {
	return isCollapsed && block.kind === "session" && Boolean(block.target.pinned);
}

export type SessionMenuTarget = {
	id: string;
	kind: "running" | "history" | "section" | "elsewhere";
	label: string;
	owner?: string;
	pseudo?: boolean;
	pinned?: boolean;
};

export function isEditableTarget(el: EventTarget | null): boolean {
	const node = el instanceof HTMLElement ? el : null;
	if (!node) return false;
	const tag = node.tagName;
	if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
	return node.isContentEditable;
}

export const LS_COLLAPSE_PROJECTS = "pi-web-ui:lp-collapse-projects";
export const LS_COLLAPSE_CONVS = "pi-web-ui:lp-collapse-convs";
export const LS_COLLAPSE_SESSIONS = "pi-web-ui:lp-collapse-sessions";
/** 用户点开过（展开过）的子代理树父会话 id 集合；旧版存的是「已折叠集合」，语义相反，改用新键避免误读 */
export const LS_EXPANDED_SUBAGENTS = "pi-web-ui:lp-expanded-subagents";

/** 持久化已展开的子代理父会话 id 集合 */
function persistExpandedSubagents(next: Set<string>): void {
	try {
		localStorage.setItem(LS_EXPANDED_SUBAGENTS, JSON.stringify([...next]));
	} catch {}
}

/**
 * 子代理树展开状态：默认全部收起，只有用户点开过的父会话才保持展开。
 * 返回 `[expanded, toggle, expand]`，状态持久化在 localStorage。
 */
export function useExpandedSubagents(): [Set<string>, (id: string) => void, (ids: readonly string[]) => void] {
	const [expanded, setExpanded] = useState<Set<string>>(() => {
		try {
			const raw = localStorage.getItem(LS_EXPANDED_SUBAGENTS);
			if (raw) {
				const arr: unknown = JSON.parse(raw);
				if (Array.isArray(arr)) {
					return new Set(arr.filter((x): x is string => typeof x === "string"));
				}
			}
		} catch {}
		return new Set();
	});
	const toggle = useCallback((id: string) => {
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			persistExpandedSubagents(next);
			return next;
		});
	}, []);
	const expand = useCallback((ids: readonly string[]) => {
		if (ids.length === 0) return;
		setExpanded((prev) => {
			if (ids.every((id) => prev.has(id))) return prev;
			const next = new Set(prev);
			for (const id of ids) next.add(id);
			persistExpandedSubagents(next);
			return next;
		});
	}, []);
	return [expanded, toggle, expand];
}

/**
 * 收集当前活跃会话（若是子代理）需要自动展开的父行 key：
 * - 运行中对话树用父对话的 conv id；
 * - 历史会话行用父会话的 sessionId || path（与 LeftPanelHistoryRow 的 subagentParentKey 一致）。
 * 这样通过通知/深链打开子代理时，左栏能展开父行并高亮当前子代理。
 */
export function collectActiveSubagentParentKeys(params: {
	runningAll: readonly ConversationSummary[];
	sessions: readonly SessionSummary[];
	projectSessions?: Record<string, SessionSummary[]>;
	activeConversationId: string;
	activeSessionFileKey: string | null;
}): string[] {
	const { runningAll, sessions, projectSessions, activeConversationId, activeSessionFileKey } = params;
	const activeId = (activeConversationId ?? "").trim();
	const normActiveFile = activeSessionFileKey ? normalizeSessionPathKey(activeSessionFileKey) : "";
	if (!activeId && !normActiveFile) return [];
	const matches = (id?: string, sessionId?: string, sessionFile?: string): boolean => {
		if (activeId && (id === activeId || sessionId === activeId)) return true;
		if (!normActiveFile) return false;
		return Boolean(
			(sessionFile && normalizeSessionPathKey(sessionFile) === normActiveFile) ||
			(id && normalizeSessionPathKey(id) === normActiveFile) ||
			(sessionId && normalizeSessionPathKey(sessionId) === normActiveFile),
		);
	};
	const parents = new Set<string>();

	// 运行中对话树：沿 parentId 向上收集所有祖先父行 id
	const byId = new Map(runningAll.map((c) => [c.id, c]));
	for (const c of runningAll) {
		if (!matches(c.id, c.sessionId, c.sessionFile ?? undefined)) continue;
		let cur: ConversationSummary | undefined = c;
		const seen = new Set<string>();
		while (cur?.parentId && !seen.has(cur.id)) {
			seen.add(cur.id);
			const parent = byId.get(cur.parentId);
			if (!parent) break;
			parents.add(parent.id);
			cur = parent;
		}
	}

	// 历史会话行：命中父行 s.subagents 里的子代理 id 时展开该父行
	const seenSessions = new Set<SessionSummary>();
	const visitSessions = (list: readonly SessionSummary[] | undefined) => {
		if (!list) return;
		for (const s of list) {
			if (seenSessions.has(s)) continue;
			seenSessions.add(s);
			if (!s.subagents || s.subagents.length === 0) continue;
			const hit = s.subagents.some((sub) => matches(sub.id, undefined, sub.id));
			if (hit) parents.add(s.sessionId || s.path);
		}
	};
	visitSessions(sessions);
	if (projectSessions) {
		for (const list of Object.values(projectSessions)) visitSessions(list);
	}

	return [...parents];
}

const LS_COLLAPSE_PLUGIN_SECTIONS = "pi-web-ui:lp-collapse-plugin-sections";
export function usePluginSectionCollapse(): [ReadonlySet<string>, (key: string) => void] {
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => {
		try {
			const raw = localStorage.getItem(LS_COLLAPSE_PLUGIN_SECTIONS);
			const arr: unknown = raw ? JSON.parse(raw) : [];
			return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : []);
		} catch {
			return new Set<string>();
		}
	});
	const toggle = useCallback((key: string) => {
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			try {
				localStorage.setItem(LS_COLLAPSE_PLUGIN_SECTIONS, JSON.stringify([...next]));
			} catch {}
			return next;
		});
	}, []);
	return [collapsed, toggle];
}

export const SESSION_ROWS_DEFAULT = 5;
export const SESSION_ROWS_STEP = 5;
export const SESSION_LIST_FIRST_PAGE = 20;

try {
	if (typeof localStorage !== "undefined") localStorage.removeItem("pi-web-ui:lp-visible-counts");
} catch {}

const LS_PROJECTS_ORDER_KEY = "pi-web-ui:projects-order";
try {
	if (typeof localStorage !== "undefined") localStorage.removeItem(LS_PROJECTS_ORDER_KEY);
} catch {}

export const LS_LP_SIZES = "pi-web-ui:lp-sizes";
export type LpWeights = Record<string, number>;
export const DEFAULT_LP_WEIGHTS: LpWeights = { projects: 1, groups: 1, convs: 1, sessions: 1 };
export const LP_COLLAPSED_HEADER_PX = 32;
export const PLUGIN_STATUS_KEY = {
	running: "pluginRunStatusRunning",
	done: "pluginRunStatusDone",
	error: "pluginRunStatusError",
} as const;
export const LP_MIN_SECTION_PX = 72;

export function loadLpWeights(): LpWeights {
	try {
		return parseLpWeights(localStorage.getItem(LS_LP_SIZES), DEFAULT_LP_WEIGHTS);
	} catch {
		return { ...DEFAULT_LP_WEIGHTS };
	}
}

export const IS_TEST =
	typeof process !== "undefined" && (Boolean(process.env.VITEST) || process.env.NODE_ENV === "test");

export const LS_CONV_TAB = "pi.leftpanel.conv_tab";
export type ConvTabMode = "running" | "stream" | "split";

export function loadConvTab(): ConvTabMode {
	try {
		const val = localStorage.getItem(LS_CONV_TAB);
		if (val === "running" || val === "stream" || val === "split") return val;
	} catch {}
	return IS_TEST ? "split" : "stream";
}

export interface TimeGroupItem {
	label: string;
	key: string;
	items: SessionSummary[];
}

export function groupSessionsByTime(
	list: readonly SessionSummary[],
	labels: { today: string; yesterday: string; pastWeek: string; earlier: string },
): TimeGroupItem[] {
	const now = new Date();
	const todayStr = now.toDateString();
	const yesterday = new Date(now);
	yesterday.setDate(now.getDate() - 1);
	const yesterdayStr = yesterday.toDateString();
	const sevenDaysAgo = now.getTime() - 7 * 86400 * 1000;

	const today: SessionSummary[] = [];
	const yest: SessionSummary[] = [];
	const week: SessionSummary[] = [];
	const earlier: SessionSummary[] = [];

	for (const s of list) {
		const d = new Date(s.modified);
		const dateStr = d.toDateString();
		if (dateStr === todayStr) {
			today.push(s);
		} else if (dateStr === yesterdayStr) {
			yest.push(s);
		} else if (s.modified >= sevenDaysAgo) {
			week.push(s);
		} else {
			earlier.push(s);
		}
	}

	const groups: TimeGroupItem[] = [];
	if (today.length > 0) groups.push({ label: labels.today, key: "today", items: today });
	if (yest.length > 0) groups.push({ label: labels.yesterday, key: "yesterday", items: yest });
	if (week.length > 0) groups.push({ label: labels.pastWeek, key: "week", items: week });
	if (earlier.length > 0) groups.push({ label: labels.earlier, key: "earlier", items: earlier });
	return groups;
}

export function subagentVerdictBadge(c: ConversationSummary, t: Translate) {
	const verdict = c.subagentVerdict;
	if (!verdict || verdict === "pass") return null;
	const meta =
		verdict === "blocked"
			? { kind: "blocked", label: t("subagentVerdictBlocked") }
			: verdict === "partial"
				? { kind: "partial", label: t("subagentVerdictPartial") }
				: { kind: "unverified", label: t("subagentVerdictUnverified") };
	return (
		<span className={`category-badge-pill evidence-${meta.kind}`} title={t("subagentVerdictHint")}>
			{meta.label}
		</span>
	);
}

export function ConversationRowIndicator({ children, time }: { children: ReactNode; time?: string }) {
	if (children) return <span className="conv-indicator-slot">{children}</span>;
	return time ? <span className="conv-time">{time}</span> : null;
}

/** 分区 flex 比例计算（原 LeftPanel 内联逻辑原样抽离）。 */
export function makeSectionFlex(
	flexKeys: LpSectionKey[],
	collapsedOf: (key: LpSectionKey) => boolean,
	weights: LpWeights,
): (key: LpSectionKey) => number {
	const expandedForFlex = flexKeys.filter((k) => !collapsedOf(k));
	const totalWeightForFlex = expandedForFlex.reduce((sum, k) => sum + (weights[k] ?? 1), 0) || 1;
	return (k: LpSectionKey) => {
		if (expandedForFlex.length <= 1) return 1;
		const w = weights[k] ?? 1;
		return (w / totalWeightForFlex) * expandedForFlex.length;
	};
}

/** 分区拖拽分隔条渲染映射（原 LeftPanel 内联 JSX 原样抽离）。 */
export function buildSashMap(
	flexKeys: LpSectionKey[],
	collapsedOf: (key: LpSectionKey) => boolean,
	createSashHandler: (above: LpSectionKey, below: LpSectionKey) => (e: ReactPointerEvent<HTMLDivElement>) => void,
	setWeights: (weights: LpWeights) => void,
	t: Translate,
): Map<LpSectionKey, ReactNode> {
	return new Map<LpSectionKey, ReactNode>(
		sashPairs(flexKeys, collapsedOf).map(([above, below]): [LpSectionKey, ReactNode] => [
			above,
			<div
				key={`sash-${above}`}
				className="lp-sash"
				role="separator"
				aria-orientation="horizontal"
				onPointerDown={createSashHandler(above, below)}
				onDoubleClick={() => setWeights({ ...DEFAULT_LP_WEIGHTS })}
				title={t("dragToResize")}
			/>,
		]),
	);
}
