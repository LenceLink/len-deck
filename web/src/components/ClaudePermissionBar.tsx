import { memo, useState } from "react";
import { FiAlertTriangle, FiShield } from "react-icons/fi";
import { useT } from "../i18n";
import { appSend } from "../app-globals";
import { Dropdown, DropdownItem } from "./Dropdown";

interface Props {
	/** Current effective mode reported by the engine. */
	current: string | null;
	/** Legal modes, in the order the CLI documents them. */
	modes: string[];
	compact?: boolean;
}

/** Modes that drop the guard rails; show a warning marker like the DSH danger preset. */
const DANGEROUS = new Set(["bypassPermissions", "agent-full-access"]);

/** 模式显示名：对齐各引擎官方原名（Claude Code 2.1.336 / CodeBuddy ACP / AGY ACP）。 */
const MODE_LABELS: Record<string, { zh: string; en: string; orig: string }> = {
	autoPick: { zh: "自动允许（不弹窗）", en: "Auto-allow (no prompt)", orig: "driver autoPick" },
	default: { zh: "逐次询问", en: "Ask", orig: "Always Ask" },
	manual: { zh: "手动确认", en: "Manual", orig: "Manual" },
	acceptEdits: { zh: "自动接受编辑", en: "Accept edits", orig: "Accept edits" },
	plan: { zh: "只读规划", en: "Plan", orig: "Plan" },
	auto: { zh: "AI 审查", en: "Auto (AI reviewer)", orig: "Auto" },
	dontAsk: { zh: "不询问（拒绝需审批项）", en: "Don't ask (deny if approval needed)", orig: "Don't Ask" },
	bypassPermissions: { zh: "跳过全部权限", en: "Bypass permissions", orig: "Bypass Permissions" },
	fullAccess: { zh: "完全访问（含危险命令）", en: "Full access", orig: "Full Access" },
	// Codex（codex-acp 的 agent mode）：只读 / 工作区可写 / 自动复核 / 完全访问。
	"read-only": { zh: "只读", en: "Read-only", orig: "Read-only" },
	"workspace-write": { zh: "工作区可写", en: "Workspace access", orig: "Workspace access" },
	agent: { zh: "自动复核（仅危险动作询问）", en: "Auto review", orig: "Auto review" },
	"agent-full-access": { zh: "完全访问（含网络与任意文件）", en: "Full access", orig: "Full access" },
};

/**
 * Claude Code permission mode picker for the composer chip row.
 *
 * Mirrors DshPermissionBar: the engine owns the value, this only sends the choice.
 */
export const ClaudePermissionBar = memo(function ClaudePermissionBar({ current, modes, compact = false }: Props) {
	const t = useT();
	const [open, setOpen] = useState(false);
	if (!current || modes.length === 0) return null;

	const pick = (mode: string) => {
		setOpen(false);
		if (mode !== current) appSend({ type: "claude_permission_mode", mode });
	};

	// 仅显示引擎英文原名，未收录的模式原样返回。
	const modeName = (mode: string) => {
		const entry = MODE_LABELS[mode];
		if (!entry) return mode;
		return entry.orig || entry.en || mode;
	};

	const label = (
		<>
			<FiShield />
			<span className="chip-sub" title={t("claudePermDefaultDesc")}>
				{modeName(current)}
				{DANGEROUS.has(current) && <FiAlertTriangle style={{ marginLeft: 3 }} />}
			</span>
		</>
	);

	if (compact) {
		return (
			<Dropdown trigger={label} open={open} onOpenChange={setOpen} direction="up" align="left">
				{modes.map((mode) => (
					<DropdownItem key={mode} active={mode === current} onClick={() => pick(mode)}>
						<span className="dd-preset-name">
							{modeName(mode)}
							{DANGEROUS.has(mode) && <span className="dd-preset-tag warn">{t("claudePermBypassTag")}</span>}
						</span>
					</DropdownItem>
				))}
			</Dropdown>
		);
	}

	return (
		<div className="dsh-presetbar">
			<Dropdown trigger={label} open={open} onOpenChange={setOpen} direction="down" align="left">
				{modes.map((mode) => (
					<DropdownItem key={mode} active={mode === current} onClick={() => pick(mode)}>
						{modeName(mode)}
					</DropdownItem>
				))}
			</Dropdown>
		</div>
	);
});
