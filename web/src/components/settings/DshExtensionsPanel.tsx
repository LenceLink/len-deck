import { useState } from "react";
import {
	FiAlertTriangle,
	FiCheck,
	FiExternalLink,
	FiPackage,
	FiPlus,
	FiRefreshCw,
	FiSearch,
	FiTrash2,
	FiX,
} from "react-icons/fi";
import { formatBytes } from "../../format-bytes";
import { isZhLocale, useI18n, useT } from "../../i18n";
import type { DshMarketPlugin, DshPatchFileInfo } from "../../types";
import { appConfirm } from "../AppDialog";
import { HintTip } from "../HintTip";

interface DshExtensionsPanelProps {
	dshPatches: { patchDir: string; files: DshPatchFileInfo[] } | null;
	dshMarket: {
		count: number;
		updated?: string;
		categories: Record<string, { en: string; zh: string }>;
		plugins: DshMarketPlugin[];
	} | null;
	appSend: (msg: any) => void;
}

export function DshExtensionsPanel({ dshPatches, dshMarket, appSend }: DshExtensionsPanelProps) {
	const t = useT();
	const { locale } = useI18n();
	const [dshPatchInput, setDshPatchInput] = useState("");
	const [dshMarketSub, setDshMarketSub] = useState<"discover" | "installed">("discover");
	const [dshMarketSearch, setDshMarketSearch] = useState("");
	const [dshMarketCat, setDshMarketCat] = useState<string>("all");
	const [dshMarketPage, setDshMarketPage] = useState(1);

	const allPlugins = dshMarket?.plugins ?? [];
	const q = dshMarketSearch.trim().toLowerCase();
	const installedIds = new Set(
		(dshPatches?.files ?? []).map((f) => f.name.replace(/\.ya?ml(\.disabled)?$/i, "").toLowerCase()),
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
	const formatCount = (n?: number) => (!n ? "0" : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
	const isZh = isZhLocale(locale);

	return (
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
					{dshMarket?.count ? (
						<span className="dsh-market-tab-badge">
							{dshMarket.count >= 1000 ? `${(dshMarket.count / 1000).toFixed(1)}k` : dshMarket.count}
						</span>
					) : null}
				</button>
				<button
					type="button"
					className={`dsh-market-tab ${dshMarketSub === "installed" ? "active" : ""}`}
					onClick={() => setDshMarketSub("installed")}
				>
					{t("dshMarketTabInstalled")}
					<span className="dsh-market-tab-badge">{dshPatches?.files.length ?? 0}</span>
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
							{t("dshMarketAll")} ({allPlugins.length})
						</button>
						{Object.entries(dshMarket?.categories ?? {}).map(([catKey, catNames]) => {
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

					<div className="dsh-market-grid">
						{pagePlugins.map((p) => {
							const cleanId = p.name.replace(/^dsh-plugin-|^dsh-/, "").toLowerCase();
							const isInstalled = installedIds.has(p.name.toLowerCase()) || installedIds.has(cleanId);
							const catInfo = p.category ? dshMarket?.categories?.[p.category] : undefined;
							const catLabel = catInfo ? (isZh ? catInfo.zh || catInfo.en : catInfo.en || catInfo.zh) : p.category;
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
					{(dshPatches?.files.length ?? 0) === 0 ? (
						<p className="set-empty">{t("dshPatchesEmpty")}</p>
					) : (
						<div className="set-list">
							{dshPatches!.files.map((f) => {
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
						{t("dshPatchesPath")} {dshPatches?.patchDir ?? ""}
					</p>
				</div>
			)}
		</div>
	);
}
