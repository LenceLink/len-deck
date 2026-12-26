import { cloneElement, isValidElement, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { LuSquareTerminal } from "./extra-icons";
import { useT } from "../i18n";
import { useAppField } from "../app-globals";

/**
 * 「新建 CLI」展开式入口（左栏项目行、侧栏、底栏等窄空间共用）：
 * CLI 按钮在悬停/聚焦时从触发按钮左侧滑出，不额外占宽。
 * 顶栏改用独立栏位条目 host:new-cli-chat，不再内联本组件的展开入口。
 * 弹窗本体仍由 App 懒加载，本组件只依赖轻量入口。
 */
export function NativeCliCreateEntry({
	children,
	cwd,
	onCreateCli,
}: {
	children?: ReactNode;
	cwd?: string;
	onCreateCli?: (cwd?: string) => void;
}) {
	const t = useT();
	const tabs = useAppField("tabs");
	const available = Boolean(onCreateCli) && (!tabs || tabs.includes("terminal"));
	const entryRef = useRef<HTMLSpanElement>(null);
	const cliRef = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	useLayoutEffect(() => {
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
	}, [available]);
	if (!available || !onCreateCli) return children;
	const trigger = isValidElement<{ title?: string; "aria-label"?: string }>(children)
		? cloneElement(children, {
				title: children.props.title ?? t("newChat"),
				"aria-label": children.props["aria-label"] ?? t("newChat"),
			})
		: children;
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
					<LuSquareTerminal size={12} />
				</button>
			</span>
		</span>
	);
}
