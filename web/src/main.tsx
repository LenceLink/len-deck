import { opaquePortalEnvironment, restorePortalTheme } from "./portal-environment";
import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { LanguageProvider } from "./i18n";
import "./styles.css";
import "highlight.js/styles/github-dark.css";
import { applyTheme, loadTheme } from "./theme";
import { applyFavicon } from "./favicon-settings";
import { setupDesktopWindowDecorations } from "./desktop";
import { initAuthToken } from "./auth-token";
import { installScrollbarGutterVar } from "./scrollbar-gutter";
import { appBase } from "./base-url";
import { installChunkRecovery } from "./chunk-recovery";
import { isMobileRuntime } from "./mobile-runtime";
import { syncMobileNotificationKinds } from "./notify";

const recoverChunk = isMobileRuntime() ? () => false : installChunkRecovery(__BUILD_ID__);

class RootErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
	override state: { error: Error | null } = { error: null };

	static getDerivedStateFromError(error: Error) {
		return { error };
	}

	override componentDidCatch(error: Error, info: unknown) {
		if (recoverChunk(error)) return;
		console.error("RootErrorBoundary caught error:", error, info);
	}

	override render() {
		if (this.state.error) {
			return (
				<div
					style={{
						minHeight: "100vh",
						display: "flex",
						flexDirection: "column",
						alignItems: "center",
						justifyContent: "center",
						padding: "24px",
						background: "var(--bg, rgb(13, 14, 18))",
						color: "var(--text, #e2e8f0)",
						fontFamily: "system-ui, -apple-system, sans-serif",
						textAlign: "center",
					}}
				>
					<h2 style={{ fontSize: "18px", marginBottom: "12px", color: "var(--red, #f43f5e)" }}>
						页面加载出现异常 / App Failed to Render
					</h2>
					<pre
						style={{
							maxWidth: "600px",
							overflow: "auto",
							padding: "12px 16px",
							background: "rgba(0, 0, 0, 0.4)",
							borderRadius: "8px",
							fontSize: "12px",
							lineHeight: "1.5",
							marginBottom: "20px",
							whiteSpace: "pre-wrap",
							wordBreak: "break-word",
							color: "#94a3b8",
						}}
					>
						{this.state.error.message || String(this.state.error)}
					</pre>
					<button
						type="button"
						style={{
							padding: "8px 20px",
							background: "var(--accent, #38bdf8)",
							color: "#0f172a",
							border: "none",
							borderRadius: "6px",
							fontWeight: 600,
							cursor: "pointer",
							fontSize: "13px",
						}}
						onClick={() => window.location.reload()}
					>
						刷新重试 / Reload
					</button>
				</div>
			);
		}
		return this.props.children;
	}
}

initAuthToken();

if (isMobileRuntime()) {
	const syncKinds = () => {
		void syncMobileNotificationKinds().catch((error) => console.warn("Push event settings failed:", error));
	};
	syncKinds();
	window.addEventListener("pi-web-ui:sound-settings", syncKinds);
}

function renderApp() {
	applyTheme(loadTheme());
	createRoot(document.getElementById("root")!).render(
		<StrictMode>
			<RootErrorBoundary>
				<LanguageProvider>
					<App />
				</LanguageProvider>
			</RootErrorBoundary>
		</StrictMode>,
	);
}
applyFavicon();
setupDesktopWindowDecorations();
installScrollbarGutterVar();

// 移动端维持切后台前的输入法弹出/收起状态：
// 1. 在页面内手动收起键盘时及时失焦，避免虚焦导致切回前台后重弹；
// 2. 切后台前若为收起状态则失焦以保持收起，若为弹出状态则保留聚焦以在切回时维持弹出。
function installMobileBackgroundBlur() {
	const isTouchDevice = window.matchMedia?.("(pointer: coarse)")?.matches || isMobileRuntime();
	if (!isTouchDevice) return;
	const NON_TEXT_INPUT_TYPES = new Set([
		"checkbox",
		"radio",
		"file",
		"range",
		"button",
		"submit",
		"reset",
		"color",
		"hidden",
		"image",
	]);
	const isTextInputEl = (el: Element | null): el is HTMLElement => {
		if (!(el instanceof HTMLElement)) return false;
		return (
			el.tagName === "TEXTAREA" ||
			el.isContentEditable ||
			(el.tagName === "INPUT" && !NON_TEXT_INPUT_TYPES.has((el as HTMLInputElement).type))
		);
	};
	const blurFocusedTextInput = () => {
		if (isTextInputEl(document.activeElement)) document.activeElement.blur();
	};

	const vv = window.visualViewport;
	let baselineH = vv ? vv.height : window.innerHeight;
	let keyboardOpen = false;
	let lastKeyboardOpenAt = 0;

	const sampleViewport = () => {
		if (document.visibilityState !== "visible") return;
		const h = vv ? vv.height : window.innerHeight;
		if (h > baselineH) baselineH = h;
		const nextOpen = baselineH - h > 100;
		if (keyboardOpen && !nextOpen) {
			// 在页面内手动收起软键盘时同步失焦，防止后续切后台再回来时误弹出
			blurFocusedTextInput();
		}
		keyboardOpen = nextOpen;
		if (nextOpen) lastKeyboardOpenAt = Date.now();
	};

	vv?.addEventListener("resize", sampleViewport);
	window.addEventListener("resize", sampleViewport);
	window.addEventListener("orientationchange", () => {
		baselineH = vv ? vv.height : window.innerHeight;
		keyboardOpen = false;
	});

	let wasHidden = false;
	let shouldKeepOpenOnReturn = false;
	let restoreTarget: HTMLElement | null = null;

	const handleHide = () => {
		wasHidden = true;
		// 系统在触发 hidden 前可能刚先一步收掉键盘，放宽 250ms 窗口以识别切走前真实状态
		const activeIsInput = isTextInputEl(document.activeElement);
		const recentlyOpen = keyboardOpen || Date.now() - lastKeyboardOpenAt < 250;
		shouldKeepOpenOnReturn = activeIsInput && recentlyOpen;
		restoreTarget = shouldKeepOpenOnReturn ? (document.activeElement as HTMLElement) : null;
		if (!shouldKeepOpenOnReturn) {
			blurFocusedTextInput();
		}
	};

	const handleShow = () => {
		if (!wasHidden) return;
		wasHidden = false;
		if (shouldKeepOpenOnReturn) {
			const target = restoreTarget;
			restoreTarget = null;
			if (target && target.isConnected) {
				if (document.activeElement !== target) {
					target.focus({ preventScroll: true });
				}
				requestAnimationFrame(() => {
					if (target.isConnected) target.scrollIntoView({ block: "nearest", behavior: "smooth" });
				});
			}
		} else {
			restoreTarget = null;
			blurFocusedTextInput();
		}
	};

	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") handleHide();
		else if (document.visibilityState === "visible") handleShow();
	});
	window.addEventListener("pagehide", handleHide);
	window.addEventListener("pageshow", handleShow);
}
installMobileBackgroundBlur();

// 启动时从 localStorage 恢复聊天字号与界面字号缩放，避免首屏闪回默认字号
try {
	const chatFontSize = Number(localStorage.getItem("pi-web-ui:chat-font-size"));
	if (chatFontSize >= 10 && chatFontSize <= 28) {
		document.documentElement.style.setProperty("--chat-font-size", `${chatFontSize}px`);
	}
} catch {}
try {
	const uiFontScale = Number(localStorage.getItem("pi-web-ui:ui-font-scale"));
	if (uiFontScale >= 0.8 && uiFontScale <= 1.4) {
		document.documentElement.style.setProperty("--ui-font-scale", String(uiFontScale));
	}
} catch {}

if (opaquePortalEnvironment) void restorePortalTheme(window).then(renderApp);
else renderApp();

if (import.meta.env.PROD && !isMobileRuntime() && !opaquePortalEnvironment && "serviceWorker" in navigator) {
	window.addEventListener("load", () => {
		const base = appBase();
		navigator.serviceWorker.register(`${base}sw.js`, { scope: base }).catch((err) => {
			console.warn("Service worker registration failed:", err);
		});
	});
}
