import type { UiPluginInfo } from "../../types";

export const MACHINE_ROOT = "@root";

export const LS_RP_SIZES = "pi-web-ui:rp-sizes";
export const LS_FILES_SHOW_HIDDEN = "pi-web-ui:files-show-hidden";
export type RpWeights = { files: number; widgets: number };
export const DEFAULT_RP_WEIGHTS: RpWeights = { files: 4, widgets: 1 };
export const RP_MIN_FILES_PX = 120;
export const RP_MIN_WIDGETS_PX = 56;

/** 计算分割线顶部相对面板顶部的像素偏移，用于拖拽换算可用高度 */
export function splitTopPx(panel: HTMLElement, split: HTMLElement | null): number {
	if (!split) return 32;
	return Math.max(0, split.getBoundingClientRect().top - panel.getBoundingClientRect().top);
}

export type AttachMode = "reference";

export interface FileMenuCtx {
	target: { id: string; kind: "file" | "dir" | "list"; label: string };
	dir: string;
	project: { path: string; name: string } | null;
}

export const FILES_TAB_ID = "files";
export const SCM_TAB_ID = "scm";

export const EMPTY_PLUGINS: UiPluginInfo[] = [];
export const NOOP_SEND = (): void => {};

/** 取父级 wire 路径（兼容根路径与末尾斜杠） */
export function parentWireOf(p: string): string {
	const w = p.endsWith("/") && p !== "/" ? p.slice(0, -1) : p;
	const i = w.lastIndexOf("/");
	if (i < 0) return "";
	if (i === 0) return "/";
	return w.slice(0, i);
}

/** 机器根、盘符根与文件系统根视为受保护目录，禁止重命名/删除等操作 */
export function isProtectedRoot(p: string): boolean {
	return p === MACHINE_ROOT || p === "/" || /^[A-Za-z]:$/.test(p);
}

export interface SearchTreeNode {
	name: string;
	path: string;
	type: "file" | "dir";
	matched: boolean;
	children: SearchTreeNode[];
}

/** 判断是否为绝对路径 wire（POSIX 或盘符） */
export function isAbsoluteWire(p: string): boolean {
	return p.startsWith("/") || /^[A-Za-z]:([/]|$)/.test(p);
}

export interface FileUploadProgress {
	id: string;
	name: string;
	dir: string;
	phase: "reading" | "waiting" | "unknown" | "success" | "error";
	percent: number;
	error?: string;
}
