import type { ReactNode } from "react";
import type { UiMessage } from "../types";
import { summarizeQuietFold } from "../quiet-fold";
import { useT } from "../i18n";

export interface QuietFoldItemProps {
	id: string;
	messages: UiMessage[];
	open: boolean;
	style: "fold" | "zero";
	onToggle: (id: string) => void;
	renderMessage: (message: UiMessage) => ReactNode;
	onRootRef?: (el: HTMLDivElement | null) => void;
}

/** 安静模式折叠项（issue #956）：同一份判定，两种呈现 —— fold 折叠行 / zero 零痕迹。 */
export function QuietFoldItem({ id, messages, open, style, onToggle, renderMessage, onRootRef }: QuietFoldItemProps) {
	const t = useT();
	const summary = summarizeQuietFold(messages);
	const label = t("quietHidden", { count: summary.total });
	const chips: string[] = [];
	if (summary.thinking) chips.push(`${t("thinking")} ${summary.thinking}`);
	if (summary.tools) chips.push(`${t("toolCalls")} ${summary.tools}`);
	if (summary.bash) chips.push(`${t("bashRuns")} ${summary.bash}`);
	if (summary.collab) chips.push(`${t("subagentBadge")} ${summary.collab}`);
	const toggle = () => onToggle(id);
	const onKeyDown = (e: React.KeyboardEvent) => {
		if (e.key !== "Enter" && e.key !== " ") return;
		e.preventDefault();
		toggle();
	};

	return (
		// display: contents 不引入额外布局盒，且 getElementVisualRect 会自动聚合折叠行与展开后 .turn-tools-trail 的完整高度
		<div ref={onRootRef} style={{ display: "contents" }}>
			{style === "zero" ? (
				<div
					className="quiet-gap"
					role="button"
					tabIndex={0}
					aria-expanded={open}
					title={label}
					aria-label={label}
					onClick={toggle}
					onKeyDown={onKeyDown}
				/>
			) : (
				<div
					className="msg-collapsed"
					role="button"
					tabIndex={0}
					aria-expanded={open}
					title={label}
					onClick={toggle}
					onKeyDown={onKeyDown}
				>
					<span className="msg-collapsed-role">{t("quietActivity")}</span>
					<span className="msg-collapsed-body">
						<span className="msg-collapsed-preview">{label}</span>
						{chips.length > 0 && (
							<span className="msg-collapsed-chips">
								{chips.map((c, i) => (
									<span key={i} className="msg-collapsed-chip">
										{c}
									</span>
								))}
							</span>
						)}
					</span>
					<span className="msg-collapsed-action">{open ? t("collapseMsg") : t("expandMsg")}</span>
				</div>
			)}
			{open && <div className="turn-tools-trail">{messages.map((m) => renderMessage(m))}</div>}
		</div>
	);
}
