import { useEffect, useState } from "react";
import {
	FiChevronDown,
	FiChevronUp,
	FiDownload,
	FiExternalLink,
	FiPlus,
	FiRefreshCw,
	FiSearch,
	FiSliders,
	FiTrash2,
	FiX,
} from "react-icons/fi";
import { isZhLocale, useI18n, useT } from "../../i18n";
import { PluginIcon } from "../../plugin-icon";
import type { UiPluginCatalogEntry, UiPluginUpdateInfo } from "../../types";
import type { CatalogSyncState, PluginInstallInspectState, PluginJobState } from "../../chat/chat-types";
import { randomUuid } from "../../uuid";
import {
	loadCatalogSyncRecent,
	OFFICIAL_PLUGIN_CATALOG_URL,
	OFFICIAL_PLUGINS_REPO_URL,
	pluginOfficialUrl,
	rememberCatalogSyncUrl,
} from "./SettingsShared";

export interface PluginsMarketSectionProps {
	pluginSub: "official" | "community" | "installed";
	pluginTab: "installed" | "market";
	pluginCatalog: UiPluginCatalogEntry[];
	pluginUpdates: Record<string, UiPluginUpdateInfo>;
	pluginJobs: Record<string, PluginJobState>;
	installedPluginIds: Set<string>;
	installInspect: PluginInstallInspectState | null;
	catalogSync: CatalogSyncState | null;
	confirmUiUninstall: string | null;
	setConfirmUiUninstall: (id: string | null) => void;
	onPluginJob: (action: "install" | "update" | "uninstall", id: string, source?: string, build?: boolean) => void;
	appSend: (msg: any) => void;
	catBuild: boolean;
	setCatBuild: (v: boolean) => void;
	showCatSync: boolean;
	setShowCatSync: (v: boolean | ((prev: boolean) => boolean)) => void;
	showCatAdd: boolean;
	setShowCatAdd: (v: boolean | ((prev: boolean) => boolean)) => void;
	catalogSearch: string;
	setCatalogSearch: (v: string) => void;
}

export function PluginsMarketSection({
	pluginSub,
	pluginTab,
	pluginCatalog,
	pluginUpdates,
	pluginJobs,
	installedPluginIds,
	installInspect,
	catalogSync,
	confirmUiUninstall,
	setConfirmUiUninstall,
	onPluginJob,
	appSend,
	catBuild,
	showCatSync,
	setShowCatSync,
	showCatAdd,
	setShowCatAdd,
	catalogSearch,
}: PluginsMarketSectionProps) {
	const t = useT();
	const { locale } = useI18n();
	const [catSource, setCatSource] = useState("");
	const [catId, setCatId] = useState("");
	const [catName, setCatName] = useState("");
	const [catDesc, setCatDesc] = useState("");
	const [catIcon, setCatIcon] = useState("");
	const [catSyncSource, setCatSyncSource] = useState("");
	const [catSyncInstall, setCatSyncInstall] = useState(false);
	const [catSyncReplace, setCatSyncReplace] = useState(false);
	const [catSyncReq, setCatSyncReq] = useState<string | null>(null);
	const [catSyncSent, setCatSyncSent] = useState("");
	const [catSyncRecent, setCatSyncRecent] = useState<string[]>(() => loadCatalogSyncRecent());
	const [expandedPluginId, setExpandedPluginId] = useState<string | null>(null);
	const [catInspectReq, setCatInspectReq] = useState("");

	useEffect(() => {
		const source = catSource.trim();
		if (!source) {
			setCatInspectReq("");
			return;
		}
		const timer = setTimeout(() => {
			const requestId = randomUuid();
			setCatInspectReq(requestId);
			appSend({
				type: "plugin_install_inspect",
				requestId,
				source,
				...(catId.trim() ? { explicitId: catId.trim() } : {}),
			});
		}, 500);
		return () => clearTimeout(timer);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [catSource, catId]);

	const catInspect =
		installInspect && installInspect.requestId === catInspectReq && installInspect.source === catSource.trim()
			? installInspect
			: null;
	const syncReceipt = catalogSync && catalogSync.requestId === catSyncReq ? catalogSync : null;
	const isSyncingCatalog = Boolean(catSyncReq && !syncReceipt);

	useEffect(() => {
		if (syncReceipt?.ok && catSyncSent) setCatSyncRecent(rememberCatalogSyncUrl(catSyncSent));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [syncReceipt?.requestId, syncReceipt?.ok]);

	const jobFor = (pluginId: string): PluginJobState | null => {
		let best: PluginJobState | null = null;
		for (const j of Object.values(pluginJobs ?? {})) {
			if (j.pluginId !== pluginId) continue;
			if (!best || j.startedAt >= best.startedAt) best = j;
		}
		return best;
	};

	const runCatalogSync = (source?: string) => {
		const src = (typeof source === "string" ? source : catSyncSource).trim() || OFFICIAL_PLUGIN_CATALOG_URL;
		const requestId = randomUuid();
		setCatSyncReq(requestId);
		setCatSyncSent(src);
		appSend({
			type: "plugin_catalog_sync",
			requestId,
			source: src,
			...(catSyncInstall ? { install: true } : {}),
			...(catSyncReplace ? { replace: true } : {}),
		});
	};

	const submitCatalogAdd = () => {
		const source = catSource.trim();
		if (!source) return;
		appSend({
			type: "plugin_catalog_add",
			entry: {
				source,
				...(catId.trim() ? { id: catId.trim() } : {}),
				...(catName.trim() ? { name: catName.trim() } : {}),
				...(catDesc.trim() ? { description: catDesc.trim() } : {}),
				...(catIcon.trim() ? { icon: catIcon.trim() } : {}),
			},
		});
		setCatSource("");
		setCatId("");
		setCatName("");
		setCatDesc("");
		setCatIcon("");
		setShowCatAdd(false);
	};

	const inspectHint = (r: PluginInstallInspectState | null) => {
		if (!r) return null;
		if (r.problem === "already-installed")
			return (
				<div className="set-catalog-hint warn" data-problem={r.problem}>
					{t("pluginInspectAlreadyInstalled", { id: r.suggestedId })}
				</div>
			);
		if (r.problem === "network")
			return (
				<div className="set-catalog-hint" data-problem={r.problem}>
					{t("pluginInspectNetwork")}
				</div>
			);
		if (r.problem === "invalid-spec")
			return (
				<div className="set-catalog-hint warn" data-problem={r.problem}>
					{t("pluginInspectInvalid")}
				</div>
			);
		if (r.problem === "not-found" || r.problem === "not-a-package" || r.problem === "not-a-bundle")
			return (
				<div className="set-catalog-hint warn" data-problem={r.problem}>
					{t("pluginInspectNotPlugin")}
				</div>
			);
		if (r.problem) return <div className="set-catalog-hint warn">{r.detail}</div>;
		if (!r.manifest) return null;
		return (
			<div className="set-catalog-hint ok" data-problem="ok">
				<span aria-hidden>✓ </span>
				{r.manifest.name ?? r.manifest.id ?? r.suggestedId}
				{r.manifest.version ? ` v${r.manifest.version}` : ""}
				{r.manifest.description ? ` · ${r.manifest.description}` : ""}
			</div>
		);
	};

	const renderJobStatus = (pluginId: string) => {
		const job = jobFor(pluginId);
		if (!job) return null;
		if (job.phase !== "done") {
			const last = job.lines[job.lines.length - 1] ?? "";
			return (
				<div className="set-catalog-job running" title={last}>
					<FiRefreshCw className="set-job-spin" />
					{t("pluginJobRunning")}
					<span className="set-catalog-job-line">{last}</span>
					<button
						type="button"
						className="set-job-cancel"
						onClick={() => appSend({ type: "plugin_job_cancel", jobId: job.jobId })}
					>
						{t("cancel")}
					</button>
				</div>
			);
		}
		if (job.ok) return <div className="set-catalog-job ok">✓ {t("pluginJobDone")}</div>;
		return (
			<div className="set-catalog-job error">
				<span>✗ {job.error || t("pluginJobFailed")}</span>
				{job.output ? <pre className="set-catalog-job-out">{job.output}</pre> : null}
			</div>
		);
	};

	const q = catalogSearch.trim().toLowerCase();
	const filteredCatalog = pluginCatalog.filter((e) => {
		const origin = e.origin ?? (e.builtin ? "builtin" : "custom");
		if (pluginSub === "community" ? origin !== "community" : origin === "community") return false;
		if (!q) return true;
		const name = (!isZhLocale(locale) && e.nameEn ? e.nameEn : e.name).toLowerCase();
		const desc = (!isZhLocale(locale) && e.descriptionEn ? e.descriptionEn : (e.description ?? "")).toLowerCase();
		return name.includes(q) || desc.includes(q) || e.id.toLowerCase().includes(q) || e.source.toLowerCase().includes(q);
	});

	return (
		<>
			{!showCatSync && syncReceipt && pluginSub !== "installed" && (
				<div className={`set-catalog-job ${syncReceipt.ok ? "ok" : "error"}`} style={{ marginTop: 8 }}>
					<span>
						{syncReceipt.ok
							? `✓ ${t("pluginCatalogSyncOk", { n: syncReceipt.entryCount ?? pluginCatalog.length })}`
							: `✗ ${syncReceipt.error || t("pluginJobFailed")}`}
					</span>
				</div>
			)}
			{pluginSub !== "installed" && showCatSync && (
				<div className="set-catalog-add">
					<div className="set-note">{t("pluginCatalogSyncHint")}</div>
					<input
						className="set-input"
						placeholder={t("pluginCatalogSyncSource")}
						value={catSyncSource}
						onChange={(ev) => setCatSyncSource(ev.target.value)}
						onKeyDown={(ev) => {
							if (ev.key === "Enter") runCatalogSync(catSyncSource);
						}}
					/>
					<label className="set-catalog-build" title={t("pluginCatalogSyncInstall")}>
						<input
							type="checkbox"
							checked={catSyncInstall}
							onChange={(ev) => setCatSyncInstall(ev.target.checked)}
						/>
						{t("pluginCatalogSyncInstall")}
					</label>
					<label className="set-catalog-build" title={t("pluginCatalogSyncReplace")}>
						<input
							type="checkbox"
							checked={catSyncReplace}
							onChange={(ev) => setCatSyncReplace(ev.target.checked)}
						/>
						{t("pluginCatalogSyncReplace")}
					</label>
					{catSyncRecent.length > 0 && (
						<div className="set-catalog-recent">
							<span className="set-catalog-recent-label">{t("pluginCatalogSyncRecent")}</span>
							{catSyncRecent.map((u) => (
								<button
									key={u}
									type="button"
									className="set-catalog-recent-item"
									title={u}
									onClick={() => {
										setCatSyncSource(u);
										runCatalogSync(u);
									}}
								>
									{u}
								</button>
							))}
						</div>
					)}
					<div className="set-catalog-add-actions">
						<button
							type="button"
							className="set-uninstall confirm"
							disabled={!catSyncSource.trim()}
							onClick={() => runCatalogSync(catSyncSource)}
						>
							{t("pluginCatalogSyncSubmit")}
						</button>
						<button type="button" className="set-uninstall" onClick={() => setShowCatSync(false)}>
							{t("cancel")}
						</button>
					</div>
					{syncReceipt &&
						(syncReceipt.ok ? (
							<div className="set-catalog-job ok">
								<span>
									✓ {t("pluginCatalogSyncOk", { n: syncReceipt.entryCount ?? 0 })}
									{syncReceipt.installed
										? ` · ${t("pluginCatalogSyncInstalled", {
												ok: syncReceipt.installed.filter((i) => i.ok).length,
												fail: syncReceipt.installed.filter((i) => !i.ok).length,
											})}`
										: null}
								</span>
								{syncReceipt.installed?.some((i) => !i.ok) && (
									<pre className="set-catalog-job-out">
										{syncReceipt.installed
											.filter((i) => !i.ok)
											.map((i) => `${i.id}：${i.error ?? "?"}`)
											.join("\n")}
									</pre>
								)}
							</div>
						) : (
							<div className="set-catalog-job error">
								<span>✗ {syncReceipt.error || t("pluginJobFailed")}</span>
							</div>
						))}
				</div>
			)}
			{pluginSub !== "installed" && showCatAdd && (
				<div className="set-catalog-add">
					<input
						className="set-input"
						placeholder={t("pluginCatalogSource")}
						value={catSource}
						onChange={(ev) => setCatSource(ev.target.value)}
					/>
					{inspectHint(catInspect)}
					<input
						className="set-input"
						placeholder={t("pluginCatalogId")}
						value={catId}
						onChange={(ev) => setCatId(ev.target.value)}
					/>
					<input
						className="set-input"
						placeholder={t("pluginCatalogName")}
						value={catName}
						onChange={(ev) => setCatName(ev.target.value)}
					/>
					<input
						className="set-input"
						placeholder={t("pluginCatalogIcon")}
						value={catIcon}
						onChange={(ev) => setCatIcon(ev.target.value)}
					/>
					<textarea
						className="set-input"
						rows={2}
						placeholder={t("pluginCatalogDesc")}
						value={catDesc}
						onChange={(ev) => setCatDesc(ev.target.value)}
					/>
					<div className="set-catalog-add-actions">
						<button
							type="button"
							className="set-uninstall confirm"
							disabled={!catSource.trim()}
							onClick={submitCatalogAdd}
						>
							{t("pluginCatalogAddSubmit")}
						</button>
						<button type="button" className="set-uninstall" onClick={() => setShowCatAdd(false)}>
							{t("cancel")}
						</button>
					</div>
				</div>
			)}
			{pluginTab === "market" && isSyncingCatalog && null}
			{pluginSub === "community" && (
				<div className="set-catalog-community-banner">
					<span>{t("pluginCatalogCommunityDesc")}</span>
					<a
						href={OFFICIAL_PLUGINS_REPO_URL}
						target="_blank"
						rel="noreferrer noopener"
						title={t("pluginCatalogCommunitySubmit")}
					>
						<FiExternalLink />
						{t("pluginCatalogCommunitySubmit")}
					</a>
				</div>
			)}
			{(pluginSub === "official" || pluginSub === "community") &&
				(pluginCatalog.length === 0 ? (
					<p className="set-empty">{t("noPluginCatalog")}</p>
				) : filteredCatalog.length === 0 ? (
					<p className="set-empty">
						{pluginSub === "community" ? t("pluginCatalogCommunityEmpty") : t("searchNoResults")}
					</p>
				) : (
					<div className="smart-plugin-list">
						{filteredCatalog.map((e) => {
							const origin = e.origin ?? (e.builtin ? "builtin" : "custom");
							const installed = installedPluginIds.has(e.id);
							const upd = pluginUpdates?.[e.id];
							const isUpdatable = installed && upd?.updatable === true;
							const isRunning = Boolean(jobFor(e.id) && jobFor(e.id)?.phase !== "done");
							const name = !isZhLocale(locale) && e.nameEn ? e.nameEn : e.name;
							const desc = !isZhLocale(locale) && e.descriptionEn ? e.descriptionEn : e.description;
							const isExpanded = expandedPluginId === e.id;

							return (
								<div key={e.id} className={`smart-plugin-row${isExpanded ? " expanded" : ""}`}>
									<div className="smart-row-wrapper">
										<div
											className="smart-row-main"
											onClick={() => setExpandedPluginId(isExpanded ? null : e.id)}
										>
											<div className="smart-plugin-icon">
												<PluginIcon icon={e.icon} iconSvg={e.iconSvg} />
											</div>
											<div className="smart-plugin-info">
												<div className="smart-plugin-title-row">
													<span className="smart-plugin-name">{name}</span>
													{origin === "community" && (
														<span className="smart-badge smart-badge-community">
															{t("pluginCatalogCommunity")}
														</span>
													)}
													{origin === "custom" && (
														<span className="smart-badge smart-badge-custom" title={t("pluginCatalogCustomHint")}>
															{t("pluginCatalogCustom")}
														</span>
													)}
													{isUpdatable && (
														<span
															className="smart-badge smart-badge-update"
															title={
																upd?.latestVersion
																	? `${upd?.version ?? ""} → v${upd.latestVersion}`
																	: (upd?.remoteSha ?? "")
															}
														>
															{t("pluginUpdateAvailableBadge")}
															{upd?.latestVersion ? ` v${upd.latestVersion}` : ""}
														</span>
													)}
													<span className="smart-plugin-source" title={e.source}>
														{e.source}
													</span>
												</div>
												<div className="smart-plugin-desc" title={desc}>
													{desc || e.id}
												</div>
											</div>
										</div>

										<div className="smart-plugin-actions">
											{pluginOfficialUrl(e) ? (
												<a
													href={pluginOfficialUrl(e)!}
													target="_blank"
													rel="noreferrer noopener"
													className="smart-icon-btn"
													title={t("pluginOfficialLinkHint")}
												>
													<FiExternalLink />
												</a>
											) : (
												<span className="smart-icon-slot" aria-hidden="true" />
											)}
											{installed ? (
												<>
													{isUpdatable && (
														<button
															type="button"
															className="smart-btn-action update"
															disabled={isRunning}
															title={
																upd?.latestVersion
																	? t("pluginUpdateAvailableDetail", { version: `v${upd.latestVersion}` })
																	: t("pluginUpdateHint")
															}
															onClick={() => onPluginJob("update", e.id, e.source, catBuild)}
														>
															<FiRefreshCw className={isRunning ? "set-job-spin" : ""} />
															<span>{isRunning ? t("pluginJobRunning") : t("pluginUpdate")}</span>
														</button>
													)}
													<button
														type="button"
														className={`smart-btn-action danger${
															confirmUiUninstall === e.id ? " confirming" : ""
														}`}
														disabled={isRunning}
														title={t("pluginUninstallHint")}
														onClick={() => {
															if (confirmUiUninstall === e.id) {
																setConfirmUiUninstall(null);
																onPluginJob("uninstall", e.id);
															} else setConfirmUiUninstall(e.id);
														}}
													>
														<FiTrash2 />
														<span>
															{confirmUiUninstall === e.id ? t("uninstallConfirm") : t("pluginUninstall")}
														</span>
													</button>
												</>
											) : (
												<button
													type="button"
													className="smart-btn-action install"
													title={t("pluginInstallHint")}
													disabled={isRunning}
													onClick={() => onPluginJob("install", e.id, e.source, catBuild)}
												>
													{isRunning ? (
														<>
															<FiRefreshCw className="set-job-spin" />
															<span>{t("pluginJobRunning")}</span>
														</>
													) : (
														<>
															<FiDownload />
															<span>{t("pluginInstall")}</span>
														</>
													)}
												</button>
											)}
											{origin === "custom" && !installed && (
												<button
													type="button"
													className="smart-icon-btn danger"
													title={t("pluginCatalogRemoveHint")}
													disabled={isRunning}
													onClick={() => appSend({ type: "plugin_catalog_remove", id: e.id })}
												>
													<FiX />
												</button>
											)}
											<button
												type="button"
												className="smart-expand-btn"
												title={isExpanded ? t("collapseSection") : t("expandSection")}
												aria-label={isExpanded ? t("collapseSection") : t("expandSection")}
												onClick={() => setExpandedPluginId(isExpanded ? null : e.id)}
											>
												{isExpanded ? <FiChevronUp /> : <FiChevronDown />}
											</button>
										</div>
									</div>

									{isExpanded && (
										<div className="smart-plugin-detail-panel">
											{desc && (
												<div className="smart-detail-desc">
													<strong>{t("pluginCatalogDesc")}：</strong>
													<p>{desc}</p>
												</div>
											)}
											<div className="smart-detail-meta">
												<span className="smart-detail-meta-item">
													<strong>ID：</strong> <code>{e.id}</code>
												</span>
												<span className="smart-detail-meta-item">
													<strong>{t("pluginCatalogSource")}：</strong> <code>{e.source}</code>
												</span>
											</div>
											{renderJobStatus(e.id)}
										</div>
									)}
								</div>
							);
						})}
					</div>
				))}
		</>
	);
}
