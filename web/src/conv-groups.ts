import type { ConversationSummary } from "./types";

interface ConvGroup {
	cwd: string;
	isCurrent: boolean;
	convs: ConversationSummary[];
}

export function groupConversations(
	list: ConversationSummary[],
	currentCwd: string,
	activeConversationId: string,
): ConvGroup[] {
	const byId = new Map(list.map((c) => [c.id, c]));
	const resolvedCwds = new Map<string, string>();
	const groupCwdOf = (c: ConversationSummary): string => {
		const path: ConversationSummary[] = [];
		const positions = new Map<string, number>();
		let current = c;
		let groupCwd: string;
		for (;;) {
			const cached = resolvedCwds.get(current.id);
			if (cached !== undefined) {
				groupCwd = cached;
				break;
			}
			const cycleStart = positions.get(current.id);
			if (cycleStart !== undefined) {
				const cycle = path.slice(cycleStart);
				const anchor = cycle.reduce((a, b) => (a.id < b.id ? a : b));
				groupCwd = anchor.cwd;
				break;
			}
			positions.set(current.id, path.length);
			path.push(current);
			const parent = current.parentId ? byId.get(current.parentId) : undefined;
			if (!parent) {
				groupCwd = current.cwd;
				break;
			}
			current = parent;
		}
		for (const ancestor of path) resolvedCwds.set(ancestor.id, groupCwd);
		return groupCwd;
	};
	const activeConv = list.find((c) => c.id === activeConversationId);
	const effectiveCwd = activeConv ? groupCwdOf(activeConv) : currentCwd;

	const byCwd = new Map<string, ConversationSummary[]>();
	for (const c of list) {
		const groupCwd = groupCwdOf(c);
		const arr = byCwd.get(groupCwd) ?? [];
		arr.push(c);
		byCwd.set(groupCwd, arr);
	}
	const groups: ConvGroup[] = [...byCwd.entries()].map(([cwd, convs]) => ({
		cwd,
		isCurrent: cwd === effectiveCwd,
		convs,
	}));
	groups.sort((a, b) => (a.isCurrent ? -1 : b.isCurrent ? 1 : a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0));
	return groups;
}

/**
 * 挑出「运行中对话」要渲染的行（在 buildConversationRows 之前做一次收敛）：
 * - 子代理的父会话必须同批出行：父行被历史行接管时把它提上来，否则 buildConversationRows 认不到父，
 *   子代理会退化成根行平铺（切到别的项目后就不折叠了）；
 * - 父会话确实不在这批行里时，子代理行直接丢掉，不留飘在项目顶部的孤儿行；
 * - 未开启「显示子代理」的项目照旧不渲染任何子代理行。
 */
export function selectRowConvs(
	convs: ConversationSummary[],
	ownsRow: (c: ConversationSummary) => boolean,
	showSubagents: boolean,
): ConversationSummary[] {
	const parentIds = new Set<string>(
		showSubagents ? convs.filter((c) => c.isSubagent && c.parentId).map((c) => c.parentId as string) : [],
	);
	// 父行被历史行接管时提上来（只提一层还不够：多级子代理要迭代到不动点，
	// 否则中间那层父被剔除后，孙代理会重新变成孤儿根行）
	let kept = convs.filter((c) => ownsRow(c) || parentIds.has(c.id));
	for (;;) {
		const ids = new Set(kept.map((c) => c.id));
		const next = kept.filter((c) => {
			if (!c.isSubagent) return true;
			if (!showSubagents || !c.parentId) return false;
			return ids.has(c.parentId);
		});
		if (next.length === kept.length) return next;
		kept = next;
	}
}

export interface ConvRowItem {
	c: ConversationSummary;
	depth: number;
	hasKids: boolean;
	isCollapsed: boolean;
	descendantCount: number;
	hasStreaming: boolean;
	hasError: boolean;
	hasQuestion: boolean;
}

export function buildConversationRows(
	convs: ConversationSummary[],
	expandedParentIds: ReadonlySet<string> = new Set(),
): ConvRowItem[] {
	const byId = new Map(convs.map((x) => [x.id, x]));
	const kids = new Map<string, ConversationSummary[]>();
	const roots: ConversationSummary[] = [];

	for (const x of convs) {
		if (x.parentId && byId.has(x.parentId)) {
			const arr = kids.get(x.parentId) ?? [];
			arr.push(x);
			kids.set(x.parentId, arr);
		} else {
			roots.push(x);
		}
	}

	const getDescendants = (id: string): ConversationSummary[] => {
		const res: ConversationSummary[] = [];
		const queue = [...(kids.get(id) ?? [])];
		const visited = new Set<string>();
		while (queue.length > 0) {
			const item = queue.shift()!;
			if (visited.has(item.id)) continue;
			visited.add(item.id);
			res.push(item);
			const sub = kids.get(item.id);
			if (sub) queue.push(...sub);
		}
		return res;
	};

	const rows: ConvRowItem[] = [];
	const seen = new Set<string>();
	const hidden = new Set<string>();

	const append = (c: ConversationSummary, depth: number) => {
		if (seen.has(c.id) || hidden.has(c.id)) return;
		seen.add(c.id);

		const myKids = kids.get(c.id) ?? [];
		const hasKids = myKids.length > 0;
		// 默认收起：只有点开过（在 expandedParentIds 中）的父行才展开子代理
		const isCollapsed = hasKids && !expandedParentIds.has(c.id);

		let descendantCount = 0;
		let hasStreaming = false;
		let hasError = false;
		let hasQuestion = false;

		if (hasKids) {
			const descendants = getDescendants(c.id);
			descendantCount = descendants.length;
			hasStreaming = descendants.some((d) => d.isStreaming);
			hasError = descendants.some((d) => Boolean(d.error));
			hasQuestion = descendants.some((d) => Boolean(d.hasQuestion));

			if (isCollapsed) {
				for (const d of descendants) {
					hidden.add(d.id);
				}
			}
		}

		rows.push({
			c,
			depth,
			hasKids,
			isCollapsed,
			descendantCount,
			hasStreaming,
			hasError,
			hasQuestion,
		});

		if (!isCollapsed) {
			for (const child of myKids) append(child, depth + 1);
		}
	};

	for (const root of roots) append(root, 0);
	for (const orphan of convs) append(orphan, 0);

	return rows;
}
