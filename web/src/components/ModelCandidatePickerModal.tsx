import { useMemo, useState } from "react";
import { FiSearch, FiX, FiZap } from "react-icons/fi";
import { useT } from "../i18n";
import { shouldAutoFocus } from "../touch-device";
import type { UiModelConfigEntry } from "../types";

export function ModelCandidatePickerModal({
	candidates,
	preselectedIds,
	onAdopt,
	onClose,
}: {
	candidates: UiModelConfigEntry[];
	preselectedIds?: string[];
	onAdopt: (selected: UiModelConfigEntry[]) => void;
	onClose: () => void;
}) {
	const t = useT();
	const [search, setSearch] = useState("");
	const [selectedIds, setSelectedIds] = useState<Set<string>>(() => {
		const all = new Set(candidates.map((c) => c.id));
		const preset = (preselectedIds ?? []).map((id) => id.trim()).filter((id) => all.has(id));
		if (preset.length > 0) return new Set(preset);
		const set = new Set<string>();
		for (const c of candidates) {
			const lower = c.id.toLowerCase();
			if (
				!lower.includes("embed") &&
				!lower.includes("audio") &&
				!lower.includes("tts") &&
				!lower.includes("whisper")
			) {
				set.add(c.id);
			}
		}
		if (set.size === 0) {
			for (const c of candidates) set.add(c.id);
		}
		return set;
	});

	const filtered = useMemo(() => {
		const q = search.trim().toLowerCase();
		if (!q) return candidates;
		return candidates.filter((c) => c.id.toLowerCase().includes(q) || (c.name && c.name.toLowerCase().includes(q)));
	}, [candidates, search]);

	const toggleSelect = (id: string) => {
		setSelectedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const selectAll = () => {
		setSelectedIds(new Set(filtered.map((c) => c.id)));
	};

	const deselectAll = () => {
		setSelectedIds(new Set());
	};

	const handleAdopt = () => {
		const selected = candidates.filter((c) => selectedIds.has(c.id));
		onAdopt(selected);
	};

	return (
		<div className="candidate-picker-backdrop" onClick={onClose}>
			<div className="candidate-picker-modal" onClick={(e) => e.stopPropagation()}>
				<div className="candidate-header">
					<div className="candidate-title-group">
						<span className="candidate-title">{t("candidatePickerTitle")}</span>
						<span className="candidate-subtitle">{t("candidatePickerSubtitle", { n: candidates.length })}</span>
					</div>
					<button type="button" className="iconbtn" onClick={onClose} aria-label={t("close")}>
						<FiX />
					</button>
				</div>

				<div className="candidate-filter-bar">
					<FiSearch style={{ color: "var(--text-faint)", flexShrink: 0 }} />
					<input
						type="text"
						className="candidate-search-input"
						placeholder={t("searchCandidatePlaceholder")}
						value={search}
						onChange={(e) => setSearch(e.target.value)}
						autoFocus={shouldAutoFocus()}
					/>
					<div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
						<button type="button" className="btn sm" onClick={selectAll}>
							{t("selectAll")}
						</button>
						<button type="button" className="btn sm" onClick={deselectAll}>
							{t("deselectAll")}
						</button>
					</div>
				</div>

				<div className="candidate-list-scroll">
					{filtered.length === 0 && (
						<div style={{ padding: "32px 0", textAlign: "center", color: "var(--text-faint)", fontSize: 13 }}>
							{t("noCandidateMatches")}
						</div>
					)}
					{filtered.map((c) => {
						const isSelected = selectedIds.has(c.id);
						return (
							<div
								key={c.id}
								className={`candidate-item-card ${isSelected ? "selected" : ""}`}
								onClick={() => toggleSelect(c.id)}
							>
								<div className="candidate-item-left">
									<input
										type="checkbox"
										className="candidate-checkbox"
										checked={isSelected}
										onChange={() => toggleSelect(c.id)}
										onClick={(e) => e.stopPropagation()}
									/>
									<div className="candidate-id-info">
										<span className="candidate-id-name">{c.id}</span>
										{c.name && c.name !== c.id && (
											<span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>{c.name}</span>
										)}
									</div>
								</div>
								<div className="candidate-item-meta">
									{c.contextWindow && (
										<span className="spec-badge ctx" title={t("contextWindowTooltip")}>
											{c.contextWindow >= 1000000
												? `${Math.round(c.contextWindow / 1000000)}M`
												: `${Math.round(c.contextWindow / 1024)}K`}
										</span>
									)}
									{c.reasoning && (
										<span className="spec-badge reasoning" title={t("reasoningTooltip")}>
											<FiZap /> {t("reasoning")}
										</span>
									)}
									{c.input?.includes("image") && (
										<span className="spec-badge vision" title={t("visionTooltip")}>
											{t("vision")}
										</span>
									)}
								</div>
							</div>
						);
					})}
				</div>

				<div className="candidate-actions-footer">
					<span className="candidate-select-summary">
						{t("selectedCandidatesCount", { count: selectedIds.size, total: candidates.length })}
					</span>
					<div style={{ display: "flex", gap: 8 }}>
						<button type="button" className="btn" onClick={onClose}>
							{t("cancel")}
						</button>
						<button type="button" className="btn primary" disabled={selectedIds.size === 0} onClick={handleAdopt}>
							{t("adoptSelectedModels", { count: selectedIds.size })}
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}
