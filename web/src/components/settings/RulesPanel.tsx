import React, { useEffect, useMemo, useState } from "react";
import { FiEdit2, FiFileText, FiPlus, FiRefreshCw, FiSearch, FiTrash2 } from "react-icons/fi";
import type { AgyRuleTrigger, EngineRuleScope, RuleEngineId, UiEngineRuleInfo, UiEngineRulesState } from "../../types";
import { useI18n } from "../../i18n";
import { Modal } from "../Modal";
import "./rules-panel.css";

export interface EngineRuleContentState {
	ok: boolean;
	engine: RuleEngineId;
	scope: EngineRuleScope;
	name: string;
	filePath: string;
	resolvedPath?: string;
	content: string;
	trigger: AgyRuleTrigger;
	description: string;
	globs: string;
	body: string;
	error?: string;
}

interface RulesPanelProps {
	engineId: RuleEngineId;
	rulesState: UiEngineRulesState | null;
	ruleContent: EngineRuleContentState | null;
	onList: () => void;
	onRead: (scope: EngineRuleScope, name?: string) => void;
	onSave: (scope: EngineRuleScope, content: string, name?: string, prevName?: string) => void;
	onDelete: (scope: "global" | "project", name: string) => void;
}

type FilterScope = "all" | "global" | "project";

interface EditorDraft {
	mode: "edit" | "create";
	scope: EngineRuleScope;
	name: string;
	prevName?: string;
	trigger: AgyRuleTrigger;
	description: string;
	globs: string;
	body: string;
	rawMode: boolean;
	rawContent: string;
	filePath?: string;
	resolvedPath?: string;
}

function serializeFrontmatter(trigger: AgyRuleTrigger, description: string, globs: string, body: string): string {
	const lines = ["---", `trigger: ${trigger}`];
	if (description.trim()) lines.push(`description: ${description.trim()}`);
	if (globs.trim()) lines.push(`globs: ${globs.trim()}`);
	lines.push("---", "");
	const cleanBody = body.replace(/\r\n/g, "\n").trim();
	return `${lines.join("\n")}${cleanBody ? `${cleanBody}\n` : ""}`;
}

export function RulesPanel({ engineId, rulesState, ruleContent, onList, onRead, onSave, onDelete }: RulesPanelProps) {
	const { locale, t } = useI18n();
	const isZh = locale !== "en";

	const [filterScope, setFilterScope] = useState<FilterScope>("all");
	const [query, setQuery] = useState("");
	const [pendingRead, setPendingRead] = useState<{ scope: EngineRuleScope; name: string } | null>(null);
	const [draft, setDraft] = useState<EditorDraft | null>(null);

	useEffect(() => {
		onList();
	}, [engineId]);

	useEffect(() => {
		if (!pendingRead || !ruleContent) return;
		if (ruleContent.scope !== pendingRead.scope) return;
		if (pendingRead.scope !== "primary" && ruleContent.name !== pendingRead.name) return;
		setPendingRead(null);
		if (!ruleContent.ok) return;

		const isPrimary = ruleContent.scope === "primary";
		const isPiSpecial =
			ruleContent.engine === "pi" &&
			(ruleContent.name === "AGENTS" || ruleContent.name === "APPEND_SYSTEM" || ruleContent.name === "SYSTEM");
		setDraft({
			mode: "edit",
			scope: ruleContent.scope,
			name: ruleContent.name,
			prevName: isPrimary ? undefined : ruleContent.name,
			trigger: ruleContent.trigger,
			description: ruleContent.description,
			globs: ruleContent.globs,
			body: ruleContent.body,
			rawMode: isPrimary || isPiSpecial || ruleContent.engine === "pi",
			rawContent: ruleContent.content,
			filePath: ruleContent.filePath,
			resolvedPath: ruleContent.resolvedPath,
		});
	}, [ruleContent, pendingRead]);

	const visibleRules = useMemo(() => {
		const list = rulesState?.rules ?? [];
		const q = query.trim().toLowerCase();
		return list.filter((item) => {
			if (filterScope !== "all" && item.scope !== filterScope) return false;
			if (!q) return true;
			return (
				item.name.toLowerCase().includes(q) ||
				item.description.toLowerCase().includes(q) ||
				item.filePath.toLowerCase().includes(q)
			);
		});
	}, [rulesState?.rules, filterScope, query]);

	const triggerLabel = (tr: AgyRuleTrigger) => {
		if (!isZh) return tr;
		switch (tr) {
			case "always_on":
				return t("rulesTriggerAlwaysOn");
			case "model_decision":
				return t("rulesTriggerModelDecision");
			case "glob":
				return t("rulesTriggerGlob");
			case "manual":
				return t("rulesTriggerManual");
		}
	};

	const openEditPrimary = () => {
		setPendingRead({ scope: "primary", name: rulesState?.primaryFile.name ?? "" });
		onRead("primary");
	};

	const openEditRule = (rule: UiEngineRuleInfo) => {
		setPendingRead({ scope: rule.scope, name: rule.name });
		onRead(rule.scope, rule.name);
	};

	const openCreate = () => {
		setDraft({
			mode: "create",
			scope: "global",
			name: "",
			trigger: "always_on",
			description: "",
			globs: "",
			body: "",
			rawMode: engineId === "pi",
			rawContent: "",
		});
	};

	const handleSave = () => {
		if (!draft) return;
		const finalContent = draft.rawMode
			? draft.rawContent
			: serializeFrontmatter(draft.trigger, draft.description, draft.globs, draft.body);
		onSave(
			draft.scope,
			finalContent,
			draft.scope === "primary" ? undefined : draft.name.trim(),
			draft.mode === "edit" ? draft.prevName : undefined,
		);
		setDraft(null);
	};

	const primary = rulesState?.primaryFile;

	const scopeLabel = (sc: FilterScope) =>
		sc === "all"
			? isZh
				? t("rulesFilterAll")
				: "All"
			: sc === "project"
				? isZh
					? t("rulesFilterProject")
					: "Project"
				: isZh
					? t("rulesFilterGlobal")
					: "Global";

	const editorTitle = draft
		? draft.mode === "create"
			? isZh
				? t("rulesNew")
				: "New Rule"
			: isZh
				? t("rulesEditTitle", { name: draft.name })
				: `Edit ${draft.name}`
		: "";

	return (
		<div className="rules-panel">
			<div className="rules-head">
				<div className="rules-head-main">
					<h3>{isZh ? t("rulesTitle", { engine: engineId === "agy" ? "agy" : "pi" }) : `Rules (${engineId})`}</h3>
					<p className="rules-desc">
						{engineId === "agy"
							? isZh
								? t("rulesAgyDesc")
								: "Manage ~/.gemini/GEMINI.md and global/project rule files."
							: isZh
								? t("rulesPiDesc")
								: "View and edit pi global instructions and workspace rule files."}
					</p>
				</div>
				<div className="rules-head-actions">
					<button type="button" className="btn btn-secondary btn-sm" onClick={onList}>
						<FiRefreshCw />
						<span>{t("commonRefresh")}</span>
					</button>
					<button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
						<FiPlus />
						<span>{t("rulesNew")}</span>
					</button>
				</div>
			</div>

			{/* 全局主指令卡片（GEMINI.md / AGENTS.md） */}
			<div className="rules-primary">
				<div className="rules-primary-main">
					<div className="rules-primary-title">
						<FiFileText />
						<strong>{primary?.name ?? (engineId === "agy" ? "GEMINI.md" : "AGENTS.md")}</strong>
						<span className="rules-badge rules-badge-accent">{t("rulesGlobalPrimary")}</span>
					</div>
					<span className="rules-path">{primary?.path ?? "—"}</span>
					{primary?.resolvedPath ? (
						<span className="rules-path">
							{isZh ? t("rulesSymlinkTo", { path: primary.resolvedPath }) : `→ symlink to ${primary.resolvedPath}`}
						</span>
					) : null}
				</div>
				<button type="button" className="btn btn-secondary btn-sm" onClick={openEditPrimary}>
					<FiEdit2 />
					<span>{primary?.exists ? t("commonEdit") : t("commonCreate")}</span>
				</button>
			</div>

			{/* 筛选与搜索栏 */}
			<div className="rules-toolbar">
				<div className="rules-filters">
					{(["all", "project", "global"] as const).map((sc) => (
						<button
							key={sc}
							type="button"
							className={`btn btn-sm ${filterScope === sc ? "btn-primary" : "btn-secondary"}`}
							onClick={() => setFilterScope(sc)}
						>
							{scopeLabel(sc)}
						</button>
					))}
				</div>
				<label className="rules-search">
					<FiSearch />
					<input
						type="text"
						className="rules-input"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("rulesSearchPlaceholder")}
					/>
				</label>
			</div>

			{/* 规则列表 */}
			{visibleRules.length === 0 ? (
				<div className="rules-empty">{t("rulesEmpty")}</div>
			) : (
				<div className="rules-list">
					{visibleRules.map((rule) => (
						<div key={`${rule.scope}:${rule.filePath}`} className="rules-card">
							<div className="rules-card-head">
								<div className="rules-card-title">
									<strong>{rule.fileName}</strong>
									<span className="rules-badge">
										{rule.scope === "project" ? t("rulesFilterProject") : t("rulesFilterGlobal")}
									</span>
									{engineId === "agy" ? <span className="rules-badge">{triggerLabel(rule.trigger)}</span> : null}
								</div>
								<div className="rules-card-actions">
									<button type="button" className="btn btn-secondary btn-sm" onClick={() => openEditRule(rule)}>
										<FiEdit2 />
										<span>{t("commonEdit")}</span>
									</button>
									{!rule.pinned ? (
										<button
											type="button"
											className="btn btn-secondary btn-sm"
											onClick={() => onDelete(rule.scope, rule.name)}
											title={t("commonDelete")}
										>
											<FiTrash2 />
										</button>
									) : null}
								</div>
							</div>
							{rule.description ? <div className="rules-card-desc">{rule.description}</div> : null}
							<div className="rules-card-meta">
								<span className="rules-path">{rule.filePath}</span>
								{rule.globs ? <span className="rules-path"> · globs: {rule.globs}</span> : null}
							</div>
						</div>
					))}
				</div>
			)}

			{/* 编辑 / 新建弹窗：统一 Modal（portal 到 body，避开设置面板 transform 造成的 fixed 错位） */}
			{draft ? (
				<Modal className="rules-editor" title={editorTitle} onClose={() => setDraft(null)}>
					<div className="rules-editor-body">
						{draft.filePath ? (
							<span className="rules-path">
								{draft.filePath}
								{draft.resolvedPath ? ` → ${draft.resolvedPath}` : ""}
							</span>
						) : null}

						{draft.scope !== "primary" ? (
							<div className="rules-grid">
								<label className="rules-field">
									<span>{t("rulesFileName")}</span>
									<input
										type="text"
										className="rules-input"
										value={draft.name}
										disabled={
											draft.mode === "edit" &&
											(draft.name === "AGENTS" || draft.name === "APPEND_SYSTEM" || draft.name === "SYSTEM")
										}
										onChange={(e) => setDraft({ ...draft, name: e.target.value })}
										placeholder="my-rule"
									/>
								</label>
								<label className="rules-field">
									<span>{t("rulesScope")}</span>
									<select
										className="rules-input"
										value={draft.scope}
										disabled={draft.mode === "edit"}
										onChange={(e) => setDraft({ ...draft, scope: e.target.value as "global" | "project" })}
									>
										<option value="global">{t("rulesFilterGlobal")}</option>
										<option value="project">{t("rulesFilterProject")}</option>
									</select>
								</label>
							</div>
						) : null}

						{!draft.rawMode ? (
							<>
								<div className="rules-grid">
									<label className="rules-field">
										<span>{t("rulesTrigger")}</span>
										<select
											className="rules-input"
											value={draft.trigger}
											onChange={(e) => setDraft({ ...draft, trigger: e.target.value as AgyRuleTrigger })}
										>
											<option value="always_on">{triggerLabel("always_on")}</option>
											<option value="model_decision">{triggerLabel("model_decision")}</option>
											<option value="glob">{triggerLabel("glob")}</option>
											<option value="manual">{triggerLabel("manual")}</option>
										</select>
									</label>
									<label className="rules-field">
										<span>{t("rulesDescription")}</span>
										<input
											type="text"
											className="rules-input"
											value={draft.description}
											onChange={(e) => setDraft({ ...draft, description: e.target.value })}
											placeholder={t("rulesDescriptionPlaceholder")}
										/>
									</label>
								</div>
								{draft.trigger === "glob" ? (
									<label className="rules-field">
										<span>{t("rulesGlobs")}</span>
										<input
											type="text"
											className="rules-input"
											value={draft.globs}
											onChange={(e) => setDraft({ ...draft, globs: e.target.value })}
											placeholder="*.ts, src/**/*.tsx"
										/>
									</label>
								) : null}
								<label className="rules-field">
									<span>{t("rulesContent")}</span>
									<textarea
										className="rules-input rules-textarea"
										value={draft.body}
										onChange={(e) => setDraft({ ...draft, body: e.target.value })}
									/>
								</label>
							</>
						) : (
							<label className="rules-field">
								<span>{t("rulesFileContent")}</span>
								<textarea
									className="rules-input rules-textarea rules-textarea-lg"
									value={draft.rawContent}
									onChange={(e) => setDraft({ ...draft, rawContent: e.target.value })}
								/>
							</label>
						)}
					</div>

					<div className="rules-editor-actions">
						<button type="button" className="btn btn-secondary" onClick={() => setDraft(null)}>
							{t("cancel")}
						</button>
						<button
							type="button"
							className="btn btn-primary"
							disabled={draft.scope !== "primary" && !draft.name.trim()}
							onClick={handleSave}
						>
							{t("save")}
						</button>
					</div>
				</Modal>
			) : null}
		</div>
	);
}
