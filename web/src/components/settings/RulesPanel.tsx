import React, { useEffect, useMemo, useState } from "react";
import { FiEdit2, FiFileText, FiPlus, FiRefreshCw, FiSearch, FiTrash2 } from "react-icons/fi";
import type { AgyRuleTrigger, EngineRuleScope, RuleEngineId, UiEngineRuleInfo, UiEngineRulesState } from "../../types";
import { useI18n } from "../../i18n";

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
	const { locale } = useI18n();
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
				return "常驻生效";
			case "model_decision":
				return "按描述触发";
			case "glob":
				return "按文件匹配";
			case "manual":
				return "手动引用";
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

	return (
		<div className="settings-section">
			<div className="settings-section-header">
				<div>
					<h3>{isZh ? `规则（${engineId === "agy" ? "agy" : "pi"}）` : `Rules (${engineId})`}</h3>
					<p className="settings-hint">
						{engineId === "agy"
							? isZh
								? "管理全局主指令（~/.gemini/GEMINI.md）及全局/项目分文件规则（~/.gemini/config/rules、.agents/rules）。"
								: "Manage ~/.gemini/GEMINI.md and global/project rule files."
							: isZh
								? "查看与编辑 pi 全局规范（AGENTS.md / APPEND_SYSTEM.md / SYSTEM.md）及工作区规则文件。"
								: "View and edit pi global instructions and workspace rule files."}
					</p>
				</div>
				<div style={{ display: "flex", gap: 8 }}>
					<button type="button" className="btn btn-secondary btn-sm" onClick={onList}>
						<FiRefreshCw />
						<span>{isZh ? "刷新" : "Refresh"}</span>
					</button>
					<button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
						<FiPlus />
						<span>{isZh ? "新建规则" : "New Rule"}</span>
					</button>
				</div>
			</div>

			{/* 全局主指令卡片（GEMINI.md / AGENTS.md） */}
			<div className="mcp-card" style={{ marginBottom: 14 }}>
				<div className="mcp-card-header">
					<div className="mcp-card-title" style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
						<FiFileText />
						<strong>{primary?.name ?? (engineId === "agy" ? "GEMINI.md" : "AGENTS.md")}</strong>
						<span className="mcp-badge mcp-badge-on">{isZh ? "全局主指令" : "Global Primary"}</span>
					</div>
					<button type="button" className="btn btn-secondary btn-sm" onClick={openEditPrimary}>
						<FiEdit2 />
						<span>{primary?.exists ? (isZh ? "编辑" : "Edit") : isZh ? "创建" : "Create"}</span>
					</button>
				</div>
				<div className="mcp-card-meta">
					<span className="settings-mono-path">{primary?.path ?? "—"}</span>
					{primary?.resolvedPath ? (
						<span className="settings-hint">
							{isZh ? ` → 软链接至 ${primary.resolvedPath}` : ` → symlink to ${primary.resolvedPath}`}
						</span>
					) : null}
				</div>
			</div>

			{/* 筛选与搜索栏 */}
			<div className="skills-toolbar" style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
				<div style={{ display: "flex", gap: 4 }}>
					{(["all", "project", "global"] as const).map((sc) => (
						<button
							key={sc}
							type="button"
							className={`btn btn-sm ${filterScope === sc ? "btn-primary" : "btn-secondary"}`}
							onClick={() => setFilterScope(sc)}
						>
							{sc === "all"
								? isZh
									? "全部"
									: "All"
								: sc === "project"
									? isZh
										? "项目"
										: "Project"
									: isZh
										? "全局"
										: "Global"}
						</button>
					))}
				</div>
				<div style={{ position: "relative", flex: 1, minWidth: 180 }}>
					<FiSearch style={{ position: "absolute", left: 10, top: 9, opacity: 0.6 }} />
					<input
						type="text"
						className="field-input"
						style={{ paddingLeft: 30, width: "100%" }}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={isZh ? "搜索规则名称、描述或路径..." : "Search rules..."}
					/>
				</div>
			</div>

			{/* 规则列表 */}
			{visibleRules.length === 0 ? (
				<div className="settings-empty">
					{isZh ? "当前目录下暂无匹配的规则文件。" : "No matching rule files found."}
				</div>
			) : (
				<div className="mcp-list">
					{visibleRules.map((rule) => (
						<div key={`${rule.scope}:${rule.filePath}`} className="mcp-card">
							<div className="mcp-card-header">
								<div
									className="mcp-card-title"
									style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
								>
									<strong>{rule.fileName}</strong>
									<span className="mcp-badge">
										{rule.scope === "project" ? (isZh ? "项目" : "Project") : isZh ? "全局" : "Global"}
									</span>
									{engineId === "agy" ? <span className="mcp-badge">{triggerLabel(rule.trigger)}</span> : null}
								</div>
								<div style={{ display: "flex", gap: 6 }}>
									<button type="button" className="btn btn-secondary btn-sm" onClick={() => openEditRule(rule)}>
										<FiEdit2 />
										<span>{isZh ? "编辑" : "Edit"}</span>
									</button>
									{!rule.pinned ? (
										<button
											type="button"
											className="btn btn-secondary btn-sm"
											onClick={() => onDelete(rule.scope, rule.name)}
											title={isZh ? "删除" : "Delete"}
										>
											<FiTrash2 />
										</button>
									) : null}
								</div>
							</div>
							{rule.description ? <div className="mcp-card-desc">{rule.description}</div> : null}
							<div className="mcp-card-meta">
								<span className="settings-mono-path">{rule.filePath}</span>
								{rule.globs ? <span className="settings-hint"> · globs: {rule.globs}</span> : null}
							</div>
						</div>
					))}
				</div>
			)}

			{/* 编辑 / 新建弹窗 */}
			{draft ? (
				<div className="modal-backdrop" onClick={() => setDraft(null)}>
					<div
						className="modal-card"
						style={{ maxWidth: 760, width: "92vw", maxHeight: "88vh", display: "flex", flexDirection: "column" }}
						onClick={(e) => e.stopPropagation()}
					>
						<div className="modal-header">
							<h3>
								{draft.mode === "create"
									? isZh
										? "新建规则"
										: "New Rule"
									: isZh
										? `编辑 ${draft.name}`
										: `Edit ${draft.name}`}
							</h3>
							<button type="button" className="btn btn-secondary btn-sm" onClick={() => setDraft(null)}>
								{isZh ? "关闭" : "Close"}
							</button>
						</div>

						<div
							className="modal-body"
							style={{ overflowY: "auto", display: "flex", flexDirection: "column", gap: 10 }}
						>
							{draft.filePath ? (
								<div className="settings-hint settings-mono-path">
									{draft.filePath}
									{draft.resolvedPath ? ` → ${draft.resolvedPath}` : ""}
								</div>
							) : null}

							{draft.scope !== "primary" ? (
								<div style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: 8 }}>
									<label className="field-label">
										<span>{isZh ? "文件名（自动补 .md）" : "File name"}</span>
										<input
											type="text"
											className="field-input"
											value={draft.name}
											disabled={
												draft.mode === "edit" &&
												(draft.name === "AGENTS" || draft.name === "APPEND_SYSTEM" || draft.name === "SYSTEM")
											}
											onChange={(e) => setDraft({ ...draft, name: e.target.value })}
											placeholder="my-rule"
										/>
									</label>
									<label className="field-label">
										<span>{isZh ? "作用域" : "Scope"}</span>
										<select
											className="field-input"
											value={draft.scope}
											disabled={draft.mode === "edit"}
											onChange={(e) => setDraft({ ...draft, scope: e.target.value as "global" | "project" })}
										>
											<option value="global">{isZh ? "全局" : "Global"}</option>
											<option value="project">{isZh ? "项目" : "Project"}</option>
										</select>
									</label>
								</div>
							) : null}

							{!draft.rawMode ? (
								<>
									<div style={{ display: "grid", gridTemplateColumns: "180px 1fr", gap: 8 }}>
										<label className="field-label">
											<span>{isZh ? "触发方式" : "Trigger"}</span>
											<select
												className="field-input"
												value={draft.trigger}
												onChange={(e) => setDraft({ ...draft, trigger: e.target.value as AgyRuleTrigger })}
											>
												<option value="always_on">{triggerLabel("always_on")}</option>
												<option value="model_decision">{triggerLabel("model_decision")}</option>
												<option value="glob">{triggerLabel("glob")}</option>
												<option value="manual">{triggerLabel("manual")}</option>
											</select>
										</label>
										<label className="field-label">
											<span>{isZh ? "适用说明（description）" : "Description"}</span>
											<input
												type="text"
												className="field-input"
												value={draft.description}
												onChange={(e) => setDraft({ ...draft, description: e.target.value })}
												placeholder={isZh ? "何时触发此规则..." : "When to apply..."}
											/>
										</label>
									</div>
									{draft.trigger === "glob" ? (
										<label className="field-label">
											<span>{isZh ? "文件匹配（globs）" : "Globs"}</span>
											<input
												type="text"
												className="field-input"
												value={draft.globs}
												onChange={(e) => setDraft({ ...draft, globs: e.target.value })}
												placeholder="*.ts, src/**/*.tsx"
											/>
										</label>
									) : null}
									<label className="field-label">
										<span>{isZh ? "规则正文（Markdown）" : "Rule Content (Markdown)"}</span>
										<textarea
											className="field-input"
											rows={14}
											style={{ fontFamily: "var(--font-mono)", resize: "vertical" }}
											value={draft.body}
											onChange={(e) => setDraft({ ...draft, body: e.target.value })}
										/>
									</label>
								</>
							) : (
								<label className="field-label">
									<span>{isZh ? "文件内容（Markdown）" : "File Content (Markdown)"}</span>
									<textarea
										className="field-input"
										rows={18}
										style={{ fontFamily: "var(--font-mono)", resize: "vertical" }}
										value={draft.rawContent}
										onChange={(e) => setDraft({ ...draft, rawContent: e.target.value })}
									/>
								</label>
							)}
						</div>

						<div className="modal-footer" style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
							<button type="button" className="btn btn-secondary" onClick={() => setDraft(null)}>
								{isZh ? "取消" : "Cancel"}
							</button>
							<button
								type="button"
								className="btn btn-primary"
								disabled={draft.scope !== "primary" && !draft.name.trim()}
								onClick={handleSave}
							>
								{isZh ? "保存" : "Save"}
							</button>
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
}
