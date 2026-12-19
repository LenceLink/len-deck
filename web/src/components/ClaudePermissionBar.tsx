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
const DANGEROUS = new Set(["bypassPermissions", "agent-full-access", "autoPick"]);

/** 模式显示名：对齐各引擎官方原名（Claude Code 2.1.336 / CodeBuddy ACP / AGY ACP）。
 *  只保留官方原名与英文回退——界面按官方原名显示，中文译名此前从未被读取，已删。 */
const MODE_LABELS: Record<string, { en: string; orig: string }> = {
	autoPick: { en: "Auto-allow (no prompt)", orig: "Auto-allow (no prompt)" },
	default: { en: "Ask", orig: "Always Ask" },
	manual: { en: "Manual", orig: "Manual" },
	acceptEdits: { en: "Accept edits", orig: "Accept edits" },
	plan: { en: "Plan", orig: "Plan" },
	auto: { en: "Auto (AI reviewer)", orig: "Auto" },
	dontAsk: { en: "Don't ask (deny if approval needed)", orig: "Don't Ask" },
	bypassPermissions: { en: "Bypass permissions", orig: "Bypass Permissions" },
	fullAccess: { en: "Full access", orig: "Full Access" },
	// Codex（codex-acp 的 agent mode）：只读 / 工作区可写 / 自动复核 / 完全访问。
	"read-only": { en: "Read-only", orig: "Read-only" },
	"workspace-write": { en: "Workspace access", orig: "Workspace access" },
	agent: { en: "Auto review", orig: "Auto review" },
	"agent-full-access": { en: "Full access", orig: "Full access" },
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
