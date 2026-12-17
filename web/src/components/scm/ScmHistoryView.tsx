import { useT } from "../../i18n";
import type { ScmCommit, ScmStatus } from "../scm-diff-utils";

export interface ScmHistoryViewProps {
	history: ScmCommit[];
	historyFilter: string;
	onHistoryFilterChange: (v: string) => void;
	filteredHistory: ScmCommit[];
	notRepo: boolean;
	status: ScmStatus | null;
	historyLoading: boolean;
	/** WS 是否已连接（原 chat.status === "open"）。 */
	connected: boolean;
	selectedCommit: ScmCommit | null;
	onShowCommitDetail: (c: ScmCommit) => void;
}

/**
 * 提交历史列表子视图：过滤框 + 提交行（图/主题/元信息/引用）。
 * 纯展示组件，状态与选择回调由父组件注入。
 */
export function ScmHistoryView({
	history,
	historyFilter,
	onHistoryFilterChange,
	filteredHistory,
	notRepo,
	status,
	historyLoading,
	connected,
	selectedCommit,
	onShowCommitDetail,
}: ScmHistoryViewProps) {
	const t = useT();
	return (
		<div className="scm-history">
			<div className="scm-files-header">
				<span>{t("scmHistory")}</span>
				{history.length > 0 && (
					<span className="scm-files-count">
						{historyFilter.trim() ? `${filteredHistory.length}/${history.length}` : history.length}
					</span>
				)}
			</div>
			{history.length > 0 && !notRepo && (
				<input
					className="scm-history-filter"
					value={historyFilter}
					placeholder={t("scmHistoryFilterPlaceholder")}
					title={t("scmHistoryFilterTip")}
					onChange={(e) => onHistoryFilterChange(e.target.value)}
				/>
			)}
			<div className="scm-history-list">
				{notRepo ? (
					<div className="scm-empty">{t("scmNotGitRepo")}</div>
				) : !status || (historyLoading && history.length === 0) ? (
					<div className="scm-empty">{connected ? t("scmLoading") : t("scmConnecting")}</div>
				) : history.length === 0 ? (
					<div className="scm-empty">{t("scmNoHistory")}</div>
				) : filteredHistory.length === 0 ? (
					<div className="scm-empty">{t("scmHistoryFilterEmpty")}</div>
				) : (
					filteredHistory.map((commit) => (
						<button
							key={commit.hash}
							type="button"
							className={`scm-commit ${selectedCommit?.hash === commit.hash ? "active" : ""}`}
							onClick={() => onShowCommitDetail(commit)}
							title={commit.hash}
						>
							<span className="scm-commit-graph" aria-hidden="true">
								{commit.graph || "* "}
							</span>
							<span className="scm-commit-info">
								<span className="scm-commit-subject">{commit.subject}</span>
								<span className="scm-commit-meta">
									{commit.shortHash} · {commit.author} · {commit.date}
								</span>
								{commit.decorations && <span className="scm-commit-refs">{commit.decorations}</span>}
							</span>
						</button>
					))
				)}
			</div>
		</div>
	);
}
