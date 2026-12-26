import { lazy, Suspense, useMemo } from "react";
import type { ComponentProps } from "react";
import type { ScmPanel as ScmPanelComponent } from "../components/SCMPanel";

const ScmPanel = lazy(() => import("../components/SCMPanel").then((m) => ({ default: m.ScmPanel })));

type ScmPanelProps = ComponentProps<typeof ScmPanelComponent>;

export interface AppScmTabParams {
	chat: ScmPanelProps["chat"];
	terminal: ScmPanelProps["terminal"];
	isMobile: boolean;
	drawer: string | null;
	rightCollapsed: boolean;
	openTerminalDrawer: () => void;
	uiScmToolbar: ScmPanelProps["uiScmToolbar"];
	onUiAction: ScmPanelProps["onUiAction"];
}

/** 源码管理右栏标签：按 ScmPanel 真实依赖缓存，避免每次渲染新建击穿 RightPanel memo。 */
export function useAppScmTab({
	chat,
	terminal,
	isMobile,
	drawer,
	rightCollapsed,
	openTerminalDrawer,
	uiScmToolbar,
	onUiAction,
}: AppScmTabParams) {
	const scmChat = useMemo(
		() => chat,
		[
			chat.activeConversationId,
			chat.ready,
			chat.scmData,
			chat.scmDirty,
			chat.status,
			chat.terminals,
			chat.state?.cwd,
			chat.state?.conversationId,
			chat.state?.readOnly,
			chat.state?.sharedConversation?.readOnly,
		],
	);
	const scmTerminal = useMemo(
		() => ({
			create: terminal.create,
			close: terminal.close,
			register: terminal.register,
			restart: terminal.restart,
			select: terminal.select,
		}),
		[terminal.create, terminal.close, terminal.register, terminal.restart, terminal.select],
	);
	const scmTab = useMemo(
		() => (
			<Suspense fallback={null}>
				<ScmPanel
					chat={scmChat}
					terminal={scmTerminal}
					// 只有这一个标签会挂载，所以"可见"就等于"激活"：桌面看右栏是否展开，手机看右抽屉。
					active={isMobile ? drawer === "right" : !rightCollapsed}
					onSwitchToTerminal={openTerminalDrawer}
					uiScmToolbar={uiScmToolbar}
					onUiAction={onUiAction}
				/>
			</Suspense>
		),
		[scmChat, scmTerminal, isMobile, drawer, rightCollapsed, openTerminalDrawer, uiScmToolbar, onUiAction],
	);
	return scmTab;
}
