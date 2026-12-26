import { useMemo, useState } from "react";
import type { UiTurnDiff } from "../../../server/protocol";
import { appSend } from "../app-globals";
import { useI18n } from "../i18n";
import { appConfirm } from "./AppDialog";
import { CollapsibleHead } from "./CollapsibleHead";
import { splitDirAndBase } from "./turn-review-diff";

export const OPEN_TURN_REVIEW_EVENT = "pi:open-turn-review";
export const CLOSE_TURN_REVIEW_EVENT = "pi:close-turn-review";

export function dispatchOpenTurnReview(turnId?: string, filePath?: string) {
	window.dispatchEvent(new CustomEvent(OPEN_TURN_REVIEW_EVENT, { detail: { turnId, filePath } }));
}

export function dispatchCloseTurnReview() {
	window.dispatchEvent(new Event(CLOSE_TURN_REVIEW_EVENT));
}

/**
 * 单轮文件变更摘要卡片（消息列表内嵌）；审查抽屉本身由 TurnReviewDrawer.tsx 懒加载。
 * 这里只通过 window 事件触发打开，避免把抽屉 chunk 静态拉进消息列表。
 */
export function TurnDiffSummaryCard({
	diff,
	isStreaming,
	readOnly,
}: {
	diff: UiTurnDiff;
	isStreaming?: boolean;
	readOnly?: boolean;
}) {
	const { locale, t } = useI18n();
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
		if (readOnly || isStreaming || totals.activeCount === 0) return;
		const ok = await appConfirm(
			zh
				? t("turnDiffRevertConfirm", { n: totals.activeCount })
				: `Revert ${totals.activeCount} modified file(s) from this turn?`,
			{
				title: t("turnDiffRevertTitle"),
				confirmText: t("turnDiffRevertConfirmText"),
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
			<CollapsibleHead
				open={!collapsed}
				onToggle={() => setCollapsed((v) => !v)}
				headClassName="turn-diff-card-head"
				titleText={t("turnDiffToggleList")}
				toggleClassName="turn-diff-card-toggle"
				icon={null}
				iconClassName="turn-diff-card-icon-empty"
				titleClassName="turn-diff-card-title"
				after={
					<>
						<span className="turn-diff-stat-add">+{totals.additions}</span>
						<span className="turn-diff-stat-del">-{totals.deletions}</span>
						<span className="toolcall-spacer" />
						<div
							className="turn-diff-card-actions"
							onClick={(e) => e.stopPropagation()}
							onKeyDown={(e) => e.stopPropagation()}
						>
							{totals.activeCount > 0 ? (
								!readOnly && (
									<button
										type="button"
										className="turn-diff-btn subtle"
										disabled={isStreaming}
										onClick={() => void handleRevertTurn()}
										title={t("turnDiffRevertAllTip")}
									>
										{t("turnDiffUndo")}
									</button>
								)
							) : (
								<span className="turn-diff-reverted-pill">{t("turnDiffRevertedAll")}</span>
							)}
							<button
								type="button"
								className="turn-diff-btn primary"
								onClick={() => dispatchOpenTurnReview(diff.turnId)}
							>
								{t("turnDiffReviewMore")}
							</button>
						</div>
					</>
				}
			>
				{zh
					? t("turnDiffChangedFiles", { n: diff.files.length })
					: `${diff.files.length} file${diff.files.length > 1 ? "s" : ""} changed`}
			</CollapsibleHead>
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
										<span className="turn-diff-reverted-tag">{t("turnDiffRevertedTag")}</span>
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
								? t("turnDiffViewAllFiles", { n: diff.files.length, hidden: hiddenCount })
								: `View all ${diff.files.length} files ›`}
						</button>
					)}
				</div>
			)}
		</div>
	);
}
