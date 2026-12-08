import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
	appId: "com.piwebui.mobile",
	appName: "π",
	webDir: "dist",
	// WebView 首帧底色，避免页面 CSS 绘制前露出默认白底
	backgroundColor: "#101216",
	server: {
		hostname: "localhost",
		androidScheme: "https",
		iosScheme: "capacitor",
		cleartext: true,
	},
	android: { allowMixedContent: true },
	plugins: {
		Keyboard: { resize: "body", resizeOnFullScreen: true },
		SplashScreen: { launchAutoHide: true, launchShowDuration: 400 },
	},
};
export default config;
