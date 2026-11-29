import { memo, useState } from "react";
import { FiAlertTriangle, FiShield } from "react-icons/fi";
import { isZhLocale, useI18n, useT } from "../i18n";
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
const DANGEROUS = new Set(["bypassPermissions"]);

/** 模式显示名：中文说明 + 引擎英文原名（orig 取自 cb session/new 的 availableModes.name）。 */
const MODE_LABELS: Record<string, { zh: string; en: string; orig: string }> = {
	autoPick: { zh: "自动允许（不弹窗）", en: "Auto-allow (no prompt)", orig: "driver autoPick" },
	default: { zh: "逐次询问", en: "Ask", orig: "Always Ask" },
	acceptEdits: { zh: "自动接受编辑", en: "Accept edits", orig: "Accept Edits" },
	plan: { zh: "只读规划", en: "Plan", orig: "Plan" },
	auto: { zh: "AI 审查", en: "Auto (AI reviewer)", orig: "Auto" },
	dontAsk: { zh: "不询问（拒绝需审批项）", en: "Don't ask (deny if approval needed)", orig: "Don't Ask" },
	bypassPermissions: { zh: "跳过全部权限", en: "Bypass permissions", orig: "Bypass Permissions" },
	fullAccess: { zh: "完全访问（含危险命令）", en: "Full access", orig: "Full Access" },
};

/**
 * Claude Code permission mode picker for the composer chip row.
 *
 * Mirrors DshPermissionBar: the engine owns the value, this only sends the choice.
 */
export const ClaudePermissionBar = memo(function ClaudePermissionBar({ current, modes, compact = false }: Props) {
	const t = useT();
	const { locale } = useI18n();
	const [open, setOpen] = useState(false);
	if (!current || modes.length === 0) return null;

	const pick = (mode: string) => {
		setOpen(false);
		if (mode !== current) appSend({ type: "claude_permission_mode", mode });
	};

	// 中文/英文说明后统一追加引擎英文原名，便于和 cb 文档、上游界面对照。
	const modeName = (mode: string) => {
		const entry = MODE_LABELS[mode];
		if (!entry) return mode;
		const label = entry[isZhLocale(locale) ? "zh" : "en"];
		return entry.orig && entry.orig !== label ? `${label} · ${entry.orig}` : label;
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
