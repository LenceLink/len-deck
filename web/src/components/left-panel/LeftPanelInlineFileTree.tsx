import { isRenderableGlyphIcon } from "../../plugin-icon";
import type { UiSlotEntry } from "../../ui-slots";

/** 内联槽位动作条里「动作目标」的最小标识（项目行 / 会话行等）。 */
export interface InlineEntryTarget {
	id: string;
	kind?: string;
	label?: string;
}

export interface LeftPanelInlineFileTreeProps {
	/** 待渲染的槽位条目；为空或未定义时不渲染任何节点。 */
	rows: UiSlotEntry[] | undefined;
	/** 包裹 span 的 className（如 `lp-slot-sessions` / `lp-slot-section` / `lp-slot-project`）。 */
	wrapClass: string;
	/** 可选动作目标：传入后按钮点击会带上该目标回调宿主。 */
	target?: InlineEntryTarget;
	/** 条目动作回调：select 传当前值，按钮传 target（若有）。 */
	onUiAction?: (item: UiSlotEntry, value?: string, target?: InlineEntryTarget) => void;
}

/**
 * 渲染一排内联槽位条目（divider / badge / select / 按钮）。
 * 纯展示组件：所有状态与回调都由 props 传入，行为与抽离前完全一致。
 */
export function LeftPanelInlineFileTree({ rows, wrapClass, target, onUiAction }: LeftPanelInlineFileTreeProps) {
	if (!rows || rows.length === 0) return null;
	return (
		<span className={wrapClass}>
			{rows.map((entry, i) => {
				const key = `${entry.id}#${i}`;
				const label = entry.label || entry.id;
				const tip = entry.hint || label;
				if (entry.kind === "divider") return <span key={key} className="lp-slot-divider" aria-hidden="true" />;
				if (entry.kind === "badge")
					return (
						<span key={key} className="lp-slot-badge" title={tip}>
							{entry.badge ?? label}
						</span>
					);
				if (entry.kind === "select" && entry.options?.length)
					return (
						<select
							key={key}
							className="lp-slot-select"
							title={tip}
							aria-label={label}
							value={
								entry.options.some((o) => o.value === entry.value) ? (entry.value as string) : entry.options[0]!.value
							}
							onClick={(e) => e.stopPropagation()}
							onChange={(e) => {
								e.stopPropagation();
								onUiAction?.(entry, e.target.value);
							}}
						>
							{entry.options.map((o) => (
								<option key={o.value} value={o.value}>
									{o.label}
								</option>
							))}
						</select>
					);
				return (
					<button
						key={key}
						type="button"
						className="lp-slot-btn"
						title={tip}
						aria-label={label}
						onClick={(e) => {
							e.stopPropagation();
							if (target) onUiAction?.(entry, undefined, target);
							else onUiAction?.(entry);
						}}
					>
						{isRenderableGlyphIcon(entry.icon) ? <span aria-hidden>{entry.icon!.trim()}</span> : <span>{label}</span>}
					</button>
				);
			})}
		</span>
	);
}
