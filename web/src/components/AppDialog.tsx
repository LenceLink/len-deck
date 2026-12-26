import { useEffect, useRef, useState } from "react";
import { FiAlertTriangle, FiEdit3, FiHelpCircle, FiInfo } from "react-icons/fi";
import { Modal } from "./Modal";
import { useT } from "../i18n";
import { shouldAutoFocus } from "../touch-device";
import { isImeComposingKey } from "../ime-guard";

export interface AppConfirmOptions {
	title?: string;
	confirmText?: string;
	cancelText?: string;
	danger?: boolean;
}

export interface AppPromptOptions {
	title?: string;
	placeholder?: string;
	confirmText?: string;
	cancelText?: string;
}

export interface AppAlertOptions {
	title?: string;
	confirmText?: string;
}

type DialogRequest =
	| {
			id: number;
			kind: "confirm";
			message: string;
			options?: AppConfirmOptions;
			resolve: (value: boolean) => void;
	  }
	| {
			id: number;
			kind: "prompt";
			message: string;
			defaultValue: string;
			options?: AppPromptOptions;
			resolve: (value: string | null) => void;
	  }
	| {
			id: number;
			kind: "alert";
			message: string;
			options?: AppAlertOptions;
			resolve: () => void;
	  };

let nextDialogId = 1;
const pendingQueue: DialogRequest[] = [];
let hostListener: ((req: DialogRequest | null) => void) | null = null;
let activeDialog: DialogRequest | null = null;

function dispatchNext() {
	if (activeDialog || pendingQueue.length === 0) {
		hostListener?.(activeDialog);
		return;
	}
	activeDialog = pendingQueue.shift() ?? null;
	hostListener?.(activeDialog);
}

function enqueueDialog<T>(
	makeReq: (id: number, resolve: (value: T) => void) => DialogRequest,
	fallback: () => T,
): Promise<T> {
	if (!hostListener || typeof document === "undefined") {
		return Promise.resolve(fallback());
	}
	return new Promise<T>((resolve) => {
		pendingQueue.push(makeReq(nextDialogId++, resolve));
		dispatchNext();
	});
}

/** 应用内异步确认弹窗（替代浏览器原生 window.confirm，兼容 PWA/移动端 WebView） */
export function appConfirm(message: string, options?: AppConfirmOptions): Promise<boolean> {
	return enqueueDialog(
		(id, resolve) => ({ id, kind: "confirm", message, options, resolve }),
		() => window.confirm(message),
	);
}

/** 应用内异步输入弹窗（替代浏览器原生 window.prompt，兼容 PWA/移动端 WebView） */
export function appPrompt(message: string, defaultValue = "", options?: AppPromptOptions): Promise<string | null> {
	return enqueueDialog(
		(id, resolve) => ({ id, kind: "prompt", message, defaultValue, options, resolve }),
		() => window.prompt(message, defaultValue),
	);
}

/** 应用内异步提示弹窗（替代浏览器原生 window.alert，兼容 PWA/移动端 WebView） */
export function appAlert(message: string, options?: AppAlertOptions): Promise<void> {
	return enqueueDialog(
		(id, resolve) => ({ id, kind: "alert", message, options, resolve }),
		() => {
			window.alert(message);
		},
	);
}

/** 挂载在应用根部的全局弹窗宿主 */
export function AppDialogHost() {
	const t = useT();
	const [current, setCurrent] = useState<DialogRequest | null>(activeDialog);
	const [draft, setDraft] = useState("");
	const inputRef = useRef<HTMLInputElement>(null);
	const confirmBtnRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		hostListener = (req) => {
			setCurrent(req);
			if (req?.kind === "prompt") {
				setDraft(req.defaultValue);
			}
		};
		dispatchNext();
		return () => {
			if (hostListener) hostListener = null;
		};
	}, []);

	useEffect(() => {
		if (!current) return;
		if (current.kind === "prompt") {
			if (!shouldAutoFocus()) return;
			const timer = requestAnimationFrame(() => {
				const el = inputRef.current;
				if (!el) return;
				el.focus();
				el.select();
			});
			return () => cancelAnimationFrame(timer);
		}
		const timer = requestAnimationFrame(() => {
			confirmBtnRef.current?.focus();
		});
		return () => cancelAnimationFrame(timer);
	}, [current?.id]);

	if (!current) return null;

	const finish = (result: boolean | string | null | undefined) => {
		const req = current;
		activeDialog = null;
		if (req.kind === "confirm") {
			req.resolve(Boolean(result));
		} else if (req.kind === "prompt") {
			req.resolve(typeof result === "string" ? result : null);
		} else {
			req.resolve();
		}
		dispatchNext();
	};

	const title =
		current.options?.title ||
		(current.kind === "prompt"
			? t("appDialogPromptTitle")
			: current.kind === "alert"
				? t("appDialogAlertTitle")
				: t("appDialogConfirmTitle"));
	// t() 恒返回字符串，原来的 || "确定" / || "取消" 是永远不会走到的死兜底
	const confirmLabel = current.options?.confirmText || t("confirm");
	const cancelLabel = current.kind !== "alert" ? current.options?.cancelText || t("cancel") : "";
	const isDanger = current.kind === "confirm" && Boolean(current.options?.danger);
	// 按弹窗语义给头部配图标：危险确认用警示三角，其余用对应语义图标。
	const dialogIcon = isDanger ? (
		<FiAlertTriangle />
	) : current.kind === "prompt" ? (
		<FiEdit3 />
	) : current.kind === "alert" ? (
		<FiInfo />
	) : (
		<FiHelpCircle />
	);

	return (
		<Modal
			open
			className={`app-dialog-modal${isDanger ? " is-danger" : ""}`}
			title={title}
			icon={dialogIcon}
			onClose={() => finish(current.kind === "confirm" ? false : null)}
		>
			<form
				className="modal-body app-dialog-body"
				onSubmit={(e) => {
					e.preventDefault();
					finish(current.kind === "prompt" ? draft : true);
				}}
			>
				<p className="app-dialog-message">{current.message}</p>
				{current.kind === "prompt" && (
					<input
						ref={inputRef}
						type="text"
						className="app-dialog-input"
						value={draft}
						placeholder={current.options?.placeholder}
						onChange={(e) => setDraft(e.target.value)}
						onKeyDown={(e) => {
							if (isImeComposingKey(e.nativeEvent)) {
								// 组合态回车仍要拦下原生表单提交，避免未上屏拼音被当成确认
								if (e.key === "Enter") e.preventDefault();
								return;
							}
						}}
					/>
				)}
				<div className="app-dialog-actions">
					{current.kind !== "alert" && (
						<button type="button" className="btn" onClick={() => finish(current.kind === "confirm" ? false : null)}>
							{cancelLabel}
						</button>
					)}
					<button
						ref={confirmBtnRef}
						type="submit"
						className={`btn ${current.kind === "confirm" && current.options?.danger ? "danger" : "primary"}`}
					>
						{confirmLabel}
					</button>
				</div>
			</form>
		</Modal>
	);
}
