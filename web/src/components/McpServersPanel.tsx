import "../styles/plugins.css";
import { useEffect, useMemo, useState } from "react";
import { randomUuid } from "../uuid";
import {
	FiAlertTriangle,
	FiCheck,
	FiChevronDown,
	FiChevronUp,
	FiEdit2,
	FiExternalLink,
	FiFolder,
	FiGlobe,
	FiLayers,
	FiPlus,
	FiRefreshCw,
	FiServer,
	FiShoppingBag,
	FiTerminal,
	FiTrash2,
	FiX,
} from "react-icons/fi";
import { appSend, useAppGlobals } from "../app-globals";
import { CopyButton } from "./copy-button";
import { HintTip } from "./HintTip";
import { isZhLocale, useI18n, useT } from "../i18n";
import type { McpEngineId, McpExposure, McpScope, UiMcpServer, UiMcpToolInfo, UiSettingsState } from "../types";
import { MCP_MARKETS } from "../mcp-catalog";
import {
	createMcpDraft,
	getMcpServerDisplayState,
	MCP_ENGINE_CAPABILITIES,
	serializeMcpDraft,
	type McpDraft,
} from "../mcp-server-draft";
import { McpMarketView } from "./settings/McpMarketView";

/** 下拉里可选的服务器默认暴露方式：空串 = 不写字段（pi 的 codemode 缺省）。 */
type McpExposureChoice = "" | Exclude<McpExposure, "codemode">;

function exposureChoice(server: UiMcpServer | undefined): McpExposureChoice {
	const exposure = server?.exposure;
	return exposure === "direct" || exposure === "deferred" || exposure === "hidden" ? exposure : "";
}

export interface McpServersPanelProps {
	settings: UiSettingsState;
	chat?: {
		mcpOAuthResult?: Extract<import("../types").ServerMessage, { type: "mcp_oauth_result" }> | null;
		mcpMarketResult?: {
			ok: boolean;
			servers?: unknown[];
			total?: number;
			source?: string;
			error?: string;
		} | null;
	};
}

interface McpPresetTemplate {
	id: string;
	label: string;
	description: string;
	transport: "stdio" | "http";
	command?: string;
	args?: string[];
	env?: Array<{ key: string; value: string }>;
	url?: string;
}

const MCP_PRESETS: McpPresetTemplate[] = [
	{
		id: "custom",
		label: "mcpPresetCustom",
		description: "mcpPresetCustomDesc",
		transport: "stdio",
	},
	{
		id: "filesystem",
		label: "mcpPresetFilesystem",
		description: "mcpPresetFilesystemDesc",
		transport: "stdio",
		command: "npx",
		args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
	},
	{
		id: "fetch",
		label: "mcpPresetFetch",
		description: "mcpPresetFetchDesc",
		transport: "stdio",
		command: "uvx",
		args: ["mcp-server-fetch"],
	},
	{
		id: "memory",
		label: "mcpPresetMemory",
		description: "mcpPresetMemoryDesc",
		transport: "stdio",
		command: "npx",
		args: ["-y", "@modelcontextprotocol/server-memory"],
	},
	{
		id: "github",
		label: "mcpPresetGithub",
		description: "mcpPresetGithubDesc",
		transport: "stdio",
		command: "npx",
		args: ["-y", "@modelcontextprotocol/server-github"],
		env: [{ key: "GITHUB_PERSONAL_ACCESS_TOKEN", value: "" }],
	},
	{
		id: "sqlite",
		label: "mcpPresetSqlite",
		description: "mcpPresetSqliteDesc",
		transport: "stdio",
		command: "uvx",
		args: ["mcp-server-sqlite", "--db-path", "./app.db"],
	},
];

export function McpServersPanel({ settings, chat }: McpServersPanelProps) {
	const t = useT();
	const [login, setLogin] = useState<{ reqId: string; name: string } | null>(null);
	const [redirectUrl, setRedirectUrl] = useState("");
	const [finishing, setFinishing] = useState(false);
	const result = chat?.mcpOAuthResult?.reqId === login?.reqId ? chat?.mcpOAuthResult : null;
	useEffect(() => {
		if (!login) return;
		return () => {
			appSend({ type: "mcp_oauth_cancel", reqId: login.reqId });
		};
	}, [login]);
	useEffect(() => {
		if (!login || !result?.id || result.status !== "pending") return;
		const id = result.id;
		const timer = window.setInterval(() => appSend({ type: "mcp_oauth_status", reqId: login.reqId, id }), 1500);
		return () => window.clearInterval(timer);
	}, [login, result?.id, result?.status]);
	useEffect(() => {
		if (result?.status === "complete" || result?.status === "error" || result?.error) {
			setFinishing(false);
			setRedirectUrl("");
		}
	}, [result]);
	const closeLogin = () => {
		setLogin(null);
		setRedirectUrl("");
		setFinishing(false);
	};
	const startLogin = (server: UiMcpServer) => {
		const reqId = randomUuid();
		setLogin({ reqId, name: server.name });
		setRedirectUrl("");
		setFinishing(false);
		appSend({ type: "mcp_oauth_start", reqId, name: server.name, scope: server.scope });
	};
	const { locale } = useI18n();
	const { engine: activeSessionEngine } = useAppGlobals();
	const [viewMode, setViewMode] = useState<"configured" | "market">("configured");
	const [engineFilter, setEngineFilter] = useState<McpEngineId>(() =>
		activeSessionEngine?.startsWith("agy") ? "agy" : "pi",
	);
	const [scopeFilter, setScopeFilter] = useState<"all" | McpScope>("all");
	const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
	const [reloading, setReloading] = useState(false);
	const [draft, setDraft] = useState<McpDraft | null>(null);
	const [draftExposure, setDraftExposure] = useState<McpExposureChoice>("");
	const [deleteConfirm, setDeleteConfirm] = useState<{ name: string; scope: McpScope; engine: McpEngineId } | null>(
		null,
	);
	const [selectedPresetId, setSelectedPresetId] = useState<string>("custom");

	const servers: UiMcpServer[] = settings.mcpServers ?? [];
	const globalPath = settings.mcpGlobalConfigPath || "";
	const projectPath = settings.mcpProjectConfigPath || "";
	const agyPath = settings.agyMcpConfigPath || "";

	const piCount = useMemo(() => servers.filter((s) => (s.engine ?? "pi") === "pi").length, [servers]);
	const agyCount = useMemo(() => servers.filter((s) => s.engine === "agy").length, [servers]);
	const activeCap = MCP_ENGINE_CAPABILITIES[engineFilter];
	const draftCap = draft ? MCP_ENGINE_CAPABILITIES[draft.engine] : activeCap;
	const engineServers = useMemo(
		() => servers.filter((s) => (s.engine ?? "pi") === engineFilter),
		[servers, engineFilter],
	);
	const filteredServers = useMemo(() => {
		if (!activeCap.supportsProjectScope || scopeFilter === "all") return engineServers;
		return engineServers.filter((s) => s.scope === scopeFilter);
	}, [engineServers, activeCap.supportsProjectScope, scopeFilter]);

	const globalCount = useMemo(() => engineServers.filter((s) => s.scope === "global").length, [engineServers]);
	const projectCount = useMemo(() => engineServers.filter((s) => s.scope === "project").length, [engineServers]);

	const handleReload = () => {
		setReloading(true);
		appSend({ type: "reload_mcp", engine: engineFilter });
		setTimeout(() => setReloading(false), 800);
	};

	const handleToggle = (s: UiMcpServer) => {
		appSend({
			type: "toggle_mcp_server",
			name: s.name,
			scope: s.scope,
			enabled: !s.enabled,
			engine: s.engine ?? "pi",
		});
	};

	const handleDelete = (name: string, scope: McpScope, engine: McpEngineId) => {
		appSend({
			type: "delete_mcp_server",
			name,
			scope,
			engine,
		});
		setDeleteConfirm(null);
	};

	const toggleToolsExpand = (key: string) => {
		setExpandedTools((prev) => ({ ...prev, [key]: !prev[key] }));
	};

	const openNewServerModal = (scope: McpScope = "global", presetId = "custom") => {
		const preset = MCP_PRESETS.find((p) => p.id === presetId) || MCP_PRESETS[0];
		setSelectedPresetId(preset.id);
		setDraftExposure("");
		setDraft({
			name: preset.id === "custom" ? "" : preset.id,
			scope: engineFilter === "agy" ? "global" : scope,
			engine: engineFilter,
			transport: preset.transport,
			command: preset.command ?? "",
			args: [...(preset.args ?? [])],
			cwd: "",
			env: preset.env ? [...preset.env] : [],
			url: preset.url ?? "",
			headers: [],
			timeout: "",
			description: "",
			enabled: true,
			isNew: true,
		});
	};

	const openEditServerModal = (s: UiMcpServer) => {
		setSelectedPresetId("custom");
		setDraftExposure(exposureChoice(s));
		setDraft(createMcpDraft(s));
	};

	const handleApplyPreset = (presetId: string) => {
		setSelectedPresetId(presetId);
		const preset = MCP_PRESETS.find((p) => p.id === presetId);
		if (!preset || !draft) return;
		if (presetId === "custom") return;
		setDraft((d) => {
			if (!d) return null;
			return {
				...d,
				name: d.name ? d.name : preset.id,
				transport: preset.transport,
				command: preset.command ?? d.command,
				args: preset.args ? [...preset.args] : d.args,
				env: preset.env ? [...preset.env] : d.env,
				url: preset.url ?? d.url,
			};
		});
	};

	const handleSaveDraft = () => {
		if (!draft) return;
		const name = draft.name.trim();
		if (!name) return;

		// exposure 仅支持该能力的引擎附带：空串交给服务端删掉该字段。
		const base = serializeMcpDraft(draft);
		const server = draftCap.supportsExposure ? { ...base, exposure: draftExposure || null } : base;

		appSend({
			type: "save_mcp_server",
			server,
			prevName: draft.isNew ? undefined : draft.prevName,
			prevScope: draft.isNew ? undefined : draft.prevScope,
		});

		setDraft(null);
	};

	return (
		<div className="set-section mcp-section">
			<div className="set-section-title">
				<FiServer className="set-section-icon" />
				{t("settingsMcp")}
				<HintTip text={t("settingsMcpDesc")} />
				<span className="set-count">{servers.length}</span>
				<div className="mcp-title-actions">
					<button
						type="button"
						className={`set-save-btn mcp-reload-btn${reloading ? " spinning" : ""}`}
						title={activeCap.supportsLiveReload ? t("mcpReload") : isZhLocale(locale) ? "刷新配置" : "Refresh Config"}
						onClick={handleReload}
					>
						<FiRefreshCw />
						<span>
							{activeCap.supportsLiveReload ? t("mcpReload") : isZhLocale(locale) ? "刷新配置" : "Refresh Config"}
						</span>
					</button>
					<button
						type="button"
						className="set-save-btn mcp-add-btn"
						title={t("mcpAddServer")}
						onClick={() => openNewServerModal(scopeFilter === "project" ? "project" : "global")}
					>
						<FiPlus />
						<span>{t("mcpAddServer")}</span>
					</button>
				</div>
			</div>

			<div className="mcp-tab-bar">
				<button
					type="button"
					className={`mcp-tab-btn${viewMode === "configured" ? " active" : ""}`}
					onClick={() => setViewMode("configured")}
				>
					<FiServer />
					<span>{t("mcpTabConfigured")}</span>
					<span className="set-count">{servers.length}</span>
				</button>
				<button
					type="button"
					className={`mcp-tab-btn${viewMode === "market" ? " active" : ""}`}
					onClick={() => setViewMode("market")}
				>
					<FiShoppingBag />
					<span>{t("mcpTabMarket")}</span>
					<span className="set-count">{MCP_MARKETS.length}</span>
				</button>
			</div>

			{viewMode === "configured" && (
				<>
					<div className="mcp-meta-card">
						<div className="mcp-scope-filter">
							<button
								type="button"
								className={`mcp-scope-btn${engineFilter === "pi" ? " active" : ""}`}
								onClick={() => setEngineFilter("pi")}
							>
								pi
								<span className="mcp-filter-count">{piCount}</span>
							</button>
							<button
								type="button"
								className={`mcp-scope-btn${engineFilter === "agy" ? " active" : ""}`}
								onClick={() => setEngineFilter("agy")}
							>
								agy
								<span className="mcp-filter-count">{agyCount}</span>
							</button>
						</div>
						{activeCap.supportsProjectScope && (
							<div className="mcp-scope-filter">
								<button
									type="button"
									className={`mcp-scope-btn${scopeFilter === "all" ? " active" : ""}`}
									onClick={() => setScopeFilter("all")}
								>
									{t("mcpFilterAll")}
									<span className="mcp-filter-count">{engineServers.length}</span>
								</button>
								<button
									type="button"
									className={`mcp-scope-btn${scopeFilter === "global" ? " active" : ""}`}
									onClick={() => setScopeFilter("global")}
								>
									{t("mcpFilterGlobal")}
									<span className="mcp-filter-count">{globalCount}</span>
								</button>
								<button
									type="button"
									className={`mcp-scope-btn${scopeFilter === "project" ? " active" : ""}`}
									onClick={() => setScopeFilter("project")}
								>
									{t("mcpFilterProject")}
									<span className="mcp-filter-count">{projectCount}</span>
								</button>
							</div>
						)}
						<div className="mcp-paths-summary">
							{engineFilter === "pi" && globalPath && (
								<div className="mcp-path-row">
									<span className="mcp-path-label">{t("mcpGlobalPath")}:</span>
									<code className="mcp-path-text" title={globalPath}>
										{globalPath}
									</code>
									<CopyButton text={globalPath} />
								</div>
							)}
							{engineFilter === "pi" && projectPath && (
								<div className="mcp-path-row">
									<span className="mcp-path-label">{t("mcpProjectPath")}:</span>
									<code className="mcp-path-text" title={projectPath}>
										{projectPath}
									</code>
									<CopyButton text={projectPath} />
								</div>
							)}
							{engineFilter === "agy" && agyPath && (
								<div className="mcp-path-row">
									<span className="mcp-path-label">agy:</span>
									<code className="mcp-path-text" title={agyPath}>
										{agyPath}
									</code>
									<CopyButton text={agyPath} />
								</div>
							)}
						</div>
					</div>

					{filteredServers.length === 0 ? (
						<div className="mcp-empty-card">
							<div className="mcp-empty-icon">
								<FiServer />
							</div>
							<div className="mcp-empty-title">{t("mcpEmptyTitle")}</div>
							<div className="mcp-empty-desc">{t("mcpEmptyDesc")}</div>
							<div className="mcp-empty-quick-presets">
								<button type="button" className="mcp-goto-market-btn" onClick={() => setViewMode("market")}>
									<FiShoppingBag />
									{t("mcpBrowseMarket")}
								</button>
								<span className="mcp-quick-label">{t("mcpQuickAdd")}:</span>
								{MCP_PRESETS.filter((p) => p.id !== "custom").map((p) => (
									<button
										key={p.id}
										type="button"
										className="mcp-quick-btn"
										onClick={() => openNewServerModal("global", p.id)}
									>
										<FiPlus />
										{t(p.label as Parameters<typeof t>[0])}
									</button>
								))}
							</div>
						</div>
					) : (
						<div className="mcp-servers-list">
							{filteredServers.map((s) => {
								const cardEngine: McpEngineId = s.engine ?? "pi";
								const cardKey = `${cardEngine}:${s.scope}:${s.name}`;
								const isExpanded = !!expandedTools[cardKey];
								const { status, label, toolsCount } = getMcpServerDisplayState(s);
								return (
									<div key={cardKey} className={`mcp-server-card${s.enabled ? "" : " disabled"}`}>
										<div className="mcp-card-head">
											<div className="mcp-card-title-group">
												<span className="mcp-server-name">{s.name}</span>
												<span className={`mcp-scope-badge scope-${s.scope}`}>
													{cardEngine === "agy"
														? "agy"
														: s.scope === "global"
															? t("mcpScopeGlobal")
															: t("mcpScopeProject")}
												</span>
												<span className="mcp-transport-badge">{s.url ? "HTTP" : "stdio"}</span>
												<span className={`mcp-status-pill status-${status}`}>
													<span className="mcp-status-dot" />
													{cardEngine === "agy"
														? s.enabled !== false
															? isZhLocale(locale)
																? "由 agy CLI 托管"
																: "Managed by agy CLI"
															: t("mcpStatusStopped")
														: t(label)}
													{status === "running" && toolsCount > 0 ? ` (${toolsCount})` : ""}
												</span>
											</div>
											<div className="mcp-card-actions">
												{s.url && MCP_ENGINE_CAPABILITIES[cardEngine].supportsOAuth && (
													<button
														type="button"
														className="mcp-quick-btn"
														disabled={!!login}
														onClick={() => startLogin(s)}
													>
														{t("mcpOAuthLogin")}
													</button>
												)}
												<button
													type="button"
													role="switch"
													aria-checked={s.enabled}
													className={`set-switch${s.enabled ? " on" : ""}`}
													title={s.enabled ? t("mcpDisableHint") : t("mcpEnableHint")}
													onClick={() => handleToggle(s)}
												>
													<span className="set-switch-knob" />
												</button>
												<button
													type="button"
													className="icon-btn mcp-action-btn"
													title={t("edit")}
													onClick={() => openEditServerModal(s)}
												>
													<FiEdit2 />
												</button>
												<button
													type="button"
													className="icon-btn mcp-action-btn delete-btn"
													title={t("delete")}
													onClick={() => setDeleteConfirm({ name: s.name, scope: s.scope, engine: cardEngine })}
												>
													<FiTrash2 />
												</button>
											</div>
										</div>

										<div className="mcp-card-body">
											{s.description && <div className="mcp-server-desc">{s.description}</div>}

											<div className="mcp-spec-line">
												{s.url ? (
													<div className="mcp-spec-http">
														<FiGlobe className="mcp-spec-icon" />
														<code className="mcp-spec-code">{s.url}</code>
													</div>
												) : (
													<div className="mcp-spec-cmd">
														<FiTerminal className="mcp-spec-icon" />
														<code className="mcp-spec-code">
															{s.command} {s.args?.join(" ")}
														</code>
													</div>
												)}
											</div>

											{s.cwd && MCP_ENGINE_CAPABILITIES[cardEngine].supportsCwd && (
												<div className="mcp-spec-detail">
													<FiFolder className="mcp-detail-icon" />
													<span className="mcp-detail-label">cwd:</span>
													<code>{s.cwd}</code>
												</div>
											)}

											{s.env && Object.keys(s.env).length > 0 && (
												<div className="mcp-spec-detail">
													<span className="mcp-detail-label">env:</span>
													<span className="mcp-env-tags">
														{Object.keys(s.env).map((k) => (
															<span key={k} className="mcp-env-tag">
																{k}
															</span>
														))}
													</span>
												</div>
											)}

											{s.error && (
												<div className="mcp-error-box">
													<FiAlertTriangle className="mcp-error-icon" />
													<div className="mcp-error-text">{s.error}</div>
												</div>
											)}

											{toolsCount > 0 && (
												<div className="mcp-tools-accordion">
													<button type="button" className="mcp-tools-toggle" onClick={() => toggleToolsExpand(cardKey)}>
														<FiLayers className="mcp-tools-icon" />
														<span>{t("mcpToolsCount", { count: toolsCount })}</span>
														{isExpanded ? <FiChevronUp /> : <FiChevronDown />}
													</button>
													{isExpanded && (
														<div className="mcp-tools-content">
															{s.tools?.map((tool: UiMcpToolInfo) => (
																<div key={tool.name} className="mcp-tool-item">
																	<span className="mcp-tool-name">{tool.name}</span>
																	{tool.description && <span className="mcp-tool-desc">{tool.description}</span>}
																</div>
															))}
														</div>
													)}
												</div>
											)}
										</div>
									</div>
								);
							})}
						</div>
					)}
				</>
			)}

			{viewMode === "market" && <McpMarketView />}

			{login && (
				<div className="modal-backdrop sub-modal" onClick={closeLogin}>
					<div
						className="modal mcp-edit-modal"
						role="dialog"
						aria-modal="true"
						aria-labelledby="mcp-oauth-title"
						onClick={(e) => e.stopPropagation()}
						onKeyDown={(e) => {
							if (e.key === "Escape") {
								e.stopPropagation();
								closeLogin();
							}
						}}
					>
						<div className="modal-head">
							<h3 id="mcp-oauth-title">
								{t("mcpOAuthLogin")} · {login.name}
							</h3>
						</div>
						<div className="modal-body">
							{!result && <p role="status">{t("mcpOAuthStarting")}</p>}
							{result?.status === "complete" && <p role="status">{t("mcpOAuthComplete")}</p>}
							{result?.status === "error" && <p role="alert">{t("mcpOAuthError")}</p>}
							{result?.status === "pending" && (
								<>
									<p>{t("mcpOAuthInstructions")}</p>
									{result.authorizationUrl && (
										<a
											className="mcp-quick-btn"
											href={result.authorizationUrl}
											target="_blank"
											rel="noopener noreferrer"
										>
											{t("mcpOAuthOpen")} <FiExternalLink />
										</a>
									)}
									<p role="status">{finishing ? t("mcpOAuthFinishing") : t("mcpOAuthWaiting")}</p>
									{result.error && <p role="alert">{t("mcpOAuthInvalidRedirect")}</p>}
									<label htmlFor="mcp-oauth-redirect">{t("mcpOAuthRedirect")}</label>
									<input
										id="mcp-oauth-redirect"
										className="set-input"
										type="url"
										autoComplete="off"
										spellCheck={false}
										value={redirectUrl}
										disabled={finishing}
										onChange={(e) => setRedirectUrl(e.target.value)}
									/>
								</>
							)}
						</div>
						<div className="modal-actions">
							<button type="button" className="set-cancel-btn" onClick={closeLogin}>
								{result?.status === "complete" || result?.status === "error" ? t("close") : t("cancel")}
							</button>
							{result?.status === "pending" && (
								<button
									type="button"
									className="btn primary"
									disabled={finishing || !redirectUrl.trim() || !result.id}
									onClick={() => {
										if (!result.id) return;
										setFinishing(true);
										appSend({
											type: "mcp_oauth_finish",
											reqId: login.reqId,
											id: result.id,
											redirectUrl: redirectUrl.trim(),
										});
										setRedirectUrl("");
									}}
								>
									{t("mcpOAuthFinish")}
								</button>
							)}
						</div>
					</div>
				</div>
			)}
			{deleteConfirm && (
				<div className="modal-backdrop sub-modal" onClick={() => setDeleteConfirm(null)}>
					<div className="modal confirm-modal" onClick={(e) => e.stopPropagation()}>
						<div className="modal-head">
							<FiAlertTriangle className="modal-head-icon" />
							<h3>{t("mcpDeleteConfirmTitle")}</h3>
						</div>
						<div className="modal-body">
							<p>
								{t("mcpDeleteConfirmDesc", {
									name: deleteConfirm.name,
									scope: deleteConfirm.scope === "global" ? t("mcpScopeGlobal") : t("mcpScopeProject"),
								})}
							</p>
						</div>
						<div className="modal-actions">
							<button type="button" className="set-cancel-btn" onClick={() => setDeleteConfirm(null)}>
								{t("cancel")}
							</button>
							<button
								type="button"
								className="btn-danger"
								onClick={() => handleDelete(deleteConfirm.name, deleteConfirm.scope, deleteConfirm.engine)}
							>
								{t("delete")}
							</button>
						</div>
					</div>
				</div>
			)}

			{draft && (
				<div className="modal-backdrop sub-modal" onClick={() => setDraft(null)}>
					<div className="modal mcp-edit-modal" onClick={(e) => e.stopPropagation()}>
						<button type="button" className="modal-close" aria-label={t("close")} onClick={() => setDraft(null)}>
							<FiX />
						</button>
						<div className="modal-head">
							<FiServer className="modal-head-icon" />
							<h3>{draft.isNew ? t("mcpAddModalTitle") : t("mcpEditModalTitle")}</h3>
						</div>

						<div className="modal-body mcp-form-body">
							{draft.isNew && (
								<div className="set-field">
									<label className="set-field-label">{t("mcpPresetSelect")}</label>
									<select
										className="set-select"
										value={selectedPresetId}
										onChange={(e) => handleApplyPreset(e.target.value)}
									>
										{MCP_PRESETS.map((p) => (
											<option key={p.id} value={p.id}>
												{t(p.label as Parameters<typeof t>[0])}
											</option>
										))}
									</select>
								</div>
							)}

							{draft.isNew && (
								<div className="set-field">
									<label className="set-field-label">{isZhLocale(locale) ? "目标引擎" : "Target Engine"}</label>
									<select
										className="set-select"
										value={draft.engine}
										onChange={(e) => {
											const nextEngine = e.target.value as McpEngineId;
											setDraft((d) =>
												d ? { ...d, engine: nextEngine, scope: nextEngine === "agy" ? "global" : d.scope } : null,
											);
										}}
									>
										<option value="pi">pi</option>
										<option value="agy">agy</option>
									</select>
								</div>
							)}

							{draftCap.supportsProjectScope && (
								<div className="set-field">
									<label className="set-field-label">
										{t("mcpScopeLabel")}
										<span className="field-required">*</span>
									</label>
									<div className="mcp-scope-selector">
										<label className={`mcp-scope-radio${draft.scope === "global" ? " selected" : ""}`}>
											<input
												type="radio"
												name="scope"
												checked={draft.scope === "global"}
												onChange={() => setDraft((d) => (d ? { ...d, scope: "global" } : null))}
											/>
											<div className="mcp-radio-content">
												<div className="mcp-radio-title">{t("mcpScopeGlobal")}</div>
												<div className="mcp-radio-hint">{t("mcpScopeGlobalHint")}</div>
											</div>
										</label>
										<label className={`mcp-scope-radio${draft.scope === "project" ? " selected" : ""}`}>
											<input
												type="radio"
												name="scope"
												checked={draft.scope === "project"}
												onChange={() => setDraft((d) => (d ? { ...d, scope: "project" } : null))}
											/>
											<div className="mcp-radio-content">
												<div className="mcp-radio-title">{t("mcpScopeProject")}</div>
												<div className="mcp-radio-hint">{t("mcpScopeProjectHint")}</div>
											</div>
										</label>
									</div>
								</div>
							)}

							<div className="set-field">
								<label className="set-field-label">
									{t("mcpNameLabel")}
									<span className="field-required">*</span>
								</label>
								<input
									type="text"
									className="set-input"
									placeholder={t("mcpNamePlaceholder")}
									value={draft.name}
									onChange={(e) => setDraft((d) => (d ? { ...d, name: e.target.value } : null))}
								/>
							</div>

							<div className="set-field">
								<label className="set-field-label">{t("mcpTransportLabel")}</label>
								<div className="mcp-transport-selector">
									<button
										type="button"
										className={`mcp-transport-btn${draft.transport === "stdio" ? " active" : ""}`}
										onClick={() => setDraft((d) => (d ? { ...d, transport: "stdio" } : null))}
									>
										<FiTerminal />
										stdio ({t("mcpTransportStdio")})
									</button>
									<button
										type="button"
										className={`mcp-transport-btn${draft.transport === "http" ? " active" : ""}`}
										onClick={() => setDraft((d) => (d ? { ...d, transport: "http" } : null))}
									>
										<FiGlobe />
										HTTP ({t("mcpTransportHttp")})
									</button>
								</div>
							</div>

							{draft.transport === "stdio" ? (
								<>
									<div className="set-field">
										<label className="set-field-label">
											{t("mcpCommandLabel")}
											<span className="field-required">*</span>
										</label>
										<input
											type="text"
											className="set-input"
											placeholder={t("mcpCommandPlaceholder")}
											value={draft.command}
											onChange={(e) => setDraft((d) => (d ? { ...d, command: e.target.value } : null))}
										/>
									</div>

									<div className="set-field">
										<div className="mcp-field-header">
											<label className="set-field-label">{t("mcpArgsLabel")}</label>
											<button
												type="button"
												className="mcp-mini-btn"
												aria-label={`${t("mcpArgsLabel")} +`}
												onClick={() => setDraft((d) => (d ? { ...d, args: [...d.args, ""] } : null))}
											>
												<FiPlus />
											</button>
										</div>
										{draft.args.map((arg, index) => (
											<div className="mcp-kv-row" key={index}>
												<textarea
													className="set-input"
													rows={1}
													aria-label={`${t("mcpArgsLabel")} ${index + 1}`}
													value={arg}
													onChange={(e) =>
														setDraft((d) =>
															d
																? { ...d, args: d.args.map((value, i) => (i === index ? e.target.value : value)) }
																: null,
														)
													}
												/>
												<button
													type="button"
													className="mcp-mini-btn"
													aria-label={`${t("delete")} ${t("mcpArgsLabel")} ${index + 1}`}
													onClick={() =>
														setDraft((d) => (d ? { ...d, args: d.args.filter((_, i) => i !== index) } : null))
													}
												>
													<FiX />
												</button>
											</div>
										))}
									</div>

									{draftCap.supportsCwd && (
										<div className="set-field">
											<label className="set-field-label">{t("mcpCwdLabel")}</label>
											<input
												type="text"
												className="set-input"
												placeholder={t("mcpCwdPlaceholder")}
												value={draft.cwd}
												onChange={(e) => setDraft((d) => (d ? { ...d, cwd: e.target.value } : null))}
											/>
										</div>
									)}

									<div className="set-field">
										<div className="mcp-field-header">
											<label className="set-field-label">{t("mcpEnvLabel")}</label>
											<button
												type="button"
												className="mcp-mini-btn"
												onClick={() => setDraft((d) => (d ? { ...d, env: [...d.env, { key: "", value: "" }] } : null))}
											>
												<FiPlus />
												{t("mcpAddEnv")}
											</button>
										</div>
										{draft.env.map((item, idx) => (
											<div key={idx} className="mcp-kv-row">
												<input
													type="text"
													className="set-input mcp-kv-key"
													placeholder={t("mcpEnvKeyPlaceholder")}
													value={item.key}
													onChange={(e) => {
														const next = [...draft.env];
														next[idx].key = e.target.value;
														setDraft((d) => (d ? { ...d, env: next } : null));
													}}
												/>
												<input
													type="text"
													className="set-input mcp-kv-val"
													placeholder={t("mcpEnvValuePlaceholder")}
													value={item.value}
													onChange={(e) => {
														const next = [...draft.env];
														next[idx].value = e.target.value;
														setDraft((d) => (d ? { ...d, env: next } : null));
													}}
												/>
												<button
													type="button"
													className="icon-btn delete-btn"
													onClick={() => {
														const next = draft.env.filter((_, i) => i !== idx);
														setDraft((d) => (d ? { ...d, env: next } : null));
													}}
												>
													<FiTrash2 />
												</button>
											</div>
										))}
									</div>
								</>
							) : (
								<>
									<div className="set-field">
										<label className="set-field-label">
											{t("mcpUrlLabel")}
											<span className="field-required">*</span>
										</label>
										<input
											type="text"
											className="set-input"
											placeholder={t("mcpUrlPlaceholder")}
											value={draft.url}
											onChange={(e) => setDraft((d) => (d ? { ...d, url: e.target.value } : null))}
										/>
									</div>

									<div className="set-field">
										<div className="mcp-field-header">
											<label className="set-field-label">{t("mcpHeadersLabel")}</label>
											<button
												type="button"
												className="mcp-mini-btn"
												onClick={() =>
													setDraft((d) => (d ? { ...d, headers: [...d.headers, { key: "", value: "" }] } : null))
												}
											>
												<FiPlus />
												{t("mcpAddHeader")}
											</button>
										</div>
										{draft.headers.map((item, idx) => (
											<div key={idx} className="mcp-kv-row">
												<input
													type="text"
													className="set-input mcp-kv-key"
													placeholder={t("mcpHeaderKeyPlaceholder")}
													value={item.key}
													onChange={(e) => {
														const next = [...draft.headers];
														next[idx].key = e.target.value;
														setDraft((d) => (d ? { ...d, headers: next } : null));
													}}
												/>
												<input
													type="text"
													className="set-input mcp-kv-val"
													placeholder={t("mcpHeaderValuePlaceholder")}
													value={item.value}
													onChange={(e) => {
														const next = [...draft.headers];
														next[idx].value = e.target.value;
														setDraft((d) => (d ? { ...d, headers: next } : null));
													}}
												/>
												<button
													type="button"
													className="icon-btn delete-btn"
													onClick={() => {
														const next = draft.headers.filter((_, i) => i !== idx);
														setDraft((d) => (d ? { ...d, headers: next } : null));
													}}
												>
													<FiTrash2 />
												</button>
											</div>
										))}
									</div>
								</>
							)}

							{draftCap.supportsDescription && (
								<div className="set-field">
									<label className="set-field-label">{t("mcpDescriptionLabel")}</label>
									<input
										type="text"
										className="set-input"
										placeholder={t("mcpDescriptionPlaceholder")}
										value={draft.description}
										onChange={(e) => setDraft((d) => (d ? { ...d, description: e.target.value } : null))}
									/>
								</div>
							)}

							{draftCap.supportsExposure && (
								<div className="set-field">
									<label className="set-field-label" htmlFor="mcp-exposure-select">
										{t("mcpExposureLabel")}
									</label>
									<select
										id="mcp-exposure-select"
										className="set-select"
										value={draftExposure}
										onChange={(e) => setDraftExposure(e.target.value as McpExposureChoice)}
									>
										<option value="">{t("mcpExposureDefault")}</option>
										<option value="direct">{t("mcpExposureDirect")}</option>
										<option value="deferred">{t("mcpExposureDeferred")}</option>
										<option value="hidden">{t("mcpExposureHidden")}</option>
									</select>
									<div className="mcp-radio-hint">{t("mcpExposureHint")}</div>
								</div>
							)}

							<div className="set-row">
								<div className="set-row-text">
									<div className="set-row-label">{t("mcpEnabledLabel")}</div>
									<div className="set-row-desc">{t("mcpEnabledDesc")}</div>
								</div>
								<button
									type="button"
									role="switch"
									aria-checked={draft.enabled}
									className={`set-switch${draft.enabled ? " on" : ""}`}
									onClick={() => setDraft((d) => (d ? { ...d, enabled: !d.enabled } : null))}
								>
									<span className="set-switch-knob" />
								</button>
							</div>
						</div>

						<div className="modal-actions">
							<button type="button" className="set-cancel-btn" onClick={() => setDraft(null)}>
								{t("cancel")}
							</button>
							<button
								type="button"
								className="set-save-btn"
								disabled={
									!draft.name.trim() ||
									(draft.transport === "stdio" && !draft.command.trim()) ||
									(draft.transport === "http" && !draft.url.trim())
								}
								onClick={handleSaveDraft}
							>
								<FiCheck />
								<span>{t("save")}</span>
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
