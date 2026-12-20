import { opaquePortalEnvironment, restorePortalTheme } from "./portal-environment";
import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { LanguageProvider } from "./i18n";
import "highlight.js/styles/github-dark.css";
import "./styles.css";
import "./styles/code-content.css";
import "./styles/touch-ui.css";
import "./styles/quick-ask.css";
import "./styles/scheduler.css";
import "./styles/tpl-wizard.css";
import "./styles/settings-market.css";
import "./styles/tool-inspector.css";
import "./styles/message-markdown.css";
import { applyThemeAndWait, loadTheme } from "./theme";
import { applyFavicon } from "./favicon-settings";
import { setupDesktopWindowDecorations } from "./desktop";
import { initAuthToken } from "./auth-token";
import { installScrollbarGutterVar } from "./scrollbar-gutter";
import { appBase } from "./base-url";
import { installChunkRecovery } from "./chunk-recovery";
import { isMobileRuntime } from "./mobile-runtime";
import { syncMobileNotificationKinds } from "./notify";

const recoverChunk = isMobileRuntime() ? () => false : installChunkRecovery(__BUILD_ID__);

class RootErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; recovering: boolean }> {
	override state: { error: Error | null; recovering: boolean } = { error: null, recovering: false };

	static getDerivedStateFromError(error: Error) {
		return { error, recovering: recoverChunk(error) };
	}

	override componentDidCatch(error: Error, info: unknown) {
		if (this.state.recovering || recoverChunk(error)) return;
		console.error("RootErrorBoundary caught error:", error, info);
	}

	override render() {
		if (this.state.error) {
			if (this.state.recovering) {
				return (
					<div
						style={{
							minHeight: "100vh",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							padding: "24px",
							background: "var(--bg, rgb(13, 14, 18))",
							color: "var(--text-muted, #94a3b8)",
							fontFamily: "system-ui, -apple-system, sans-serif",
							fontSize: "14px",
						}}
					>
						页面资源已更新，正在重新加载…
					</div>
				);
			}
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

async function renderApp() {
	await applyThemeAndWait(loadTheme(), 400);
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

// 移动端切到后台或熄屏时自动失焦文本输入框，防止切回前台时系统自动弹出输入法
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
	const blurFocusedTextInput = () => {
		const el = document.activeElement;
		if (!(el instanceof HTMLElement)) return;
		const isTextInput =
			el.tagName === "TEXTAREA" ||
			el.isContentEditable ||
			(el.tagName === "INPUT" && !NON_TEXT_INPUT_TYPES.has((el as HTMLInputElement).type));
		if (isTextInput) el.blur();
	};
	let wasHidden = false;
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") {
			wasHidden = true;
			blurFocusedTextInput();
		} else if (document.visibilityState === "visible" && wasHidden) {
			wasHidden = false;
			blurFocusedTextInput();
		}
	});
	window.addEventListener("pagehide", () => {
		wasHidden = true;
		blurFocusedTextInput();
	});
	window.addEventListener("pageshow", () => {
		if (!wasHidden) return;
		wasHidden = false;
		blurFocusedTextInput();
	});
}
installMobileBackgroundBlur();

// 根据真实触屏输入动态标记 html.touch-ui，避免部分手机浏览器误报 hover/pointer 媒体查询导致点击后残留悬停底色
function installTouchHoverClass() {
	const root = document.documentElement;
	if (window.matchMedia?.("(pointer: coarse)")?.matches || isMobileRuntime()) {
		root.classList.add("touch-ui");
	}
	document.addEventListener(
		"pointerdown",
		(e) => {
			if (e.pointerType === "touch") root.classList.add("touch-ui");
			else if (e.pointerType === "mouse") root.classList.remove("touch-ui");
		},
		{ capture: true, passive: true },
	);
}
installTouchHoverClass();

// 启动时从 localStorage 恢复聊天字号与界面字号缩放，避免首屏闪回默认字号
try {
	const chatFontSize = Number(localStorage.getItem("pi-web-ui:chat-font-size"));
	if (chatFontSize >= 10 && chatFontSize <= 28) {
		document.documentElement.style.setProperty("--chat-font-size", `${chatFontSize}px`);
	}
} catch {}
try {
	const uiFontScale = Number(localStorage.getItem("pi-web-ui:ui-font-scale"));
	if (uiFontScale >= 0.75 && uiFontScale <= 2) {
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
