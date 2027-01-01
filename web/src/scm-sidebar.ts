export const SCM_SIDEBAR_DEFAULT = 300;
export const SCM_SIDEBAR_MIN = 200;
export const SCM_SIDEBAR_MAX = 720;
export const SCM_DIFF_MIN = 220;
/** 容器宽度低于此阈值（且非手机视口）时，SCM 收起栏内分栏，改用单栏列表 + 宽抽屉展示 Diff */
export const SCM_SPLIT_MIN_WIDTH = 680;
/** 面板左侧剩余空间达到此阈值时，Diff 宽抽屉紧贴面板左边缘展示，不遮挡右侧文件列表 */
export const SCM_DRAWER_SIDE_MIN_SPACE = 520;
export const SCM_DRAWER_MAX_WIDTH = 860;
export const SCM_SIDEBAR_WIDTH_KEY = "pi-web-ui:scm-sidebar-width";

export interface ScmDrawerGeometry {
	/** 距离视口右边缘的像素偏移（紧贴右栏左侧时等于右栏宽度） */
	right: number;
	/** 宽抽屉宽度（px） */
	width: number;
	/** 是否紧贴面板左侧停靠（true 时不遮挡右栏列表，可直接点选切换文件） */
	dockedBesidePanel: boolean;
}

export function shouldUseScmDiffDrawer(containerWidth: number, isNarrowViewport: boolean): boolean {
	if (isNarrowViewport) return false;
	return Number.isFinite(containerWidth) && containerWidth > 0 && containerWidth < SCM_SPLIT_MIN_WIDTH;
}

export function computeScmDrawerGeometry(panelLeft: number, viewportWidth: number): ScmDrawerGeometry {
	const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
	const left = Number.isFinite(panelLeft) ? Math.max(0, Math.min(vw, panelLeft)) : 0;
	if (left >= SCM_DRAWER_SIDE_MIN_SPACE) {
		const right = Math.max(0, Math.round(vw - left));
		const width = Math.min(SCM_DRAWER_MAX_WIDTH, Math.max(SCM_DRAWER_SIDE_MIN_SPACE, Math.round(left - 16)));
		return { right, width, dockedBesidePanel: true };
	}
	return {
		right: 0,
		width: Math.min(760, Math.max(320, Math.round(vw))),
		dockedBesidePanel: false,
	};
}

export function clampScmSidebarWidth(width: number, containerPx = 0): number {
	if (!Number.isFinite(width)) return SCM_SIDEBAR_DEFAULT;
	const upper = Math.max(
		SCM_SIDEBAR_MIN,
		Math.min(SCM_SIDEBAR_MAX, containerPx > 0 ? containerPx - SCM_DIFF_MIN : SCM_SIDEBAR_MAX),
	);
	return Math.min(upper, Math.max(SCM_SIDEBAR_MIN, Math.round(width)));
}

export function parseScmSidebarWidth(raw: string | null): number {
	if (raw === null || raw.trim() === "") return SCM_SIDEBAR_DEFAULT;
	return clampScmSidebarWidth(Number(raw));
}
