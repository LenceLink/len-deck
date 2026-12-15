import { useEffect, useRef, useState } from "react";

import type { BrowserHostBridge } from "../../browser/contracts";
import type { DraftAttachment } from "./composer-draft";
import { isDesktopShell } from "./desktop";
import { useT, type Translate } from "./i18n";

export const PAGE_PICKER_ZIP_URL =
	"https://github.com/xing-shuyin/pi-web-ui/releases/latest/download/page-picker-extension.zip";

export interface BrowserControlPage {
	origin: string;
	title: string;
	open: boolean;
	/** 用户当前正在看的页面（同一时刻最多一个）。 */
	active?: boolean;
	tabId?: string;
	url?: string;
}

export interface BrowserControlStatus {
	available: boolean;
	native?: boolean;
	desktop?: boolean;
	aiControl?: boolean;
	allowEval?: boolean;
	activeTabId?: string;
	activeOrigin?: string;
	pages: BrowserControlPage[];
	error?: string;
}

interface HostBridge {
	pageCall?: (opts: {
		op: string;
		args?: Record<string, unknown>;
		target?: string;
		timeoutMs?: number;
	}) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
}

function nativeHost(): BrowserHostBridge | undefined {
	const bridge = (window as unknown as { __piBrowser?: BrowserHostBridge }).__piBrowser;
	return bridge?.version === 1 && typeof bridge.pageCall === "function" ? bridge : undefined;
}

const host = (): HostBridge["pageCall"] | undefined => {
	const native = nativeHost();
	if (native) return (opts) => native.pageCall({ ...opts, timeoutMs: opts.timeoutMs ?? 30000 });
	const bridge = (window as unknown as { __piWebUiHost?: HostBridge }).__piWebUiHost;
	return bridge?.pageCall?.bind(bridge);
};

let lastBrowserControl: BrowserControlStatus | null = null;
let lastBrowserControlAt = 0;

export function getLastBrowserControlPages(): BrowserControlPage[] {
	return lastBrowserControl?.available === true ? (lastBrowserControl.pages ?? []) : [];
}

export function pokeBrowserControl(t: Translate): void {
	if (Date.now() - lastBrowserControlAt < 5000) return;
	// 先记节流时间：未装扩展时 query 永远不会写 lastBrowserControlAt，否则每次调用都会重发请求。
	lastBrowserControlAt = Date.now();
	void queryBrowserControl(t).catch(() => {});
}

export async function queryBrowserControl(t: Translate): Promise<BrowserControlStatus> {
	if (isDesktopShell() && !nativeHost()) {
		return {
			available: false,
			pages: [],
			desktop: true,
			error: t("browserControlNoDesktopBridge"),
		};
	}
	const pageCall = host();
	if (!pageCall) {
		return {
			available: false,
			pages: [],
			error: t("browserControlNoHostBridge"),
		};
	}
	try {
		const res = await pageCall({ op: "status", timeoutMs: 5000 });
		if (!res.ok) return { available: false, pages: [], error: res.error ?? t("browserControlNoExtensionStatus") };
		const value = (res.result ?? {}) as Record<string, unknown>;
		const next: BrowserControlStatus = {
			available: value.installed === true,
			...(nativeHost() ? { native: true } : {}),
			aiControl: value.aiControl === true,
			allowEval: value.allowEval === true,
			...(typeof value.activeTabId === "string" ? { activeTabId: value.activeTabId } : {}),
			...(typeof value.activeOrigin === "string" ? { activeOrigin: value.activeOrigin } : {}),
			pages: Array.isArray(value.pages) ? (value.pages as BrowserControlPage[]) : [],
		};
		if (next.available) {
			lastBrowserControl = next;
			lastBrowserControlAt = Date.now();
		}
		return next;
	} catch (err) {
		return { available: false, pages: [], error: err instanceof Error ? err.message : String(err) };
	}
}

export function compactPage(pages: BrowserControlPage[]): BrowserControlPage | null {
	return pages.length === 1 ? pages[0] : null;
}

export function pageCitation(page: { origin: string; title?: string; tabId?: string }): DraftAttachment {
	const target = page.tabId ?? page.origin;
	return {
		path: target,
		name: page.title?.trim() || page.origin,
		mode: "page",
		key: `page:${target}`,
	};
}

export async function openExtensionOptions(): Promise<boolean> {
	const pageCall = host();
	if (!pageCall) return false;
	try {
		const res = await pageCall({ op: "openOptions", timeoutMs: 5000 });
		return res.ok === true;
	} catch {
		return false;
	}
}

export function useBrowserControl(pollMs = 45000): {
	status: BrowserControlStatus | null;
	refresh: () => void;
} {
	const t = useT();
	const [status, setStatus] = useState<BrowserControlStatus | null>(null);
	const refreshRef = useRef<() => void>(() => {});

	useEffect(() => {
		// 每次 effect 独立的取消标志：旧一轮的异步结果/重试不会污染新一轮。
		let cancelled = false;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;

		const run = async (retryIfOffline: boolean) => {
			const next = await queryBrowserControl(t);
			if (cancelled) return;
			setStatus(next);
			if (retryIfOffline && !next.available) {
				if (retryTimer !== null) clearTimeout(retryTimer);
				retryTimer = setTimeout(() => {
					retryTimer = null;
					if (!cancelled) void run(false);
				}, 1500);
			}
		};

		refreshRef.current = () => void run(true);
		void run(true);
		const timer = setInterval(() => void run(false), Math.max(5000, pollMs));
		return () => {
			cancelled = true;
			clearInterval(timer);
			if (retryTimer !== null) {
				clearTimeout(retryTimer);
				retryTimer = null;
			}
			refreshRef.current = () => {};
		};
	}, [t, pollMs]);

	return { status, refresh: () => refreshRef.current() };
}
