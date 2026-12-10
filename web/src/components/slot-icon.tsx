import type { ReactNode } from "react";
import {
	FiCode,
	FiCopy,
	FiEdit3,
	FiFileText,
	FiGitBranch,
	FiImage,
	FiRefreshCw,
	FiRotateCcw,
	FiVolume2,
	FiX,
	FiZap,
} from "react-icons/fi";

/**
 * UI 插槽图标标识 → 图标节点的纯映射。
 *
 * 独立为叶子模块：`ToolCallCardParts` 等下层组件需要它，但不应因此反向依赖 `Message.tsx`
 * （否则形成 消息渲染链 的运行时循环依赖）。
 */
const SLOT_ICONS: Record<string, ReactNode> = {
	edit: <FiEdit3 />,
	copy: <FiCopy />,
	branch: <FiGitBranch />,
	text: <FiFileText />,
	markdown: <FiCode />,
	image: <FiImage />,
	undo: <FiRotateCcw />,
	volume: <FiVolume2 />,
	refresh: <FiRefreshCw />,
	x: <FiX />,
};

/** 渲染插槽图标：已知标识用对应图标，未知标识回退闪电；纯符号短串直接展示字形。 */
export function slotIcon(icon?: string): ReactNode {
	const s = (icon ?? "").trim();
	if (!s) return <FiZap />;
	const known = SLOT_ICONS[s.toLowerCase()];
	if (known) return known;
	if (!/[\p{L}\p{N}]/u.test(s) && s.length <= 4) return <span className="msg-action-glyph">{s}</span>;
	return <FiZap />;
}
