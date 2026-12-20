import { useCallback, useEffect, useRef, useState } from "react";
import { normalizeSessionPathKey } from "../../chat/chat-storage";
import { useSessionListRequests } from "../../use-session-list-requests";
import type { ProjectSummary, SessionSummary } from "../../types";
import { SESSION_LIST_FIRST_PAGE, SESSION_ROWS_DEFAULT, SESSION_ROWS_STEP } from "./left-panel-utils";

type ListSessionsRequest = { type: "list_sessions"; path: string; limit?: number; force?: boolean };

export interface UseLeftPanelProjectExpandParams {
	panelSend: (msg: ListSessionsRequest) => boolean;
	ready: boolean;
	status: string;
	engine?: string;
	connectionEpoch?: number;
	currentCwd: string;
	sessions: SessionSummary[];
	projectSessions?: Record<string, SessionSummary[]>;
	effectiveProjects: ProjectSummary[];
	holdProjectScrollTopOnShrink: (delta: number) => void;
	measureProjectChildrenHeight: (projectPath: string) => number;
	settleProjectScrollSpacer: () => void;
}

/**
 * 左栏项目展开状态、可见条数配额与 list_sessions 分页请求（原 LeftPanel 内联逻辑原样抽离）。
 */
export function useLeftPanelProjectExpand({
	panelSend,
	ready,
	status,
	engine,
	connectionEpoch,
	currentCwd,
	sessions,
	projectSessions,
	effectiveProjects,
	holdProjectScrollTopOnShrink,
	measureProjectChildrenHeight,
	settleProjectScrollSpacer,
}: UseLeftPanelProjectExpandParams) {
	// 本地有没有「上次的展开/收起记录」：有就按记录恢复（刷新不该自己弹开），
	// 没有就是首次使用（当前项目要展开）。这个判断必须在挂载时定下来 ——
	// `cwd` 来自 websocket 快照，挂载那一刻通常还没到，不能拿它当判据。
	const persistedExpandedRef = useRef<Set<string> | null>(null);
	const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => {
		try {
			const raw = localStorage.getItem("pi-web-ui:lp-expanded-projects");
			if (raw) {
				const arr = JSON.parse(raw);
				if (Array.isArray(arr)) {
					persistedExpandedRef.current = new Set<string>(arr);
					return persistedExpandedRef.current;
				}
			}
		} catch {
			/* localStorage 不可用或内容损坏时退回空集合 */
		}
		return new Set<string>();
	});

	useEffect(() => {
		try {
			localStorage.setItem("pi-web-ui:lp-expanded-projects", JSON.stringify([...expandedProjects]));
		} catch {
			/* localStorage 不可用时忽略持久化失败 */
		}
	}, [expandedProjects]);

	// 只记在内存里：刷新页面回到 SESSION_ROWS_DEFAULT，不会把上次展开到的大条数带回来。
	const [projectVisibleCounts, setProjectVisibleCounts] = useState<Record<string, number>>({});
	const serverListLimit = useCallback(
		(projectPath: string): number => {
			const visible = projectVisibleCounts[normalizeSessionPathKey(projectPath)] ?? SESSION_ROWS_DEFAULT;
			// 已经展开到很多条的项目重挂载时一次要够，别让列表缩回去。
			return Math.max(SESSION_LIST_FIRST_PAGE, visible + SESSION_ROWS_STEP);
		},
		[projectVisibleCounts],
	);
	const {
		request: requestSessions,
		pending: loadingProjects,
		failed: failedProjects,
	} = useSessionListRequests({
		send: panelSend,
		ready,
		status,
		engine,
		connectionEpoch,
		cwd: currentCwd,
		sessions,
		projectSessions,
	});
	// 仅记录用户主动点击“显示更多”触发的分页请求，避免打开侧栏后台静默刷新时把按钮闪成“正在读取会话…”
	const [loadingMoreProjects, setLoadingMoreProjects] = useState<Set<string>>(() => new Set());
	useEffect(() => {
		setLoadingMoreProjects((prev) => {
			if (prev.size === 0) return prev;
			let changed = false;
			const next = new Set<string>();
			for (const key of prev) {
				if (loadingProjects.has(key)) next.add(key);
				else changed = true;
			}
			return changed ? next : prev;
		});
	}, [loadingProjects]);
	const loadingMore = loadingMoreProjects;

	const expandedSeededRef = useRef(false);
	useEffect(() => {
		const normCur = normalizeSessionPathKey(currentCwd);
		if (normCur) {
			// 首个拿到的 cwd：刷新场景保留用户收起的状态（有记录就不动），
			// 首次使用（没有记录）要展开当前项目；之后再切项目一律自动展开。
			if (!expandedSeededRef.current) {
				expandedSeededRef.current = true;
				if (persistedExpandedRef.current) return;
			}
			setExpandedProjects((prev) => {
				if (prev.has(normCur)) return prev;
				const next = new Set(prev);
				next.add(normCur);
				return next;
			});
		}
	}, [currentCwd]);

	const initialRequestedRef = useRef<Set<string>>(new Set());
	const requestedEngine = useRef(engine);
	const requestedEpoch = useRef(connectionEpoch ?? 0);
	useEffect(() => {
		if (requestedEngine.current !== engine) initialRequestedRef.current.clear();
		requestedEngine.current = engine;
		// 重连（服务重启 / 掉线）后清空已请求记忆，展开中的项目自动重发 list_sessions（#1041）。
		if (requestedEpoch.current !== (connectionEpoch ?? 0)) {
			requestedEpoch.current = connectionEpoch ?? 0;
			initialRequestedRef.current.clear();
		}
	}, [engine, connectionEpoch]);
	const toggleProjectExpand = useCallback(
		(projectPath: string) => {
			const normP = normalizeSessionPathKey(projectPath);
			const willExpand = !expandedProjects.has(normP);
			if (!willExpand) {
				holdProjectScrollTopOnShrink(measureProjectChildrenHeight(projectPath));
			}
			setExpandedProjects((prev) => {
				const next = new Set(prev);
				if (willExpand) next.add(normP);
				else next.delete(normP);
				return next;
			});
			if (willExpand) {
				const limit = serverListLimit(projectPath);
				if (requestSessions({ type: "list_sessions", path: projectPath, limit })) {
					initialRequestedRef.current.add(normP);
				}
			}
			settleProjectScrollSpacer();
		},
		[
			requestSessions,
			expandedProjects,
			serverListLimit,
			holdProjectScrollTopOnShrink,
			measureProjectChildrenHeight,
			settleProjectScrollSpacer,
		],
	);

	useEffect(() => {
		if (!ready || status !== "open") {
			initialRequestedRef.current.clear();
			return;
		}
		if (effectiveProjects.length === 0) return;
		const curNorm = normalizeSessionPathKey(currentCwd);
		for (const p of effectiveProjects) {
			const pNorm = normalizeSessionPathKey(p.path);
			if (pNorm === curNorm) continue;
			if (expandedProjects.has(pNorm) && !initialRequestedRef.current.has(pNorm)) {
				const limit = serverListLimit(p.path);
				const sent = requestSessions({ type: "list_sessions", path: p.path, limit });
				if (sent) {
					initialRequestedRef.current.add(pNorm);
				}
			}
		}
	}, [effectiveProjects, expandedProjects, currentCwd, requestSessions, serverListLimit, ready, status, engine]);

	return {
		expandedProjects,
		setExpandedProjects,
		projectVisibleCounts,
		setProjectVisibleCounts,
		serverListLimit,
		requestSessions,
		loadingProjects,
		failedProjects,
		loadingMore,
		setLoadingMoreProjects,
		toggleProjectExpand,
		initialRequestedRef,
	};
}
