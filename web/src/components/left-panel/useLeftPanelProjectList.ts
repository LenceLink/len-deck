import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { normalizeSessionPathKey } from "../../chat/chat-storage";
import { groupConversations } from "../../conv-groups";
import {
	loadProjectOrder,
	loadProjectOrderManual,
	projectFirstSeen,
	saveProjectOrder,
	saveProjectOrderManual,
	useProjectOrderManual,
} from "../../project-order-settings";
import type { ConversationSummary, ElsewhereRunning, ProjectSummary } from "../../types";

export interface UseLeftPanelProjectListParams {
	projects: ProjectSummary[];
	conversations: ConversationSummary[];
	elsewhere: ElsewhereRunning[];
	currentCwd: string;
	activeConversationId: string;
}

/**
 * 左栏项目列表：本地移出标记、去重补位、手动/自动排序与拖拽排序状态。
 * 原 LeftPanel 内联逻辑原样抽离，排序语义与持久化保持逐字一致。
 */
export function useLeftPanelProjectList({
	projects,
	conversations,
	elsewhere,
	currentCwd,
	activeConversationId,
}: UseLeftPanelProjectListParams) {
	// 记录本会话中用户显式移出的项目归一化键，防止 conversations/elsewhere 在后端未清理完前将其回填回项目列表
	const [dismissedProjectKeys, setDismissedProjectKeys] = useState<Set<string>>(() => new Set());
	const prevServerProjectKeysRef = useRef<Set<string>>(new Set());
	const markProjectDismissed = useCallback((projectPath: string) => {
		const norm = normalizeSessionPathKey(projectPath);
		if (!norm) return;
		setDismissedProjectKeys((prev) => {
			if (prev.has(norm)) return prev;
			const next = new Set(prev);
			next.add(norm);
			return next;
		});
	}, []);
	useEffect(() => {
		const serverKeys = new Set(projects.map((p) => normalizeSessionPathKey(p.path)));
		const prevKeys = prevServerProjectKeysRef.current;
		prevServerProjectKeysRef.current = serverKeys;
		// 仅当服务端新推回的列表里「重新出现」了之前已不在列表中的项目，才解除本地移出标记；
		// 避免点击移出瞬间旧 projects 尚未刷新就把刚加上的 dismissedProjectKeys 立即清掉。
		setDismissedProjectKeys((prev) => {
			if (prev.size === 0) return prev;
			let changed = false;
			const next = new Set<string>();
			for (const k of prev) {
				const reopened = serverKeys.has(k) && !prevKeys.has(k);
				if (reopened) {
					changed = true;
				} else {
					next.add(k);
				}
			}
			return changed ? next : prev;
		});
	}, [projects]);

	const deduplicatedProjects = useMemo(() => {
		const seen = new Set<string>();
		const list: ProjectSummary[] = [];
		for (const p of projects) {
			const normP = normalizeSessionPathKey(p.path);
			if (seen.has(normP) || dismissedProjectKeys.has(normP)) continue;
			seen.add(normP);
			list.push(p);
		}
		// 不再把「当前 cwd」无条件当项目显示：项目列表只认服务端 remember 登记过的项目。
		// 仍保留有真实对话（conversations / elsewhere）的目录补位，避免历史会话行找不到归属而凭空消失。
		for (const group of groupConversations(conversations, currentCwd, activeConversationId)) {
			if (!group.cwd) continue;
			const normC = normalizeSessionPathKey(group.cwd);
			if (!seen.has(normC) && !dismissedProjectKeys.has(normC)) {
				seen.add(normC);
				list.push({ path: group.cwd, lastUsed: 0 });
			}
		}
		for (const e of elsewhere) {
			if (!e.cwd) continue;
			const normC = normalizeSessionPathKey(e.cwd);
			if (!seen.has(normC) && !dismissedProjectKeys.has(normC)) {
				seen.add(normC);
				list.push({ path: e.cwd, lastUsed: 0 });
			}
		}
		return list;
	}, [projects, currentCwd, conversations, elsewhere, activeConversationId, dismissedProjectKeys]);

	const projectOrderManual = useProjectOrderManual();
	const [projectOrderVersion, setProjectOrderVersion] = useState(0);

	/**
	 * 项目排序两条路径：
	 * - 手动模式：只认持久化的拖拽/添加顺序，新出现的项目置顶。
	 * - 自动模式：按最近真实对话时间（`lastUsed`）降序；从没对话过的项目用「本浏览器首次出现时间」，
	 *   所以新添加的项目同样在最上方，而查看/切换项目不会改变它们的时间（服务端不再在切项目时刷 lastUsed）。
	 */
	const stableProjects = useMemo(() => {
		const keyOf = (p: ProjectSummary) => normalizeSessionPathKey(p.path);
		const firstSeen = projectFirstSeen(deduplicatedProjects.map(keyOf));
		const sortKey = (p: ProjectSummary) => {
			return p.lastUsed > 0 ? p.lastUsed : (firstSeen.get(keyOf(p)) ?? 0);
		};
		let ordered: ProjectSummary[];
		if (projectOrderManual) {
			const byKey = new Map(deduplicatedProjects.map((p) => [keyOf(p), p]));
			const known: ProjectSummary[] = [];
			for (const key of loadProjectOrder()) {
				const project = byKey.get(key);
				if (!project) continue;
				known.push(project);
				byKey.delete(key);
			}
			// 新出现的项目置顶，其余保持用户排列
			ordered = [...byKey.values(), ...known];
		} else {
			ordered = [...deduplicatedProjects].sort((a, b) => sortKey(b) - sortKey(a) || keyOf(a).localeCompare(keyOf(b)));
		}
		// 镜像当前顺序：切到手动模式时沿用眼前看到的排列，不会突然重排
		saveProjectOrder(ordered.map(keyOf));
		return ordered;
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [deduplicatedProjects, projectOrderManual, projectOrderVersion]);

	const moveProject = useCallback(
		(fromPath: string, toPath: string, after: boolean) => {
			const from = normalizeSessionPathKey(fromPath);
			const to = normalizeSessionPathKey(toPath);
			if (from === to) return;
			const keys = stableProjects.map((p) => normalizeSessionPathKey(p.path)).filter((k) => k !== from);
			const idx = keys.indexOf(to);
			if (idx < 0) return;
			keys.splice(after ? idx + 1 : idx, 0, from);
			saveProjectOrder(keys);
			// 手动拖过就算要自己排：切到手动模式，别让下一次对话把顺序抢回去
			if (!loadProjectOrderManual()) saveProjectOrderManual(true);
			setProjectOrderVersion((v) => v + 1);
		},
		[stableProjects],
	);
	const [dragProject, setDragProject] = useState<string | null>(null);
	const [dropHint, setDropHint] = useState<{ path: string; after: boolean } | null>(null);

	return {
		stableProjects,
		moveProject,
		dragProject,
		setDragProject,
		dropHint,
		setDropHint,
		markProjectDismissed,
	};
}
