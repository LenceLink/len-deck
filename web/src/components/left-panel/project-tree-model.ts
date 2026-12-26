import type { ConversationSummary, ProjectSummary, SessionSummary } from "../../types";
import type { RowConv, UnreadCheckKeys } from "./left-panel-types";
import type { ProjectTreeModelItem } from "./LeftPanelSearchView";
import {
	compareConversationOrderKeys,
	conversationOrder,
	conversationOrderScope,
	type ConversationOrderSortKey,
	type ConversationOrderTarget,
} from "../../conversation-order";
import { buildConversationRows, groupConversations, selectRowConvs, type ConvRowItem } from "../../conv-groups";
import { SessionIdentityIndex } from "../../session-identity";
import { normalizeSessionPathKey, readCachedSessions } from "../../chat/chat-storage";
import { isSessionMatchingProject } from "../../chat/chat-storage";
import { nativeCliRowState } from "../../native-cli";
import { SESSION_ROWS_DEFAULT } from "./left-panel-utils";

export interface BuildProjectTreeModelParams {
	effectiveProjects: ProjectSummary[];
	currentCwd: string;
	runningAll: RowConv[];
	activeConversationId: string;
	expandedProjects: ReadonlySet<string>;
	projectSessions?: Record<string, SessionSummary[]>;
	rawProjectSessions?: Record<string, SessionSummary[]>;
	sessions: SessionSummary[];
	engine?: string;
	loadingProjects: ReadonlySet<string>;
	ready: boolean;
	showSubagents: boolean;
	expandedSubagents: ReadonlySet<string>;
	checkUnread: (keys: UnreadCheckKeys) => boolean;
	projectVisibleCounts: Record<string, number>;
	projectSessionsHasMore?: Record<string, boolean>;
	projectSessionsTotal?: Record<string, number>;
	hiddenEngineSet: ReadonlySet<string>;
	isHistArch: (s: SessionSummary) => boolean;
	rowOwnerResolver: (
		c: RowConv,
		engineOwnsRows: boolean,
		parentIds: ReadonlySet<string>,
		getDiskIndex: () => SessionIdentityIndex<true>,
	) => boolean;
}

export type ProjectTreeModelEntry = ProjectTreeModelItem & { layoutKey: string };

/** 左栏项目树模型：行归属、排序、未读/运行计数与布局签名（原 LeftPanel useMemo 原样抽离）。 */
export function buildProjectTreeModel({
	effectiveProjects,
	currentCwd,
	runningAll,
	activeConversationId,
	expandedProjects,
	projectSessions,
	rawProjectSessions,
	sessions,
	engine,
	loadingProjects,
	ready,
	showSubagents,
	expandedSubagents,
	checkUnread,
	projectVisibleCounts,
	projectSessionsHasMore,
	projectSessionsTotal,
	hiddenEngineSet,
	isHistArch,
	rowOwnerResolver,
}: BuildProjectTreeModelParams): ProjectTreeModelEntry[] {
	const curNorm = normalizeSessionPathKey(currentCwd);
	const convsByProject = new Map<string, RowConv[]>();
	const parentIds = new Set<string>();
	for (const group of groupConversations(runningAll, currentCwd, activeConversationId)) {
		convsByProject.set(normalizeSessionPathKey(group.cwd), group.convs);
	}
	for (const c of runningAll) if (c.parentId) parentIds.add(c.parentId);
	const claimed = new SessionIdentityIndex<true>();
	return effectiveProjects.map((p) => {
		const pNorm = normalizeSessionPathKey(p.path);
		const active = pNorm === curNorm;
		const isCollapsed = !expandedProjects.has(pNorm);

		const pConvsAll = convsByProject.get(pNorm) ?? [];

		const pStateSessions = projectSessions?.[pNorm];
		const pRawSessions =
			pStateSessions ?? (active && sessions.length > 0 ? sessions : undefined) ?? readCachedSessions(p.path, engine);
		const isLoadingSessions =
			!active && pStateSessions === undefined && loadingProjects.has(pNorm) && pRawSessions.length === 0;

		let diskIndex: SessionIdentityIndex<true> | null = null;
		const getDiskIndex = (): SessionIdentityIndex<true> => {
			if (diskIndex) return diskIndex;
			const index = new SessionIdentityIndex<true>();
			for (const s of pRawSessions) index.add(s, true);
			diskIndex = index;
			return index;
		};
		const orderScope = conversationOrderScope("all", p.path);
		conversationOrder.observe(
			orderScope,
			[...pConvsAll, ...pRawSessions],
			Boolean(ready && (!projectSessions || pNorm in projectSessions)),
		);
		/** 单条对话自身的运行态（不含后代子代理；后代运行态由 ConvRowItem.hasStreaming/hasQuestion 带入） */
		const isConvRunning = (c: RowConv): boolean =>
			Boolean(
				c.isStreaming ||
				c.completionPending ||
				c.hasQuestion ||
				(c.nativeCli && nativeCliRowState(c.nativeCli, c.error) === "busy"),
			);
		/** 目标缺少 modified（如旧服务端/DSH 的 elsewhere 行）时，回退到同会话历史记录的 modified */
		const getDiskSessionModified = (target: ConversationOrderTarget): number => {
			if (!target.sessionFile && !target.sessionId && !target.path) return 0;
			const targetFile = target.sessionFile || target.path;
			const normFile = targetFile ? normalizeSessionPathKey(targetFile) : "";
			const normId = target.sessionId ? target.sessionId.trim().toLowerCase() : "";
			const hit = pRawSessions.find((s) => {
				if (normFile && normalizeSessionPathKey(s.path) === normFile) return true;
				if (normId && s.sessionId && s.sessionId.trim().toLowerCase() === normId) return true;
				return false;
			});
			return hit?.modified ?? 0;
		};
		/**
		 * 左栏最终展示排序键：conversationOrder 只提供身份归一的稳定 key 与发送置顶 promoted，
		 * 实时运行态/时间都在统一比较器里比较，避免多套顺序互相覆盖。
		 */
		const sortKeyOf = (target: ConversationOrderTarget, running: boolean): ConversationOrderSortKey => {
			const { key, promoted } = conversationOrder.rank(orderScope, target);
			const modified = target.modified && target.modified > 0 ? target.modified : getDiskSessionModified(target);
			return {
				key,
				promoted,
				running,
				preferTop: Boolean(target.preferTop),
				createdAt: target.createdAt ?? 0,
				modified,
			};
		};
		// 运行中对话行（含子代理）按统一比较器排序，子代理在父行下的相对顺序也由此确定
		const orderedConvs = pConvsAll
			.map((c) => ({ c, sortKey: sortKeyOf(c, isConvRunning(c)) }))
			.sort((a, b) => compareConversationOrderKeys(a.sortKey, b.sortKey))
			.map(({ c }) => c);
		// 行归属由引擎裁定（`rowKind`）：open = 对话自占一行，history = 交给历史行。
		const engineOwnsRows = pConvsAll.some((c) => c.rowKind !== undefined);
		const ownsRow = (c: RowConv): boolean => rowOwnerResolver(c, engineOwnsRows, parentIds, getDiskIndex);
		// 行归属（ownsRow）定完后再收敛一次：父行被历史行接管时提上来，父行缺失的子代理行直接丢，
		// 否则跨目录/跨端来的子代理会退化成根行平铺在项目顶部。
		const openRowConvs = selectRowConvs(orderedConvs, ownsRow, showSubagents);

		const pRunningRows = buildConversationRows(openRowConvs, expandedSubagents);

		for (const c of openRowConvs) claimed.add(c, true);
		for (const c of orderedConvs) {
			if (c.isSubagent) claimed.add(c, true);
		}

		// 运行中对话行已占用的会话数（必须在 idleSessions 之前数：那个 filter 会把每条历史行也补进 claimed）
		const claimedByRunning = pRawSessions.filter((s) => claimed.has(s)).length;

		const idleSessions = pRawSessions
			.filter((s) => {
				if (!isSessionMatchingProject(s, p.path)) return false;
				// 同一会话已在“运行中对话”行里渲染过就不再进历史行（身份判定单源：session-identity）
				if (claimed.has(s)) return false;
				claimed.add(s, true);
				return true;
			})
			.map((s) => ({ s, sortKey: sortKeyOf(s, false) }))
			.sort((a, b) => compareConversationOrderKeys(a.sortKey, b.sortKey))
			.map(({ s }) => s);

		// 计数必须与「看得见的行」同源（issue #964）：折叠父行后子代理行不渲染，
		// 再用 openRowConvs 数就会“有计数、没行”。
		const isRowRunning = (r: ConvRowItem): boolean =>
			isConvRunning(r.c as RowConv) || Boolean(r.hasStreaming || r.hasQuestion);
		const actuallyRunningCount = pRunningRows.filter(isRowRunning).length;
		const unreadRunningCount = openRowConvs.filter(
			(c) =>
				!c.isStreaming &&
				!c.completionPending &&
				checkUnread({ id: c.id, sessionId: c.sessionId, sessionFile: c.sessionFile }),
		).length;
		const unreadHistoryCount = idleSessions.filter((s) =>
			checkUnread({ sessionId: s.sessionId, sessionFile: s.path, path: s.path }),
		).length;

		const maxVisible = projectVisibleCounts[pNorm] ?? SESSION_ROWS_DEFAULT;
		const blocks: (
			| { kind: "conversation"; target: ConversationSummary; rows: ConvRowItem[] }
			| { kind: "session"; target: SessionSummary }
		)[] = [];
		for (const row of pRunningRows) {
			const previous = blocks.at(-1);
			if (row.depth > 0 && previous?.kind === "conversation") previous.rows.push(row);
			else blocks.push({ kind: "conversation", target: row.c, rows: [row] });
		}
		for (const session of idleSessions) blocks.push({ kind: "session", target: session });
		const isBlockRunning = (block: (typeof blocks)[number]) =>
			block.kind === "conversation" && block.rows.some(isRowRunning);
		// 最终展示顺序只由统一比较器决定（运行中对话与历史会话一起排），下游字段全部从这一顺序派生
		const orderedBlocks = blocks
			.map((block) => {
				const sortKey = sortKeyOf(block.target, isBlockRunning(block));
				return { block: { ...block, key: sortKey.key }, sortKey };
			})
			.sort((a, b) => compareConversationOrderKeys(a.sortKey, b.sortKey))
			.map(({ block }) => block);
		const finalRunningRows = orderedBlocks
			.filter(
				(block): block is Extract<(typeof orderedBlocks)[number], { kind: "conversation" }> =>
					block.kind === "conversation",
			)
			.flatMap((block) => block.rows);
		const finalIdleSessions = orderedBlocks
			.filter(
				(block): block is Extract<(typeof orderedBlocks)[number], { kind: "session" }> => block.kind === "session",
			)
			.map((block) => block.target);
		const serverHasMore = Boolean(projectSessionsHasMore?.[pNorm]);
		const activeIdleCount = idleSessions.filter((s) => !isHistArch(s)).length;
		// 服务端总数只在它把该项目全部会话文件枚举+解析成功时才有（否则缺值）。
		// 它包含“运行中对话占用的会话”和“已归档会话”，这两类不会出现在历史行里，必须减掉。
		// total 来自 pi 的会话目录（agy 系列共用同一批文件），所以只有隐藏了 pi 本身才不能用它；
		// 其他引擎（claude/codex/dsh）的会话本来就不在那个目录里，隐藏它们不影响总数。
		// 被隐藏引擎已下发的会话仍要减掉，否则数字会偏大。
		const hiddenInProject = (rawProjectSessions?.[pNorm] ?? []).filter(
			(s) => s.engine && hiddenEngineSet.has(s.engine),
		).length;
		const serverTotal = hiddenEngineSet.has("pi") ? undefined : projectSessionsTotal?.[pNorm];
		const totalHistory =
			typeof serverTotal === "number"
				? Math.max(0, serverTotal - claimedByRunning - (idleSessions.length - activeIdleCount) - hiddenInProject)
				: undefined;
		return {
			serverHasMore,
			p,
			pNorm,
			active,
			isCollapsed,
			isLoadingSessions,
			pRunningRows: finalRunningRows,
			idleSessions: finalIdleSessions,
			activeIdleCount,
			totalHistory,
			orderedBlocks,
			maxVisible,
			// 总数只影响数字，不影响按钮是否出现：total 可能只覆盖 pi 目录（不含 claude/codex 的会话），
			// 拿它判“还能不能再展开”会让按钮提前消失、剩下的行永远看不到。
			hasMore: !isCollapsed && (activeIdleCount > maxVisible || serverHasMore),
			actuallyRunningCount,
			unreadCount: unreadRunningCount + unreadHistoryCount,
			// 行序签名：只由「行身份 + 顺序 + 运行态 + 折叠/展开配额」决定。
			// 左栏布局测量 effect 靠它判「要不要重新量」，而不是拿整个 model 对象当依赖——
			// 流式期间每帧快照推送都会换掉 model 引用，等于把所有行的 rect 重量一遍。
			layoutKey: [
				isCollapsed ? "c" : "e",
				maxVisible,
				...orderedBlocks.map((block) =>
					block.kind === "conversation"
						? `${block.key}:${isBlockRunning(block) ? "r" : "i"}:${block.rows
								.map((row) => (isRowRunning(row) ? "R" : "I"))
								.join("")}`
						: `${block.key}:s`,
				),
			].join(","),
		};
	});
}
