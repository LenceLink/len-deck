import type { FileDiffData } from "../file-diff";

export const OPEN_TOOL_DIFF_EVENT = "pi:open-tool-diff";
export const CLOSE_TOOL_DIFF_EVENT = "pi:close-tool-diff";

/**
 * 触发打开工具编辑差异抽屉（样式与「审查」抽屉一致）。
 * 独立于 ToolDiffDrawer.tsx 存放：调用方（ToolCallBlock 等）只依赖这份轻量事件桥，
 * 避免静态引用把本应懒加载的抽屉 chunk 拉回主包。
 */
export function dispatchOpenToolDiff(data: FileDiffData): void {
	window.dispatchEvent(new CustomEvent<FileDiffData>(OPEN_TOOL_DIFF_EVENT, { detail: data }));
}

export function dispatchCloseToolDiff(): void {
	window.dispatchEvent(new Event(CLOSE_TOOL_DIFF_EVENT));
}
