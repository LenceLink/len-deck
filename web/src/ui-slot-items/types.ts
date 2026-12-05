import type { UiAlign, UiItemKind, UiSlotId } from "../types";

/** 宿主内置 UI 条目声明（纯数据，无运行时依赖） */
export interface BuiltinUiItem {
	id: string;
	slot: UiSlotId;
	labelKey: string;
	icon?: string;
	kind: UiItemKind;
	order?: number;
	group?: string;
	hidden?: boolean;
	align?: UiAlign;
	view?: string;
	context?: "message" | "session" | "file" | "topbar" | "toolcall";
}
