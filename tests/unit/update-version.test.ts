import { describe, expect, it } from "vitest";
import { resolveUpdateDisplayVersion } from "../../web/src/components/topbar/update-version";

describe("resolveUpdateDisplayVersion（顶栏更新版本号单源）", () => {
	it("非托管网页端：优先使用 check_update 返回版本，未返回时回退 appVersion", () => {
		expect(resolveUpdateDisplayVersion({ updateCurrent: "0.123.0", appVersion: "0.122.0" })).toBe("0.123.0");
		expect(resolveUpdateDisplayVersion({ updateCurrent: undefined, appVersion: "0.122.0" })).toBe("0.122.0");
		expect(resolveUpdateDisplayVersion({ updateCurrent: null, appVersion: undefined })).toBeUndefined();
	});

	it("托管模式：优先使用 appVersion，再回退 updateCurrent", () => {
		expect(resolveUpdateDisplayVersion({ managed: true, appVersion: "0.122.0", updateCurrent: "0.121.0" })).toBe(
			"0.122.0",
		);
		expect(resolveUpdateDisplayVersion({ managed: true, appVersion: undefined, updateCurrent: "0.121.0" })).toBe(
			"0.121.0",
		);
	});

	it("桌面壳模式：按 desktopCurrentVersion → updateCurrent → appVersion 依次回退", () => {
		expect(
			resolveUpdateDisplayVersion({
				inDesktopShell: true,
				desktopCurrentVersion: "0.124.0",
				updateCurrent: "0.123.0",
				appVersion: "0.122.0",
			}),
		).toBe("0.124.0");
		expect(
			resolveUpdateDisplayVersion({
				inDesktopShell: true,
				desktopCurrentVersion: null,
				updateCurrent: undefined,
				appVersion: "0.122.0",
			}),
		).toBe("0.122.0");
	});
});
