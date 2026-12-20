import { useCallback, useEffect, useMemo, useRef } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { normalizeSessionPathKey } from "../../chat/chat-storage";
import { conversationOrder, conversationOrderScope } from "../../conversation-order";
import { planLeftSections, withDeviceGroupSection, type LpSectionKey } from "../../left-sections";
import { applySashDrag } from "../../panel-sash";
import type { ProjectSummary } from "../../types";
import type { UiSlotEntry } from "../../ui-slots";
import { LP_COLLAPSED_HEADER_PX, LP_MIN_SECTION_PX, type LpWeights } from "./left-panel-utils";

type SectionListSend = (
	msg: { type: "list_projects" } | { type: "list_sessions"; path: string; limit?: number; force?: boolean },
) => boolean;

export interface UseLeftPanelSectionLayoutParams {
	uiSections?: UiSlotEntry[];
	collapseProjects: boolean;
	collapseConvs: boolean;
	collapseSessions: boolean;
	collapseGroups: boolean;
	pluginCollapsed: ReadonlySet<string>;
	weights: LpWeights;
	setWeights: Dispatch<SetStateAction<LpWeights>>;
	panelRef: RefObject<HTMLElement | null>;
	ready: boolean;
	status: string;
	active: boolean;
	cwd: string;
	currentCwd: string;
	panelSend: SectionListSend;
	serverListLimit: (projectPath: string) => number;
	effectiveProjects: ProjectSummary[];
	expandedProjects: ReadonlySet<string>;
	initialRequestedRef: RefObject<Set<string>>;
	requestSessions: (msg: { type: "list_sessions"; path: string; limit?: number; force?: boolean }) => boolean;
}

/**
 * 左栏分区计划、折叠判定、拖拽分隔条与自动刷新（原 LeftPanel 内联逻辑原样抽离）。
 */
export function useLeftPanelSectionLayout({
	uiSections,
	collapseProjects,
	collapseConvs,
	collapseSessions,
	collapseGroups,
	pluginCollapsed,
	weights,
	setWeights,
	panelRef,
	ready,
	status,
	active,
	cwd,
	currentCwd,
	panelSend,
	serverListLimit,
	effectiveProjects,
	expandedProjects,
	initialRequestedRef,
	requestSessions,
}: UseLeftPanelSectionLayoutParams) {
	const sectionPlan = useMemo(() => withDeviceGroupSection(planLeftSections(uiSections)), [uiSections]);
	const shownPlan = useMemo(() => sectionPlan.filter((p) => p.shown), [sectionPlan]);
	const hasGroupsSection = shownPlan.some((p) => p.key === "groups");

	// 智能体 / 群组块住在「项目」分区里（三者都是可点开的对象），只有项目分区被 uiSections
	// 隐藏时，群组才退回成一个可拖动分区自己站住。
	const effectivePlan = useMemo(
		() =>
			shownPlan.filter((p) => {
				if (p.key === "convs" || p.key === "sessions") return false;
				if (p.key === "groups" && shownPlan.some((x) => x.key === "projects")) return false;
				return true;
			}),
		[shownPlan],
	);

	const collapsedOf = useCallback(
		(k: LpSectionKey): boolean =>
			k === "projects"
				? collapseProjects
				: k === "convs"
					? collapseConvs
					: k === "sessions"
						? collapseSessions
						: k === "groups"
							? collapseGroups
							: pluginCollapsed.has(k),
		[collapseProjects, collapseConvs, collapseSessions, collapseGroups, pluginCollapsed],
	);

	const flexKeys = useMemo(
		() => effectivePlan.filter((p) => p.key !== "convs" && p.key !== "sessions").map((p) => p.key),
		[effectivePlan],
	);

	const createSashHandler = useCallback(
		(aboveKey: LpSectionKey, belowKey: LpSectionKey) => (e: React.PointerEvent<HTMLDivElement>) => {
			e.preventDefault();
			const target = e.currentTarget;
			const startY = e.clientY;
			const start = { ...weights };
			const panel = panelRef.current;
			if (!panel) return;
			const collapsedCount = flexKeys.filter((k) => collapsedOf(k)).length;
			const expandedKeys = flexKeys.filter((k) => !collapsedOf(k));
			const totalWeight = expandedKeys.reduce((sum, k) => sum + (start[k] ?? 1), 0) || 1;
			const available = Math.max(120, panel.clientHeight - collapsedCount * LP_COLLAPSED_HEADER_PX);
			target.classList.add("dragging");
			document.body.classList.add("lp-resizing");
			const onMove = (ev: PointerEvent) => {
				const { above, below } = applySashDrag({
					start: { above: start[aboveKey] ?? 1, below: start[belowKey] ?? 1 },
					deltaPx: ev.clientY - startY,
					availablePx: available,
					totalWeight,
					minAbovePx: LP_MIN_SECTION_PX,
					minBelowPx: LP_MIN_SECTION_PX,
				});
				setWeights((prev) => ({ ...prev, [aboveKey]: above, [belowKey]: below }));
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				window.removeEventListener("pointercancel", onUp);
				target.classList.remove("dragging");
				document.body.classList.remove("lp-resizing");
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
			window.addEventListener("pointercancel", onUp);
		},
		[weights, flexKeys, collapsedOf],
	);

	// 刷新项目列表及所有已展开项目的会话列表
	const refreshExpandedProjects = useCallback(
		(opts?: { force?: boolean }) => {
			if (!ready || status !== "open") return;
			panelSend({ type: "list_projects" });
			const curNorm = normalizeSessionPathKey(currentCwd);
			if (cwd) {
				if (opts?.force) conversationOrder.refreshScope(conversationOrderScope("all", cwd));
				panelSend({
					type: "list_sessions",
					path: cwd,
					limit: serverListLimit(cwd),
					...(opts?.force ? { force: true } : {}),
				});
			}
			for (const p of effectiveProjects) {
				const pNorm = normalizeSessionPathKey(p.path);
				if (pNorm === curNorm) continue;
				if (expandedProjects.has(pNorm) && (opts?.force || initialRequestedRef.current.has(pNorm))) {
					if (opts?.force) conversationOrder.refreshScope(conversationOrderScope("all", p.path));
					const limit = serverListLimit(p.path);
					if (
						requestSessions({ type: "list_sessions", path: p.path, limit, ...(opts?.force ? { force: true } : {}) })
					) {
						initialRequestedRef.current.add(pNorm);
					}
				}
			}
		},
		[ready, status, panelSend, currentCwd, cwd, serverListLimit, effectiveProjects, expandedProjects, requestSessions],
	);

	// 自动刷新冷却：避免移动端反复左滑打开抽屉时每次都全量重拉 list_sessions
	const lastAutoRefreshRef = useRef<{ cwd: string; send: unknown; at: number } | null>(null);
	const AUTO_REFRESH_COOLDOWN_MS = 15_000;

	const refreshExpandedProjectsRef = useRef(refreshExpandedProjects);
	refreshExpandedProjectsRef.current = refreshExpandedProjects;

	useEffect(() => {
		if (!active || !ready || status !== "open") return;
		if (!cwd) return;
		const runAutoRefresh = () => {
			const now = Date.now();
			const prev = lastAutoRefreshRef.current;
			if (prev && prev.cwd === cwd && prev.send === panelSend && now - prev.at < AUTO_REFRESH_COOLDOWN_MS) {
				return;
			}
			lastAutoRefreshRef.current = { cwd, send: panelSend, at: now };
			refreshExpandedProjectsRef.current();
		};
		runAutoRefresh();
		if (typeof document === "undefined") return;
		const onVisible = () => {
			if (document.visibilityState === "visible") runAutoRefresh();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => document.removeEventListener("visibilitychange", onVisible);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [active, ready, status, cwd, panelSend]);

	return {
		sectionPlan,
		shownPlan,
		hasGroupsSection,
		effectivePlan,
		collapsedOf,
		flexKeys,
		createSashHandler,
		refreshExpandedProjects,
	};
}
