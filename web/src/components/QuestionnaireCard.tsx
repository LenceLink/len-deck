import { memo, useMemo } from "react";
import type { QuestionAnswer, UiQuestion, UiQuestionOption } from "../types";
import { useT } from "../i18n";
import { Markdown } from "./Markdown";
import { FiCheck, FiCornerDownRight, FiMessageSquare, FiX } from "react-icons/fi";

export interface QuestionnaireCardProps {
	questions: UiQuestion[];
	details?: unknown;
	output?: string;
	isError?: boolean;
	waiting?: boolean;
}

export function extractAnswers(details: unknown, output?: string, questions?: UiQuestion[]): Map<string, QuestionAnswer> {
	const map = new Map<string, QuestionAnswer>();
	const rawAnswers = (details as { answers?: unknown })?.answers;
	if (Array.isArray(rawAnswers)) {
		for (const a of rawAnswers) {
			if (a && typeof a.id === "string") {
				map.set(a.id, {
					id: a.id,
					selected: Array.isArray(a.selected) ? a.selected : [],
					custom: typeof a.custom === "string" ? a.custom : undefined,
				});
			}
		}
		if (map.size > 0) return map;
	}

	if (output && !output.includes("User cancelled")) {
		const optionLabelsByKey = new Map<string, Set<string>>();
		for (const q of questions ?? []) {
			const labels = new Set((q.options ?? []).map((o) => o.label));
			optionLabelsByKey.set(q.id, labels);
			if (q.header) optionLabelsByKey.set(q.header, labels);
			// codebuddy-acp AskUserQuestion 输出以完整问题文本为键，同步建立选项索引
			if (q.question) optionLabelsByKey.set(q.question, labels);
		}
		const lines = output.split("\n").filter((l) => l.trim());
		for (const line of lines) {
			let key: string;
			let val: string;
			// 兼容 codebuddy-acp AskUserQuestion 的 " · <question> → <answer>" 文本格式
			const arrow = line.indexOf(" → ");
			if (arrow !== -1) {
				key = line.slice(0, arrow).replace(/^\s*·\s*/, "").trim();
				val = line.slice(arrow + 3).trim();
			} else {
				const colon = line.indexOf(":");
				if (colon === -1) continue;
				key = line.slice(0, colon).trim();
				val = line.slice(colon + 1).trim();
			}
			if (!key) continue;
			let selected: string[] = [];
			let custom: string | undefined;

			const wroteMatch = /\s*\(wrote:\s*(.*?)\)$/i.exec(val);
			let selPart = val;
			if (wroteMatch) {
				custom = wroteMatch[1];
				selPart = val.slice(0, wroteMatch.index).trim();
			}

			if (selPart && selPart !== "(no selection)") {
				const known = optionLabelsByKey.get(key);
				if (known?.has(selPart)) {
					selected = [selPart];
				} else {
					selected = selPart
						.split(",")
						.map((s) => s.trim())
						.filter(Boolean);
					// 若该题存在预设选项但文本未命中任何选项，则作为自定义回答展示，避免所有选项仅变灰
					if (arrow !== -1 && known && known.size > 0 && !custom && !selected.some((s) => known.has(s))) {
						custom = selPart;
						selected = [];
					}
				}
			}

			map.set(key, { id: key, selected, custom });
		}
	}

	return map;
}

function extractRejectReason(output?: string): string | undefined {
	if (!output) return undefined;
	const m = /(?:User note \/ 附言|附言)[：:]\s*([^\n\r]+)/.exec(output);
	return m ? m[1].trim() : undefined;
}

export const QuestionnaireCard = memo(function QuestionnaireCard({
	questions,
	details,
	output,
	isError = false,
	waiting = false,
}: QuestionnaireCardProps) {
	const t = useT();
	const answersMap = useMemo(() => extractAnswers(details, output, questions), [details, output, questions]);
	const rejectReason = useMemo(() => (isError ? extractRejectReason(output) : undefined), [isError, output]);

	return (
		<div className="qcard-wrap">
			{isError && (
				<div className="qcard-status qcard-status-cancelled">
					<span className="qcard-status-icon">
						<FiX />
					</span>
					<span className="qcard-status-text">{t("questionCardCancelled")}</span>
					{rejectReason && (
						<div className="qcard-reject-reason">
							<FiCornerDownRight className="qcard-note-icon" />
							<span>
								<strong>{t("questionCardRejectReason")}:</strong> {rejectReason}
							</span>
						</div>
					)}
				</div>
			)}

			{waiting && !isError && (
				<div className="qcard-status qcard-status-waiting">
					<span className="cursor" />
					<span className="qcard-status-text">{t("questionCardWaiting")}</span>
				</div>
			)}

			<div className="qcard-items">
				{questions.map((q, idx) => {
					const ans =
						answersMap.get(q.id) ??
						(q.header ? answersMap.get(q.header) : undefined) ??
						answersMap.get(q.question);
					const selectedSet = new Set(ans?.selected ?? []);
					const hasAnswer = ans !== undefined;
					const options: UiQuestionOption[] = q.options ?? [];

					return (
						<div className="qcard-item" key={q.id}>
							<div className="qcard-header">
								<span className="qcard-idx">{idx + 1}</span>
								<span className="qcard-title">{q.header ?? `${t("modelQuestion")} ${idx + 1}`}</span>
							</div>

							<div className="qcard-question">
								<Markdown text={q.question} rawHtml />
							</div>

							{q.detail && (
								<div className="qcard-detail">
									<Markdown text={q.detail} rawHtml />
								</div>
							)}

							{options.length > 0 && (
								<div className="qcard-options">
									{options.map((opt, optIdx) => {
										const isSelected = selectedSet.has(opt.label);
										const isRecommended = opt.recommended ?? (optIdx === 0 && options.length > 1);

										return (
											<div
												className={`qcard-option${isSelected ? " selected" : ""}${
													hasAnswer && !isSelected ? " dimmed" : ""
												}`}
												key={opt.label}
											>
												<span className="qcard-opt-mark">
													{q.multiSelect ? (
														isSelected ? (
															<FiCheck className="qcard-check-icon" />
														) : (
															"☐"
														)
													) : isSelected ? (
														"●"
													) : (
														"○"
													)}
												</span>
												<div className="qcard-opt-content">
													<div className="qcard-opt-label">
														<Markdown text={opt.label} rawHtml />
														{isRecommended && <span className="question-recommended-badge">{t("recommended")}</span>}
													</div>
													{opt.description && (
														<div className="qcard-opt-desc">
															<Markdown text={opt.description} rawHtml />
														</div>
													)}
												</div>
											</div>
										);
									})}
								</div>
							)}

							{hasAnswer && selectedSet.size === 0 && !ans.custom && (
								<div className="qcard-empty-sel">{t("questionCardNoSelection")}</div>
							)}

							{ans?.custom && (
								<div className="qcard-custom-note">
									<FiMessageSquare className="qcard-note-icon" />
									<span className="qcard-custom-label">{t("questionCardUserCustom")}:</span>
									<span className="qcard-custom-text">{ans.custom}</span>
								</div>
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
});
