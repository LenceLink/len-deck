import { describe, expect, it } from "vitest";
import {
	clampScmSidebarWidth,
	computeScmDrawerGeometry,
	parseScmSidebarWidth,
	SCM_DIFF_MIN,
	SCM_DRAWER_MAX_WIDTH,
	SCM_DRAWER_SIDE_MIN_SPACE,
	SCM_SIDEBAR_DEFAULT,
	SCM_SIDEBAR_MAX,
	SCM_SIDEBAR_MIN,
	SCM_SPLIT_MIN_WIDTH,
	shouldUseScmDiffDrawer,
} from "../../web/src/scm-sidebar.js";

describe("clampScmSidebarWidth", () => {
	it("区间内原样保留（四舍五入到整数像素）", () => {
		expect(clampScmSidebarWidth(320)).toBe(320);
		expect(clampScmSidebarWidth(320.4)).toBe(320);
		expect(clampScmSidebarWidth(320.6)).toBe(321);
	});

	it("低于 / 高于上限 → 夹到区间端点", () => {
		expect(clampScmSidebarWidth(-50)).toBe(SCM_SIDEBAR_MIN);
		expect(clampScmSidebarWidth(0)).toBe(SCM_SIDEBAR_MIN);
		expect(clampScmSidebarWidth(99999)).toBe(SCM_SIDEBAR_MAX);
	});

	it("NaN / Infinity → 默认宽度", () => {
		expect(clampScmSidebarWidth(Number.NaN)).toBe(SCM_SIDEBAR_DEFAULT);
		expect(clampScmSidebarWidth(Number.POSITIVE_INFINITY)).toBe(SCM_SIDEBAR_DEFAULT);
	});

	it("量到容器宽度时给 diff 区留出 SCM_DIFF_MIN", () => {
		expect(clampScmSidebarWidth(700, 900)).toBe(900 - SCM_DIFF_MIN);
		expect(clampScmSidebarWidth(9999, 2000)).toBe(SCM_SIDEBAR_MAX);
		expect(clampScmSidebarWidth(700, 300)).toBe(SCM_SIDEBAR_MIN);
	});

	it("容器宽度未知（0 / 负数）时只按静态上限夹取", () => {
		expect(clampScmSidebarWidth(9999, 0)).toBe(SCM_SIDEBAR_MAX);
		expect(clampScmSidebarWidth(500, -10)).toBe(500);
	});
});

describe("parseScmSidebarWidth", () => {
	it("没有存档 / 空串 → 默认宽度", () => {
		expect(parseScmSidebarWidth(null)).toBe(SCM_SIDEBAR_DEFAULT);
		expect(parseScmSidebarWidth("")).toBe(SCM_SIDEBAR_DEFAULT);
		expect(parseScmSidebarWidth("   ")).toBe(SCM_SIDEBAR_DEFAULT);
	});

	it("坏值（非数字）→ 默认宽度", () => {
		expect(parseScmSidebarWidth("宽一点")).toBe(SCM_SIDEBAR_DEFAULT);
		expect(parseScmSidebarWidth("NaN")).toBe(SCM_SIDEBAR_DEFAULT);
	});

	it("越界存档 → 夹到区间内", () => {
		expect(parseScmSidebarWidth("12")).toBe(SCM_SIDEBAR_MIN);
		expect(parseScmSidebarWidth("100000")).toBe(SCM_SIDEBAR_MAX);
	});

	it("合法存档原样读出", () => {
		expect(parseScmSidebarWidth("420")).toBe(420);
	});
});

describe("shouldUseScmDiffDrawer", () => {
	it("桌面端窄容器（0 < width < SCM_SPLIT_MIN_WIDTH）启用单栏 + 宽抽屉", () => {
		expect(shouldUseScmDiffDrawer(380, false)).toBe(true);
		expect(shouldUseScmDiffDrawer(SCM_SPLIT_MIN_WIDTH - 1, false)).toBe(true);
	});

	it("容器宽够用或未测得宽度时保持栏内分栏", () => {
		expect(shouldUseScmDiffDrawer(SCM_SPLIT_MIN_WIDTH, false)).toBe(false);
		expect(shouldUseScmDiffDrawer(900, false)).toBe(false);
		expect(shouldUseScmDiffDrawer(0, false)).toBe(false);
	});

	it("手机视口沿用既有栏内二级下钻，不弹宽抽屉", () => {
		expect(shouldUseScmDiffDrawer(380, true)).toBe(false);
	});
});

describe("computeScmDrawerGeometry", () => {
	it("面板左侧空间充足时紧贴右栏左侧停靠，不遮挡右侧文件列表", () => {
		const geo = computeScmDrawerGeometry(1060, 1440);
		expect(geo.dockedBesidePanel).toBe(true);
		expect(geo.right).toBe(380);
		expect(geo.width).toBe(SCM_DRAWER_MAX_WIDTH);
	});

	it("面板左侧空间介于最小宽度与最大宽度之间时自适应填满并留边距", () => {
		const geo = computeScmDrawerGeometry(640, 1020);
		expect(geo.dockedBesidePanel).toBe(true);
		expect(geo.right).toBe(380);
		expect(geo.width).toBe(624);
	});

	it("面板左侧空间不足最小阈值时回退为贴右覆盖展示", () => {
		const geo = computeScmDrawerGeometry(SCM_DRAWER_SIDE_MIN_SPACE - 20, 880);
		expect(geo.dockedBesidePanel).toBe(false);
		expect(geo.right).toBe(0);
		expect(geo.width).toBe(760);
	});
});
