/// <reference lib="dom" />

import { closeToolInspector } from "./tool-inspector-state";

interface PreviewTarget {
	path: string;
	name: string;
	startLine?: number;
	endLine?: number;
}

type OpenSink = (file: PreviewTarget) => void;
type OpenListSink = (files: PreviewTarget[], initialIndex?: number) => void;
type OpenChecker = () => boolean;
type OpenFolderSink = (path: string) => void;

let openSink: OpenSink | null = null;
let openListSink: OpenListSink | null = null;
let openChecker: OpenChecker | null = null;
let openFolderSink: OpenFolderSink | null = null;

export function registerFilePreviewHost(
	host: { open: OpenSink; openList?: OpenListSink; isOpen?: OpenChecker; openFolder?: OpenFolderSink } | null,
): void {
	openSink = host?.open ?? null;
	openListSink = host?.openList ?? null;
	openChecker = host?.isOpen ?? null;
	openFolderSink = host?.openFolder ?? null;
}

export function isFilePreviewReady(): boolean {
	return openSink !== null;
}

export function isFilePreviewOpen(): boolean {
	return openChecker ? openChecker() : false;
}

export function resetFilePreviewHost(): void {
	openSink = null;
	openListSink = null;
	openChecker = null;
	openFolderSink = null;
}

export function openFolderInBrowser(path: string): boolean {
	if (!openFolderSink || typeof path !== "string") return false;
	closeToolInspector();
	openFolderSink(path);
	return true;
}

export function openFilePreview(file: PreviewTarget): boolean {
	if ((!openSink && !openListSink) || !file?.path) return false;
	closeToolInspector();
	if (openListSink) {
		openListSink([file], 0);
		return true;
	}
	openSink?.(file);
	return true;
}

export function openFilePreviewList(files: PreviewTarget[], initialIndex = 0): boolean {
	const list = (Array.isArray(files) ? files : []).filter((f) => f && typeof f.path === "string" && f.path);
	if (list.length === 0 || (!openSink && !openListSink)) return false;
	const clamped = Math.min(Math.max(0, initialIndex | 0), list.length - 1);
	closeToolInspector();
	if (openListSink) {
		openListSink(list, clamped);
		return true;
	}
	openSink?.(list[clamped]);
	return true;
}
