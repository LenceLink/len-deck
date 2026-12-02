import { useEffect, useMemo, useState } from "react";
import {
	FiCheck,
	FiCpu,
	FiExternalLink,
	FiEye,
	FiGlobe,
	FiSearch,
	FiShare2,
	FiShoppingBag,
	FiX,
} from "react-icons/fi";
import { presetShowsSkillCatalog } from "../../../../server/tool-manager.js";
import { isZhLocale, useI18n, useT } from "../../i18n";
import { SKILL_MARKETS, type SkillMarketCategory } from "../../skill-catalog";
import type { UiSettingsState, UiSkillInfo } from "../../types";
import { HintTip } from "../HintTip";
import { FieldRow, type SettingsPatch, ToggleRow } from "./SettingsShared";

interface SkillsPanelProps {
	settings: UiSettingsState;
	isDsh: boolean;
	piPresetFiltering: boolean;
	piPresetId: string | null | undefined;
	piPresetName: string;
	fullTextSkills: Set<string>;
	setPartial: (patch: SettingsPatch) => void;
	onToggleSkillFullText: (name: string) => void;
	onInspectSkill: (skillName: string) => void;
}

const kbDraft = (bytes: number | undefined, fallback: number) => String(Math.round((bytes ?? fallback) / 1024));

export function SkillsPanel({
	settings,
	isDsh,
	piPresetFiltering,
	piPresetId,
	piPresetName,
	fullTextSkills,
	setPartial,
	onToggleSkillFullText,
	onInspectSkill,
}: SkillsPanelProps) {
	const t = useT();
	const { locale } = useI18n();
	const [skillSubTab, setSkillSubTab] = useState<"installed" | "market">("installed");
	const [skillMarketCategory, setSkillMarketCategory] = useState<SkillMarketCategory | "all">("all");
	const [skillMarketSearch, setSkillMarketSearch] = useState<string>("");
	const [copiedMarketId, setCopiedMarketId] = useState<string | null>(null);

	const [skillsMaxDescDraft, setSkillsMaxDescDraft] = useState<string>(String(settings?.skillsCatalogMaxDesc ?? 250));
	useEffect(() => {
		setSkillsMaxDescDraft(String(settings?.skillsCatalogMaxDesc ?? 250));
	}, [settings?.skillsCatalogMaxDesc]);
	const [skillsFileLimitDraft, setSkillsFileLimitDraft] = useState<string>(kbDraft(settings?.skillsMaxFileBytes, 8192));
	useEffect(() => {
		setSkillsFileLimitDraft(kbDraft(settings?.skillsMaxFileBytes, 8192));
	}, [settings?.skillsMaxFileBytes]);
	const [skillsFullTextBudgetDraft, setSkillsFullTextBudgetDraft] = useState<string>(
		kbDraft(settings?.skillsFullTextMaxBytes, 32768),
	);
	useEffect(() => {
		setSkillsFullTextBudgetDraft(kbDraft(settings?.skillsFullTextMaxBytes, 32768));
	}, [settings?.skillsFullTextMaxBytes]);

	const disabledSkills = new Set(settings.disabledSkills);
	const toggleSkill = (s: UiSkillInfo) => {
		const next = new Set(disabledSkills);
		if (next.has(s.name)) next.delete(s.name);
		else next.add(s.name);
		setPartial({ disabledSkills: [...next] });
	};

	const handleCopyMarketUrl = (id: string, url: string) => {
		navigator.clipboard.writeText(url).then(
			() => {
				setCopiedMarketId(id);
				setTimeout(() => setCopiedMarketId(null), 1500);
			},
			() => {},
		);
	};

	const filteredSkillMarkets = useMemo(() => {
		const q = skillMarketSearch.trim().toLowerCase();
		return SKILL_MARKETS.filter((item) => {
			if (skillMarketCategory !== "all" && item.category !== skillMarketCategory) {
				return false;
			}
			if (!q) return true;
			const matchName = item.name.toLowerCase().includes(q) || item.nameZh.toLowerCase().includes(q);
			const matchDesc = item.description.toLowerCase().includes(q) || item.descriptionZh.toLowerCase().includes(q);
			const matchUrl = item.url.toLowerCase().includes(q);
			const matchTags = item.tags?.some((tag) => tag.toLowerCase().includes(q));
			return matchName || matchDesc || matchUrl || matchTags;
		});
	}, [skillMarketCategory, skillMarketSearch]);

	const skillMarketCategoryBadge = (category: SkillMarketCategory | string) => {
		switch (category) {
			case "official":
				return t("skillCatOfficial");
			case "marketplace":
				return t("skillCatMarketplace");
			case "community":
				return t("skillCatCommunity");
			case "directory":
				return t("skillCatDirectory");
			default:
				return t("skillCatAll");
		}
	};

	return (
		<div className="set-section">
			<div className="set-section-title">
				<FiCpu className="set-section-icon" />
				{t("settingsSkills")}
				<HintTip text={`${t("skillFullTextLabel")}：${t("skillFullTextDesc")}`} />
				<span className="set-count">{settings.skills.length}</span>
			</div>

			<div className="mcp-tab-bar">
				<button
					type="button"
					className={`mcp-tab-btn${skillSubTab === "installed" ? " active" : ""}`}
					onClick={() => setSkillSubTab("installed")}
				>
					<FiCpu />
					<span>{t("skillTabInstalled")}</span>
					<span className="set-count">{settings.skills.length}</span>
				</button>
				<button
					type="button"
					className={`mcp-tab-btn${skillSubTab === "market" ? " active" : ""}`}
					onClick={() => setSkillSubTab("market")}
				>
					<FiShoppingBag />
					<span>{t("skillTabMarket")}</span>
					<span className="set-count">{SKILL_MARKETS.length}</span>
				</button>
			</div>

			{skillSubTab === "installed" && (
				<>
					{!isDsh && piPresetFiltering && !presetShowsSkillCatalog(piPresetId ?? undefined) && (
						<p className="set-catalog-hint warn">{t("skillsHiddenByPreset", { name: piPresetName })}</p>
					)}
					<div className="set-catalog-opts">
						<FieldRow
							label={t("skillsCatalogMaxDesc")}
							tip={t("skillsCatalogMaxDescTip")}
							htmlFor="skills-max-desc"
						>
							<input
								id="skills-max-desc"
								className="set-input"
								type="number"
								min={0}
								max={2000}
								step={50}
								value={skillsMaxDescDraft}
								onChange={(e) => setSkillsMaxDescDraft(e.target.value)}
								onBlur={() => {
									const raw = Math.floor(Number(skillsMaxDescDraft));
									const n = Number.isFinite(raw) && raw >= 0 ? raw : 250;
									setSkillsMaxDescDraft(String(n));
									if (n !== settings.skillsCatalogMaxDesc) {
										setPartial({ skillsCatalogMaxDesc: n });
									}
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") (e.target as HTMLInputElement).blur();
								}}
							/>
						</FieldRow>
						<FieldRow
							label={t("skillsMaxFileBytes")}
							tip={t("skillsMaxFileBytesTip")}
							htmlFor="skills-file-limit"
						>
							<input
								id="skills-file-limit"
								className="set-input"
								type="number"
								min={0}
								max={1024}
								step={1}
								value={skillsFileLimitDraft}
								onChange={(e) => setSkillsFileLimitDraft(e.target.value)}
								onBlur={() => {
									const kb = Math.floor(Number(skillsFileLimitDraft));
									const n = Number.isFinite(kb) && kb >= 0 ? kb : 8;
									setSkillsFileLimitDraft(String(n));
									if (n * 1024 !== settings.skillsMaxFileBytes) {
										setPartial({ skillsMaxFileBytes: n * 1024 });
									}
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") (e.target as HTMLInputElement).blur();
								}}
							/>
						</FieldRow>
						<FieldRow
							label={t("skillsFullTextMaxBytes")}
							tip={t("skillsFullTextMaxBytesTip")}
							htmlFor="skills-fulltext-budget"
						>
							<input
								id="skills-fulltext-budget"
								className="set-input"
								type="number"
								min={0}
								max={4096}
								step={4}
								value={skillsFullTextBudgetDraft}
								onChange={(e) => setSkillsFullTextBudgetDraft(e.target.value)}
								onBlur={() => {
									const kb = Math.floor(Number(skillsFullTextBudgetDraft));
									const n = Number.isFinite(kb) && kb >= 0 ? kb : 32;
									setSkillsFullTextBudgetDraft(String(n));
									if (n * 1024 !== settings.skillsFullTextMaxBytes) {
										setPartial({ skillsFullTextMaxBytes: n * 1024 });
									}
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") (e.target as HTMLInputElement).blur();
								}}
							/>
						</FieldRow>
						<ToggleRow
							title={t("skillsCatalogShowLocation")}
							tip={t("skillsCatalogShowLocationTip")}
							enabled={settings.skillsCatalogShowLocation ?? false}
							onToggle={() =>
								setPartial({
									skillsCatalogShowLocation: !(settings.skillsCatalogShowLocation ?? false),
								})
							}
						/>
					</div>
					{settings.skills.length === 0 ? (
						<div className="mcp-empty-card">
							<div className="mcp-empty-icon">
								<FiCpu />
							</div>
							<div className="mcp-empty-title">{isDsh ? t("dshSkillsNote") : t("noSkills")}</div>
							<div className="mcp-empty-desc">{t("skillEmptyDesc")}</div>
							<button type="button" className="mcp-goto-market-btn" onClick={() => setSkillSubTab("market")}>
								<FiShoppingBag />
								{t("skillBrowseMarket")}
							</button>
						</div>
					) : (
						<div className="set-list">
							{settings.skills.map((s) => {
								const isFull = fullTextSkills.has(s.name);
								return (
									<ToggleRow
										key={s.name}
										title={
											<span className="skill-row-title-wrap">
												<span className="skill-row-name">{s.name}</span>
												<span className="skill-row-inspect-hint" title={t("skillClickToInspect")}>
													<FiEye style={{ verticalAlign: "middle" }} />
												</span>
											</span>
										}
										subtitle={s.description}
										enabled={s.enabled}
										onToggle={() => toggleSkill(s)}
										onInfoClick={() => onInspectSkill(s.name)}
										infoTitle={t("skillClickToInspect")}
										action={
											<button
												type="button"
												className={`skill-fulltext-chip${isFull ? " on" : ""}`}
												title={t("skillFullTextDesc")}
												onClick={(e) => {
													e.stopPropagation();
													onToggleSkillFullText(s.name);
												}}
											>
												{isFull && <span className="skill-fulltext-check">✓</span>}
												{t("skillFullTextShort")}
											</button>
										}
									/>
								);
							})}
						</div>
					)}
				</>
			)}

			{skillSubTab === "market" && (
				<div className="skill-market-view">
					<div className="skill-market-notice">
						<FiShoppingBag className="skill-market-notice-icon" />
						<div className="skill-market-notice-content">
							<div className="skill-market-notice-title">{t("skillMarketNoticeTitle")}</div>
							<p className="skill-market-notice-desc">{t("skillMarketNoticeDesc")}</p>
						</div>
					</div>

					<div className="mcp-market-toolbar">
						<div className="mcp-search-wrap">
							<FiSearch className="mcp-search-icon" />
							<input
								type="text"
								className="set-input mcp-search-input"
								placeholder={t("skillMarketSearchPlaceholder")}
								value={skillMarketSearch}
								onChange={(e) => setSkillMarketSearch(e.target.value)}
							/>
							{skillMarketSearch && (
								<button type="button" className="mcp-search-clear" onClick={() => setSkillMarketSearch("")}>
									<FiX />
								</button>
							)}
						</div>
						<div className="mcp-category-chips">
							{[
								{ id: "all", label: t("skillCatAll") },
								{ id: "official", label: t("skillCatOfficial") },
								{ id: "marketplace", label: t("skillCatMarketplace") },
								{ id: "community", label: t("skillCatCommunity") },
								{ id: "directory", label: t("skillCatDirectory") },
							].map((cat) => (
								<button
									key={cat.id}
									type="button"
									className={`mcp-cat-chip${skillMarketCategory === cat.id ? " active" : ""}`}
									onClick={() => setSkillMarketCategory(cat.id as SkillMarketCategory | "all")}
								>
									{cat.label}
								</button>
							))}
						</div>
					</div>

					{filteredSkillMarkets.length === 0 ? (
						<div className="mcp-empty-card">
							<div className="mcp-empty-icon">
								<FiSearch />
							</div>
							<div className="mcp-empty-title">{t("skillMarketEmpty")}</div>
							<button
								type="button"
								className="mcp-mini-btn"
								onClick={() => {
									setSkillMarketSearch("");
									setSkillMarketCategory("all");
								}}
							>
								{t("skillMarketEmptyClear")}
							</button>
						</div>
					) : (
						<div className="mcp-market-grid">
							{filteredSkillMarkets.map((market) => {
								const descText = isZhLocale(locale) ? market.descriptionZh : market.description;
								const badgeText = isZhLocale(locale)
									? market.badgeZh || skillMarketCategoryBadge(market.category)
									: market.badge || skillMarketCategoryBadge(market.category);

								return (
									<div key={market.id} className="mcp-market-card skill-market-card">
										<div className="mcp-market-card-head">
											<div className="mcp-market-title-wrap">
												<span className="mcp-market-name">{market.name}</span>
												{isZhLocale(locale) && market.nameZh !== market.name && (
													<span className="mcp-market-subname">({market.nameZh})</span>
												)}
											</div>
											<span className="mcp-badge-official">{badgeText}</span>
										</div>

										<p className="mcp-market-desc">{descText}</p>

										<div className="skill-market-url-row" title={market.url}>
											<FiGlobe className="skill-market-url-icon" />
											<span className="skill-market-url-text">{market.url}</span>
										</div>

										{market.tags && market.tags.length > 0 && (
											<div className="skill-market-tags">
												{market.tags.map((tag) => (
													<span key={tag} className="skill-market-tag-chip">
														#{tag}
													</span>
												))}
											</div>
										)}

										<div className="skill-market-card-actions">
											<button
												type="button"
												className="skill-market-copy-btn"
												title={market.url}
												onClick={() => handleCopyMarketUrl(market.id, market.url)}
											>
												{copiedMarketId === market.id ? (
													<>
														<FiCheck />
														<span>{t("skillMarketCopied")}</span>
													</>
												) : (
													<>
														<FiShare2 />
														<span>{t("skillMarketCopyLink")}</span>
													</>
												)}
											</button>
											<a
												href={market.url}
												target="_blank"
												rel="noopener noreferrer"
												className="skill-market-open-btn"
												title={t("skillMarketVisit")}
											>
												<span>{t("skillMarketVisit")}</span>
												<FiExternalLink />
											</a>
										</div>
									</div>
								);
							})}
						</div>
					)}
				</div>
			)}
		</div>
	);
}
