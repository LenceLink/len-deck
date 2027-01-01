import "../styles/scm.css";
import {
	type CSSProperties,
	type PointerEvent as ReactPointerEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { appAlert, appConfirm, appPrompt } from "./AppDialog";
import {
	FiArrowDown,
	FiArrowUp,
	FiCheck,
	FiChevronDown,
	FiCommand,
	FiCpu,
	FiGitBranch,
	FiRefreshCw,
	FiTerminal,
	FiTrash2,
	FiX,
	FiZap,
} from "react-icons/fi";
import type { ChatState, TerminalMeta } from "../chat/chat-types";
import type { ClientMessage, CommandDef, ServerMessage } from "../types";
import { randomUuid } from "../uuid";
import { quotePath } from "../scm-quote";
import { clampScmSidebarWidth, parseScmSidebarWidth, SCM_SIDEBAR_DEFAULT, SCM_SIDEBAR_WIDTH_KEY } from "../scm-sidebar";
import { filterScmCommits } from "../scm-history-filter";
import { scmFileKind, splitScmFiles, sumScmStats } from "../scm-file-kind";
import { buildScmPaletteActions, type ScmPaletteAction } from "../scm-palette-actions";
import {
	COMMIT_RECALL_INITIAL,
	cycleCommitRecall,
	loadCommitHistory,
	rememberCommitMessage,
	type CommitRecallState,
} from "../scm-commit-history";
import { isZhLocale, useI18n, useT } from "../i18n";
import { appSend, useAppField } from "../app-globals";
import type { UiSlotEntry } from "../ui-slots";
import { renderMergedToolbar } from "../slot-toolbar";
import { Dropdown } from "./Dropdown";
import { parseBlamePorcelainText, parseStashListText, stripAnsiForScm } from "./scm/scm-text-parsers";
import type { ScmBlameLine, ScmStashEntry } from "./scm/scm-text-parsers";
import { ScmChangesList } from "./scm/ScmChangesList";
import { ScmCommandPalette } from "./scm/ScmCommandPalette";
import { ScmDiffDrawer, useScmCompactLayout } from "./scm/ScmDiffDrawer";
import { ScmDiffPanel, type ScmFileDiff } from "./scm/ScmDiffPanel";
import { ScmHistoryView } from "./scm/ScmHistoryView";
import {
	clearBusyTimer,
	estimateMultiDiffStats,
	isValidBranchName,
	SCM_BUSY_TIMEOUT_MS,
	type ScmBranch,
	type ScmCommit,
	type ScmFile,
	type ScmStatus,
	type ScmTerminalBridge,
	type StatInfo,
} from "./scm-diff-utils";

interface ScmPanelProps {
	chat: ChatState;
	terminal: ScmTerminalBridge;
	active: boolean;
	onSwitchToTerminal: () => void;
	uiScmToolbar?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry) => void;
	onClose?: () => void;
	/** 只读观战态：禁用 commit/push/pull/fetch/stage/unstage/discard 等写操作 */
	readOnly?: boolean;
}

export function ScmPanel({
	chat,
	terminal,
	active,
	onSwitchToTerminal,
	uiScmToolbar,
	onUiAction,
	onClose,
	readOnly: readOnlyProp,
}: ScmPanelProps) {
	const t = useT();
	const tRef = useRef(t);
	tRef.current = t;
	const { locale } = useI18n();
	const tabs = useAppField("tabs");
	// 只读观战态：优先取显式 prop，否则从共享会话状态推导（ScmPanel 由 useAppScmTab 注入）
	const readOnly =
		readOnlyProp === true || chat.state?.readOnly === true || chat.state?.sharedConversation?.readOnly === true;
	// `git` tab 未启用的实例（PI_WEB_TABS）上，服务端会拒 `scm_data` 系列请求；
	// 客户端不再“发出去等一辈子”，而是直接说清楚（issue #980）。
	const gitTabEnabled = !tabs || tabs.includes("git");
	const gitTabDisabledText = isZhLocale(locale)
		? "Git 页面未在此实例启用（PI_WEB_TABS）"
		: "The Git tab is not enabled on this instance (PI_WEB_TABS)";
	const busyTimeoutText = isZhLocale(locale)
		? "查询超时：服务端没有回应"
		: "Query timed out — the server did not reply";
	const [status, setStatus] = useState<ScmStatus | null>(null);
	const [repoRoot, setRepoRoot] = useState<string | null>(null);
	const [branches, setBranches] = useState<ScmBranch[]>([]);
	const [branchMenuOpen, setBranchMenuOpen] = useState(false);
	const [statMap, setStatMap] = useState<Map<string, StatInfo>>(new Map());
	const [viewMode, setViewMode] = useState<"changes" | "history" | "stash">("changes");
	const [paletteOpen, setPaletteOpen] = useState(false);
	const [history, setHistory] = useState<ScmCommit[]>([]);
	const [selectedCommit, setSelectedCommit] = useState<ScmCommit | null>(null);
	const [commitDetail, setCommitDetail] = useState("");
	const [commitLoading, setCommitLoading] = useState(false);
	const [selected, setSelected] = useState<ScmFile | null>(null);
	// untracked：服务端确认「未跟踪且拿不到 diff」（目录 / 嵌套仓库）。普通未跟踪文件有整文件新增的 diff，这里为 false。
	// missing：路径在工作区已不存在（已删除文件点了预览），与 untracked 分开提示。
	const [fileDiff, setFileDiff] = useState<ScmFileDiff | null>(null);
	const [fileDiffCache, setFileDiffCache] = useState<Record<string, ScmFileDiff>>({});
	const fileDiffCacheRef = useRef<Record<string, ScmFileDiff>>({});
	fileDiffCacheRef.current = fileDiffCache;
	const [loadingDiffPaths, setLoadingDiffPaths] = useState<Record<string, boolean>>({});
	const [diffLoading, setDiffLoading] = useState(false);
	const [busy, setBusy] = useState(false);
	// 写命令（git commit/push/stage...）在途标记：防止双击重复触发 terminal.restart 打断在途进程
	const [opBusy, setOpBusy] = useState(false);
	const [historyLoading, setHistoryLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notRepo, setNotRepo] = useState(false);
	const [genLoading, setGenLoading] = useState(false);
	const [genError, setGenError] = useState<string | null>(null);
	const [sidebarWidth, setSidebarWidth] = useState(() =>
		parseScmSidebarWidth(localStorage.getItem(SCM_SIDEBAR_WIDTH_KEY)),
	);
	const [commitMsg, setCommitMsg] = useState("");
	const [stashList, setStashList] = useState<ScmStashEntry[] | null>(null);
	const [stashLoading, setStashLoading] = useState(false);
	const [showBlame, setShowBlame] = useState(false);
	const [blameLines, setBlameLines] = useState<ScmBlameLine[] | null>(null);
	const [blameLoading, setBlameLoading] = useState(false);
	const [blameError, setBlameError] = useState<string | null>(null);
	const [diffView, setDiffView] = useState<"inline" | "side">("inline");
	const [showLineNos, setShowLineNos] = useState(true);
	const [isNarrow, setIsNarrow] = useState(false);
	const [historyFilter, setHistoryFilter] = useState("");
	const [commitHistory, setCommitHistory] = useState<string[]>(() => loadCommitHistory());
	const recallRef = useRef<CommitRecallState>(COMMIT_RECALL_INITIAL);

	const seqRef = useRef(0);
	const statusReqRef = useRef(-1);
	const diffReqRef = useRef(-1);
	const extraDiffReqsRef = useRef<Map<number, ScmFile>>(new Map());
	const commitReqRef = useRef(-1);
	const historyReqRef = useRef(-1);
	const genReqRef = useRef(-1);
	const genTimerRef = useRef<number | null>(null);
	const historyTimerRef = useRef<number | null>(null);
	const lastCwdRef = useRef<string | undefined>(undefined);
	const selectedFileRef = useRef<ScmFile | null>(null);
	const statMapRef = useRef<Map<string, StatInfo>>(new Map());
	/** 统一清理当前选中文件及其在途 diff 请求，防止返回/切提交/非仓库后被状态刷新复活 */
	const clearFileSelection = useCallback(() => {
		selectedFileRef.current = null;
		diffReqRef.current = -1;
		setSelected(null);
		setFileDiff(null);
		setDiffLoading(false);
	}, []);
	const prevTerminalsRef = useRef<TerminalMeta[]>([]);
	/** 最新 loadHistory 引用：runGitCommand 定义早于 loadHistory，完成回调里按需刷新历史 */
	const loadHistoryRef = useRef<() => void>(() => {});

	const sidebarWidthRef = useRef(sidebarWidth);
	sidebarWidthRef.current = sidebarWidth;
	const bodyRef = useRef<HTMLDivElement | null>(null);
	const dividerDragCleanupRef = useRef<(() => void) | null>(null);
	const compactLayout = useScmCompactLayout(bodyRef, active, isNarrow);
	const useDiffDrawer = compactLayout.useDiffDrawer;
	const diffDrawerOpen = active && useDiffDrawer && viewMode !== "stash" && Boolean(selected || selectedCommit);
	const closeDiffDetail = useCallback(() => {
		clearFileSelection();
		setSelectedCommit(null);
	}, [clearFileSelection]);

	const busyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const opBusyRef = useRef(false);
	const opBusyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const clearOpBusy = useCallback(() => {
		if (opBusyTimerRef.current !== null) {
			clearTimeout(opBusyTimerRef.current);
			opBusyTimerRef.current = null;
		}
		opBusyRef.current = false;
		setOpBusy(false);
	}, []);
	/** 标记写命令在途并设超时兜底（终态由 finishedGitWrite 效果提前清除） */
	const beginOpBusy = useCallback(() => {
		if (opBusyTimerRef.current !== null) clearTimeout(opBusyTimerRef.current);
		opBusyRef.current = true;
		setOpBusy(true);
		opBusyTimerRef.current = setTimeout(() => {
			opBusyTimerRef.current = null;
			opBusyRef.current = false;
			setOpBusy(false);
		}, 60_000);
	}, []);
	const clearBusyWatchdog = useCallback(() => clearBusyTimer(busyTimerRef), []);
	const settleBusy = useCallback(() => {
		clearBusyWatchdog();
		setBusy(false);
	}, [clearBusyWatchdog]);
	/** 刷新按钮转着圈等 `scm_data`：回包丢了也要把圈收掉并给出可见失败。 */
	const armBusyWatchdog = useCallback(() => {
		clearBusyWatchdog();
		busyTimerRef.current = setTimeout(() => {
			busyTimerRef.current = null;
			statusReqRef.current = -1;
			setBusy(false);
			setError(busyTimeoutText);
		}, SCM_BUSY_TIMEOUT_MS);
	}, [clearBusyWatchdog, busyTimeoutText]);

	useEffect(() => () => clearBusyWatchdog(), [clearBusyWatchdog]);

	const persistSidebarWidth = useCallback((width: number) => {
		try {
			localStorage.setItem(SCM_SIDEBAR_WIDTH_KEY, String(width));
		} catch {}
	}, []);

	const onDividerPointerDown = useCallback(
		(e: ReactPointerEvent<HTMLDivElement>) => {
			e.preventDefault();
			dividerDragCleanupRef.current?.();
			const startX = e.clientX;
			const startWidth = sidebarWidthRef.current;
			const containerPx = bodyRef.current?.getBoundingClientRect().width ?? 0;
			let last = startWidth;
			const move = (ev: PointerEvent) => {
				last = clampScmSidebarWidth(startWidth + (ev.clientX - startX), containerPx);
				setSidebarWidth(last);
			};
			function cleanup() {
				window.removeEventListener("pointermove", move);
				window.removeEventListener("pointerup", up);
				window.removeEventListener("pointercancel", cancel);
				document.body.classList.remove("panel-resizing");
				if (dividerDragCleanupRef.current === cleanup) dividerDragCleanupRef.current = null;
			}
			function up() {
				cleanup();
				persistSidebarWidth(last);
			}
			function cancel() {
				cleanup();
			}
			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
			window.addEventListener("pointercancel", cancel);
			document.body.classList.add("panel-resizing");
			dividerDragCleanupRef.current = cleanup;
		},
		[persistSidebarWidth],
	);

	const resetSidebarWidth = useCallback(() => {
		setSidebarWidth(SCM_SIDEBAR_DEFAULT);
		persistSidebarWidth(SCM_SIDEBAR_DEFAULT);
	}, [persistSidebarWidth]);

	const applyScmData = useCallback((data: Extract<ServerMessage, { type: "scm_data" }>) => {
		if (data.reqId === statusReqRef.current) {
			statusReqRef.current = -1;
			clearBusyTimer(busyTimerRef);
			setBusy(false);
			setError(null);
			if (!data.ok) {
				setError(data.error ?? tRef.current("scmQueryFailedShort"));
				return;
			}
			if (data.notRepo) {
				setNotRepo(true);
				setRepoRoot(null);
				setStatus(null);
				setBranches([]);
				setStatMap(new Map());
				statMapRef.current = new Map();
				setHistory([]);
				setSelectedCommit(null);
				setCommitDetail("");
				setFileDiffCache({});
				setLoadingDiffPaths({});
				extraDiffReqsRef.current.clear();
				clearFileSelection();
				return;
			}
			setNotRepo(false);
			setRepoRoot(data.repoRoot?.trim() || null);
			const st: ScmStatus = {
				branch: data.branch ?? "",
				detached: !!data.detached,
				upstream: data.upstream ?? null,
				ahead: data.ahead ?? 0,
				behind: data.behind ?? 0,
				upstreamGone: !!data.upstreamGone,
				files: (data.files ?? []).map((f) => ({ ...f })),
			};
			const brs: ScmBranch[] = (data.branches ?? []).map((x) => ({ ...x }));
			const stats = new Map<string, StatInfo>();
			for (const [path, pair] of Object.entries(data.stats ?? {})) {
				stats.set(path, { add: pair[0], del: pair[1] });
			}
			const prevStatMap = statMapRef.current;
			statMapRef.current = stats;
			setStatus(st);
			setBranches(brs);
			setStatMap(stats);
			// 剔除已消失或状态/增删数变更的缓存条目，保证审查抽屉多文件按需缓存始终新鲜
			setFileDiffCache((prev) => {
				const byPath = new Map(st.files.map((f) => [f.path, f]));
				let changed = false;
				const next: Record<string, ScmFileDiff> = {};
				for (const [p, entry] of Object.entries(prev)) {
					const latest = byPath.get(p);
					const prevStat = prevStatMap.get(p);
					const nextStat = stats.get(p);
					if (
						!latest ||
						latest.x !== entry.file.x ||
						latest.y !== entry.file.y ||
						prevStat?.add !== nextStat?.add ||
						prevStat?.del !== nextStat?.del
					) {
						changed = true;
						continue;
					}
					next[p] = entry;
				}
				return changed ? next : prev;
			});
			const curSel = selectedFileRef.current;
			const updatedSel = curSel ? st.files.find((f) => f.path === curSel.path) : undefined;
			if (!curSel || !updatedSel) {
				if (curSel) {
					clearFileSelection();
				} else {
					setFileDiff(null);
				}
			} else {
				const prevStat = prevStatMap.get(updatedSel.path);
				const nextStat = stats.get(updatedSel.path);
				const fileChanged =
					updatedSel.x !== curSel.x ||
					updatedSel.y !== curSel.y ||
					prevStat?.add !== nextStat?.add ||
					prevStat?.del !== nextStat?.del;
				selectedFileRef.current = updatedSel;
				setSelected(updatedSel);
				// 仅当选中文件状态或增删行数变化（如 stage/unstage/编辑）时同步刷新 diff，避免 30s 静默轮询重复拉取
				if (fileChanged) {
					const nextDiffId = ++seqRef.current;
					setDiffLoading(true);
					if (appSend({ type: "scm_filediff", path: updatedSel.path, reqId: nextDiffId } as ClientMessage) !== false) {
						diffReqRef.current = nextDiffId;
					} else {
						seqRef.current -= 1;
						setDiffLoading(false);
					}
				}
			}
		} else if (data.reqId === diffReqRef.current) {
			diffReqRef.current = -1;
			setDiffLoading(false);
			if (!data.ok) {
				setError(data.error ?? tRef.current("scmQueryFailedShort"));
				return;
			}
			const file = selectedFileRef.current;
			if (!file) return;
			const nextDiff: ScmFileDiff = {
				file,
				staged: data.stagedText ?? "",
				worktree: data.worktreeText ?? "",
				untracked: data.untracked === true,
				missing: data.missing === true,
			};
			setFileDiff(nextDiff);
			setFileDiffCache((prev) => ({ ...prev, [file.path]: nextDiff }));
			setLoadingDiffPaths((prev) => (prev[file.path] ? { ...prev, [file.path]: false } : prev));
		} else if (extraDiffReqsRef.current.has(data.reqId)) {
			const extraFile = extraDiffReqsRef.current.get(data.reqId)!;
			extraDiffReqsRef.current.delete(data.reqId);
			setLoadingDiffPaths((prev) => (prev[extraFile.path] ? { ...prev, [extraFile.path]: false } : prev));
			if (!data.ok) return;
			const nextDiff: ScmFileDiff = {
				file: extraFile,
				staged: data.stagedText ?? "",
				worktree: data.worktreeText ?? "",
				untracked: data.untracked === true,
				missing: data.missing === true,
			};
			setFileDiffCache((prev) => ({ ...prev, [extraFile.path]: nextDiff }));
		} else if (data.reqId === historyReqRef.current) {
			historyReqRef.current = -1;
			if (historyTimerRef.current !== null) {
				window.clearTimeout(historyTimerRef.current);
				historyTimerRef.current = null;
			}
			setHistoryLoading(false);
			if (!data.ok) {
				setError(data.error ?? tRef.current("scmQueryFailedShort"));
				return;
			}
			setHistory((data.history ?? []).map((c) => ({ ...c })));
		} else if (data.reqId === commitReqRef.current) {
			commitReqRef.current = -1;
			setCommitLoading(false);
			if (!data.ok) {
				setError(data.error ?? tRef.current("scmQueryFailedShort"));
				return;
			}
			setCommitDetail(data.text ?? "");
		} else if (data.reqId === genReqRef.current) {
			genReqRef.current = -1;
			if (genTimerRef.current !== null) {
				window.clearTimeout(genTimerRef.current);
				genTimerRef.current = null;
			}
			setGenLoading(false);
			if (!data.ok) {
				setGenError(data.error ?? tRef.current("scmGenMsgFail"));
				return;
			}
			setGenError(null);
			setCommitMsg(data.text ?? "");
		}
	}, []);

	useEffect(() => {
		const data = chat.scmData;
		if (data && data.type === "scm_data") applyScmData(data);
	}, [chat.scmData, applyScmData]);

	const sendScm = useCallback(
		(
			msg:
				| { type: "scm_status" }
				| { type: "scm_history" }
				| { type: "scm_filediff"; path: string }
				| { type: "scm_commit"; hash: string }
				| { type: "scm_commitmsg" },
			slot: React.MutableRefObject<number>,
		): boolean => {
			if (!chat.ready || chat.status !== "open") return false;
			const id = ++seqRef.current;
			if (!appSend({ ...msg, reqId: id } as ClientMessage)) {
				seqRef.current -= 1;
				return false;
			}
			slot.current = id;
			return true;
		},
		[chat.ready, chat.status],
	);

	const refresh = useCallback(
		(manual = false, silent = false) => {
			if (!chat.ready || chat.status !== "open") return;
			if (!chat.state?.cwd) return;
			if (!gitTabEnabled) {
				// 不发请求：服务端一定会拒，发出去只会把刷新按钮转成永动机。
				settleBusy();
				setError(gitTabDisabledText);
				return;
			}
			if (lastCwdRef.current !== undefined && lastCwdRef.current !== chat.state.cwd) {
				setStatus(null);
				setBranches([]);
				setStatMap(new Map());
				setHistory([]);
				setHistoryFilter("");
				setHistoryLoading(false);
				statusReqRef.current = -1;
				diffReqRef.current = -1;
				commitReqRef.current = -1;
				historyReqRef.current = -1;
				selectedFileRef.current = null;
				if (historyTimerRef.current !== null) {
					window.clearTimeout(historyTimerRef.current);
					historyTimerRef.current = null;
				}
				setSelectedCommit(null);
				setCommitDetail("");
				setFileDiff(null);
				setFileDiffCache({});
				setLoadingDiffPaths({});
				extraDiffReqsRef.current.clear();
				setSelected(null);
				setGenError(null);
				setGenLoading(false);
				genReqRef.current = -1;
			}
			lastCwdRef.current = chat.state.cwd;
			setError(null);
			if (sendScm({ type: "scm_status" }, statusReqRef)) {
				if (!silent) {
					setBusy(true);
					armBusyWatchdog();
				}
			}
		},
		[chat.ready, chat.state?.cwd, chat.status, sendScm, gitTabEnabled, gitTabDisabledText, settleBusy, armBusyWatchdog],
	);

	const showFileDiff = useCallback(
		(f: ScmFile) => {
			setSelected(f);
			setSelectedCommit(null);
			selectedFileRef.current = f;
			const cached = fileDiffCacheRef.current[f.path] ?? null;
			setFileDiff((prev) => (prev && prev.file.path === f.path ? prev : cached));
			// 命中缓存时直接展示旧内容并在后台静默拉取最新 diff；仅首次未缓存时展示加载态
			setDiffLoading(!cached);
			setError(null);
			if (!sendScm({ type: "scm_filediff", path: f.path }, diffReqRef)) {
				setDiffLoading(false);
			}
		},
		[sendScm],
	);

	/** 审查抽屉展开其他文件卡片时按需拉取该文件 diff，不干扰当前选中文件 */
	const requestExtraFileDiff = useCallback((f: ScmFile) => {
		const reqId = ++seqRef.current;
		extraDiffReqsRef.current.set(reqId, f);
		setLoadingDiffPaths((prev) => ({ ...prev, [f.path]: true }));
		if (appSend({ type: "scm_filediff", path: f.path, reqId } as ClientMessage) === false) {
			extraDiffReqsRef.current.delete(reqId);
			seqRef.current -= 1;
			setLoadingDiffPaths((prev) => ({ ...prev, [f.path]: false }));
		}
	}, []);

	const showCommitDetail = useCallback(
		(commit: ScmCommit) => {
			setSelectedCommit(commit);
			clearFileSelection();
			setCommitDetail("");
			setCommitLoading(true);
			setError(null);
			if (!sendScm({ type: "scm_commit", hash: commit.hash }, commitReqRef)) {
				setCommitLoading(false);
			}
		},
		[clearFileSelection, sendScm],
	);

	// 断线或切换工作目录时清理悬挂的 diff/commit loading，避免永久转圈
	useEffect(() => {
		setDiffLoading(false);
		setCommitLoading(false);
	}, [chat.state?.cwd, chat.status]);

	const runGitCommand = useCallback(
		(title: string, command: string, onDone?: () => void) => {
			if (!chat.ready || readOnly || opBusyRef.current) return;
			beginOpBusy();
			// 终端 cwd 必须位于当前工作区内；当会话位于 git 子目录时，通过 git -C <repoRoot> 让所有 git 子命令在仓库根目录执行
			const finalCommand =
				repoRoot && title !== "rm"
					? command.replace(/(^|\s&&\s|\s\|\|\s)git(?=\s)/g, `$1git -C ${quotePath(repoRoot)}`)
					: command;
			// git 写命令跑在交互式 shell 里，shell 跑完命令不会退出（running 一直为 true），
			// 无法靠终端退出判断完成；在命令末尾追加独占一行的随机完成标记，
			// 从终端输出识别命令结束，及时解除 opBusy 并刷新状态。
			const doneMarker = `__SCM_DONE_${randomUuid().replace(/-/g, "").slice(0, 12)}__`;
			const def: CommandDef = { name: title, command: `${finalCommand}; echo ${doneMarker}`, cwd: "${pwd}" };
			const convId = chat.activeConversationId || chat.state?.conversationId || "";
			let targetId: string;
			const existing = chat.terminals.find((tm) => tm.title === title);
			if (existing) {
				terminal.restart(existing.id);
				appSend({
					type: "run_command",
					terminalId: existing.id,
					conversationId: existing.conversationId,
					command: def,
					cols: 80,
					rows: 24,
				});
				targetId = existing.id;
			} else {
				targetId = randomUuid();
				terminal.create({
					id: targetId,
					conversationId: convId,
					title,
					cwd: chat.state?.cwd ?? "",
					cols: 80,
					rows: 24,
					running: true,
					exitCode: null,
					command: def,
				});
			}
			// 监听完成标记（独占一行匹配，避免把命令回显误判为完成）
			let buf = "";
			let finished = false;
			let unsub: (() => void) | null = null;
			const finish = () => {
				if (finished) return;
				finished = true;
				try {
					unsub?.();
				} catch {}
				clearOpBusy();
				if (chat.ready && chat.status === "open") {
					refresh(false, true);
					if (viewMode === "history") loadHistoryRef.current();
					onDone?.();
				}
			};
			try {
				unsub = terminal.register(convId, targetId, {
					write(data: string) {
						if (finished) return;
						buf += data;
						if (buf.length > 200_000) buf = buf.slice(-200_000);
						const lines = stripAnsiForScm(buf).split("\n");
						if (lines.some((line) => line.trim() === doneMarker)) finish();
					},
					dispose() {},
				});
			} catch {}
			// 兜底：输出丢失或终端被关闭时清理监听（opBusy 自身另有 60s 超时兜底）
			window.setTimeout(() => {
				if (finished) return;
				finished = true;
				try {
					unsub?.();
				} catch {}
			}, 65_000);
			terminal.select(targetId);
			onSwitchToTerminal();
		},
		[
			chat.ready,
			chat.status,
			chat.state?.cwd,
			chat.state?.conversationId,
			chat.activeConversationId,
			chat.terminals,
			onSwitchToTerminal,
			repoRoot,
			terminal,
			readOnly,
			beginOpBusy,
			clearOpBusy,
			refresh,
			viewMode,
		],
	);

	const changeLists = useMemo(() => splitScmFiles(status?.files ?? []), [status]);
	const stagedSummary = useMemo(() => sumScmStats(changeLists.staged, statMap), [changeLists, statMap]);

	const handleCommit = useCallback(() => {
		const msg = commitMsg.trim();
		if (!msg || notRepo || readOnly || opBusyRef.current || stagedSummary.count === 0) return;
		const escaped = msg.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/`/g, "\\`").replace(/\$/g, "\\$");
		runGitCommand("git commit", `git commit -m "${escaped}"`);
		setCommitHistory(rememberCommitMessage(msg));
		setCommitMsg("");
		recallRef.current = COMMIT_RECALL_INITIAL;
	}, [commitMsg, notRepo, readOnly, runGitCommand, stagedSummary.count]);

	const handleCommitAll = useCallback(() => {
		const msg = commitMsg.trim();
		if (!msg || notRepo || readOnly || opBusyRef.current) return;
		const escaped = msg.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/`/g, "\\`").replace(/\$/g, "\\$");
		runGitCommand("git commit", `git add -A && git commit -m "${escaped}"`);
		setCommitHistory(rememberCommitMessage(msg));
		setCommitMsg("");
		recallRef.current = COMMIT_RECALL_INITIAL;
	}, [commitMsg, notRepo, readOnly, runGitCommand]);

	const handleStage = useCallback(
		(f: ScmFile) => {
			if (notRepo || readOnly || opBusyRef.current) return;
			runGitCommand("git add", `git add -- ${quotePath(f.path)}`);
		},
		[notRepo, readOnly, runGitCommand],
	);

	const handleUnstage = useCallback(
		(f: ScmFile) => {
			if (notRepo || readOnly || opBusyRef.current) return;
			runGitCommand("git reset", `git reset HEAD -- ${quotePath(f.path)}`);
		},
		[notRepo, readOnly, runGitCommand],
	);

	const handleStageAll = useCallback(() => {
		if (notRepo || readOnly || opBusyRef.current) return;
		runGitCommand("git add", "git add -A");
	}, [notRepo, readOnly, runGitCommand]);

	const handleUnstageAll = useCallback(() => {
		if (notRepo || readOnly || opBusyRef.current) return;
		runGitCommand("git reset", "git reset HEAD");
	}, [notRepo, readOnly, runGitCommand]);

	const handleDiscard = useCallback(
		async (f: ScmFile) => {
			if (notRepo || readOnly || opBusyRef.current) return;
			const untracked = scmFileKind(f) === "untracked";
			const ok = await appConfirm(t(untracked ? "scmDiscardUntrackedConfirm" : "scmDiscardConfirm", { path: f.path }), {
				danger: true,
			});
			if (!ok) return;
			if (untracked) {
				const targetPath = repoRoot ? `${repoRoot.replace(/[\\/]+$/, "")}/${f.path}` : f.path;
				runGitCommand("rm", `rm -rf -- ${quotePath(targetPath)}`);
			} else {
				runGitCommand("git restore", `git restore --source=HEAD -- ${quotePath(f.path)}`);
			}
		},
		[notRepo, readOnly, repoRoot, runGitCommand, t],
	);

	// 选分支就是切分支：菜单里点一下直接 checkout，不再有“先选中、再点切换”的两步。
	const switchBranch = useCallback(
		(name: string) => {
			if (!name || notRepo || readOnly || opBusyRef.current) return;
			setBranchMenuOpen(false);
			if (status && !status.detached && name === status.branch) return;
			const entry = branches.find((x) => x.name === name);
			if (entry?.remote && typeof entry.remote === "string") {
				const localName = name.slice(entry.remote.length + 1);
				runGitCommand(
					"git checkout",
					`git checkout -b ${quotePath(localName)} ${quotePath(name)} || git checkout ${quotePath(name)}`,
				);
			} else {
				runGitCommand("git checkout", `git checkout ${quotePath(name)}`);
			}
		},
		[branches, notRepo, readOnly, runGitCommand, status],
	);

	const deleteBranch = useCallback(
		async (name: string, force: boolean) => {
			if (!name || notRepo || readOnly || opBusyRef.current) return;
			if (status && !status.detached && name === status.branch) {
				await appAlert(t("scmBranchDeleteCurrent"));
				return;
			}
			if (
				!(await appConfirm(
					force ? t("scmBranchForceDeleteConfirm1", { name }) : t("scmBranchDeleteConfirm", { name }),
					{
						danger: true,
					},
				))
			)
				return;
			if (force && !(await appConfirm(t("scmBranchForceDeleteConfirm2", { name }), { danger: true }))) return;
			setBranchMenuOpen(false);
			runGitCommand("git branch", `git branch ${force ? "-D" : "-d"} ${quotePath(name)}`);
		},
		[notRepo, readOnly, status, runGitCommand, t],
	);

	const handlePush = useCallback(() => runGitCommand("git push", "git push"), [runGitCommand]);
	const handlePull = useCallback(() => runGitCommand("git pull", "git pull"), [runGitCommand]);
	const handleFetch = useCallback(() => runGitCommand("git fetch", "git fetch --all --prune"), [runGitCommand]);

	const runGitCapture = useCallback(
		(
			title: string,
			innerCommand: string,
			startMarker: string,
			endMarker: string,
			onCaptured: (text: string) => void,
		) => {
			if (!chat.ready) return;
			const convId = chat.activeConversationId || chat.state?.conversationId || "";
			const command = `echo ${startMarker}; ${innerCommand}; echo ${endMarker}`;
			const def: CommandDef = { name: title, command, cwd: "${pwd}" };
			let targetId: string;
			const existing = chat.terminals.find((tm) => tm.title === title);
			if (existing) {
				terminal.restart(existing.id);
				appSend({
					type: "run_command",
					terminalId: existing.id,
					conversationId: existing.conversationId,
					command: def,
					cols: 120,
					rows: 24,
				});
				targetId = existing.id;
			} else {
				targetId = randomUuid();
				terminal.create({
					id: targetId,
					conversationId: convId,
					title,
					cwd: chat.state?.cwd ?? "",
					cols: 120,
					rows: 24,
					running: true,
					exitCode: null,
					command: def,
				});
			}
			let buf = "";
			let done = false;
			let unsub: (() => void) | null = null;
			const finish = (text: string) => {
				if (done) return;
				done = true;
				try {
					unsub?.();
				} catch {}
				onCaptured(text);
			};
			try {
				unsub = terminal.register(convId, targetId, {
					write(data: string) {
						if (done) return;
						buf += data;
						if (buf.length > 2_000_000) buf = buf.slice(-2_000_000);
						// marker 必须是“独占一行”：终端会把整条命令回显一遍，两个 marker 就躺在同一行里，
						// 用 indexOf/includes 会在回显那一刻就收工，把命令行本身当成输出
						// （追溯 / 储藏列表因此长期解析不出任何行）。真正的 echo 输出是单独一行。
						const lines = stripAnsiForScm(buf).split("\n");
						let start = -1;
						for (let i = lines.length - 1; i >= 0; i--) {
							if (lines[i].trim() === startMarker) {
								start = i;
								break;
							}
						}
						if (start < 0) return;
						let end = -1;
						for (let i = start + 1; i < lines.length; i++) {
							if (lines[i].trim() === endMarker) {
								end = i;
								break;
							}
						}
						if (end < 0) return;
						finish(lines.slice(start + 1, end).join("\n"));
					},
					dispose() {},
				});
			} catch {}
			window.setTimeout(() => {
				if (!done) {
					done = true;
					try {
						unsub?.();
					} catch {}
				}
			}, 15000);
		},
		[chat.ready, chat.activeConversationId, chat.state?.conversationId, chat.state?.cwd, chat.terminals, terminal],
	);

	const handleStashList = useCallback(() => {
		if (notRepo) return;
		setStashLoading(true);
		runGitCapture(
			"git stash list",
			"git --no-pager stash list",
			"__SCM_STASH_LIST_START__",
			"__SCM_STASH_LIST_END__",
			(text) => {
				setStashList(parseStashListText(text));
				setStashLoading(false);
			},
		);
		window.setTimeout(() => setStashLoading(false), 16000);
	}, [notRepo, runGitCapture]);

	const handleStashSave = useCallback(
		async (includeUntracked = false) => {
			if (notRepo || readOnly || opBusyRef.current) return;
			const msg = await appPrompt(t("scmStashMsgPrompt"), "");
			if (msg === null) return;
			const scope = includeUntracked ? t("scmStashScopeUntracked") : "";
			if (!(await appConfirm(t("scmStashSaveConfirm", { scope })))) return;
			const trimmed = msg.trim();
			const escaped = trimmed.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/`/g, "\\`").replace(/\$/g, "\\$");
			const parts = ["git stash push"];
			if (includeUntracked) parts.push("-u");
			if (trimmed) parts.push(`-m "${escaped}"`);
			runGitCommand("git stash", parts.join(" "), handleStashList);
		},
		[notRepo, readOnly, runGitCommand, handleStashList, t],
	);

	const handleStashPopWithRef = useCallback(
		async (ref: string) => {
			if (notRepo || readOnly || opBusyRef.current) return;
			if (!(await appConfirm(t("scmStashPopConfirm", { ref })))) return;
			runGitCommand("git stash", `git stash pop '${ref}'`);
		},
		[notRepo, readOnly, runGitCommand, t],
	);

	const handleStashApplyWithRef = useCallback(
		async (ref: string) => {
			if (notRepo || readOnly || opBusyRef.current) return;
			if (!(await appConfirm(t("scmStashApplyConfirm", { ref })))) return;
			runGitCommand("git stash", `git stash apply '${ref}'`);
		},
		[notRepo, readOnly, runGitCommand, t],
	);

	const handleStashDropWithRef = useCallback(
		async (ref: string) => {
			if (notRepo || readOnly || opBusyRef.current) return;
			if (!(await appConfirm(t("scmStashDropConfirm", { ref }), { danger: true }))) return;
			runGitCommand("git stash", `git stash drop '${ref}'`);
		},
		[notRepo, readOnly, runGitCommand, t],
	);

	const handleStashOpen = useCallback(() => {
		setViewMode("stash");
		setError(null);
		handleStashList();
	}, [handleStashList]);

	const handleDiscardSelected = useCallback(() => {
		if (!selected || readOnly || opBusyRef.current) return;
		void handleDiscard(selected);
	}, [selected, handleDiscard, readOnly]);

	const handleCreateTag = useCallback(async () => {
		if (notRepo || readOnly || opBusyRef.current) return;
		const name = ((await appPrompt(t("scmTagCreatePrompt"), "")) ?? "").trim();
		if (!name) return;
		if (!isValidBranchName(name)) {
			await appAlert(t("scmTagInvalid"));
			return;
		}
		if (!(await appConfirm(t("scmTagCreateConfirm", { name })))) return;
		runGitCommand("git tag", `git tag ${name}`);
	}, [notRepo, readOnly, runGitCommand, t]);

	const handlePushTags = useCallback(async () => {
		if (notRepo || readOnly || opBusyRef.current) return;
		if (!(await appConfirm(t("scmTagPushConfirm")))) return;
		runGitCommand("git push", "git push --tags");
	}, [notRepo, readOnly, runGitCommand, t]);

	const handleAmend = useCallback(async () => {
		if (notRepo || readOnly || opBusyRef.current) return;
		const msg = commitMsg.trim();
		if (msg) {
			if (!(await appConfirm(t("scmAmendConfirmWithMsg")))) return;
			const escaped = msg.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/`/g, "\\`").replace(/\$/g, "\\$");
			runGitCommand("git commit", `git add -A && git commit --amend -m "${escaped}"`);
			setCommitHistory(rememberCommitMessage(msg));
			setCommitMsg("");
			recallRef.current = COMMIT_RECALL_INITIAL;
		} else {
			if (!(await appConfirm(t("scmAmendConfirmNoMsg")))) return;
			runGitCommand("git commit", "git add -A && git commit --amend --no-edit");
		}
	}, [notRepo, readOnly, commitMsg, runGitCommand, t]);

	const handleBranchCreate = useCallback(async () => {
		if (notRepo || readOnly || opBusyRef.current) return;
		const name = ((await appPrompt(t("scmBranchNewPrompt"), "")) ?? "").trim();
		if (!name) return;
		if (!isValidBranchName(name)) {
			await appAlert(t("scmBranchInvalid"));
			return;
		}
		if (!(await appConfirm(t("scmBranchCreateConfirm", { name })))) return;
		runGitCommand("git checkout", `git checkout -b ${name}`);
	}, [notRepo, readOnly, runGitCommand, t]);

	const handleBranchRename = useCallback(async () => {
		if (notRepo || readOnly || opBusyRef.current || !status || status.detached) return;
		const cur = status.branch;
		if (!cur) return;
		const next = ((await appPrompt(t("scmBranchRenamePrompt", { name: cur }), cur)) ?? "").trim();
		if (!next || next === cur) return;
		if (!isValidBranchName(next)) {
			await appAlert(t("scmBranchInvalid"));
			return;
		}
		if (!(await appConfirm(t("scmBranchRenameConfirm", { old: cur, new: next })))) return;
		runGitCommand("git branch", `git branch -m ${next}`);
	}, [notRepo, readOnly, status, runGitCommand, t]);

	const fetchBlame = useCallback(
		(path: string) => {
			if (notRepo || !path) return;
			setBlameLoading(true);
			setBlameError(null);
			runGitCapture(
				"git blame",
				`git --no-pager blame --line-porcelain -- ${quotePath(path)}`,
				"__SCM_BLAME_START__",
				"__SCM_BLAME_END__",
				(text) => {
					const parsed = parseBlamePorcelainText(text);
					if (parsed.length === 0) {
						setBlameLines(null);
						setBlameError(t("scmBlameFail"));
					} else {
						setBlameLines(parsed);
						setBlameError(null);
					}
					setBlameLoading(false);
				},
			);
			window.setTimeout(() => setBlameLoading(false), 16000);
		},
		[notRepo, runGitCapture, t],
	);

	// blame 只在这里翻转开关：抓取交给下面的 effect（单触发点，避免两条路径各抳一次）。
	const handleBlameToggle = useCallback(() => setShowBlame((prev) => !prev), []);

	const handleGenCommitMsg = useCallback(() => {
		if (genLoading || notRepo || !chat.ready || chat.status !== "open") return;
		setGenError(null);
		if (genTimerRef.current !== null) {
			window.clearTimeout(genTimerRef.current);
			genTimerRef.current = null;
		}
		if (!sendScm({ type: "scm_commitmsg" }, genReqRef)) {
			setGenError(t("scmGenMsgFail"));
		} else {
			setGenLoading(true);
			const reqId = genReqRef.current;
			// 前端 70s 兜底超时（略大于服务端 60s），避免断线或异常时按钮永久卡在「生成中…」
			genTimerRef.current = window.setTimeout(() => {
				if (genReqRef.current !== reqId) return;
				genReqRef.current = -1;
				genTimerRef.current = null;
				setGenLoading(false);
				setGenError(t("scmGenMsgFail"));
			}, 70_000);
		}
	}, [genLoading, notRepo, chat.ready, chat.status, sendScm, t]);

	// WS 断开或组件卸载时复位生成中状态并清理定时器
	useEffect(() => {
		if (chat.status !== "open" && genLoading) {
			genReqRef.current = -1;
			if (genTimerRef.current !== null) {
				window.clearTimeout(genTimerRef.current);
				genTimerRef.current = null;
			}
			setGenLoading(false);
		}
	}, [chat.status, genLoading]);

	useEffect(() => {
		return () => {
			if (genTimerRef.current !== null) {
				window.clearTimeout(genTimerRef.current);
				genTimerRef.current = null;
			}
			if (historyTimerRef.current !== null) {
				window.clearTimeout(historyTimerRef.current);
				historyTimerRef.current = null;
			}
			if (opBusyTimerRef.current !== null) {
				clearTimeout(opBusyTimerRef.current);
				opBusyTimerRef.current = null;
			}
			dividerDragCleanupRef.current?.();
		};
	}, []);

	const loadHistory = useCallback(() => {
		if (historyTimerRef.current !== null) {
			window.clearTimeout(historyTimerRef.current);
			historyTimerRef.current = null;
		}
		if (!sendScm({ type: "scm_history" }, historyReqRef)) {
			historyReqRef.current = -1;
			setHistoryLoading(false);
			return;
		}
		setHistoryLoading(true);
		const reqId = historyReqRef.current;
		// 前端兜底超时，避免回包丢失时历史列表一直转圈
		historyTimerRef.current = window.setTimeout(() => {
			if (historyReqRef.current !== reqId) return;
			historyReqRef.current = -1;
			historyTimerRef.current = null;
			setHistoryLoading(false);
			setError(tRef.current("scmQueryFailedShort"));
		}, 20_000);
	}, [sendScm]);
	loadHistoryRef.current = loadHistory;

	useEffect(() => {
		if (active) refresh();
	}, [active, refresh]);

	useEffect(() => {
		const mq = window.matchMedia("(max-width: 768px)");
		const update = () => setIsNarrow(mq.matches);
		update();
		mq.addEventListener("change", update);
		return () => mq.removeEventListener("change", update);
	}, []);

	useEffect(() => {
		if (viewMode === "history" && status) loadHistory();
	}, [viewMode, status, loadHistory]);

	useEffect(() => {
		if (chat.scmDirty > 0 && active) refresh(false, true);
	}, [chat.scmDirty]); // eslint-disable-line react-hooks/exhaustive-deps

	useEffect(() => {
		if (!active || !chat.ready || chat.status !== "open") return;
		const timer = setInterval(() => {
			if (document.visibilityState === "hidden") return;
			refresh(false, true);
		}, 30_000);
		return () => clearInterval(timer);
	}, [active, chat.ready, chat.status, refresh]);

	useEffect(() => {
		const prev = prevTerminalsRef.current;
		prevTerminalsRef.current = chat.terminals;
		const finishedGitWrite = chat.terminals.some((tm) => {
			if (tm.running !== false) return false;
			const wasRunning = prev.find((p) => p.id === tm.id)?.running === true;
			return wasRunning && (tm.title.startsWith("git ") || tm.title === "rm");
		});
		// 手机端写操作会自动切到终端抽屉并关闭 SCM 抽屉（active=false），
		// 命令结束必须照常解除 opBusy，否则切回后所有写按钮会失效直到 60s 超时。
		if (finishedGitWrite) clearOpBusy();
		if (!active) return;
		if (finishedGitWrite && chat.ready && chat.status === "open") {
			refresh(false, true);
			if (viewMode === "history" && status) loadHistory();
		}
	}, [chat.terminals, active, chat.ready, chat.status, refresh, viewMode, status, loadHistory, clearOpBusy]);

	const fetchBlameRef = useRef(fetchBlame);
	useEffect(() => {
		fetchBlameRef.current = fetchBlame;
	}, [fetchBlame]);

	const blameTargetPath = selected?.path ?? null;
	const blameTargetUntracked = !!selected && selected.x === "?" && selected.y === "?";
	useEffect(() => {
		if (!showBlame) return;
		if (!blameTargetPath || blameTargetUntracked) {
			setBlameLines(null);
			setBlameLoading(false);
			setBlameError(blameTargetPath ? t("scmBlameEmpty") : null);
			return;
		}
		// 依赖里只能放“路径 / 是否未跟踪”：fetchBlame 的身份跟着 chat.terminals 变，
		// 每次抓取又会新建终端把 terminals 改掉，直接依赖它会无限重渲染（React #185 白屏）。
		fetchBlameRef.current(blameTargetPath);
	}, [showBlame, blameTargetPath, blameTargetUntracked, t]);

	useEffect(() => {
		setStashList(null);
		setStashLoading(false);
		setBlameLines(null);
		setBlameError(null);
		setBlameLoading(false);
	}, [chat.state?.cwd]);

	const fileCount = status?.files.length ?? 0;
	const commitTarget = status && !status.detached ? status.branch : "";

	const paletteActions = useMemo<ScmPaletteAction[]>(() => {
		const actions = buildScmPaletteActions({
			t,
			notRepo,
			status,
			branches,
			fileCount,
			stagedCount: stagedSummary.count,
			commitMsg,
			selectedPath: selected?.path ?? null,
			showBlame,
			handlers: {
				pull: handlePull,
				push: handlePush,
				fetch: handleFetch,
				branchCreate: handleBranchCreate,
				branchRename: handleBranchRename,
				branchCheckout: switchBranch,
				commit: handleCommit,
				commitAll: handleCommitAll,
				amend: handleAmend,
				genMessage: handleGenCommitMsg,
				stageAll: handleStageAll,
				unstageAll: handleUnstageAll,
				stashSave: handleStashSave,
				stashOpen: handleStashOpen,
				discardSelected: handleDiscardSelected,
				toggleBlame: handleBlameToggle,
				openTerminal: onSwitchToTerminal,
				refresh: () => refresh(true),
				createTag: handleCreateTag,
				pushTags: handlePushTags,
			},
		});
		// 只读观战态 / 写命令在途时，仅保留只读类动作（查看、刷新、生成提交信息等）
		if (readOnly || opBusy) {
			const allowed = new Set(["view.blame", "view.terminal", "view.refresh", "change.stash-open", "commit.generate"]);
			return actions.map((a) => (allowed.has(a.id) ? a : { ...a, disabled: true }));
		}
		return actions;
	}, [
		t,
		readOnly,
		opBusy,
		notRepo,
		status,
		branches,
		fileCount,
		stagedSummary.count,
		commitMsg,
		selected,
		showBlame,
		handlePull,
		handlePush,
		handleFetch,
		handleBranchCreate,
		handleBranchRename,
		switchBranch,
		handleCommit,
		handleCommitAll,
		handleAmend,
		handleGenCommitMsg,
		handleStageAll,
		handleUnstageAll,
		handleStashSave,
		handleStashOpen,
		handleDiscardSelected,
		handleBlameToggle,
		onSwitchToTerminal,
		refresh,
		handleCreateTag,
		handlePushTags,
	]);

	// ⌘⇧P：面板可见时才接管（⌘⇧G 在 App 里是开关 Git 抽屉，⌘K 是全局搜索）。
	useEffect(() => {
		if (!active) return;
		const onKey = (e: KeyboardEvent) => {
			if (!(e.metaKey || e.ctrlKey) || !e.shiftKey) return;
			if (e.key.toLowerCase() !== "p") return;
			const target = e.target as HTMLElement | null;
			if (
				target &&
				(target.tagName === "INPUT" ||
					target.tagName === "TEXTAREA" ||
					target.tagName === "SELECT" ||
					target.isContentEditable)
			) {
				return;
			}
			e.preventDefault();
			setPaletteOpen((v) => !v);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [active]);

	const filteredHistory = filterScmCommits(history, historyFilter);
	const effectiveDiffView = isNarrow ? "inline" : diffView;
	const allFiles = status?.files ?? [];
	const selIdx = selected ? allFiles.findIndex((f) => f.path === selected.path) : -1;
	const prevFile = selIdx > 0 ? allFiles[selIdx - 1] : null;
	const nextFile = selIdx >= 0 && selIdx < allFiles.length - 1 ? allFiles[selIdx + 1] : null;
	const fileEstimate =
		fileDiff && !fileDiff.untracked && !fileDiff.missing
			? estimateMultiDiffStats([fileDiff.staged, fileDiff.worktree])
			: null;
	const fileStatEntry = selected ? statMap.get(selected.path) : undefined;
	const fileAdd = fileStatEntry?.add ?? fileEstimate?.add ?? 0;
	const fileDel = fileStatEntry?.del ?? fileEstimate?.del ?? 0;
	const fileHunks = fileEstimate?.hunks ?? 0;

	const SCM_DEFAULT_ORDER = [
		"host:scm-changes",
		"host:scm-history",
		"host:scm-refresh",
		"host:scm-branch",
		"host:scm-push",
		"host:scm-pull",
		"host:scm-input",
		"host:scm-genmsg",
		"host:scm-commit",
		"host:scm-commit-all",
		"host:scm-term",
	];
	const allScmEntries: UiSlotEntry[] =
		uiScmToolbar === undefined
			? SCM_DEFAULT_ORDER.map((id) => ({ id, source: "host" }) as UiSlotEntry)
			: uiScmToolbar.filter((e) => !e.hidden);
	const scmZone = (ids: string[], withPlugins: boolean): UiSlotEntry[] => {
		const set = new Set(ids);
		return allScmEntries.filter((e) => set.has(e.id) || (withPlugins && e.source !== "host"));
	};
	const scmShow = (id: string): boolean =>
		uiScmToolbar === undefined || !uiScmToolbar.some((e) => e.id === id && e.hidden);
	const scmLabel = (id: string, fallback: string): string => {
		const e = allScmEntries.find((x) => x.id === id);
		return e?.labelExplicit ? e.label : fallback;
	};
	const localBranches = branches.filter((b) => !b.remote);
	const remoteBranches = branches.filter((b) => b.remote);
	// 分标签显示当前分支；分离 HEAD / 查询中 / 非仓库都有明确文案（不再靠 select 的 placeholder）。
	const branchLabel = status
		? status.detached
			? t("scmDetached")
			: status.branch || t("scmSelectBranch")
		: t("scmSelectBranch");
	const branchDiagDisabled = notRepo || branches.length === 0;

	const scmHostNodes: Record<string, ReactNode> = {
		"host:scm-changes": (
			<button
				type="button"
				role="tab"
				aria-selected={viewMode === "changes"}
				className={viewMode === "changes" ? "active" : ""}
				onClick={() => {
					setViewMode("changes");
					setError(null);
				}}
			>
				{scmLabel("host:scm-changes", t("scmChanges"))}
			</button>
		),
		"host:scm-history": (
			<button
				type="button"
				role="tab"
				aria-selected={viewMode === "history"}
				className={viewMode === "history" ? "active" : ""}
				onClick={() => {
					setViewMode("history");
					setError(null);
				}}
			>
				{scmLabel("host:scm-history", t("scmHistory"))}
			</button>
		),
		"host:scm-refresh": (
			<button
				type="button"
				className="panel-refresh"
				title={t("scmRefreshTip")}
				disabled={busy}
				onClick={() => refresh(true)}
			>
				<FiRefreshCw className={busy ? "scm-spin" : ""} />
			</button>
		),
		"host:scm-branch": (
			<Dropdown
				open={branchMenuOpen}
				onOpenChange={(next) => setBranchMenuOpen(next && !branchDiagDisabled)}
				align="left"
				direction="down"
				portal
				caret={false}
				tip={t("scmCurrentBranch")}
				triggerClassName="gd-branch"
				className={`gd-branch-dd${branchDiagDisabled ? " disabled" : ""}`}
				trigger={
					<>
						<FiGitBranch className="gd-branch-glyph" />
						<span className="gd-branch-name">{branchLabel}</span>
						<FiChevronDown className={`gd-branch-caret${branchMenuOpen ? " up" : ""}`} />
					</>
				}
				menuClassName="gd-branch-menu"
				menuStyle={{ width: 288, maxHeight: 380 }}
			>
				<div className="dd-header">{t("scmSwitchBranch")}</div>
				{localBranches.length === 0 && <div className="gd-branch-empty">{t("scmSelectBranch")}</div>}
				{localBranches.map((b) => (
					<div key={b.name} className={`gd-branch-row${b.current ? " current" : ""}`}>
						<button
							type="button"
							className="gd-branch-pick"
							title={b.current ? t("scmCurrentBranch") : t("scmSwitchBranchTip", { branch: b.name })}
							disabled={readOnly || opBusy}
							onClick={() => switchBranch(b.name)}
						>
							<span className="gd-branch-tick">{b.current ? <FiCheck /> : null}</span>
							<span className="gd-branch-text">{b.name}</span>
						</button>
						<button
							type="button"
							className="gd-branch-del"
							title={b.current ? t("scmBranchDeleteCurrent") : t("scmBranchDeleteTip")}
							aria-label={t("scmBranchDelete")}
							disabled={b.current || readOnly || opBusy}
							onClick={() => deleteBranch(b.name, false)}
						>
							<FiTrash2 />
						</button>
						<button
							type="button"
							className="gd-branch-del force"
							title={b.current ? t("scmBranchDeleteCurrent") : t("scmBranchForceDeleteTip")}
							aria-label={t("scmBranchForceDelete")}
							disabled={b.current || readOnly || opBusy}
							onClick={() => deleteBranch(b.name, true)}
						>
							<FiZap />
						</button>
					</div>
				))}
				{remoteBranches.length > 0 && (
					<>
						<div className="dd-header">{t("scmRemoteBranches")}</div>
						{remoteBranches.map((b) => (
							<div key={b.name} className="gd-branch-row">
								<button
									type="button"
									className="gd-branch-pick"
									title={t("scmSwitchBranchTip", { branch: b.name })}
									disabled={readOnly || opBusy}
									onClick={() => switchBranch(b.name)}
								>
									<span className="gd-branch-tick" />
									<span className="gd-branch-text mono">{b.name}</span>
								</button>
							</div>
						))}
					</>
				)}
			</Dropdown>
		),
		"host:scm-push": (
			<button
				type="button"
				className={`btn${status && status.ahead > 0 ? " primary" : ""}`}
				disabled={
					readOnly || opBusy || !status || status.detached || status.upstreamGone || notRepo || status.ahead === 0
				}
				title={t("scmPushTip")}
				onClick={handlePush}
			>
				<FiArrowUp />
				{scmLabel("host:scm-push", t("scmPush"))}
				{status && status.ahead > 0 && <span className="scm-sync-count">↑{status.ahead}</span>}
			</button>
		),
		"host:scm-pull": (
			<button
				type="button"
				className={`btn${status && status.behind > 0 ? " primary" : ""}`}
				disabled={
					readOnly || opBusy || !status || status.detached || status.upstreamGone || notRepo || status.behind === 0
				}
				title={t("scmPullTip")}
				onClick={handlePull}
			>
				<FiArrowDown />
				{scmLabel("host:scm-pull", t("scmPull"))}
				{status && status.behind > 0 && <span className="scm-sync-count">↓{status.behind}</span>}
			</button>
		),
		"host:scm-input": (
			<input
				className="scm-commit-input"
				value={commitMsg}
				placeholder={t("scmCommitPlaceholder")}
				disabled={notRepo || readOnly}
				title={commitHistory.length > 0 ? t("scmCommitHistoryTip") : undefined}
				onChange={(e) => {
					setCommitMsg(e.target.value);
					recallRef.current = COMMIT_RECALL_INITIAL;
				}}
				onKeyDown={(e) => {
					if (e.nativeEvent.isComposing) return;
					if (e.key === "Enter") {
						handleCommit();
						return;
					}
					if (e.key === "ArrowUp" || e.key === "ArrowDown") {
						const hit = cycleCommitRecall(
							commitHistory,
							recallRef.current,
							commitMsg,
							e.key === "ArrowUp" ? "up" : "down",
						);
						if (hit) {
							e.preventDefault();
							recallRef.current = hit.state;
							setCommitMsg(hit.text);
						}
					}
				}}
			/>
		),
		"host:scm-genmsg": (
			<button
				type="button"
				className="btn"
				disabled={genLoading || notRepo || !status || status.files.length === 0}
				title={t("scmGenMsgTip")}
				onClick={handleGenCommitMsg}
			>
				<FiCpu className={genLoading ? "scm-spin" : ""} />
				{genLoading ? t("scmGenMsgRunning") : scmLabel("host:scm-genmsg", t("scmGenMsg"))}
			</button>
		),
		"host:scm-commit": (
			<button
				type="button"
				className="btn primary"
				disabled={readOnly || opBusy || !commitMsg.trim() || notRepo || stagedSummary.count === 0}
				title={t("scmCommitTip")}
				onClick={handleCommit}
			>
				<FiCheck />
				{scmLabel("host:scm-commit", t("scmCommit"))}
			</button>
		),
		"host:scm-commit-all": (
			<button
				type="button"
				className="btn"
				disabled={readOnly || opBusy || !commitMsg.trim() || notRepo}
				title={t("scmCommitAllTip")}
				onClick={handleCommitAll}
			>
				{scmLabel("host:scm-commit-all", t("scmCommitAll"))}
			</button>
		),
	};

	return (
		<div className="scm-view">
			<div className="scm-header">
				<div className="gd-titlebar">
					{renderMergedToolbar(scmZone(["host:scm-branch"], false), scmHostNodes, onUiAction)}
					<div className="gd-actions">
						{renderMergedToolbar(scmZone(["host:scm-refresh"], true), scmHostNodes, onUiAction)}
						<button
							type="button"
							className="icon-btn"
							title={t("scmPaletteTriggerTip")}
							aria-haspopup="dialog"
							aria-expanded={paletteOpen}
							onClick={() => setPaletteOpen(true)}
						>
							<FiCommand />
						</button>
						{onClose && (
							<button type="button" className="icon-btn" title={t("close")} onClick={onClose}>
								<FiX />
							</button>
						)}
					</div>
				</div>

				<div className="scm-sync">
					<button
						type="button"
						className="btn"
						disabled={notRepo || readOnly || opBusy}
						title={t("scmSyncFetchTip")}
						onClick={handleFetch}
					>
						<FiRefreshCw />
						{t("scmSyncFetch")}
					</button>
					<span className="sp" />
					{status?.upstreamGone && <span className="scm-upstream-gone">{t("scmUpstreamGone")}</span>}
					{renderMergedToolbar(scmZone(["host:scm-pull"], false), scmHostNodes, onUiAction)}
					{renderMergedToolbar(scmZone(["host:scm-push"], false), scmHostNodes, onUiAction)}
				</div>

				<div className="gd-seg">
					{renderMergedToolbar(scmZone(["host:scm-changes", "host:scm-history"], false), scmHostNodes, onUiAction)}
					<button
						type="button"
						className={viewMode === "stash" ? "on" : ""}
						aria-selected={viewMode === "stash"}
						onClick={() => {
							setViewMode("stash");
							setError(null);
							void handleStashList();
						}}
					>
						{t("scmStash")}
						{stashList && stashList.length > 0 && <span className="n">{stashList.length}</span>}
					</button>
				</div>

				{genError && (
					<div className="scm-gen-error" role="alert" title={t("close")} onClick={() => setGenError(null)}>
						{genError}
					</div>
				)}
			</div>

			<div
				className={`scm-body${viewMode === "stash" ? " stash-mode" : ""}${selected || selectedCommit ? " detail-mode" : ""}${useDiffDrawer ? " compact-drawer" : ""}`}
				ref={bodyRef}
				style={{ "--scm-sidebar-w": `${sidebarWidth}px` } as CSSProperties}
			>
				{viewMode === "stash" ? (
					<div className="scm-stash">
						<div className="scm-files-header">
							<span>{t("scmStash")}</span>
							<button
								type="button"
								className="scm-act"
								style={{ width: "auto", padding: "0 6px", fontSize: 11 }}
								title={t("scmStashListTip")}
								disabled={notRepo || stashLoading}
								onClick={handleStashList}
							>
								{stashLoading ? t("scmStashLoading") : t("scmStashList")}
							</button>
						</div>
						<div className="scm-files-list">
							{notRepo ? (
								<div className="scm-empty">{t("scmNotGitRepo")}</div>
							) : stashLoading ? (
								<div className="scm-empty">{t("scmStashLoading")}</div>
							) : !stashList || stashList.length === 0 ? (
								<div className="scm-empty">{t("scmStashEmpty")}</div>
							) : (
								stashList.map((entry) => (
									<div key={entry.ref} className="scm-file" style={{ cursor: "default" }}>
										<span className="scm-file-path" title={entry.ref}>
											<span style={{ color: "var(--accent)", fontFamily: "var(--mono)" }}>{entry.ref}</span>
											{"  "}
											{entry.message || "—"}
										</span>
										<span className="scm-file-actions">
											<button
												type="button"
												className="scm-act"
												style={{ width: "auto", padding: "0 5px", fontSize: 10.5 }}
												title={t("scmStashPopTip")}
												disabled={readOnly || opBusy}
												onClick={() => handleStashPopWithRef(entry.ref)}
											>
												{t("scmStashPop")}
											</button>
											<button
												type="button"
												className="scm-act"
												style={{ width: "auto", padding: "0 5px", fontSize: 10.5 }}
												title={t("scmStashApplyTip")}
												disabled={readOnly || opBusy}
												onClick={() => handleStashApplyWithRef(entry.ref)}
											>
												{t("scmStashApply")}
											</button>
											<button
												type="button"
												className="scm-act"
												style={{ width: "auto", padding: "0 5px", fontSize: 10.5 }}
												title={t("scmStashDropTip")}
												disabled={readOnly || opBusy}
												onClick={() => handleStashDropWithRef(entry.ref)}
											>
												{t("scmStashDrop")}
											</button>
										</span>
									</div>
								))
							)}
						</div>
					</div>
				) : viewMode === "history" ? (
					<ScmHistoryView
						history={history}
						historyFilter={historyFilter}
						onHistoryFilterChange={setHistoryFilter}
						filteredHistory={filteredHistory}
						notRepo={notRepo}
						status={status}
						historyLoading={historyLoading}
						connected={chat.status === "open"}
						selectedCommit={selectedCommit}
						onShowCommitDetail={showCommitDetail}
					/>
				) : (
					<ScmChangesList
						files={status?.files ?? []}
						stats={statMap}
						selectedPath={selected?.path ?? null}
						notRepo={notRepo}
						pending={!status}
						connected={chat.status === "open"}
						actionsDisabled={readOnly || opBusy}
						onSelect={showFileDiff}
						onStage={handleStage}
						onUnstage={handleUnstage}
						onDiscard={handleDiscard}
						onStageAll={handleStageAll}
						onUnstageAll={handleUnstageAll}
					/>
				)}

				{!useDiffDrawer && (
					<>
						<div
							className="scm-divider"
							role="separator"
							aria-orientation="vertical"
							title={t("dragToResize")}
							onPointerDown={onDividerPointerDown}
							onDoubleClick={resetSidebarWidth}
						/>

						<ScmDiffPanel
							viewMode={viewMode}
							selected={selected}
							selectedCommit={selectedCommit}
							commitDetail={commitDetail}
							commitLoading={commitLoading}
							diffLoading={diffLoading}
							fileDiff={fileDiff && selected && fileDiff.file.path === selected.path ? fileDiff : null}
							fileAdd={fileAdd}
							fileDel={fileDel}
							fileHunks={fileHunks}
							prevFile={prevFile}
							nextFile={nextFile}
							onShowFileDiff={showFileDiff}
							effectiveDiffView={effectiveDiffView}
							onChangeDiffView={setDiffView}
							isNarrow={isNarrow}
							showLineNos={showLineNos}
							onChangeShowLineNos={setShowLineNos}
							showBlame={showBlame}
							onToggleBlame={handleBlameToggle}
							error={error}
							blameLoading={blameLoading}
							blameLines={blameLines}
							blameError={blameError}
							onBack={closeDiffDetail}
						/>
					</>
				)}
			</div>

			<ScmDiffDrawer
				open={diffDrawerOpen}
				escapeDisabled={paletteOpen}
				repoRoot={repoRoot}
				viewMode={viewMode}
				files={allFiles}
				statMap={statMap}
				selected={selected}
				selectedCommit={selectedCommit}
				commitDetail={commitDetail}
				commitLoading={commitLoading}
				diffLoading={diffLoading}
				fileDiff={fileDiff && selected && fileDiff.file.path === selected.path ? fileDiff : null}
				fileDiffCache={fileDiffCache}
				loadingDiffPaths={loadingDiffPaths}
				onRequestFileDiff={requestExtraFileDiff}
				error={error}
				onClose={closeDiffDetail}
			/>

			<div className="gd-commit-bar">
				<div className="commit-box">
					{renderMergedToolbar(scmZone(["host:scm-input"], false), scmHostNodes, onUiAction)}
					<div className="scm-commit-meta">
						<span>
							{stagedSummary.count === 0
								? t("scmCommitNothingStaged")
								: t("scmCommitMetaCount", { count: stagedSummary.count })}
							{stagedSummary.add > 0 && <span className="add"> · +{stagedSummary.add}</span>}
							{stagedSummary.del > 0 && <span className="del"> · −{stagedSummary.del}</span>}
						</span>
						{commitTarget && (
							<span className="scm-commit-target">{t("scmCommitTarget", { branch: commitTarget })}</span>
						)}
					</div>
					<div className="commit-row">
						{renderMergedToolbar(scmZone(["host:scm-genmsg"], false), scmHostNodes, onUiAction)}
						<span style={{ marginLeft: "auto", display: "inline-flex", gap: 4 }}>
							{renderMergedToolbar(scmZone(["host:scm-commit-all"], false), scmHostNodes, onUiAction)}
							{renderMergedToolbar(scmZone(["host:scm-commit"], false), scmHostNodes, onUiAction)}
						</span>
					</div>
				</div>
				<div className="gd-foot">
					<button type="button" className="link" onClick={onSwitchToTerminal}>
						<FiTerminal />
						{scmLabel("host:scm-term", t("scmViewTerminal"))}
					</button>
					<span
						style={{
							marginLeft: "auto",
							minWidth: 0,
							overflow: "hidden",
							textOverflow: "ellipsis",
							whiteSpace: "nowrap",
						}}
					>
						{status?.upstream ?? ""}
					</span>
				</div>
			</div>

			<div className="scm-hint">
				<FiTerminal />
				<span>{t("scmRunsInTerminal")}</span>
				{scmShow("host:scm-term") && (
					<button type="button" className="scm-goto-term" onClick={onSwitchToTerminal}>
						{scmLabel("host:scm-term", t("scmViewTerminal"))}
					</button>
				)}
			</div>

			<ScmCommandPalette
				open={paletteOpen}
				onClose={() => setPaletteOpen(false)}
				labels={{
					title: t("scmPaletteOpen"),
					placeholder: t("scmPalettePlaceholder"),
					empty: t("scmPaletteEmpty"),
					move: t("scmPaletteKeysMove"),
					run: t("scmPaletteKeysRun"),
					close: t("scmPaletteKeysClose"),
					count: (n) => t("scmPaletteCount", { count: n }),
				}}
				actions={paletteActions}
			/>
		</div>
	);
}
