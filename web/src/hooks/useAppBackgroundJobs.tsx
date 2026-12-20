import { useEffect, useMemo, useState, type ReactNode } from "react";
import { FiChevronDown, FiChevronUp, FiX } from "react-icons/fi";
import type { Translate } from "../i18n";
import type { BgServer, ClientMessage } from "../types";
import { appModalActions } from "./useAppModalState";

export interface UseAppBackgroundJobsOptions {
	/** 宿主后台服务列表（只取 kind === "job" 的后台任务） */
	bgServers: BgServer[] | undefined;
	/** 当前会话 ID，用于判断任务是否属于当前对话 */
	conversationId: string | undefined;
	/** 当前工作目录，用于判断是否需要切 cwd */
	cwd: string | undefined;
	/** 当前引擎，用于跨引擎跳转 */
	engine: string | undefined;
	/** 协议消息发送通道 */
	send: (msg: ClientMessage) => void;
	t: Translate;
}

export interface UseAppBackgroundJobsResult {
	/** 当前是否存在运行中的后台任务 */
	hasRunningBgJobs: boolean;
	/** 后台任务条（无任务或已关闭时返回 null） */
	bgJobsPanel: ReactNode;
}

/**
 * 承接 App 顶部后台任务条的展开/关闭记忆与面板渲染：
 * 抽离后 App.tsx 只注入最小状态，保持行为完全等价。
 */
export function useAppBackgroundJobs({
	bgServers,
	conversationId,
	cwd,
	engine,
	send,
	t,
}: UseAppBackgroundJobsOptions): UseAppBackgroundJobsResult {
	const [bgJobsExpanded, setBgJobsExpanded] = useState(false);
	// 后台任务条关闭记忆：保存关闭时的任务签名，任务集合变化（新任务出现）后自动重新显示
	const [bgJobsDismissedSig, setBgJobsDismissedSig] = useState<string | null>(null);
	const runningJobs = useMemo(() => (bgServers ?? []).filter((s) => s.kind === "job"), [bgServers]);
	const hasRunningBgJobs = runningJobs.length > 0;
	useEffect(() => {
		// 任务全部结束后重置展开态，保证下次触发新后台任务时默认收起
		if (!hasRunningBgJobs) setBgJobsExpanded(false);
	}, [hasRunningBgJobs]);

	if (runningJobs.length === 0) return { hasRunningBgJobs, bgJobsPanel: null };
	// 任务签名按 taskId 排序拼接：关闭后同一批任务保持隐藏，任务增删时重新显示
	const bgJobsSig = runningJobs
		.map((s) => s.taskId || `${s.name ?? ""}:${s.port ?? ""}`)
		.sort()
		.join("|");
	if (bgJobsDismissedSig === bgJobsSig) return { hasRunningBgJobs, bgJobsPanel: null };
	const first = runningJobs[0];
	const bgJobsPanel = (
		<div className={`plan-board ${bgJobsExpanded ? "" : "plan-board-collapsed"}`.trim()}>
			<div
				className="plan-board-head"
				onClick={() => setBgJobsExpanded((v) => !v)}
				title={first.command || first.name || undefined}
			>
				<div className="plan-board-head-main">
					<span className="bg-task-dot" aria-hidden />
					<span className="plan-board-title">{t("bgTasks")}</span>
					<span className="plan-board-count">{runningJobs.length}</span>
					{!bgJobsExpanded && first.name && (
						<span className="plan-board-active" title={first.name}>
							{first.name}
						</span>
					)}
				</div>
				<div className="plan-board-actions">
					<button
						type="button"
						className="plan-board-iconbtn"
						title={t("bgTaskOpenDetail")}
						onClick={(e) => {
							e.stopPropagation();
							appModalActions.setBgTasksOpen(true);
						}}
						style={{ width: "auto", padding: "0 7px", fontSize: 11, fontWeight: 600 }}
					>
						详情
					</button>
					<button
						type="button"
						className="plan-board-iconbtn"
						title={t("close")}
						aria-label={t("close")}
						onClick={(e) => {
							e.stopPropagation();
							setBgJobsDismissedSig(bgJobsSig);
							setBgJobsExpanded(false);
						}}
					>
						<FiX />
					</button>
					<button
						type="button"
						className="plan-board-iconbtn"
						title={bgJobsExpanded ? t("collapseSection") : t("expandSection")}
						onClick={(e) => {
							e.stopPropagation();
							setBgJobsExpanded((v) => !v);
						}}
					>
						{bgJobsExpanded ? <FiChevronUp /> : <FiChevronDown />}
					</button>
				</div>
			</div>
			{bgJobsExpanded && (
				<>
					<div style={{ height: 2, background: "var(--border-subtle, rgba(148,163,184,0.2))" }}>
						<div style={{ width: "100%", height: "100%", background: "var(--accent, #38bdf8)" }} />
					</div>
					<div
						style={{
							display: "flex",
							flexDirection: "column",
							gap: 6,
							padding: "8px 10px",
							maxHeight: "min(40vh, 280px)",
							overflowY: "auto",
						}}
					>
						{runningJobs.map((job, idx) => (
							<div
								key={job.taskId || idx}
								onClick={() => appModalActions.setBgTasksOpen(true)}
								style={{
									display: "flex",
									alignItems: "flex-start",
									justifyContent: "space-between",
									flexWrap: "wrap",
									rowGap: 4,
									minWidth: 0,
									padding: "6px 10px",
									borderRadius: 6,
									backgroundColor: "rgba(56, 189, 248, 0.08)",
									border: "1px solid rgba(56, 189, 248, 0.25)",
									cursor: "pointer",
								}}
								title={t("bgTaskCommandTip")}
							>
								<div style={{ flex: "1 1 180px", minWidth: 0, paddingRight: 10 }}>
									<div style={{ display: "flex", alignItems: "flex-start", gap: 6, minWidth: 0 }}>
										<span
											style={{
												fontSize: 11,
												fontWeight: 700,
												color: "var(--accent, #38bdf8)",
												minWidth: 16,
											}}
										>
											{idx + 1}.
										</span>
										<span
											style={{
												fontWeight: 600,
												color: "var(--text, #f1f5f9)",
												minWidth: 0,
												overflowWrap: "anywhere",
												wordBreak: "break-word",
											}}
										>
											{job.name || job.command || job.taskId}
										</span>
									</div>
									{(job.command || job.taskId || job.originTitle || job.origin) && (
										<div
											style={{
												marginTop: 4,
												marginLeft: 22,
												fontSize: 11,
												fontFamily: "var(--font-mono, ui-monospace, monospace)",
												color: "var(--text-dim, #94a3b8)",
												whiteSpace: "nowrap",
												overflow: "hidden",
												textOverflow: "ellipsis",
											}}
										>
											{job.originTitle || job.origin
												? `${t("bgTaskOriginLabel", { title: job.originTitle || job.origin?.slice(-8) || "" })} `
												: ""}
											{job.taskId ? `[${job.taskId.split("/").pop()}] ` : ""}
											{job.command || ""}
										</div>
									)}
								</div>
								<div
									style={{
										display: "inline-flex",
										alignItems: "center",
										gap: 6,
										flexShrink: 0,
										marginTop: 2,
									}}
								>
									{job.origin && job.origin !== conversationId && (
										<button
											type="button"
											className="plan-board-iconbtn"
											style={{ width: "auto", padding: "0 6px", fontSize: 11, fontWeight: 600 }}
											title={
												job.originTitle
													? t("bgTaskSwitchToOriginWithTitle", { title: job.originTitle })
													: t("bgTaskSwitchToOrigin")
											}
											onClick={(e) => {
												e.stopPropagation();
												if (job.originEngine && job.originEngine !== engine) {
													void send({
														type: "switch_conversation",
														id: job.origin!,
														engine: job.originEngine,
													});
													return;
												}
												if (job.originCwd && job.originCwd !== cwd) {
													void send({ type: "set_cwd", path: job.originCwd });
												}
												void send({ type: "switch_conversation", id: job.origin! });
											}}
										>
											前往
										</button>
									)}
									<span
										style={{
											display: "inline-flex",
											alignItems: "center",
											gap: 4,
											color: "var(--accent, #38bdf8)",
											fontSize: 12,
											fontWeight: 600,
										}}
									>
										<span className="bg-task-dot" aria-hidden />
										{t("planBoardInProgress")}
									</span>
								</div>
							</div>
						))}
					</div>
				</>
			)}
		</div>
	);
	return { hasRunningBgJobs, bgJobsPanel };
}
