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

/** 驱动虚拟模式的中文/英文修饰名；未列出的原样显示。 */
const MODE_LABELS: Record<string, { zh: string; en: string }> = {
	autoPick: { zh: "自动允许（不弹窗）", en: "Auto-allow (no prompt)" },
	default: { zh: "逐次询问 (Ask)", en: "Ask" },
	acceptEdits: { zh: "自动接受编辑", en: "Accept edits" },
	plan: { zh: "只读规划", en: "Plan" },
	auto: { zh: "AI 审查 (Auto)", en: "Auto (AI reviewer)" },
	dontAsk: { zh: "不询问（拒绝需审批项）", en: "Don't ask (deny when approval needed)" },
	bypassPermissions: { zh: "跳过全部权限", en: "Bypass permissions" },
	fullAccess: { zh: "完全访问（含危险命令）", en: "Full access" },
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

	const modeName = (mode: string) => {
		const entry = MODE_LABELS[mode];
		return entry ? entry[isZhLocale(locale) ? "zh" : "en"] : mode;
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
