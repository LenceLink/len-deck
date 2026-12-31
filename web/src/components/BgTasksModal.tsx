import "../styles/plugins.css";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import {
	FiArrowUpRight,
	FiCheck,
	FiChevronDown,
	FiChevronUp,
	FiCopy,
	FiLayers,
	FiPlay,
	FiRefreshCw,
	FiSquare,
	FiTerminal,
	FiX,
} from "react-icons/fi";
import type { BgServer, EngineId, UiPluginInfo } from "../types";
import { useI18n, useT } from "../i18n";
import { requestJson } from "../api-client";
import { appSend, useEngineCapabilities } from "../app-globals";
import { buildUiSlots, withPluginViewItems, type UiSlotEntry } from "../ui-slots";
import { Modal } from "./Modal";
import { lazyWithChunkRecovery as lazy } from "../chunk-recovery";

// 插件页只走懒加载：避免静态 import 把 PluginPage chunk 拉回主包。
const PluginPage = lazy(() => import("./PluginPage").then((m) => ({ default: m.PluginPage })));

interface BgTasksModalProps {
	servers: BgServer[];
	projectScripts?: { cwd: string; scripts: Record<string, string> } | null;
	onClose: () => void;
	plugins?: UiPluginInfo[];
	epoch?: number;
	send?: (msg: { type: "plugin_message"; pluginId: string; payload: unknown }) => void;
	onUiAction?: (item: UiSlotEntry) => void;
	autoCleanupMin?: number;
	onSwitchConversation?: (convId: string, cwd?: string, engine?: EngineId) => void;
}

interface BgTaskLogState {
	loading: boolean;
	error?: string;
	lines: string[];
	totalBytes: number;
	updatedAt: number;
}

function formatSince(since: number, now: number): string {
	const sec = Math.max(0, Math.floor((now - since) / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const remSec = sec % 60;
	if (min < 60) return `${String(min).padStart(2, "0")}:${String(remSec).padStart(2, "0")}`;
	const hr = Math.floor(min / 60);
	const remMin = min % 60;
	if (hr < 24) return `${hr}h ${String(remMin).padStart(2, "0")}m`;
	return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

function shortTaskId(taskId?: string): string {
	if (!taskId) return "";
	const idx = taskId.lastIndexOf("/");
	return idx >= 0 ? taskId.slice(idx + 1) : taskId;
}

export function BgTasksModal({
	servers,
	projectScripts,
	onClose,
	plugins = [],
	epoch = 0,
	send,
	onUiAction,
	autoCleanupMin = 0,
	onSwitchConversation,
}: BgTasksModalProps) {
	const t = useT();
	const { locale } = useI18n();
	const caps = useEngineCapabilities();
	// 能力位缺省视为支持，保持老引擎行为不变
	const supportsStopAll = caps.bgTaskStopAll !== false;
	const supportsAutoCleanup = caps.bgTaskAutoCleanup !== false;
	const [nowTick, setNowTick] = useState(() => Date.now());
	const [expandedCmds, setExpandedCmds] = useState<Set<string>>(() => new Set());
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [openLogs, setOpenLogs] = useState<Set<string>>(() => new Set());
	const [logData, setLogData] = useState<Record<string, BgTaskLogState>>({});

	useEffect(() => {
		appSend({ type: "list_bg_servers" });
		appSend({ type: "project_scripts" });
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// 有运行中任务时每秒更新精确耗时
	useEffect(() => {
		if (servers.length === 0) return;
		const timer = setInterval(() => setNowTick(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [servers.length]);

	const fetchTaskLog = useCallback(async (key: string, s: BgServer, silent = false) => {
		const params = new URLSearchParams({ lines: "60" });
		if (s.logPath && /\.log$/i.test(s.logPath)) params.set("path", s.logPath);
		if (s.taskId) params.set("taskId", s.taskId);
		if (!params.has("path") && !params.has("taskId")) return;
		if (!silent) {
			setLogData((prev) => ({
				...prev,
				[key]: {
					loading: true,
					lines: prev[key]?.lines ?? [],
					totalBytes: prev[key]?.totalBytes ?? 0,
					updatedAt: prev[key]?.updatedAt ?? 0,
				},
			}));
		}
		try {
			const res = await requestJson<{ exists: boolean; lines: string[]; totalBytes: number; updatedAt: number }>(
				`/api/bg-task-log?${params.toString()}`,
			);
			setLogData((prev) => ({
				...prev,
				[key]: {
					loading: false,
					lines: res.lines ?? [],
					totalBytes: res.totalBytes ?? 0,
					updatedAt: res.updatedAt ?? 0,
				},
			}));
		} catch (err) {
			setLogData((prev) => ({
				...prev,
				[key]: {
					loading: false,
					error: err instanceof Error ? err.message : String(err),
					lines: prev[key]?.lines ?? [],
					totalBytes: prev[key]?.totalBytes ?? 0,
					updatedAt: prev[key]?.updatedAt ?? 0,
				},
			}));
		}
	}, []);

	// 对已展开的日志面板每 3 秒自动刷新一次尾部输出
	useEffect(() => {
		if (openLogs.size === 0) return;
		const timer = setInterval(() => {
			for (const s of servers) {
				const key = s.taskId ?? String(s.port);
				if (openLogs.has(key) && (s.logPath || s.taskId)) {
					void fetchTaskLog(key, s, true);
				}
			}
		}, 3000);
		return () => clearInterval(timer);
	}, [fetchTaskLog, openLogs, servers]);

	const jobs = useMemo(() => servers.filter((s) => (s.kind ?? (s.taskId ? "plugin" : "port")) === "job"), [servers]);
	// 「全部关闭」只覆盖端口行与非只读 job 行（agy 只读任务与插件任务不在此列）
	const hasStoppableRows = useMemo(
		() =>
			servers.some((s) => {
				const kind = s.kind ?? (s.taskId ? "plugin" : "port");
				return kind === "port" || (kind === "job" && s.status !== "agy-readonly");
			}),
		[servers],
	);
	const showStopAll = supportsStopAll && hasStoppableRows;
	const runningScripts = useMemo(() => {
		const set = new Set<string>();
		for (const j of jobs) {
			const m = /npm run ([A-Za-z0-9 _.:-]+)/.exec(j.command ?? "");
			if (m) set.add(m[1]);
		}
		return set;
	}, [jobs]);
	const scriptEntries = useMemo(() => Object.entries(projectScripts?.scripts ?? {}), [projectScripts]);

	const pluginPanels = useMemo(() => {
		const slots = buildUiSlots(withPluginViewItems(plugins), {
			locale,
			t: (key: string) => t(key as Parameters<typeof t>[0]),
		});
		return (slots["tasks.panel"] ?? []).filter((e) => !e.hidden && e.source !== "host" && e.kind !== "divider");
	}, [plugins, locale, t]);

	const [stopping, setStopping] = useState<Set<string>>(new Set());
	const stopServer = (s: BgServer) => {
		const key = s.taskId ?? String(s.port);
		setStopping((prev) => new Set(prev).add(key));
		const kind = s.kind ?? (s.taskId ? "plugin" : "port");
		if (kind === "plugin" || kind === "job") appSend({ type: "kill_background_server", taskId: s.taskId });
		else appSend({ type: "kill_background_server", port: s.port });
		// 后端杀进程是异步的（等 taskkill + close），立即重刷一次 + 延迟再刷一次，
		// 否则列表不变，看着像“点击停止无效”。
		appSend({ type: "list_bg_servers" });
		setTimeout(() => appSend({ type: "list_bg_servers" }), 1500);
		setTimeout(() => appSend({ type: "list_bg_servers" }), 4000);
		// 8 秒后还没消失（杀失败）就恢复按钮，让用户能再点一次
		setTimeout(() => {
			setStopping((prev) => {
				const next = new Set(prev);
				next.delete(key);
				return next;
			});
		}, 8000);
	};

	return (
		<Modal className="bg-task-modal bg-task-modal-a" onClose={onClose} showCloseButton={false}>
			<div className="bg-task-head">
				<div className="bg-task-title">
					<FiLayers aria-hidden />
					<span>{t("bgTasks")}</span>
					{servers.length > 0 && <em className="bg-task-count">{servers.length} 运行</em>}
				</div>
				<div className="bg-task-head-actions">
					<button
						type="button"
						className="bg-task-icon-btn"
						title={t("bgTaskRefresh")}
						onClick={() => {
							appSend({ type: "list_bg_servers" });
							appSend({ type: "project_scripts" });
						}}
					>
						<FiRefreshCw />
					</button>
					<button type="button" className="bg-task-icon-btn" title={t("close")} onClick={onClose}>
						<FiX />
					</button>
				</div>
			</div>

			<div className="bg-task-body">
				{servers.length === 0 && scriptEntries.length === 0 ? (
					<div className="bg-task-empty">
						<FiLayers />
						<span>{t("bgTasksEmpty")}</span>
						<small>{t("bgTasksDesc")}</small>
					</div>
				) : null}

				{servers.length > 0 && (
					<div className="bg-task-running">
						{servers.map((s) => {
							const kind = s.kind ?? (s.taskId ? "plugin" : "port");
							const isPlugin = kind === "plugin";
							const isJob = kind === "job";
							const key = s.taskId ?? String(s.port);
							const label = isPlugin ? s.plugin : isJob ? s.name || t("bgTaskJobKind") : `:${s.port}`;
							const tidShort = shortTaskId(s.taskId);
							const originLabel = s.originTitle || (s.origin ? s.origin.slice(-8) : null);
							const meta = [
								s.originEngine || null,
								tidShort || null,
								originLabel ? t("bgTaskSessionPrefix", { title: originLabel }) : null,
								s.originCwd
									? t("bgTaskDirPrefix", {
											name: s.originCwd.split(/[\\/]/).filter(Boolean).pop() || s.originCwd,
										})
									: null,
								s.name && !isJob ? s.name : null,
								isPlugin && s.status ? s.status : null,
								t("bgTaskRunningFor", { duration: formatSince(s.since, nowTick) }),
								!isPlugin && s.pid ? `${t("bgTaskPid")} ${s.pid}` : null,
							]
								.filter(Boolean)
								.join(" · ");
							const cmdExpanded = expandedCmds.has(key);
							const logExpanded = openLogs.has(key);
							const canReadLog = Boolean(
								s.logPath || (s.taskId && /^[a-zA-Z0-9_-]+\/task-[a-zA-Z0-9_-]+$/.test(s.taskId)),
							);
							const curLog = logData[key];
							return (
								<div key={key} className="bg-task-run-card-wrap">
									<div className="bg-task-run-card">
										<span className="bg-task-dot" aria-hidden />
										<div className="bg-task-run-main">
											<div className="bg-task-run-name">{label}</div>
											<div className="bg-task-run-sub">{meta}</div>
										</div>
										<div className="bg-task-run-actions">
											{s.origin && onSwitchConversation && (
												<button
													type="button"
													className="bg-task-chip-btn"
													title={
														s.originTitle && s.originCwd
															? t("bgTaskSwitchToOriginWithCwd", { title: s.originTitle, cwd: s.originCwd })
															: s.originTitle
																? t("bgTaskSwitchToOriginWithTitle", { title: s.originTitle })
																: s.originCwd
																	? t("bgTaskSwitchToOriginWithCwdOnly", { cwd: s.originCwd })
																	: t("bgTaskSwitchToOrigin")
													}
													onClick={() => {
														onSwitchConversation(s.origin!, s.originCwd, s.originEngine);
														onClose();
													}}
												>
													<FiArrowUpRight />
													<span>会话</span>
												</button>
											)}
											{canReadLog && (
												<button
													type="button"
													className={`bg-task-chip-btn ${logExpanded ? "active" : ""}`}
													title={logExpanded ? t("bgTaskHideLogs") : t("bgTaskShowLogs")}
													onClick={() => {
														setOpenLogs((prev) => {
															const next = new Set(prev);
															if (next.has(key)) {
																next.delete(key);
															} else {
																next.add(key);
																void fetchTaskLog(key, s);
															}
															return next;
														});
													}}
												>
													<FiTerminal />
													<span>日志</span>
													{logExpanded ? <FiChevronUp /> : <FiChevronDown />}
												</button>
											)}
											{kind === "port" && (
												<button
													type="button"
													className={`bg-task-icon-btn ${s.keep ? "active" : ""}`}
													title={s.keep ? t("bgTaskKeepOn") : t("bgTaskKeep")}
													aria-pressed={!!s.keep}
													onClick={() => appSend({ type: "set_bg_keep", port: s.port ?? 0, keep: !s.keep })}
												>
													📌
												</button>
											)}
											{isJob && s.status !== "agy-readonly" && (
												<button
													type="button"
													className="bg-task-icon-btn"
													title={t("bgTaskRestart")}
													onClick={() => appSend({ type: "restart_bg_job", taskId: s.taskId ?? "" })}
												>
													<FiRefreshCw />
												</button>
											)}
											{s.status !== "agy-readonly" && (
												<button
													type="button"
													className="btn bg-task-btn danger sm"
													disabled={stopping.has(s.taskId ?? String(s.port))}
													onClick={() => stopServer(s)}
												>
													{stopping.has(s.taskId ?? String(s.port)) ? t("bgTaskStopping") : t("bgTaskStop")}
												</button>
											)}
										</div>
									</div>
									{s.command && (
										<div className="bg-task-run-cmd-row">
											<code
												className={`bg-task-run-cmd ${cmdExpanded ? "expanded" : ""}`}
												onClick={() =>
													setExpandedCmds((prev) => {
														const next = new Set(prev);
														if (next.has(key)) next.delete(key);
														else next.add(key);
														return next;
													})
												}
												title={t("bgTaskCommandToggleTip")}
											>
												{s.command}
											</code>
											<button
												type="button"
												className="bg-task-mini-btn"
												title={t("bgTaskCopyCommand")}
												onClick={() => {
													navigator.clipboard
														?.writeText(s.command || "")
														.then(() => {
															setCopiedKey(key);
															setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1500);
														})
														.catch(() => {});
												}}
											>
												{copiedKey === key ? <FiCheck /> : <FiCopy />}
											</button>
										</div>
									)}
									{logExpanded && (
										<div className="bg-task-log-panel">
											<div className="bg-task-log-head">
												<span>
													实时日志（最后 60 行
													{curLog?.totalBytes ? ` · ${(curLog.totalBytes / 1024).toFixed(1)} KB` : ""}）
												</span>
												<button
													type="button"
													className="bg-task-mini-btn"
													title={t("bgTaskRefreshLogs")}
													onClick={() => void fetchTaskLog(key, s)}
												>
													<FiRefreshCw className={curLog?.loading ? "spin" : ""} />
												</button>
											</div>
											{curLog?.error ? (
												<div className="bg-task-log-empty">读取失败: {curLog.error}</div>
											) : curLog && curLog.lines.length > 0 ? (
												<pre className="bg-task-log-pre">{curLog.lines.join("\n")}</pre>
											) : (
												<div className="bg-task-log-empty">
													{curLog?.loading ? t("bgTaskLoading") : t("bgTaskNoLogs")}
												</div>
											)}
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}

				{scriptEntries.length > 0 && (
					<div className="bg-task-scripts">
						<div className="bg-task-kicker">
							<span>{t("bgTaskQuickStart")}</span>
							{projectScripts?.cwd ? (
								<span className="bg-task-cwd mono" title={projectScripts.cwd}>
									{projectScripts.cwd}
								</span>
							) : null}
						</div>
						<div className="bg-task-script-list">
							{scriptEntries.map(([name, cmd]) => {
								const running = runningScripts.has(name);
								return (
									<div key={name} className="bg-task-script-row" title={cmd}>
										<div className="bg-task-script-cmd mono">
											<span className="bg-task-npm">npm run </span>
											<span className="bg-task-script-name">{name}</span>
										</div>
										<button
											type="button"
											className={`btn bg-task-btn sm ${running ? "" : "primary"}`}
											disabled={running}
											onClick={() => appSend({ type: "start_bg_script", script: name })}
										>
											{running ? (
												t("bgTaskRunning")
											) : (
												<>
													<FiPlay aria-hidden /> {t("bgTaskStart")}
												</>
											)}
										</button>
									</div>
								);
							})}
						</div>
					</div>
				)}

				{pluginPanels.map((entry) => {
					const plugin = plugins.find((p) => p.id === entry.source.slice("plugin:".length));
					if (entry.kind === "view") {
						if (!plugin) return null;
						return (
							<div key={entry.id} className="bg-task-plugin-panel">
								<Suspense fallback={null}>
									<PluginPage plugin={plugin} epoch={epoch} send={send ?? (() => {})} />
								</Suspense>
							</div>
						);
					}
					return (
						<button
							key={entry.id}
							type="button"
							className="btn"
							title={entry.hint ?? entry.label}
							onClick={() => onUiAction?.(entry)}
						>
							{entry.label}
						</button>
					);
				})}
			</div>

			{supportsAutoCleanup || showStopAll ? (
				<div className="bg-task-foot">
					{supportsAutoCleanup ? (
						<label className="bg-task-cleanup" title={t("bgTaskCleanupHint")}>
							<span>{t("bgTaskCleanup")}</span>
							<select
								className="bg-task-select"
								value={String(autoCleanupMin)}
								onChange={(e) => appSend({ type: "set_settings", bgAutoCleanupMin: Number(e.target.value) })}
							>
								<option value="0">{t("bgTaskCleanupOff")}</option>
								{[15, 30, 60, 120].map((m) => (
									<option key={m} value={String(m)}>
										{t("bgTaskCleanupMinutes", { n: m })}
									</option>
								))}
							</select>
						</label>
					) : null}
					<span className="sp" />
					{showStopAll ? (
						<button
							type="button"
							className="btn bg-task-btn ghost danger sm"
							title={t("bgTaskStopAll")}
							onClick={() => appSend({ type: "kill_background_servers" })}
						>
							<FiSquare aria-hidden /> {t("bgTaskStopAll")}
						</button>
					) : null}
				</div>
			) : null}
		</Modal>
	);
}
