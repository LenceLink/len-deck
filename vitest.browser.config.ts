import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

/**
 * 解析本机已安装的 Chromium/Chrome 可执行路径：
 * 1. 优先读取环境变量 `PI_WEB_CHROME`；
 * 2. 扫描跨平台 Playwright 缓存目录（Linux `~/.cache/ms-playwright`、Windows `AppData/Local/ms-playwright`、macOS `Library/Caches/ms-playwright`）；
 * 3. 兜底检测系统已安装的 Chrome/Chromium（与 `tests/lib/chrome.mjs` 对齐），避免本机未单独下载 playwright headless shell 时 `npm run test:browser` 启动失败；
 * 4. 若均未命中则返回 `undefined`，交由 Playwright 默认路径解析（适配标准 CI）。
 */
function resolveChromiumExecutable(): string | undefined {
	const envChrome = process.env.PI_WEB_CHROME?.trim();
	if (envChrome && existsSync(envChrome)) return envChrome;

	const cacheRoots = [
		join(homedir(), ".cache", "ms-playwright"),
		join(homedir(), "AppData", "Local", "ms-playwright"),
		join(homedir(), "Library", "Caches", "ms-playwright"),
	];
	const bins = ["chrome", "chrome-headless-shell", "chromium", "chrome.exe", "chrome-headless-shell.exe"];
	for (const cacheRoot of cacheRoots) {
		if (!existsSync(cacheRoot)) continue;
		const entries = readdirSync(cacheRoot).sort().reverse();
		for (const entry of entries) {
			if (!/chromium|chrome/i.test(entry)) continue;
			const entryDir = join(cacheRoot, entry);
			let subs: string[];
			try {
				subs = readdirSync(entryDir);
			} catch {
				continue;
			}
			for (const sub of subs) {
				for (const bin of bins) {
					const candidate = join(entryDir, sub, bin);
					if (existsSync(candidate)) return candidate;
				}
			}
		}
	}

	const systemCandidates = [
		"C:/Program Files/Google/Chrome/Application/chrome.exe",
		"C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/usr/bin/google-chrome",
		"/usr/bin/chromium-browser",
		"/usr/bin/chromium",
	];
	for (const candidate of systemCandidates) {
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

const executablePath = resolveChromiumExecutable();
const linuxRootArgs =
	process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0
		? ["--no-sandbox"]
		: [];

/**
 * 前端组件级真浏览器测试池（Vitest Browser Mode）：
 * - 与默认 `npm test`（Node 环境）完全隔离，仅扫描 `tests/browser/*.browser.test.tsx`；
 * - 强制单实例串行（`fileParallelism: false` + `maxWorkers: 1`），保护低核宿主机不被多浏览器打满；
 * - 专用于 JSDOM 无法可靠验证的真实 DOM 排版、滚动偏移、焦点手势与 CSS 计算样式回归。
 */
export default defineConfig({
	plugins: [react()],
	define: {
		__BUILD_ID__: JSON.stringify("browser-test"),
	},
	resolve: {
		alias: {
			"@pi-web-ui/plugin-sdk/client": join(root, "plugin-sdk", "client.mjs"),
		},
	},
	test: {
		include: ["tests/browser/**/*.browser.test.tsx"],
		fileParallelism: false,
		maxWorkers: 1,
		testTimeout: 30_000,
		hookTimeout: 30_000,
		browser: {
			enabled: true,
			headless: true,
			provider: playwright({
				launchOptions: {
					...(executablePath ? { executablePath } : {}),
					...(linuxRootArgs.length > 0 ? { args: linuxRootArgs } : {}),
				},
			}),
			instances: [{ browser: "chromium" }],
			screenshotFailures: false,
		},
	},
});
