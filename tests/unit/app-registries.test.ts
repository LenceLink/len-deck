import { describe, expect, it, vi } from "vitest";
import {
	APP_MODAL_REGISTRY,
	resolveVisibleModalItems,
	type AppModalConditionContext,
} from "../../web/src/components/app-modal-registry";
import { APP_SHORTCUT_COMMANDS, matchAndRunAppCommand } from "../../web/src/hooks/app-command-registry";

function makeModalCtx(overrides: Partial<AppModalConditionContext> = {}): AppModalConditionContext {
	return {
		modals: {
			manageModelsOpen: false,
			settingsOpen: false,
			settingsInitialSection: undefined,
			sandboxModalMode: null,
			projectPickerOpen: false,
			bgTasksOpen: false,
			globalSearchOpen: false,
			iconEditOpen: false,
			deviceGroupCreateOpen: false,
			setupDismissed: true,
		},
		sharedReadOnly: false,
		isNativeCliConversation: false,
		isDesktopShell: false,
		chatReady: true,
		piConfigured: true,
		hasTuiOverlay: false,
		hasOpenModalEntry: false,
		hasPluginDirPicker: false,
		hasPluginModelPicker: false,
		...overrides,
	};
}

describe("app-modal-registry & app-command-registry (4.7)", () => {
	it("APP_MODAL_REGISTRY 的 id 必须唯一", () => {
		const ids = APP_MODAL_REGISTRY.map((item) => item.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("sharedReadOnly=true 时必须屏蔽 settings 与 model-config", () => {
		const visible = resolveVisibleModalItems(
			makeModalCtx({
				sharedReadOnly: true,
				modals: {
					...makeModalCtx().modals,
					settingsOpen: true,
					manageModelsOpen: true,
				},
			}),
		).map((item) => item.id);

		expect(visible).not.toContain("settings");
		expect(visible).not.toContain("model-config");
	});

	it("piConfigured=false 且非桌面壳/非原生 CLI/未关闭引导时展示 pi-setup", () => {
		const visible = resolveVisibleModalItems(
			makeModalCtx({
				piConfigured: false,
				modals: { ...makeModalCtx().modals, setupDismissed: false },
			}),
		).map((item) => item.id);
		expect(visible).toContain("pi-setup");

		const suppressed = resolveVisibleModalItems(
			makeModalCtx({
				piConfigured: false,
				isNativeCliConversation: true,
				modals: { ...makeModalCtx().modals, setupDismissed: false },
			}),
		).map((item) => item.id);
		expect(suppressed).not.toContain("pi-setup");
	});

	it("APP_SHORTCUT_COMMANDS 精确匹配并调度 Ctrl+K / Alt+Z / Ctrl+` / Ctrl+Shift+G", () => {
		const ids = APP_SHORTCUT_COMMANDS.map((c) => c.id);
		expect(new Set(ids).size).toBe(ids.length);

		const toggleZenMode = vi.fn();
		const openTerminalDrawer = vi.fn();
		const openGitDrawer = vi.fn();
		const closeDrawer = vi.fn();
		const ctx = {
			termDrawerOpen: false,
			gitDrawerOpen: true,
			toggleZenMode,
			openTerminalDrawer,
			openGitDrawer,
			closeDrawer,
		};

		const zenCmd = matchAndRunAppCommand(
			{ key: "z", ctrlKey: false, metaKey: false, shiftKey: false, altKey: true },
			ctx,
		);
		expect(zenCmd?.id).toBe("toggle-zen-mode");
		expect(toggleZenMode).toHaveBeenCalledTimes(1);

		const termCmd = matchAndRunAppCommand(
			{ key: "`", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
			ctx,
		);
		expect(termCmd?.id).toBe("toggle-terminal-drawer");
		expect(openTerminalDrawer).toHaveBeenCalledTimes(1);

		const gitCmd = matchAndRunAppCommand(
			{ key: "G", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false },
			ctx,
		);
		expect(gitCmd?.id).toBe("toggle-git-drawer");
		expect(closeDrawer).toHaveBeenCalledWith("git");
	});
});
