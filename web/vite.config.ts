import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { retainBuildAssets } from "./build-assets";
import { DEFAULT_PORT } from "../shared/default-port";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const buildId = process.env.PI_WEB_BUILD_ID ?? new Date().toISOString().replace(/[-:.]/g, "").slice(0, 14);

function swBuildIdPlugin(id: string) {
	return {
		name: "sw-build-id",
		transformIndexHtml() {
			return [{ tag: "meta", attrs: { name: "pi-web-build-id", content: id }, injectTo: "head" as const }];
		},
		closeBundle() {
			const swPath = join(__dirname, "dist", "sw.js");
			if (existsSync(swPath)) {
				const content = readFileSync(swPath, "utf-8");
				writeFileSync(swPath, content.replace(/__BUILD_ID__/g, id), "utf-8");
			}
		},
	};
}

const devApiPort = Number(process.env.PI_WEB_PORT) || DEFAULT_PORT;

export default defineConfig({
	root: __dirname,
	base: "./",
	plugins: [react(), swBuildIdPlugin(buildId), retainBuildAssets(join(__dirname, "dist"))],
	define: {
		__BUILD_ID__: JSON.stringify(buildId),
	},
	build: {
		outDir: join(__dirname, "dist"),
		emptyOutDir: false,
		target: "es2022",
		rollupOptions: {
			output: {
				advancedChunks: {
					groups: [
						{ name: "react", test: /node_modules[\\/](react|react-dom)[\\/]/ },
						{
							name: "markdown",
							test: /node_modules[\\/](react-markdown|remark-gfm|remark-math|remark-breaks|rehype-raw)[\\/]/,
						},
						{
							name: "highlight",
							// 仅匹配 highlight.js 核心/rehype-highlight/lowlight JS，排除样式资源与单独动态按需加载的扩展语言文件
							test: /node_modules[\\/](rehype-highlight|highlight\.js|lowlight)[\\/](?!.*styles[\\/])(?!.*lib[\\/]languages[\\/]).*\.(?:js|mjs|cjs)(?:$|\?)/,
						},
						{
							name: "math",
							test: /(?:node_modules[\\/](rehype-katex|katex)[\\/]|[\\/]markdown-math-renderer\.ts$)/,
						},
						{ name: "xterm", test: /node_modules[\\/]@xterm[\\/](xterm|addon-fit)[\\/]/ },
						{
							name: "app-shared",
							// 仅聚合首屏共用的小体量根目录工具模块、shared/ 纯工具与基础 UI 原语，
							// 避免把仅懒加载组件共用的子目录模块（如 xterm/DeviceCenter/Canvas/Bot 表单）误吸进首屏
							test: /(?:[\\/]web[\\/]src[\\/](?!App\.tsx$|main\.tsx$|desktop-|group-|terminal-|device-|bot-create|bot-draft-|bot-import|file-transfer|image-preview-actions|preset-plugins)[^\\/]+\.tsx?$|[\\/]shared[\\/][^\\/]+\.ts$|[\\/]web[\\/]src[\\/]chat[\\/]chat-storage\.ts$|[\\/]web[\\/]src[\\/]components[\\/](?:Modal|Dropdown|AppDialog|HintTip|CollapsibleHead|extra-icons|copy-button|scroll-viewport-controller|tool-diff-events)\.tsx?$)/,
							minShareCount: 2,
							maxModuleSize: 25_000,
							includeDependenciesRecursively: false,
							priority: -10,
						},
					],
				},
			},
		},
	},
	server: {
		port: 5173,
		proxy: {
			"/api": `http://localhost:${devApiPort}`,
			"/themes": `http://localhost:${devApiPort}`,
			"/plugins": `http://localhost:${devApiPort}`,
			"/plugins-api": `http://localhost:${devApiPort}`,
			"/plugins-shared": `http://localhost:${devApiPort}`,
			"/ws": {
				target: `ws://localhost:${devApiPort}`,
				ws: true,
				configure(proxy) {
					proxy.on("error", (_err, _req, socket) => {
						(socket as { destroy?: () => void } | undefined)?.destroy?.();
					});
					proxy.on("proxyReqWs", (_proxyReq, _req, socket) => {
						socket.on("error", () => {});
					});
				},
			},
		},
	},
});
