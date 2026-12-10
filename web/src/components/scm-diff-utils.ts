import type { TerminalMeta } from "../chat/chat-types";

/** `scm_status` 的兜底等待上限：服务端不回包时不能让刷新按钮一直转（issue #980）。 */
export const SCM_BUSY_TIMEOUT_MS = 8_000;

/** 收掉 busy 看门狗定时器：不握 hooks，供回调里无 hooks 依赖地调用。 */
export function clearBusyTimer(ref: { current: ReturnType<typeof setTimeout> | null }): void {
	if (ref.current) clearTimeout(ref.current);
	ref.current = null;
}

export interface ScmFile {
	path: string;
	x: string;
	y: string;
}

export interface ScmStatus {
	branch: string;
	detached: boolean;
	upstream: string | null;
	ahead: number;
	behind: number;
	upstreamGone: boolean;
	files: ScmFile[];
}

export interface ScmBranch {
	name: string;
	current: boolean;
	remote?: string | boolean;
}

export interface ScmCommit {
	hash: string;
	shortHash: string;
	author: string;
	date: string;
	subject: string;
	decorations: string;
	graph: string;
}

export interface StatInfo {
	add: number;
	del: number;
}

export function isDiffMetaLine(ln: string): boolean {
	return (
		ln.startsWith("diff --git") ||
		ln.startsWith("index ") ||
		ln.startsWith("new file") ||
		ln.startsWith("deleted file") ||
		ln.startsWith("old mode") ||
		ln.startsWith("new mode") ||
		ln.startsWith("similarity index") ||
		ln.startsWith("rename ") ||
		ln.startsWith("copy ") ||
		ln.startsWith("Binary files") ||
		ln.startsWith("---") ||
		ln.startsWith("+++")
	);
}

export function estimateDiffStats(text: string): { add: number; del: number; hunks: number } {
	let add = 0;
	let del = 0;
	let hunks = 0;
	for (const ln of text.split("\n")) {
		if (ln.startsWith("@@")) {
			hunks += 1;
		} else if (ln.startsWith("+++") || ln.startsWith("---")) {
			continue;
		} else if (ln.startsWith("+")) {
			add += 1;
		} else if (ln.startsWith("-")) {
			del += 1;
		}
	}
	return { add, del, hunks };
}

export function estimateMultiDiffStats(texts: string[]): { add: number; del: number; hunks: number } {
	let add = 0;
	let del = 0;
	let hunks = 0;
	for (const text of texts) {
		if (!text) continue;
		const s = estimateDiffStats(text);
		add += s.add;
		del += s.del;
		hunks += s.hunks;
	}
	return { add, del, hunks };
}

export function isValidBranchName(name: string): boolean {
	if (!name || name.length > 200) return false;
	if (/\s/.test(name)) return false;
	if (name.includes("..")) return false;
	if (/[~^:?*\\[\]]/.test(name)) return false;
	if (name.startsWith("/") || name.endsWith("/")) return false;
	if (name.includes("//")) return false;
	if (name.endsWith(".lock") || name.endsWith(".")) return false;
	if (name.startsWith("-") || name.includes("@{")) return false;
	return /^[A-Za-z0-9._/-]+$/.test(name);
}

export function parseHunkHeader(ln: string): { oldStart: number; newStart: number } | null {
	const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(ln);
	if (!m) return null;
	return { oldStart: Number(m[1]), newStart: Number(m[2]) };
}

export type SideCell = { no: number | null; text: string; kind: "ctx" | "add" | "del" | "empty" };
export type SideRow = { kind: "hdr" | "hunk"; text: string } | { kind: "pair"; left: SideCell; right: SideCell };

export function buildSideRows(text: string): SideRow[] {
	const rows: SideRow[] = [];
	let oldLine = 0;
	let newLine = 0;
	let haveNos = false;
	let pendingDel: { no: number | null; text: string }[] = [];
	let pendingAdd: { no: number | null; text: string }[] = [];
	const flush = () => {
		const n = Math.max(pendingDel.length, pendingAdd.length);
		for (let i = 0; i < n; i++) {
			const d = pendingDel[i];
			const a = pendingAdd[i];
			rows.push({
				kind: "pair",
				left: d ? { no: d.no, text: d.text, kind: "del" } : { no: null, text: "", kind: "empty" },
				right: a ? { no: a.no, text: a.text, kind: "add" } : { no: null, text: "", kind: "empty" },
			});
		}
		pendingDel = [];
		pendingAdd = [];
	};
	for (const ln of text.split("\n")) {
		if (ln.startsWith("@@")) {
			flush();
			const p = parseHunkHeader(ln);
			if (p) {
				oldLine = p.oldStart;
				newLine = p.newStart;
				haveNos = true;
			}
			rows.push({ kind: "hunk", text: ln });
			continue;
		}
		if (isDiffMetaLine(ln) || ln.startsWith("\\ ")) {
			flush();
			rows.push({ kind: "hdr", text: ln });
			continue;
		}
		if (ln.startsWith("+")) {
			pendingAdd.push({ no: haveNos ? newLine : null, text: ln.slice(1) });
			if (haveNos) newLine += 1;
			continue;
		}
		if (ln.startsWith("-")) {
			pendingDel.push({ no: haveNos ? oldLine : null, text: ln.slice(1) });
			if (haveNos) oldLine += 1;
			continue;
		}
		flush();
		const ctx = ln.startsWith(" ") ? ln.slice(1) : ln;
		rows.push({
			kind: "pair",
			left: { no: haveNos ? oldLine : null, text: ctx, kind: "ctx" },
			right: { no: haveNos ? newLine : null, text: ctx, kind: "ctx" },
		});
		if (haveNos) {
			oldLine += 1;
			newLine += 1;
		}
	}
	flush();
	return rows;
}

export interface ScmTerminalBridge {
	create: (meta: TerminalMeta) => void;
	close: (id: string) => void;
	register: (conversationId: string, id: string, writer: { write(data: string): void; dispose(): void }) => () => void;
	restart: (id: string) => void;
	select: (id: string) => void;
}
