import { highlightTextToLines, type useCodeHighlighter } from "../code-highlight";
import { useI18n } from "../i18n";

type CodeHighlighter = ReturnType<typeof useCodeHighlighter>;

export interface DiffOmittedGapRowProps {
	filePath: string;
	oldStart?: number;
	newStart?: number;
	count: number | null;
	canExpand?: boolean;
	expanded: boolean;
	loading: boolean;
	fileLines: string[] | null | undefined;
	hljs: CodeHighlighter;
	onToggle: () => void;
}

/**
 * 三个 diff 审查抽屉（TurnReviewDrawer / ToolDiffDrawer / ScmDiffDrawer）共用的省略行折叠/展开渲染单源。
 */
export function DiffOmittedGapRow({
	filePath,
	oldStart,
	newStart,
	count,
	canExpand = true,
	expanded,
	loading,
	fileLines,
	hljs,
	onToggle,
}: DiffOmittedGapRowProps) {
	const { t } = useI18n();

	if (!canExpand || !filePath || newStart === undefined) {
		if (count === null) return null;
		return <div className="turn-review-gap">{t("turnReviewExpandUnchanged", { n: count })}</div>;
	}

	let slice: string[] | null = null;
	if (expanded && Array.isArray(fileLines)) {
		if (count !== null) {
			slice = fileLines.slice(Math.max(0, newStart - 1), Math.max(0, newStart - 1 + count));
		} else {
			const end =
				fileLines.length > 0 && fileLines[fileLines.length - 1] === "" ? fileLines.length - 1 : fileLines.length;
			slice = end >= newStart ? fileLines.slice(Math.max(0, newStart - 1), end) : [];
		}
	}

	const label = loading
		? t("turnReviewLoadingOmitted")
		: expanded
			? count === null && slice && slice.length === 0
				? t("turnReviewEndOfFile")
				: t("turnReviewCollapseUnchanged", { n: slice ? slice.length : (count ?? "") })
			: count !== null
				? t("turnReviewExpandUnchanged", { n: count })
				: t("turnReviewExpandFollowing");

	const gapHighlighted =
		expanded && slice && slice.length > 0 && hljs
			? highlightTextToLines(hljs, slice.join("\n"), filePath, slice.length)
			: null;

	return (
		<>
			<button type="button" className="turn-review-gap turn-review-gap-btn" disabled={loading} onClick={onToggle}>
				{label}
			</button>
			{expanded &&
				(slice ? (
					slice.map((text, idx) => (
						<div key={`gap-${idx}`} className="turn-review-line line-ctx turn-review-line-expanded">
							<span className="turn-review-ln">{oldStart !== undefined ? oldStart + idx : ""}</span>
							<span className="turn-review-ln">{newStart + idx}</span>
							<span className="turn-review-sign"> </span>
							<code className={gapHighlighted ? "turn-review-code hljs" : "turn-review-code"}>
								{gapHighlighted ? gapHighlighted[idx] : text}
							</code>
						</div>
					))
				) : (
					<div className="turn-review-gap">{t("turnReviewFileUnreadable")}</div>
				))}
		</>
	);
}
