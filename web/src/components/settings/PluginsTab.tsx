import { useEffect, useState } from "react";
import {
	FiBox,
	FiExternalLink,
	FiFolder,
	FiGlobe,
	FiKey,
	FiPackage,
	FiPlus,
	FiRefreshCw,
	FiSearch,
	FiSliders,
	FiX,
} from "react-icons/fi";
import { useT } from "../../i18n";
import type {
	UiExtensionInfo,
	UiExtensionInventoryEntry,
	UiPluginCatalogEntry,
	UiPluginInfo,
	UiPluginUpdateInfo,
	UiSettingsState,
} from "../../types";
import type { UiSlotEntry } from "../../ui-slots";
import type { CatalogSyncState, PluginInstallInspectState, PluginJobState } from "../../chat/chat-types";
import { randomUuid } from "../../uuid";
import { InstalledPluginsPanel } from "../InstalledPluginsPanel";
import { PluginsMarketSection } from "./PluginsMarketSection";
import { OFFICIAL_PLUGIN_CATALOG_URL, OFFICIAL_PLUGINS_REPO_URL } from "./SettingsShared";

export interface PluginsTabProps {
	managed: boolean;
	settings: UiSettingsState;
	plugins: UiPluginInfo[];
	pluginCatalog: UiPluginCatalogEntry[];
	pluginUpdates: Record<string, UiPluginUpdateInfo>;
	pluginJobs: Record<string, PluginJobState>;
	pluginsEpoch: number;
	pluginGrants: Array<{ pluginId: string; paths: string[] }>;
	pluginPermissions: Array<{
		pluginId: string;
		family: "net" | "llm";
		session?: boolean;
		hosts?: string[];
		models?: string[];
		reason?: string;
	}>;
	installInspect: PluginInstallInspectState | null;
	catalogSync: CatalogSyncState | null;
	inventoryEntries: UiExtensionInventoryEntry[];
	pageEntries: UiSlotEntry[];
	installedPluginIds: Set<string>;
	hasBuiltinPluginUpdate: boolean;
	hasAnyPluginUpdate: boolean;
	togglePlugin: (p: UiPluginInfo) => void;
	toggleExtension: (e: UiExtensionInfo) => void;
	runTerminalCommand: (title: string, command: string) => void;
	runUninstall: (pkgName: string) => void;
	scrollToTop: () => void;
	appSend: (msg: any) => void;
}

export function PluginsTab({
	managed,
	settings,
	plugins,
	pluginCatalog,
	pluginUpdates,
	pluginJobs,
	pluginsEpoch,
	pluginGrants,
	pluginPermissions,
	installInspect,
	catalogSync,
	inventoryEntries,
	pageEntries,
	installedPluginIds,
	hasBuiltinPluginUpdate,
	hasAnyPluginUpdate,
	togglePlugin,
	toggleExtension,
	runTerminalCommand,
	runUninstall,
	scrollToTop,
	appSend,
}: PluginsTabProps) {
	const t = useT();
	const [pluginTab, setPluginTab] = useState<"installed" | "market">("installed");
	const [marketOrigin, setMarketOrigin] = useState<"official" | "community">("official");
	const pluginSub: "official" | "community" | "installed" = pluginTab === "installed" ? "installed" : marketOrigin;
	const [catBuild, setCatBuild] = useState(false);
	const [showCatSync, setShowCatSync] = useState(false);
	const [showCatAdd, setShowCatAdd] = useState(false);
	const [catalogSearch, setCatalogSearch] = useState("");
	const [confirmUiUninstall, setConfirmUiUninstall] = useState<string | null>(null);

	useEffect(() => {
		if (!confirmUiUninstall) return;
		const tm = setTimeout(() => setConfirmUiUninstall(null), 3000);
		return () => clearTimeout(tm);
	}, [confirmUiUninstall]);

	const runPluginJob = (action: "install" | "update" | "uninstall", id: string, source?: string, build?: boolean) => {
		appSend({
			type: "plugin_job",
			jobId: randomUuid(),
			action,
			id,
			...(source ? { source } : {}),
			...(action !== "uninstall" && (build ?? catBuild) ? { build: true } : {}),
		});
	};

	if (managed) {
		return (
			<div className="set-section">
				<div className="set-note">{t("updatesManaged")}</div>
			</div>
		);
	}

	const officialCount = pluginCatalog.filter(
		(e) => (e.origin ?? (e.builtin ? "builtin" : "custom")) !== "community",
	).length;
	const communityCount = pluginCatalog.filter(
		(e) => (e.origin ?? (e.builtin ? "builtin" : "custom")) === "community",
	).length;

	return (
		<div className="set-section">
			<div className="smart-market-head">
				<div className="smart-market-title">
					{pluginSub === "community" ? (
						<>
							<FiGlobe className="set-section-icon" />
							<span>{t("pluginCatalogTabCommunity")}</span>
							<span className="set-count">{communityCount}</span>
						</>
					) : pluginSub === "installed" ? (
						<>
							<FiBox className="set-section-icon" />
							<span>{t("pluginsInstalledTab")}</span>
							<span className="set-count">{plugins.length + settings.extensions.length}</span>
						</>
					) : (
						<>
							<FiPackage className="set-section-icon" />
							<span>{t("pluginMarket")}</span>
							<span className="set-count">{officialCount}</span>
						</>
					)}
				</div>
				<div className="smart-market-tools" style={{ display: pluginTab === "market" ? undefined : "none" }}>
					{pluginSub === "installed" ? null : (
						<>
							<button
								type="button"
								className="smart-tool-btn"
								title={t("pluginCatalogSyncHint")}
								onClick={() =>
									appSend({
										type: "plugin_catalog_sync",
										requestId: randomUuid(),
										source: OFFICIAL_PLUGIN_CATALOG_URL,
									})
								}
							>
								<FiRefreshCw />
								<span>{t("fileRefresh")}</span>
							</button>
							<button
								type="button"
								className={`smart-tool-btn${showCatSync ? " active" : ""}`}
								title={t("pluginCatalogSyncHint")}
								onClick={() => setShowCatSync((v) => !v)}
							>
								<FiSliders />
								<span>{t("pluginCatalogSync")}</span>
							</button>
							<button
								type="button"
								className={`smart-tool-btn${showCatAdd ? " active" : ""}`}
								title={t("pluginCatalogAddHint")}
								onClick={() => setShowCatAdd((v) => !v)}
							>
								<FiPlus />
								<span>{t("pluginCatalogAdd")}</span>
							</button>
							<label className="smart-build-toggle" title={t("pluginBuildHint")}>
								<input type="checkbox" checked={catBuild} onChange={(ev) => setCatBuild(ev.target.checked)} />
								<span>{t("pluginBuildSource")}</span>
							</label>
							<a
								href={OFFICIAL_PLUGINS_REPO_URL}
								target="_blank"
								rel="noreferrer noopener"
								className="smart-tool-link"
								title={t("pluginOfficialMarketHint")}
							>
								<FiExternalLink />
								<span>{t("pluginCatalogCommunitySubmit")}</span>
							</a>
						</>
					)}
				</div>
			</div>

			<div className="smart-filter-bar">
				<div className="smart-filter-tabs" role="tablist">
					<button
						type="button"
						role="tab"
						data-tab="installed"
						aria-selected={pluginTab === "installed"}
						className={`smart-tab-pill${pluginTab === "installed" ? " active" : ""}`}
						onClick={() => {
							setPluginTab("installed");
							scrollToTop();
						}}
					>
						{t("pluginsInstalledTab")}
						<span className="smart-pill-count">{plugins.length + settings.extensions.length}</span>
						{(hasBuiltinPluginUpdate || hasAnyPluginUpdate) && (
							<span className="update-dot" style={{ marginLeft: 4 }} />
						)}
					</button>
					<button
						type="button"
						role="tab"
						data-tab="market"
						aria-selected={pluginTab === "market"}
						className={`smart-tab-pill${pluginTab === "market" ? " active" : ""}`}
						onClick={() => {
							setPluginTab("market");
							scrollToTop();
						}}
					>
						{t("pluginMarket")}
						<span className="smart-pill-count">{officialCount + communityCount}</span>
					</button>
					{pluginTab === "market" && (
						<>
							<button
								type="button"
								role="tab"
								data-tab="official"
								aria-selected={marketOrigin === "official"}
								className={`smart-tab-pill${marketOrigin === "official" ? " active" : ""}`}
								onClick={() => {
									setMarketOrigin("official");
									scrollToTop();
								}}
							>
								{t("pluginCatalogTabBuiltin")}
								<span className="smart-pill-count">{officialCount}</span>
							</button>
							<button
								type="button"
								role="tab"
								data-tab="community"
								aria-selected={marketOrigin === "community"}
								className={`smart-tab-pill${marketOrigin === "community" ? " active" : ""}`}
								onClick={() => {
									setMarketOrigin("community");
									scrollToTop();
								}}
							>
								{t("pluginCatalogTabCommunity")}
								<span className="smart-pill-count">{communityCount}</span>
							</button>
						</>
					)}
				</div>

				<div className="smart-search-wrap" style={{ display: pluginTab === "market" ? undefined : "none" }}>
					<FiSearch className="smart-search-icon" />
					<input
						type="text"
						className="smart-search-input"
						placeholder={t("pluginCatalogSearchPlaceholder")}
						value={catalogSearch}
						onChange={(e) => setCatalogSearch(e.target.value)}
					/>
					{catalogSearch && (
						<button
							type="button"
							className="smart-search-clear"
							aria-label="Clear search"
							onClick={() => setCatalogSearch("")}
						>
							<FiX />
						</button>
					)}
				</div>
			</div>

			<PluginsMarketSection
				pluginSub={pluginSub}
				pluginTab={pluginTab}
				pluginCatalog={pluginCatalog}
				pluginUpdates={pluginUpdates}
				pluginJobs={pluginJobs}
				installedPluginIds={installedPluginIds}
				installInspect={installInspect}
				catalogSync={catalogSync}
				confirmUiUninstall={confirmUiUninstall}
				setConfirmUiUninstall={setConfirmUiUninstall}
				onPluginJob={runPluginJob}
				appSend={appSend}
				catBuild={catBuild}
				setCatBuild={setCatBuild}
				showCatSync={showCatSync}
				setShowCatSync={setShowCatSync}
				showCatAdd={showCatAdd}
				setShowCatAdd={setShowCatAdd}
				catalogSearch={catalogSearch}
				setCatalogSearch={setCatalogSearch}
			/>

			{pluginSub === "installed" && (
				<>
					<InstalledPluginsPanel
						plugins={plugins}
						extensions={settings.extensions ?? []}
						disabledPlugins={settings.disabledPlugins ?? []}
						disabledExtensions={settings.disabledExtensions ?? []}
						pluginUpdates={pluginUpdates}
						pluginJobs={pluginJobs}
						inventoryEntries={inventoryEntries}
						pageEntries={pageEntries}
						models={settings?.subagentModels ?? []}
						epoch={pluginsEpoch}
						onTogglePlugin={togglePlugin}
						onToggleExtension={toggleExtension}
						onUpdatePlugin={(id, source) => runPluginJob("update", id, source)}
						onUninstallPlugin={(id) => {
							setConfirmUiUninstall(null);
							runPluginJob("uninstall", id);
						}}
						onInstallExtension={(spec) => runTerminalCommand(t("pluginInstall"), `pi install npm:${spec}`)}
						onUninstallExtension={runUninstall}
					/>
					<div className="set-section" style={{ marginTop: 24 }}>
						<div className="set-section-title">
							<FiFolder className="set-section-icon" />
							{t("pluginGrantsTitle")}
							<span className="set-count">{pluginGrants.reduce((n, g) => n + g.paths.length, 0)}</span>
						</div>
						<div className="set-note">{t("pluginGrantsHint")}</div>
						{pluginGrants.length === 0 ? (
							<p className="set-empty">{t("pluginGrantsEmpty")}</p>
						) : (
							<div className="set-list">
								{pluginGrants.map((g) => (
									<div key={g.pluginId} className="set-grant-row">
										<div className="set-catalog-title">
											<span>{g.pluginId}</span>
										</div>
										{g.paths.map((p) => (
											<div key={p} className="set-grant-path">
												<span className="set-catalog-source">{p}</span>
												<button
													type="button"
													className="set-uninstall"
													onClick={() => appSend({ type: "plugin_path_revoke", pluginId: g.pluginId, path: p })}
												>
													{t("pluginGrantsRevoke")}
												</button>
											</div>
										))}
									</div>
								))}
							</div>
						)}
					</div>

					<div className="set-section" style={{ marginTop: 16 }}>
						<div className="set-section-title">
							<FiKey className="set-section-icon" />
							{t("pluginPermsTitle")}
							<span className="set-count">{pluginPermissions.length}</span>
						</div>
						<div className="set-note">{t("pluginPermsHint")}</div>
						{pluginPermissions.length === 0 ? (
							<p className="set-empty">{t("pluginPermsEmpty")}</p>
						) : (
							<div className="set-list">
								{pluginPermissions.map((g, i) => (
									<div key={`${g.pluginId}|${g.family}|${i}`} className="set-grant-row">
										<div className="set-catalog-title">
											<span>{g.pluginId}</span>
											<span className="set-catalog-source">
												{g.family === "net" ? t("pluginPermNet") : t("pluginPermLlm")}
												{g.session ? ` · ${t("pluginPermSession")}` : ""}
											</span>
										</div>
										{(g.hosts ?? []).map((h) => (
											<div key={h} className="set-grant-path">
												<span className="set-catalog-source">{h}</span>
												<button
													type="button"
													className="set-uninstall"
													onClick={() =>
														appSend({
															type: "plugin_permission_revoke",
															pluginId: g.pluginId,
															family: "net",
															host: h,
														})
													}
												>
													{t("pluginGrantsRevoke")}
												</button>
											</div>
										))}
										{(g.models ?? []).map((m) => (
											<div key={m} className="set-grant-path">
												<span className="set-catalog-source">{m}</span>
												<button
													type="button"
													className="set-uninstall"
													onClick={() =>
														appSend({
															type: "plugin_permission_revoke",
															pluginId: g.pluginId,
															family: "llm",
															model: m,
														})
													}
												>
													{t("pluginGrantsRevoke")}
												</button>
											</div>
										))}
										{!(g.hosts ?? []).length && !(g.models ?? []).length && (
											<div className="set-grant-path">
												<span className="set-catalog-source">{g.reason ?? t("pluginPermUnscoped")}</span>
												<button
													type="button"
													className="set-uninstall"
													onClick={() =>
														appSend({
															type: "plugin_permission_revoke",
															pluginId: g.pluginId,
															family: g.family,
														})
													}
												>
													{t("pluginGrantsRevoke")}
												</button>
											</div>
										)}
										{g.reason && ((g.hosts ?? []).length > 0 || (g.models ?? []).length > 0) && (
											<div className="set-note">{g.reason}</div>
										)}
									</div>
								))}
							</div>
						)}
					</div>
				</>
			)}
		</div>
	);
}
