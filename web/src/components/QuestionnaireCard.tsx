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

/** 读取从 startIdx 开始的双引号字符串（支持 \"、\\、\n 等转义），返回解码内容与结束引号后的索引。 */
function readQuotedString(text: string, startIdx: number): { value: string; nextIdx: number } | null {
	if (text[startIdx] !== '"') return null;
	let out = "";
	let i = startIdx + 1;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "\\") {
			if (i + 1 >= text.length) break;
			const next = text[i + 1];
			if (next === "n") out += "\n";
			else if (next === "r") out += "\r";
			else if (next === "t") out += "\t";
			else out += next;
			i += 2;
			continue;
		}
		if (ch === '"') {
			return { value: out, nextIdx: i + 1 };
		}
		out += ch;
		i++;
	}
	return null;
}

/**
 * 拆分逗号分隔的多选答案，兼容 claude-agent-acp `joinMultiSelectAnswer`
 * 对含 ", " 或 '"' 的选项使用 JSON 双引号包裹的格式。
 */
function splitMultiSelectValue(val: string): string[] {
	const items: string[] = [];
	let i = 0;
	while (i < val.length) {
		while (i < val.length && (val[i] === " " || val[i] === "\t" || val[i] === ",")) i++;
		if (i >= val.length) break;
		if (val[i] === '"') {
			const parsed = readQuotedString(val, i);
			if (parsed) {
				if (parsed.value.trim()) items.push(parsed.value.trim());
				i = parsed.nextIdx;
				while (i < val.length && val[i] !== ",") i++;
				continue;
			}
		}
		const comma = val.indexOf(",", i);
		const seg = (comma === -1 ? val.slice(i) : val.slice(i, comma)).trim();
		if (seg) items.push(seg);
		if (comma === -1) break;
		i = comma + 1;
	}
	return items;
}

/**
 * 解析 Claude Code / claude-agent-acp `AskUserQuestion` 的输出格式：
 * `Your questions have been answered: "Q1"="A1", "Q2"="A2" notes: .... You can now continue with these answers in mind.`
 */
function parseClaudeAnsweredPairs(output: string): Array<{ key: string; value: string; notes?: string }> | null {
	const prefixMatch = /^\s*Your questions have been answered:\s*/i.exec(output);
	if (!prefixMatch) return null;
	let body = output.slice(prefixMatch[0].length);
	body = body.replace(/\.\s*You can now continue with these answers in mind\.?\s*$/i, "").trim();
	if (!body) return null;

	const pairs: Array<{ key: string; value: string; notes?: string }> = [];
	let i = 0;
	while (i < body.length) {
		while (i < body.length && /[\s,]/.test(body[i])) i++;
		if (i >= body.length) break;
		const keyParsed = readQuotedString(body, i);
		if (!keyParsed) break;
		i = keyParsed.nextIdx;
		while (i < body.length && /\s/.test(body[i])) i++;
		if (body[i] !== "=") break;
		i++;
		while (i < body.length && /\s/.test(body[i])) i++;
		const valParsed = readQuotedString(body, i);
		if (!valParsed) break;
		i = valParsed.nextIdx;

		let notes: string | undefined;
		const rest = body.slice(i);
		const notesPrefix = /^\s*notes:\s*/i.exec(rest);
		if (notesPrefix) {
			const noteStart = i + notesPrefix[0].length;
			const tail = body.slice(noteStart);
			// 若后面紧跟下一个 ", \"...\"=" 键值对，则在此截断 notes
			const nextPair = /,\s*"(?:[^"\\]|\\.)*"\s*=/.exec(tail);
			const noteEnd = nextPair ? noteStart + nextPair.index : body.length;
			const trimmedNote = body.slice(noteStart, noteEnd).trim();
			if (trimmedNote) notes = trimmedNote;
			i = noteEnd;
		}

		pairs.push({ key: keyParsed.value, value: valParsed.value, notes });
	}
	return pairs.length > 0 ? pairs : null;
}

export function extractAnswers(
	details: unknown,
	output?: string,
	questions?: UiQuestion[],
): Map<string, QuestionAnswer> {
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
		const knownKeys: string[] = [];
		const registerKey = (k: string | undefined, labels: Set<string>) => {
			if (!k) return;
			optionLabelsByKey.set(k, labels);
			const trimmed = k.trim();
			if (trimmed && !optionLabelsByKey.has(trimmed)) optionLabelsByKey.set(trimmed, labels);
			knownKeys.push(k);
			if (trimmed && trimmed !== k) knownKeys.push(trimmed);
		};
		for (const q of questions ?? []) {
			const labels = new Set((q.options ?? []).map((o) => o.label));
			registerKey(q.id, labels);
			registerKey(q.header, labels);
			// codebuddy-acp / claude AskUserQuestion 输出以完整问题文本为键，同步建立选项索引
			registerKey(q.question, labels);
		}
		// 优先匹配较长的已知键，避免问题/标题内自带冒号时被 indexOf(":") 提前截断
		knownKeys.sort((a, b) => b.length - a.length);

		const claudePairs = parseClaudeAnsweredPairs(output);
		if (claudePairs) {
			for (const { key, value, notes } of claudePairs) {
				const known = optionLabelsByKey.get(key) ?? optionLabelsByKey.get(key.trim());
				let selected: string[] = [];
				let custom: string | undefined;
				const trimmedVal = value.trim();
				if (trimmedVal && trimmedVal !== "(no selection)") {
					if (known?.has(trimmedVal)) {
						selected = [trimmedVal];
					} else {
						const parts = splitMultiSelectValue(trimmedVal);
						if (known && known.size > 0) {
							selected = parts.filter((p) => known.has(p));
							const unknownParts = parts.filter((p) => !known.has(p));
							if (unknownParts.length > 0) {
								custom = unknownParts.join(", ");
							}
						} else {
							custom = trimmedVal;
						}
					}
				}
				if (notes) {
					custom = custom ? `${custom}; ${notes}` : notes;
				}
				map.set(key, { id: key, selected, custom });
			}
			if (map.size > 0) return map;
		}

		const lines = output.split("\n").filter((l) => l.trim());
		for (const line of lines) {
			let key: string;
			let val: string;
			// 兼容 codebuddy-acp AskUserQuestion 的 " · <question> → <answer>" 文本格式
			const arrow = line.indexOf(" → ");
			if (arrow !== -1) {
				key = line
					.slice(0, arrow)
					.replace(/^\s*·\s*/, "")
					.trim();
				val = line.slice(arrow + 3).trim();
			} else {
				const trimmedLine = line.trimStart();
				const matchedKey = knownKeys.find((k) => trimmedLine.startsWith(`${k}:`));
				if (matchedKey) {
					key = matchedKey;
					val = trimmedLine.slice(matchedKey.length + 1).trim();
				} else {
					const colon = line.indexOf(":");
					if (colon === -1) continue;
					key = line.slice(0, colon).trim();
					val = line.slice(colon + 1).trim();
				}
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
				const known = optionLabelsByKey.get(key) ?? optionLabelsByKey.get(key.trim());
				if (known?.has(selPart)) {
					selected = [selPart];
				} else {
					const parts = splitMultiSelectValue(selPart);
					if (arrow !== -1 && known && known.size > 0) {
						selected = parts.filter((s) => known.has(s));
						const unknownParts = parts.filter((s) => !known.has(s));
						if (!custom && unknownParts.length > 0) {
							custom = selected.length === 0 ? selPart : unknownParts.join(", ");
						}
					} else {
						selected = parts;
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
						(q.header ? (answersMap.get(q.header) ?? answersMap.get(q.header.trim())) : undefined) ??
						answersMap.get(q.question) ??
						answersMap.get(q.question.trim());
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
