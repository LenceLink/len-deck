import { useMemo, useState } from "react";
import type { UiTurnDiff } from "../../../server/protocol";
import { appSend } from "../app-globals";
import { useI18n } from "../i18n";
import { appConfirm } from "./AppDialog";
import { splitDirAndBase } from "./turn-review-diff";

export const OPEN_TURN_REVIEW_EVENT = "pi:open-turn-review";

export function dispatchOpenTurnReview(turnId?: string, filePath?: string) {
	window.dispatchEvent(new CustomEvent(OPEN_TURN_REVIEW_EVENT, { detail: { turnId, filePath } }));
}

/**
 * 单轮文件变更摘要卡片（消息列表内嵌）；审查抽屉本身由 TurnReviewDrawer.tsx 懒加载。
 * 这里只通过 window 事件触发打开，避免把抽屉 chunk 静态拉进消息列表。
 */
export function TurnDiffSummaryCard({ diff, isStreaming }: { diff: UiTurnDiff; isStreaming?: boolean }) {
	const { locale } = useI18n();
	const zh = locale.startsWith("zh");
	const [collapsed, setCollapsed] = useState(true);

	const totals = useMemo(() => {
		let additions = 0;
		let deletions = 0;
		let activeCount = 0;
		for (const f of diff.files) {
			additions += f.additions;
			deletions += f.deletions;
			if (!f.reverted) activeCount++;
		}
		return { additions, deletions, activeCount };
	}, [diff.files]);

	const handleRevertTurn = async () => {
		if (isStreaming || totals.activeCount === 0) return;
		const ok = await appConfirm(
			zh
				? `确定将本轮修改的 ${totals.activeCount} 个文件恢复到修改前状态吗？`
				: `Revert ${totals.activeCount} modified file(s) from this turn?`,
			{
				title: zh ? "撤回本轮文件更改" : "Revert Turn Changes",
				confirmText: zh ? "确认撤回" : "Revert",
				danger: true,
			},
		);
		if (!ok) return;
		appSend({ type: "revert_turn_files", turnId: diff.turnId });
	};

	const previewFiles = diff.files.slice(0, 6);
	const hiddenCount = Math.max(0, diff.files.length - previewFiles.length);

	return (
		<div className="turn-diff-card">
			<div className="turn-diff-card-head">
				<button
					type="button"
					className="turn-diff-card-toggle"
					onClick={() => setCollapsed((v) => !v)}
					title={zh ? "展开/折叠变更列表" : "Toggle changed files"}
				>
					<span className="turn-diff-card-caret">{collapsed ? "▸" : "▾"}</span>
					<span className="turn-diff-card-title">
						{zh
							? `已更改 ${diff.files.length} 个文件`
							: `${diff.files.length} file${diff.files.length > 1 ? "s" : ""} changed`}
					</span>
					<span className="turn-diff-stat-add">+{totals.additions}</span>
					<span className="turn-diff-stat-del">-{totals.deletions}</span>
				</button>
				<div className="turn-diff-card-actions">
					{totals.activeCount > 0 ? (
						<button
							type="button"
							className="turn-diff-btn subtle"
							disabled={isStreaming}
							onClick={() => void handleRevertTurn()}
							title={zh ? "将本轮所有文件恢复至修改前" : "Revert all files in this turn"}
						>
							{zh ? "撤回本轮" : "Undo"}
						</button>
					) : (
						<span className="turn-diff-reverted-pill">{zh ? "已全部撤回" : "Reverted"}</span>
					)}
					<button type="button" className="turn-diff-btn primary" onClick={() => dispatchOpenTurnReview(diff.turnId)}>
						{zh ? "审查 ›" : "Review ›"}
					</button>
				</div>
			</div>
			{!collapsed && (
				<div className="turn-diff-file-list">
					{previewFiles.map((f) => {
						const fullPath = f.path || f.displayPath;
						const { base, dir } = splitDirAndBase(fullPath);
						return (
							<button
								key={f.path}
								type="button"
								className={`turn-diff-file-row ${f.reverted ? "reverted" : ""}`}
								title={fullPath}
								onClick={() => dispatchOpenTurnReview(diff.turnId, f.path)}
							>
								<span className={`turn-diff-status-dot status-${f.status}`}>
									{f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M"}
								</span>
								<span className="turn-diff-file-name">{base}</span>
								{dir && <span className="turn-diff-file-dir">{dir}</span>}
								<span className="turn-diff-file-stats">
									{f.reverted ? (
										<span className="turn-diff-reverted-tag">{zh ? "已撤回" : "Reverted"}</span>
									) : (
										<>
											<span className="turn-diff-stat-add">+{f.additions}</span>
											<span className="turn-diff-stat-del">-{f.deletions}</span>
										</>
									)}
								</span>
							</button>
						);
					})}
					{hiddenCount > 0 && (
						<button type="button" className="turn-diff-more-row" onClick={() => dispatchOpenTurnReview(diff.turnId)}>
							{zh
								? `查看全部 ${diff.files.length} 个文件（还有 ${hiddenCount} 个）›`
								: `View all ${diff.files.length} files ›`}
						</button>
					)}
				</div>
			)}
		</div>
	);
}
