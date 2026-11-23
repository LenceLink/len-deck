import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { UiState } from "../types";
import { isZhLocale, useI18n } from "../i18n";
import { formatTokens } from "../format-tokens";
import { formatCostDisplay } from "../cost-format";
import { cacheMetrics } from "../cache-stats";
import { useFloatingPanel } from "../use-floating-panel";

/**
 * 底栏金额格悬浮明细面板：点击金额打开弹窗，展示各分项 Token 量、本项扣费及占总价百分比。
 */
export function CostUsage({
	tokens,
	cost,
	costBreakdown,
	costLabel,
	bar,
	title,
	children,
}: {
	tokens?: UiState["stats"]["tokens"];
	cost?: number;
	costBreakdown?: UiState["stats"]["costBreakdown"];
	costLabel: string;
	bar: "top" | "bottom" | "left" | "right";
	title: string;
	children: ReactNode;
}) {
	const id = useId();
	const { locale } = useI18n();
	const zh = isZhLocale(locale);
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

	const inputCost = costBreakdown ? costBreakdown.input + costBreakdown.cacheRead + costBreakdown.cacheWrite : null;
	const breakdownTotal = costBreakdown ? inputCost! + costBreakdown.output : 0;
	const totalCost = typeof cost === "number" && cost > 0 ? cost : breakdownTotal;

	const fmtCostCell = (val: number | null | undefined) => {
		if (typeof val !== "number" || !Number.isFinite(val)) return "--";
		const parts = formatCostDisplay(val, { fixedDigits: 2 });
		return `${parts.symbol}${parts.value}`;
	};
	const fmtShareCell = (val: number | null | undefined) => {
		if (typeof val !== "number" || !Number.isFinite(val) || totalCost <= 0) return "--";
		return `${((val / totalCost) * 100).toFixed(1)}%`;
	};

	const rows: Array<{ key: string; label: string; value: number; itemCost: number | null }> = [
		{ key: "totalInput", label: zh ? "输入总 Token" : "Total Input", value: metrics.totalInput, itemCost: inputCost },
		{
			key: "uncached",
			label: zh ? "未缓存输入" : "Uncached Input",
			value: metrics.miss,
			itemCost: costBreakdown ? costBreakdown.input : null,
		},
		{
			key: "cacheRead",
			label: zh ? "缓存读取" : "Cache Read",
			value: metrics.read,
			itemCost: costBreakdown ? costBreakdown.cacheRead : null,
		},
	];
	if (metrics.write > 0) {
		rows.push({
			key: "cacheWrite",
			label: zh ? "缓存写入" : "Cache Write",
			value: metrics.write,
			itemCost: costBreakdown ? costBreakdown.cacheWrite : null,
		});
	}
	rows.push({
		key: "output",
		label: zh ? "输出 Token" : "Output",
		value: outputTokens,
		itemCost: costBreakdown ? costBreakdown.output : null,
	});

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
								<ul className="cost-usage-rows" aria-label={zh ? "Token 明细" : "Token Breakdown"}>
									<li className="cost-usage-head">
										<span>{zh ? "分项" : "Item"}</span>
										<span>{zh ? "用量" : "Tokens"}</span>
										<span>{zh ? "扣费" : "Cost"}</span>
										<span>{zh ? "占比" : "Share"}</span>
									</li>
									{rows.map((row) => (
										<li key={row.key} data-cost-row={row.key}>
											<span className="cost-usage-name">
												<span className="context-usage-dot" aria-hidden="true" />
												<span className="context-usage-label">{row.label}</span>
											</span>
											<span className="context-usage-value" title={row.value.toLocaleString()}>
												{formatTokens(row.value)}
											</span>
											<span
												className="context-usage-value"
												title={typeof row.itemCost === "number" ? `$${row.itemCost.toFixed(6)}` : undefined}
											>
												{fmtCostCell(row.itemCost)}
											</span>
											<span className="context-usage-value cost-usage-share">{fmtShareCell(row.itemCost)}</span>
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
