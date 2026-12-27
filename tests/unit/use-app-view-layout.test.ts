import { describe, expect, it } from "vitest";
import { RIGHT_TAB_FILES, RIGHT_TAB_SCM, isRightPanelTabViewChange } from "../../web/src/hooks/useAppViewLayout";

describe("useAppViewLayout 右栏标签切换与移动抽屉", () => {
	it("从源代码管理切到文件列表时，联动的 view 变化不应收起移动端右抽屉", () => {
		expect(isRightPanelTabViewChange("git", "chat", RIGHT_TAB_FILES)).toBe(true);
		expect(isRightPanelTabViewChange("git", "terminal", RIGHT_TAB_FILES)).toBe(true);
		expect(isRightPanelTabViewChange("git", "chat", "plugin:demo")).toBe(true);
	});

	it("从文件列表切到源代码管理时，保留移动端右抽屉", () => {
		expect(isRightPanelTabViewChange("chat", "git", RIGHT_TAB_SCM)).toBe(true);
		expect(isRightPanelTabViewChange("terminal", "git", RIGHT_TAB_SCM)).toBe(true);
	});

	it("切到其他主视图时仍需收起移动端抽屉", () => {
		expect(isRightPanelTabViewChange("git", "devices", RIGHT_TAB_SCM)).toBe(false);
		expect(isRightPanelTabViewChange("chat", "devices", RIGHT_TAB_FILES)).toBe(false);
		expect(isRightPanelTabViewChange("chat", "canvas", RIGHT_TAB_FILES)).toBe(false);
		// 源码管理标签仍在时离开 git 视图，不是右栏内部标签切换
		expect(isRightPanelTabViewChange("git", "chat", RIGHT_TAB_SCM)).toBe(false);
	});
});
