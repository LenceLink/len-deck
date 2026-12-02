declare module "@capacitor/core" {
	export interface PluginListenerHandle {
		remove(): Promise<void>;
	}
	export const Capacitor: {
		isNativePlatform(): boolean;
		getPlatform(): string;
	};
	export function registerPlugin<T = unknown>(pluginName: string): T;
}
