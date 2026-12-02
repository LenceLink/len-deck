import { useEffect, useMemo, useState } from "react";
import {
	FiAlertTriangle,
	FiCheck,
	FiChevronDown,
	FiChevronUp,
	FiCpu,
	FiExternalLink,
	FiEye,
	FiGlobe,
	FiPackage,
	FiPlus,
	FiRefreshCw,
	FiSearch,
	FiShare2,
	FiShoppingBag,
	FiTrash2,
	FiX,
} from "react-icons/fi";
import { presetShowsSkillCatalog } from "../../../../server/tool-manager.js";
import { formatBytes } from "../../format-bytes";
import { isZhLocale, useI18n, useT } from "../../i18n";
import { SKILL_MARKETS, type SkillMarketCategory } from "../../skill-catalog";
import type {
	DshMarketPlugin,
	DshPatchFileInfo,
	RemoteSkillSummary,
	UiSkillInfo,
	UiSettingsState,
} from "../../types";
import { appConfirm } from "../AppDialog";
import { HintTip } from "../HintTip";
import { FieldRow, type SettingsPatch, ToggleRow } from "./SettingsShared";

export interface SkillsExtensionsTabProps {
	tab: "skills" | "dsh-extensions";
	settings: UiSettingsState;
	engine: string;
	isDsh: boolean;
	isPi: boolean;
	piPresetFiltering: boolean;
	piPresetId: string | null | undefined;
	piPresetName: string;
	fullTextSkills: Set<string>;
	setPartial: (patch: SettingsPatch) => void;
	onToggleSkillFullText: (name: string) => void;
	onInspectSkill: (skillName: string) => void;
	chat: {
		dshPatches: { patchDir: string; files: DshPatchFileInfo[] } | null;
		dshMarket: {
			count: number;
			updated?: string;
			categories: Record<string, { en: string; zh: string }>;
			plugins: DshMarketPlugin[];
		} | null;
		skillMarketResult?: {
			ok: boolean;
			skills: RemoteSkillSummary[];
			repo: string;
			error?: string;
		} | null;
	};
	appSend: (msg: any) => void;
}

const kbDraft = (bytes: number | undefined, fallback: number) => String(Math.round((bytes ?? fallback) / 1024));

export function SkillsExtensionsTab({
	tab,
	settings,
	engine,
	isDsh,
	isPi,
	piPresetFiltering,
	piPresetId,
	piPresetName,
	fullTextSkills,
	setPartial,
	onToggleSkillFullText,
	onInspectSkill,
	chat,
	appSend,
}: SkillsExtensionsTabProps) {
	const t = useT();
	const { locale } = useI18n();
	const [skillSubTab, setSkillSubTab] = useState<"installed" | "market">("installed");
	const [skillMarketCategory, setSkillMarketCategory] = useState<SkillMarketCategory | "all">("all");
	const [skillMarketSearch, setSkillMarketSearch] = useState<string>("");
	const [copiedMarketId, setCopiedMarketId] = useState<string | null>(null);

	const [dshPatchInput, setDshPatchInput] = useState("");
	const [dshMarketSub, setDshMarketSub] = useState<"discover" | "installed">("discover");
	const [dshMarketSearch, setDshMarketSearch] = useState("");
	const [dshMarketCat, setDshMarketCat] = useState<string>("all");
	const [dshMarketPage, setDshMarketPage] = useState(1);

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
	const toggleSkillFullText = onToggleSkillFullText;
	const handleOpenSkillInspect = onInspectSkill;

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
		<>
{tab === "skills" && (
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
									onInfoClick={() => handleOpenSkillInspect(s.name)}
									infoTitle={t("skillClickToInspect")}
									action={
										<button
											type="button"
											className={`skill-fulltext-chip${isFull ? " on" : ""}`}
											title={t("skillFullTextDesc")}
											onClick={(e) => {
												e.stopPropagation();
												toggleSkillFullText(s.name);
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
)}

{tab === "dsh-extensions" && (
	<div className="set-section dsh-market-container">
		<div className="dsh-market-header">
			<div className="dsh-market-title-group">
				<div className="dsh-market-main-title">
					<FiPackage className="set-section-icon" />
					<span>{t("dshMarketTitle")}</span>
					<span className="dsh-market-version-tag">awesome-dsh-plugin</span>
					<HintTip text={t("dshPluginsDesc")} />
				</div>
				<div className="dsh-market-subtitle-row">
					<span>{t("dshMarketSubtitle")}</span>
					<a
						href="https://github.com/awesome-dsh-plugin/awesome-dsh-plugin"
						target="_blank"
						rel="noreferrer"
						className="dsh-market-submit-link"
					>
						{t("dshMarketSubmit")}
					</a>
				</div>
			</div>
			<div className="dsh-market-header-actions">
				<button
					type="button"
					className="set-uninstall"
					title={t("dshMarketRefresh")}
					onClick={() => {
						appSend({ type: "dsh_market_fetch", force: true });
						appSend({ type: "dsh_patches_list" });
					}}
				>
					<FiRefreshCw />
					{t("dshMarketRefresh")}
				</button>
				<button
					type="button"
					className="set-uninstall"
					title={t("dshPatchesRescanHint")}
					onClick={() => appSend({ type: "dsh_patches_rescan" })}
				>
					<FiRefreshCw />
					{t("dshPatchesRescan")}
				</button>
			</div>
		</div>

		<div className="dsh-market-tabs">
			<button
				type="button"
				className={`dsh-market-tab ${dshMarketSub === "discover" ? "active" : ""}`}
				onClick={() => setDshMarketSub("discover")}
			>
				{t("dshMarketTabDiscover")}
				{chat.dshMarket?.count ? (
					<span className="dsh-market-tab-badge">
						{chat.dshMarket.count >= 1000
							? `${(chat.dshMarket.count / 1000).toFixed(1)}k`
							: chat.dshMarket.count}
					</span>
				) : null}
			</button>
			<button
				type="button"
				className={`dsh-market-tab ${dshMarketSub === "installed" ? "active" : ""}`}
				onClick={() => setDshMarketSub("installed")}
			>
				{t("dshMarketTabInstalled")}
				<span className="dsh-market-tab-badge">{chat.dshPatches?.files.length ?? 0}</span>
			</button>
		</div>

		{dshMarketSub === "discover" && (
			<div className="dsh-market-discover">
				<div className="dsh-market-compat-banner">
					<FiAlertTriangle className="dsh-market-banner-icon" />
					<div className="dsh-market-banner-text">
						<strong>{t("dshMarketDisclaimerTitle")}</strong>：{t("dshMarketDisclaimerText")}
					</div>
				</div>

				<div className="dsh-market-search-box">
					<FiSearch className="dsh-market-search-icon" />
					<input
						type="text"
						className="dsh-market-search-input"
						placeholder={t("dshMarketSearchPlaceholder")}
						value={dshMarketSearch}
						onChange={(e) => {
							setDshMarketSearch(e.target.value);
							setDshMarketPage(1);
						}}
					/>
					{dshMarketSearch && (
						<button
							type="button"
							className="dsh-market-search-clear"
							onClick={() => {
								setDshMarketSearch("");
								setDshMarketPage(1);
							}}
						>
							<FiX />
						</button>
					)}
				</div>

				<div className="dsh-market-cats">
					<button
						type="button"
						className={`dsh-market-cat-chip ${dshMarketCat === "all" ? "active" : ""}`}
						onClick={() => {
							setDshMarketCat("all");
							setDshMarketPage(1);
						}}
					>
						{t("dshMarketAll")} ({chat.dshMarket?.plugins.length ?? 0})
					</button>
					{Object.entries(chat.dshMarket?.categories ?? {}).map(([catKey, catNames]) => {
						const isZh = isZhLocale(locale);
						const label = isZh ? catNames.zh || catNames.en : catNames.en || catNames.zh;
						return (
							<button
								key={catKey}
								type="button"
								className={`dsh-market-cat-chip ${dshMarketCat === catKey ? "active" : ""}`}
								onClick={() => {
									setDshMarketCat(catKey);
									setDshMarketPage(1);
								}}
							>
								{label}
							</button>
						);
					})}
				</div>

				{(() => {
					const allPlugins = chat.dshMarket?.plugins ?? [];
					const q = dshMarketSearch.trim().toLowerCase();
					const installedIds = new Set(
						(chat.dshPatches?.files ?? []).map((f) =>
							f.name.replace(/\.ya?ml(\.disabled)?$/i, "").toLowerCase(),
						),
					);

					const filtered = allPlugins.filter((p) => {
						if (dshMarketCat !== "all" && p.category !== dshMarketCat) return false;
						if (!q) return true;
						const descZh = p.description?.zh?.toLowerCase() ?? "";
						const descEn = p.description?.en?.toLowerCase() ?? "";
						return (
							p.name.toLowerCase().includes(q) ||
							(p.owner?.toLowerCase().includes(q) ?? false) ||
							(p.npm?.toLowerCase().includes(q) ?? false) ||
							descZh.includes(q) ||
							descEn.includes(q)
						);
					});

					const PAGE_SIZE = 16;
					const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
					const currentPage = Math.min(Math.max(1, dshMarketPage), totalPages);
					const pagePlugins = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

					const formatCount = (n?: number) => {
						if (!n) return "0";
						return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
					};
					const isZh = isZhLocale(locale);

					return (
						<>
							<div className="dsh-market-grid">
								{pagePlugins.map((p) => {
									const cleanId = p.name.replace(/^dsh-plugin-|^dsh-/, "").toLowerCase();
									const isInstalled = installedIds.has(p.name.toLowerCase()) || installedIds.has(cleanId);
									const catInfo = p.category ? chat.dshMarket?.categories?.[p.category] : undefined;
									const catLabel = catInfo
										? isZh
											? catInfo.zh || catInfo.en
											: catInfo.en || catInfo.zh
										: p.category;
									const desc = isZh
										? p.description?.zh || p.description?.en || ""
										: p.description?.en || p.description?.zh || "";

									const isWebUiPlugin =
										p.category === "ui" ||
										p.category === "theme" ||
										p.name.includes("-ui") ||
										p.name.includes("-sidebar") ||
										p.name.includes("theme");

									return (
										<div className="dsh-market-card" key={`${p.owner ?? ""}/${p.name}`}>
											<div className="dsh-market-card-top">
												<div className="dsh-market-card-title-wrap">
													{p.url ? (
														<a
															href={p.url}
															target="_blank"
															rel="noreferrer"
															className="dsh-market-card-title"
														>
															{p.name}
															<FiExternalLink className="dsh-market-ext-icon" />
														</a>
													) : (
														<span className="dsh-market-card-title">{p.name}</span>
													)}
												</div>
												{isInstalled ? (
													<button
														type="button"
														className="dsh-market-install-btn installed"
														onClick={() => setDshMarketSub("installed")}
													>
														<FiCheck />
														{t("dshMarketInstalled")}
													</button>
												) : (
													<button
														type="button"
														className="dsh-market-install-btn"
														onClick={() =>
															appSend({
																type: "dsh_patch_install",
																spec: p.npm || p.name,
																id: cleanId || p.name,
															})
														}
													>
														{t("dshMarketInstall")}
													</button>
												)}
											</div>

											<div className="dsh-market-card-meta">
												{p.owner && (
													<span className="dsh-market-author">
														<img
															src={`https://github.com/${p.owner}.png?size=32`}
															alt={p.owner}
															className="dsh-market-avatar"
															loading="lazy"
															onError={(e) => {
																(e.currentTarget as HTMLImageElement).style.display = "none";
															}}
														/>
														{p.owner}
													</span>
												)}
												{p.version && <span>· v{p.version}</span>}
												{typeof p.downloads === "number" && p.downloads > 0 && (
													<span>· ↓ {formatCount(p.downloads)}</span>
												)}
												{typeof p.stars === "number" && p.stars > 0 && (
													<span>· ★ {formatCount(p.stars)}</span>
												)}
											</div>

											<p className="dsh-market-card-desc" title={desc}>
												{desc}
											</p>

											<div className="dsh-market-card-tags">
												{catLabel && <span className="dsh-market-tag">{catLabel}</span>}
												{isWebUiPlugin && (
													<span className="dsh-market-tag webui-warn" title={t("dshMarketWebuiWarn")}>
														⚠️ {t("dshMarketWebuiTag")}
													</span>
												)}
												{(p.capabilities ?? []).slice(0, 3).map((cap) => (
													<span className="dsh-market-tag cap" key={cap}>
														{cap}
													</span>
												))}
											</div>
										</div>
									);
								})}
							</div>

							{totalPages > 1 && (
								<div className="dsh-market-pagination">
									<span className="dsh-market-page-info">
										{t("dshMarketPageInfo")
											.replace("{page}", String(currentPage))
											.replace("{total}", String(totalPages))
											.replace("{count}", String(filtered.length))}
									</span>
									<div className="dsh-market-page-btns">
										<button
											type="button"
											className="dsh-market-page-btn"
											disabled={currentPage <= 1}
											onClick={() => setDshMarketPage((p) => Math.max(1, p - 1))}
										>
											{t("dshMarketPrevPage")}
										</button>
										{Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
											let pageNum = i + 1;
											if (totalPages > 5 && currentPage > 3) {
												pageNum = Math.min(currentPage - 2 + i, totalPages - 4 + i);
											}
											return (
												<button
													key={pageNum}
													type="button"
													className={`dsh-market-page-btn ${pageNum === currentPage ? "active" : ""}`}
													onClick={() => setDshMarketPage(pageNum)}
												>
													{pageNum}
												</button>
											);
										})}
										<button
											type="button"
											className="dsh-market-page-btn"
											disabled={currentPage >= totalPages}
											onClick={() => setDshMarketPage((p) => Math.min(totalPages, p + 1))}
										>
											{t("dshMarketNextPage")}
										</button>
									</div>
								</div>
							)}
						</>
					);
				})()}
			</div>
		)}

		{dshMarketSub === "installed" && (
			<div className="dsh-market-installed">
				<div className="dsh-patch-install-bar">
					<input
						type="text"
						className="dsh-patch-input"
						placeholder={t("dshPatchSpecPlaceholder")}
						value={dshPatchInput}
						onChange={(e) => setDshPatchInput(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && dshPatchInput.trim()) {
								appSend({ type: "dsh_patch_install", spec: dshPatchInput.trim() });
								setDshPatchInput("");
							}
						}}
					/>
					<button
						type="button"
						className="set-save-btn dsh-patch-add-btn"
						disabled={!dshPatchInput.trim()}
						onClick={() => {
							if (dshPatchInput.trim()) {
								appSend({ type: "dsh_patch_install", spec: dshPatchInput.trim() });
								setDshPatchInput("");
							}
						}}
					>
						<FiPlus />
						{t("dshPatchAdd")}
					</button>
				</div>
				{(chat.dshPatches?.files.length ?? 0) === 0 ? (
					<p className="set-empty">{t("dshPatchesEmpty")}</p>
				) : (
					<div className="set-list">
						{chat.dshPatches!.files.map((f) => {
							const displayName = f.name.replace(/\.disabled$/, "");
							return (
								<div className="set-row dsh-patch-row" key={f.name}>
									<div className="set-row-info">
										<div className="set-row-name dsh-patch-name">
											<span>{displayName}</span>
											<span className={`dsh-patch-badge ${f.disabled ? "disabled" : "active"}`}>
												{f.disabled ? t("dshPatchDisabled") : t("dshPatchActive")}
											</span>
										</div>
										<div className="set-row-desc">
											{f.name} · {formatBytes(f.size)} · {new Date(f.mtimeMs).toLocaleString()}
										</div>
									</div>
									<div className="dsh-patch-actions">
										<button
											type="button"
											className={`dsh-patch-toggle ${f.disabled ? "off" : "on"}`}
											title={f.disabled ? t("dshPatchToggleOn") : t("dshPatchToggleOff")}
											onClick={() =>
												appSend({
													type: "dsh_patch_toggle",
													name: f.name,
													enabled: !!f.disabled,
												})
											}
										>
											{f.disabled ? t("dshPatchToggleOn") : t("dshPatchToggleOff")}
										</button>
										<button
											type="button"
											className="set-uninstall"
											title={t("dshPatchDeleteConfirm")}
											onClick={async () => {
												if (await appConfirm(t("dshPatchDeleteConfirm"), { danger: true })) {
													appSend({ type: "dsh_patch_delete", name: f.name });
												}
											}}
										>
											<FiTrash2 />
										</button>
									</div>
								</div>
							);
						})}
					</div>
				)}
				<p className="set-hint">
					{t("dshPatchesPath")} {chat.dshPatches?.patchDir ?? ""}
				</p>
			</div>
		)}
	</div>
)}

		</>
	);
}
