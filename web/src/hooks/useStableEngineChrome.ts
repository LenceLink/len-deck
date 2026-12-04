import { useRef } from "react";
import type { ChatState } from "../chat/chat-state-types";

export interface StableEngineChrome {
	goalModeEnabled: boolean;
	dshPermission: ChatState["dshPermission"];
	dshPresets: ChatState["dshPresets"];
}

/**
 * 切引擎过渡态（transition.kind === "engine"）期间冻结目标条显隐与底栏权限/预设控件，
 * 等新引擎 snapshot 落地并清除过渡态时在同一帧原子切换，避免中间帧增高/缩高导致消息区跳动。
 */
export function useStableEngineChrome(chat: ChatState): StableEngineChrome {
	const chromeRef = useRef<StableEngineChrome>({
		goalModeEnabled: chat.settings?.goalModeEnabled !== false,
		dshPermission: chat.dshPermission,
		dshPresets: chat.dshPresets,
	});
	if (chat.transition?.kind !== "engine") {
		chromeRef.current = {
			goalModeEnabled: chat.settings?.goalModeEnabled !== false,
			dshPermission: chat.dshPermission,
			dshPresets: chat.dshPresets,
		};
	}
	return chromeRef.current;
}
