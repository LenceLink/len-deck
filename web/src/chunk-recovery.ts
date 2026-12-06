import { lazy, type ComponentType } from "react";

export function isChunkLoadError(error: unknown): boolean {
	const message =
		typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
	return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Failed to load module script|Expected a JavaScript(?:-or-Wasm)? module script|Unable to preload CSS for|Loading (?:CSS )?chunk .+ failed/i.test(
		message,
	);
}

interface RecoveryEnvironment {
	storage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
	reload: () => void;
	now: () => number;
}

export function createChunkRecovery(buildId: string, env: RecoveryEnvironment) {
	let reloading = false;
	return (error: unknown): boolean => {
		if (!isChunkLoadError(error)) return false;
		if (reloading) return true;
		try {
			const key = "pi-web:chunk-recovery";
			const raw = env.storage.getItem(key);
			const last = raw ? (JSON.parse(raw) as { buildId: string; time: number }) : null;
			const now = env.now();
			if (last && (last.buildId === buildId || now - last.time < 60_000)) return false;
			env.storage.setItem(key, JSON.stringify({ buildId, time: now }));
		} catch {
			return false;
		}
		reloading = true;
		env.reload();
		return true;
	};
}

let activeRecover: ((error: unknown) => boolean) | null = null;

export function installChunkRecovery(buildId: string): (error: unknown) => boolean {
	const recover = createChunkRecovery(buildId, {
		storage: {
			getItem: (key) => window.sessionStorage.getItem(key),
			setItem: (key, value) => window.sessionStorage.setItem(key, value),
		},
		reload: () => window.location.reload(),
		now: Date.now,
	});
	activeRecover = recover;
	window.addEventListener("vite:preloadError", (event) => {
		if (recover((event as Event & { payload: unknown }).payload)) event.preventDefault();
	});
	return recover;
}

/**
 * 带旧版本 chunk 404 自动恢复的 React.lazy 封装：
 * 前端重新构建后旧标签页首次打开懒加载弹窗时，若命中 chunk 加载失败且允许自动刷新，
 * 立即触发页面重载并挂起 Promise，避免先闪出红色崩溃页。
 */
export function lazyWithChunkRecovery<T extends ComponentType<any>>(
	loader: () => Promise<{ default: T }>,
	recoverFn?: (error: unknown) => boolean,
) {
	return lazy(() =>
		loader().catch((error) => {
			const recover = recoverFn ?? activeRecover;
			if (recover?.(error)) {
				return new Promise<{ default: T }>(() => {});
			}
			throw error;
		}),
	);
}
