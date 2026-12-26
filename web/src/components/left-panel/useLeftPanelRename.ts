import { useEffect, useRef, useState } from "react";
import type { ConversationSummary, SessionSummary } from "../../types";

/** 重命名消息（会话行提交时只允许这两种） */
export type RenameMessage = { type: "rename_session"; path: string } | { type: "rename_conversation"; id: string };

export interface UseLeftPanelRenameParams {
	sessions: SessionSummary[];
	projectSessions?: Record<string, SessionSummary[]>;
	conversations: ConversationSummary[];
	panelSend: (msg: RenameMessage & { name: string }) => boolean;
}

/**
 * 左栏行内重命名状态与乐观覆盖（原 LeftPanel 内联逻辑原样抽离）。
 * - 重命名草稿与目标行 key
 * - 提交后 10s 内保留本地标题覆盖，等服务端回包对齐
 */
export function useLeftPanelRename({ sessions, projectSessions, conversations, panelSend }: UseLeftPanelRenameParams) {
	const [renaming, setRenaming] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [renameOverrides, setRenameOverrides] = useState<Record<string, string>>({});
	const renameActiveRef = useRef<string | null>(null);
	renameActiveRef.current = renaming;
	const renameTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

	useEffect(() => {
		const timers = renameTimersRef.current;
		return () => {
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
		};
	}, []);

	const cancelRename = () => {
		renameActiveRef.current = null;
		setRenaming(null);
	};

	/** 重命名输入框聚焦时默认全选当前名称，便于直接覆盖输入 */
	const selectRenameInput = (e: React.FocusEvent<HTMLInputElement>) => {
		const el = e.currentTarget;
		el.select();
		requestAnimationFrame(() => {
			if (document.activeElement === el) el.select();
		});
	};

	const commitRename = (rowKey: string, msg: RenameMessage, overrideKey: string, currentTitle: string) => {
		if (renameActiveRef.current !== rowKey) return;
		renameActiveRef.current = null;
		setRenaming(null);
		const name = renameDraft.trim();
		if (!name || name === currentTitle) return;
		// 发送失败（断线 / 未就绪）时不乐观写入标题，避免 10s 内展示未落库的假名称
		if (!panelSend({ ...msg, name })) return;
		setRenameOverrides((prev) => ({ ...prev, [overrideKey]: name }));
		const timer = setTimeout(() => {
			renameTimersRef.current.delete(timer);
			setRenameOverrides((prev) => {
				if (prev[overrideKey] !== name) return prev;
				const next = { ...prev };
				delete next[overrideKey];
				return next;
			});
		}, 10_000);
		renameTimersRef.current.add(timer);
	};

	useEffect(() => {
		setRenameOverrides((prev) => {
			const keys = Object.keys(prev);
			if (keys.length === 0) return prev;
			const next = { ...prev };
			let changed = false;
			const sessionName = (path: string): string | undefined => {
				const hit =
					sessions.find((s) => s.path === path) ??
					Object.values(projectSessions ?? {})
						.flat()
						.find((s) => s.path === path);
				return hit?.name;
			};
			for (const k of keys) {
				const conv = conversations.find((c) => c.id === k);
				if ((conv && conv.title === prev[k]) || sessionName(k) === prev[k]) {
					delete next[k];
					changed = true;
				}
			}
			return changed ? next : prev;
		});
	}, [sessions, projectSessions, conversations]);

	return {
		renaming,
		setRenaming,
		renameDraft,
		setRenameDraft,
		renameOverrides,
		cancelRename,
		selectRenameInput,
		commitRename,
	};
}
