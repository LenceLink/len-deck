import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clampPreviewZoom,
	loadStoredPreviewZoom,
	PREVIEW_ZOOM_DEFAULT,
	PREVIEW_ZOOM_MAX,
	PREVIEW_ZOOM_MIN,
	PREVIEW_ZOOM_STORAGE_KEY,
	saveStoredPreviewZoom,
} from "../../web/src/file-preview-zoom";

function installStorage(initial: Record<string, string> = {}, opts?: { throwOnGet?: boolean; throwOnSet?: boolean }) {
	const map = new Map(Object.entries(initial));
	const storage = {
		getItem: vi.fn((key: string) => {
			if (opts?.throwOnGet) throw new Error("storage denied");
			return map.has(key) ? map.get(key)! : null;
		}),
		setItem: vi.fn((key: string, value: string) => {
			if (opts?.throwOnSet) throw new Error("storage quota exceeded");
			map.set(key, value);
		}),
	};
	vi.stubGlobal("window", { localStorage: storage });
	return { map, storage };
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("file-preview-zoom 预览缩放持久化", () => {
	it("clampPreviewZoom 将缩放钳位到 50–200，非法值回落 100", () => {
		expect(clampPreviewZoom(110)).toBe(110);
		expect(clampPreviewZoom(49)).toBe(PREVIEW_ZOOM_MIN);
		expect(clampPreviewZoom(201)).toBe(PREVIEW_ZOOM_MAX);
		expect(clampPreviewZoom(Number.NaN)).toBe(PREVIEW_ZOOM_DEFAULT);
		expect(clampPreviewZoom(Number.POSITIVE_INFINITY)).toBe(PREVIEW_ZOOM_DEFAULT);
	});

	it("保存 110 后下次读取仍为 110", () => {
		const { map } = installStorage();
		saveStoredPreviewZoom(110);
		expect(map.get(PREVIEW_ZOOM_STORAGE_KEY)).toBe("110");
		expect(loadStoredPreviewZoom()).toBe(110);
	});

	it("缺失、空值或损坏数据回退 100", () => {
		installStorage({});
		expect(loadStoredPreviewZoom()).toBe(PREVIEW_ZOOM_DEFAULT);
		installStorage({ [PREVIEW_ZOOM_STORAGE_KEY]: "" });
		expect(loadStoredPreviewZoom()).toBe(PREVIEW_ZOOM_DEFAULT);
		installStorage({ [PREVIEW_ZOOM_STORAGE_KEY]: "abc" });
		expect(loadStoredPreviewZoom()).toBe(PREVIEW_ZOOM_DEFAULT);
	});

	it("越界存储值读取时钳位到合法范围", () => {
		installStorage({ [PREVIEW_ZOOM_STORAGE_KEY]: "999" });
		expect(loadStoredPreviewZoom()).toBe(PREVIEW_ZOOM_MAX);
		installStorage({ [PREVIEW_ZOOM_STORAGE_KEY]: "10" });
		expect(loadStoredPreviewZoom()).toBe(PREVIEW_ZOOM_MIN);
	});

	it("localStorage 读写异常时安全回落且不抛错", () => {
		installStorage({}, { throwOnGet: true, throwOnSet: true });
		expect(loadStoredPreviewZoom()).toBe(PREVIEW_ZOOM_DEFAULT);
		expect(() => saveStoredPreviewZoom(110)).not.toThrow();
	});
});
