import { useSyncExternalStore } from "react";

export type SandboxModalMode = "create" | "promote" | "apply" | null;
export type SettingsInitialSection = "plugins" | undefined;

export interface AppModalState {
	manageModelsOpen: boolean;
	settingsOpen: boolean;
	settingsInitialSection: SettingsInitialSection;
	sandboxModalMode: SandboxModalMode;
	projectPickerOpen: boolean;
	bgTasksOpen: boolean;
	globalSearchOpen: boolean;
	iconEditOpen: boolean;
	deviceGroupCreateOpen: boolean;
	setupDismissed: boolean;
}

function readSetupDismissed(): boolean {
	try {
		return localStorage.getItem("pi_web_setup_dismissed") === "1";
	} catch {
		return false;
	}
}

let state: AppModalState = {
	manageModelsOpen: false,
	settingsOpen: false,
	settingsInitialSection: undefined,
	sandboxModalMode: null,
	projectPickerOpen: false,
	bgTasksOpen: false,
	globalSearchOpen: false,
	iconEditOpen: false,
	deviceGroupCreateOpen: false,
	setupDismissed: readSetupDismissed(),
};

const listeners = new Set<() => void>();

function emit() {
	for (const listener of listeners) listener();
}

function setState(patch: Partial<AppModalState> | ((prev: AppModalState) => Partial<AppModalState>)) {
	const nextPatch = typeof patch === "function" ? patch(state) : patch;
	state = { ...state, ...nextPatch };
	emit();
}

export const appModalActions = {
	setManageModelsOpen(open: boolean) {
		setState({ manageModelsOpen: open });
	},
	openSettings(section?: SettingsInitialSection) {
		setState({ settingsInitialSection: section, settingsOpen: true });
	},
	closeSettings() {
		setState({ settingsOpen: false });
	},
	setSettingsInitialSection(section: SettingsInitialSection) {
		setState({ settingsInitialSection: section });
	},
	setSandboxModalMode(mode: SandboxModalMode) {
		setState({ sandboxModalMode: mode });
	},
	setProjectPickerOpen(open: boolean) {
		setState({ projectPickerOpen: open });
	},
	setBgTasksOpen(open: boolean) {
		setState({ bgTasksOpen: open });
	},
	setGlobalSearchOpen(open: boolean | ((prev: boolean) => boolean)) {
		setState((prev) => ({
			globalSearchOpen: typeof open === "function" ? open(prev.globalSearchOpen) : open,
		}));
	},
	setIconEditOpen(open: boolean) {
		setState({ iconEditOpen: open });
	},
	setDeviceGroupCreateOpen(open: boolean) {
		setState({ deviceGroupCreateOpen: open });
	},
	dismissSetup() {
		setState({ setupDismissed: true });
		try {
			localStorage.setItem("pi_web_setup_dismissed", "1");
		} catch {}
	},
};

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function getSnapshot(): AppModalState {
	return state;
}

export function useAppModalState(): AppModalState {
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
