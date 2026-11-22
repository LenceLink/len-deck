import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { UiState } from "../types";
import { isZhLocale } from "../i18n";
import { formatTokens } from "../format-tokens";
import { cacheMetrics } from "../cache-stats";
import { useFloatingPanel } from "../use-floating-panel";

/**
 * 底栏金额格悬浮明细面板：点击金额打开弹窗，展示当前会话输入总 token、未缓存输入、缓存读取与输出 token。
 */
export function CostUsage({
	tokens,
	costLabel,
	bar,
	title,
	children,
}: {
	tokens?: UiState["stats"]["tokens"];
	costLabel: string;
	bar: "top" | "bottom" | "left" | "right";
	title: string;
	children: ReactNode;
}) {
	const id = useId();
	const zh = isZhLocale();
	const anchor = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	const { panelRef, style, measure } = useFloatingPanel({
		open,
		anchor,
		side: bar === "bottom" ? "top" : "bottom",
		align: bar === "left" ? "left" : "right",
		onClose: () => setOpen(false),
	});

	useLayoutEffect(() => {
		if (open) measure();
	});

	const metrics = cacheMetrics(tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
	const outputTokens = Math.max(0, tokens?.output ?? 0);
	const hasAny = metrics.totalInput > 0 || outputTokens > 0;
	const hitPct = metrics.totalInput > 0 ? `${(metrics.hitRate * 100).toFixed(1)}%` : null;

	const rows: Array<{ key: string; label: string; value: number }> = [
		{ key: "totalInput", label: zh ? "输入总 Token" : "Total Input", value: metrics.totalInput },
		{ key: "uncached", label: zh ? "未缓存输入" : "Uncached Input", value: metrics.miss },
		{ key: "cacheRead", label: zh ? "缓存读取" : "Cache Read", value: metrics.read },
	];
	if (metrics.write > 0) {
		rows.push({ key: "cacheWrite", label: zh ? "缓存写入" : "Cache Write", value: metrics.write });
	}
	rows.push({ key: "output", label: zh ? "输出 Token" : "Output", value: outputTokens });

	return (
		<>
			<button
				ref={anchor}
				type="button"
				className="cost-usage-trigger"
				title={open ? undefined : title}
				data-tip={open ? undefined : title}
				aria-label={title}
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-controls={open ? id : undefined}
				onClick={(e) => {
					e.stopPropagation();
					setOpen((value) => !value);
				}}
			>
				{children}
			</button>
			{open &&
				createPortal(
					<div
						ref={panelRef}
						id={id}
						style={style}
						className="context-usage-panel cost-usage-panel"
						role="dialog"
						aria-labelledby={`${id}-title`}
					>
						<header className="context-usage-header">
							<h3 id={`${id}-title`}>{zh ? "Token 用量" : "Token Usage"}</h3>
							<span>{costLabel}</span>
						</header>
						{hasAny ? (
							<>
								<ul className="context-usage-categories" aria-label={zh ? "Token 明细" : "Token Breakdown"}>
									{rows.map((row) => (
										<li key={row.key} data-cost-row={row.key}>
											<span className="context-usage-dot" aria-hidden="true" />
											<span className="context-usage-label">{row.label}</span>
											<span className="context-usage-value" title={row.value.toLocaleString()}>
												{formatTokens(row.value)}
											</span>
										</li>
									))}
								</ul>
								<p className="context-usage-note">
									{zh
										? `当前会话累计统计${hitPct ? ` · 缓存命中率 ${hitPct}` : ""}`
										: `Session cumulative usage${hitPct ? ` · Cache hit ${hitPct}` : ""}`}
								</p>
							</>
						) : (
							<p className="context-usage-note">
								{zh ? "当前会话暂无 Token 用量记录。" : "No token usage recorded in this session yet."}
							</p>
						)}
					</div>,
					document.body,
				)}
		</>
	);
}
