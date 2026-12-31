import { MOBILE_RUNTIME_UPDATED } from "../mobile-runtime";

/** 绑定页面可见性、网络恢复与移动端端点热切换监听，返回统一清理函数。 */
export function bindChatWakeListeners(onWake: () => void, onRuntimeUpdated: () => void): () => void {
	if (typeof document !== "undefined") {
		document.addEventListener("visibilitychange", onWake);
	}
	if (typeof window !== "undefined") {
		window.addEventListener("pageshow", onWake);
		window.addEventListener("online", onWake);
		window.addEventListener(MOBILE_RUNTIME_UPDATED, onRuntimeUpdated);
	}
	return () => {
		if (typeof document !== "undefined") {
			document.removeEventListener("visibilitychange", onWake);
		}
		if (typeof window !== "undefined") {
			window.removeEventListener("pageshow", onWake);
			window.removeEventListener("online", onWake);
			window.removeEventListener(MOBILE_RUNTIME_UPDATED, onRuntimeUpdated);
		}
	};
}
