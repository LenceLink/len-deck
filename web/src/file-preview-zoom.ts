/**
 * 文件预览缩放持久化：记住上次选择的缩放比例，下次打开预览沿用。
 * 缩放范围与工具栏按钮保持一致：50% ~ 200%，默认 100%。
 */
export const PREVIEW_ZOOM_MIN = 50;
export const PREVIEW_ZOOM_MAX = 200;
export const PREVIEW_ZOOM_DEFAULT = 100;
export const PREVIEW_ZOOM_STEP = 10;
export const PREVIEW_ZOOM_STORAGE_KEY = "pi-web-ui:preview-zoom";

/** 将输入钳位到预览允许的缩放范围；非有限数回退默认值。 */
export function clampPreviewZoom(value: number): number {
	if (!Number.isFinite(value)) return PREVIEW_ZOOM_DEFAULT;
	return Math.min(PREVIEW_ZOOM_MAX, Math.max(PREVIEW_ZOOM_MIN, Math.round(value)));
}

/** 读取上次保存的缩放比例；缺失、损坏或存储不可用时回退 100%。 */
export function loadStoredPreviewZoom(): number {
	if (typeof window === "undefined") return PREVIEW_ZOOM_DEFAULT;
	try {
		const raw = window.localStorage.getItem(PREVIEW_ZOOM_STORAGE_KEY);
		if (!raw) return PREVIEW_ZOOM_DEFAULT;
		return clampPreviewZoom(Number(raw));
	} catch {
		return PREVIEW_ZOOM_DEFAULT;
	}
}

/** 保存缩放比例（先钳位再写）；隐私模式或配额已满导致的写入失败静默忽略。 */
export function saveStoredPreviewZoom(value: number): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(PREVIEW_ZOOM_STORAGE_KEY, String(clampPreviewZoom(value)));
	} catch {
		// 忽略隐私模式或配额已满导致的写入失败
	}
}
