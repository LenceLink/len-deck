import { cloneElement, isValidElement, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { FiCommand } from "react-icons/fi";
import { useT } from "../i18n";
import { useAppField } from "../app-globals";

/**
 * hover：CLI 按钮在悬停/聚焦时从触发按钮左侧滑出（左栏项目行等窄空间用，不额外占宽）。
 * inline：CLI 作为独立chip 常驻在触发按钮右侧（顶栏用，不覆盖 logo 等相邻控件）。
 */
export type NativeCliEntryVariant = "hover" | "inline";

/**
 * 「新建 CLI」展开式入口（顶栏 / 左栏 / 底栏共用）。
 * 独立于 NativeCliCreateModal.tsx：调用方只依赖这份轻量组件，弹窗本体仍由 App 懒加载。
 */
export function NativeCliCreateEntry({
	children,
	cwd,
	onCreateCli,
	variant = "hover",
}: {
	children?: ReactNode;
	cwd?: string;
	onCreateCli?: (cwd?: string) => void;
	variant?: NativeCliEntryVariant;
}) {
	const t = useT();
	const tabs = useAppField("tabs");
	const available = Boolean(onCreateCli) && (!tabs || tabs.includes("terminal"));
	const inline = variant === "inline";
	const entryRef = useRef<HTMLSpanElement>(null);
	const cliRef = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	useLayoutEffect(() => {
		if (inline) return;
		const entry = entryRef.current;
		const trigger = entry?.querySelector<HTMLButtonElement>(":scope > button");
		if (!entry || !trigger) return;
		const measure = () => {
			const height = trigger.getBoundingClientRect().height;
			if (height > 0) entry.style.setProperty("--native-cli-action-width", `${height}px`);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(trigger);
		return () => observer.disconnect();
	}, [available, inline]);
	if (!available || !onCreateCli) return children;
	const trigger = isValidElement<{ title?: string; "aria-label"?: string }>(children)
		? cloneElement(children, {
				title: children.props.title ?? t("newChat"),
				"aria-label": children.props["aria-label"] ?? t("newChat"),
			})
		: children;
	if (inline) {
		return (
			<span ref={entryRef} className="native-cli-create-entry" data-cli-variant="inline">
				{trigger}
				<button
					type="button"
					className="chip native-cli-inline-button"
					title={t("nativeCliCreate")}
					aria-label={t("nativeCliCreate")}
					onClick={(event) => {
						event.stopPropagation();
						onCreateCli(cwd);
					}}
				>
					<FiCommand size={14} />
					<span>{t("nativeCli")}</span>
				</button>
			</span>
		);
	}
	return (
		<span
			ref={entryRef}
			className="native-cli-create-entry"
			role="group"
			aria-label={t("newChat")}
			data-cli-expanded={open || undefined}
			onMouseEnter={() => setOpen(true)}
			onMouseLeave={() => setOpen(false)}
			onFocus={() => setOpen(true)}
			onBlur={(event) => {
				if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setOpen(false);
			}}
			onKeyDown={(event) => {
				if (event.key === "ArrowLeft" && open) {
					event.preventDefault();
					cliRef.current?.focus();
				} else if (event.key === "ArrowRight" || event.key === "Escape") {
					event.preventDefault();
					entryRef.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus();
					if (event.key === "Escape") setOpen(false);
				}
			}}
		>
			{trigger}
			<span className="native-cli-create-hover" aria-hidden={!open} inert={!open}>
				<button
					ref={cliRef}
					type="button"
					className="native-cli-create-hover-button"
					title={t("nativeCliCreate")}
					aria-label={t("nativeCliCreate")}
					tabIndex={open ? 0 : -1}
					onClick={(event) => {
						event.stopPropagation();
						setOpen(false);
						onCreateCli(cwd);
					}}
				>
					<FiCommand size={12} />
				</button>
			</span>
		</span>
	);
}
