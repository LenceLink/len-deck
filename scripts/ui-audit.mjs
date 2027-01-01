/**
 * 全界面多视口自动化巡检脚本（`npm run audit:ui`）：
 * 在隔离临时工作区启动本地服务，使用本机 Chrome 无头模式巡检 1440px 桌面、1024px 窄桌面与 390px 手机视口，
 * 检查控制台报错、HTTP 4xx/5xx、横向溢出、浮层越界、按钮截断与占位符泄漏（如 `v…`、`undefined`）。
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "../tests/lib/chrome.mjs";

const REPO = fileURLToPath(new URL("../", import.meta.url));
const base = mkdtempSync(join(tmpdir(), "lendeck-ui-audit-"));
const WORK = join(base, "work");
const DATA_DIR = join(base, "data");
const AGENT_DIR = join(base, "agent");
const PORT = 21000 + Math.floor(Math.random() * 6000);

mkdirSync(join(WORK, "src", "components"), { recursive: true });
writeFileSync(join(WORK, "README.md"), "# Demo Project\n\nLine 1\nLine 2\n");
writeFileSync(
	join(WORK, "src", "components", "ExampleLongComponentNameWithManyWords.tsx"),
	Array.from({ length: 40 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n") + "\n",
);

execFileSync("git", ["init", "-q"], { cwd: WORK });
execFileSync("git", ["config", "user.email", "audit@example.com"], { cwd: WORK });
execFileSync("git", ["config", "user.name", "Audit"], { cwd: WORK });
execFileSync("git", ["add", "."], { cwd: WORK });
execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: WORK });
writeFileSync(join(WORK, "README.md"), "# Demo Project\n\nLine 1 updated\nLine 2\nLine 3 added\n");
writeFileSync(join(WORK, "src", "untracked-demo.ts"), "export const hello = 'world';\n");

const findings = [];
const visited = [];
function record(scene, category, detail) {
	findings.push({ scene, category, detail });
}

async function waitServer() {
	for (let i = 0; i < 120; i++) {
		try {
			if ((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok) return;
		} catch {}
		await sleep(250);
	}
	throw new Error("server did not start");
}

async function auditDom(page, scene) {
	const result = await page.evaluate(() => {
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const issues = [];

		const isVisible = (el) => {
			const s = getComputedStyle(el);
			if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity) === 0) return false;
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0;
		};

		// 1. 页面级横向溢出
		const docOverflow = document.documentElement.scrollWidth - vw;
		if (docOverflow > 2) {
			issues.push({
				category: "horizontal-overflow",
				detail: `document.scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${vw} (+${docOverflow}px)`,
			});
		}

		// 2. 浮层/弹窗/菜单超出视口
		const overlaySelectors = [
			".modal",
			".modal-card",
			".modal-box",
			".dd-menu",
			".ctx-menu",
			".turn-review-drawer",
			".fp-modal",
			".settings-modal",
			".popover",
			".dp-panel",
			"[role='dialog']",
		];
		const seenOverlays = new Set();
		for (const sel of overlaySelectors) {
			for (const el of document.querySelectorAll(sel)) {
				if (seenOverlays.has(el) || !isVisible(el)) continue;
				seenOverlays.add(el);
				const r = el.getBoundingClientRect();
				const cls = el.className?.toString().slice(0, 60) || sel;
				if (r.left < -2 || r.top < -2 || r.right > vw + 2 || r.bottom > vh + 2) {
					issues.push({
						category: "overlay-out-of-viewport",
						detail: `${sel} (${cls}) rect=[${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)}] vs ${vw}x${vh}`,
					});
				}
			}
		}

		// 3. 按钮/Tab/菜单项/chip 溢出或被挤成极小尺寸或被父容器裁剪
		const interactiveEls = document.querySelectorAll(
			"button, [role='tab'], .tab, .dd-item, .ctx-menu-item, .bar-item, .chip, .scm-tab, .rp-tab",
		);
		const clippedSamples = [];
		for (const el of interactiveEls) {
			if (!isVisible(el)) continue;
			const s = getComputedStyle(el);
			const r = el.getBoundingClientRect();
			const label = (el.textContent || el.getAttribute("aria-label") || el.title || "")
				.trim()
				.replace(/\s+/g, " ")
				.slice(0, 36);
			if (el.tagName === "BUTTON" && (r.width < 12 || r.height < 12)) {
				clippedSamples.push(
					`tiny-btn: "${label}" ${Math.round(r.width)}x${Math.round(r.height)} class="${el.className}"`,
				);
			}
			const parent = el.parentElement;
			if (parent) {
				const ps = getComputedStyle(parent);
				const pr = parent.getBoundingClientRect();
				if (
					(ps.overflowX === "hidden" || ps.overflow === "hidden") &&
					pr.width > 0 &&
					(r.right > pr.right + 4 || r.left < pr.left - 4)
				) {
					clippedSamples.push(
						`clipped-by-parent: "${label}" btn=[${Math.round(r.left)},${Math.round(r.right)}] parent=[${Math.round(pr.left)},${Math.round(pr.right)}] class="${el.className}"`,
					);
				}
			}
			if (
				(s.overflowX === "hidden" || s.overflow === "hidden") &&
				s.textOverflow !== "ellipsis" &&
				el.scrollWidth > el.clientWidth + 4 &&
				label
			) {
				clippedSamples.push(
					`text-clipped: "${label}" scrollW=${el.scrollWidth} clientW=${el.clientWidth} class="${el.className}"`,
				);
			}
		}
		for (const sample of Array.from(new Set(clippedSamples)).slice(0, 12)) {
			issues.push({ category: "button-clip-or-tiny", detail: sample });
		}

		// 4. 占位符或异常文本泄漏
		const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
		const badTexts = new Set();
		let node;
		while ((node = walker.nextNode())) {
			const raw = (node.nodeValue || "").trim();
			if (!raw) continue;
			const parent = node.parentElement;
			if (!parent || !isVisible(parent)) continue;
			if (parent.closest("code, pre")) continue;
			if (/^v…$|\bundefined\b|\bNaN\b|\[object Object\]/.test(raw)) {
				badTexts.add(`"${raw.slice(0, 50)}" in <${parent.tagName.toLowerCase()} class="${parent.className}">`);
			}
		}
		for (const t of Array.from(badTexts).slice(0, 6)) {
			issues.push({ category: "placeholder-or-bad-text", detail: t });
		}

		// 5. 输入框/表单贴边检查
		const tightInputs = [];
		for (const el of document.querySelectorAll(
			"input[type='text'], input[type='search'], input[type='number'], textarea, .scm-commit-meta",
		)) {
			if (!isVisible(el)) continue;
			const s = getComputedStyle(el);
			const pl = parseFloat(s.paddingLeft) || 0;
			const bw = parseFloat(s.borderLeftWidth) || 0;
			if (bw > 0 && pl < 3) {
				tightInputs.push(`<${el.tagName.toLowerCase()} class="${el.className}"> borderL=${bw}px padL=${pl}px`);
			}
		}
		for (const item of tightInputs.slice(0, 6)) {
			issues.push({ category: "tight-padding", detail: item });
		}

		// 6. 主要容器横向溢出
		const containerChecks = [
			".panel-left",
			".panel-right",
			".modal-body",
			".modal-card",
			".modal-box",
			".scm-body",
			".topbar",
			".turn-review-drawer",
		];
		for (const sel of containerChecks) {
			for (const el of document.querySelectorAll(sel)) {
				if (!isVisible(el)) continue;
				const s = getComputedStyle(el);
				if (s.overflowX !== "auto" && s.overflowX !== "scroll" && el.scrollWidth > el.clientWidth + 4) {
					issues.push({
						category: "container-overflow",
						detail: `${sel} (${String(el.className).slice(0, 40)}) scrollW=${el.scrollWidth} > clientW=${el.clientWidth} (overflowX=${s.overflowX})`,
					});
				}
			}
		}

		return issues;
	});

	visited.push({ scene, issueCount: result.length });
	for (const item of result) {
		record(scene, item.category, item.detail);
	}
}

async function clickBarItem(page, id) {
	const el = page.locator(`[data-bar-item="${id}"]`).first();
	if ((await el.count()) > 0 && (await el.isVisible())) {
		await el.click();
		return true;
	}
	return false;
}

let server;
let browser;

try {
	if (!CHROME_PATH) {
		console.error("未找到 Chrome（请设置 PI_WEB_CHROME 或安装 Chrome / Playwright Chromium）");
		process.exit(1);
	}
	const childEnv = {
		...process.env,
		PI_WEB_PORT: String(PORT),
		PI_WEB_CWD: WORK,
		PI_WEB_DATA_DIR: DATA_DIR,
		PI_CODING_AGENT_SESSION_DIR: join(AGENT_DIR, "sessions"),
	};
	delete childEnv.PI_WEB_TOKEN;
	server = spawn(process.execPath, ["--import", "./dist/server/resolve-global-sdk.js", "./dist/server/index.js"], {
		cwd: REPO,
		env: childEnv,
		stdio: ["ignore", "pipe", "pipe"],
	});
	await waitServer();

	browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	const page = await context.newPage();

	const consoleErrors = [];
	const failedRequests = [];
	page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error") consoleErrors.push(`console.error: ${m.text()}`);
	});
	page.on("response", (res) => {
		if (res.status() >= 400 && !res.url().includes("favicon")) {
			failedRequests.push(`${res.status()} ${res.url()}`);
		}
	});

	await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
	await page.waitForSelector(".chat-input, .inputbar, textarea", { timeout: 25000 });
	await sleep(2200);

	await auditDom(page, "desktop-1440:initial");

	if (await clickBarItem(page, "host:git")) {
		await sleep(1200);
		await auditDom(page, "desktop-1440:scm-panel");
		const scmFile = page.locator(".scm-item, .scm-file, .scm-row").filter({ hasText: "README.md" }).first();
		if ((await scmFile.count()) > 0 && (await scmFile.isVisible())) {
			await scmFile.click();
			await sleep(1000);
			await auditDom(page, "desktop-1440:scm-review-drawer");
			await page.keyboard.press("Escape");
			await sleep(300);
		}
	}

	for (const [id, name] of [
		["host:new-cli-chat", "new-cli-modal"],
		["host:tasks", "bg-tasks-modal"],
		["host:plugins", "plugins-modal"],
		["host:device-center", "device-center"],
		["host:remote-access", "remote-access"],
		["host:search", "global-search"],
		["host:terminal", "terminal-dock"],
		["host:settings", "settings-modal"],
	]) {
		if (await clickBarItem(page, id)) {
			await sleep(700);
			await auditDom(page, `desktop-1440:${name}`);
			await page.keyboard.press("Escape");
			await sleep(350);
		}
	}

	await page.setViewportSize({ width: 1024, height: 768 });
	await sleep(700);
	await auditDom(page, "desktop-1024:main");
	const moreBtn = page.locator("button[aria-label*='更多'], button[title*='更多'], .topbar-more").first();
	if ((await moreBtn.count()) > 0 && (await moreBtn.isVisible())) {
		await moreBtn.click();
		await sleep(450);
		await auditDom(page, "desktop-1024:topbar-more-menu");
		await page.keyboard.press("Escape");
		await sleep(300);
	}

	await page.setViewportSize({ width: 390, height: 844 });
	await sleep(800);
	await auditDom(page, "mobile-390:main");
	if (await clickBarItem(page, "host:settings")) {
		await sleep(600);
		await auditDom(page, "mobile-390:settings");
		await page.keyboard.press("Escape");
		await sleep(300);
	}

	console.log(
		`UI 巡检完成：覆盖 ${visited.length} 个场景，发现 ${findings.length} 处布局/文本问题，${consoleErrors.length} 条控制台错误，${failedRequests.length} 个失败请求`,
	);
	if (consoleErrors.length > 0) console.error("CONSOLE ERRORS:\n" + consoleErrors.join("\n"));
	if (failedRequests.length > 0) console.error("FAILED REQUESTS:\n" + failedRequests.join("\n"));
	if (findings.length > 0) console.error("UI AUDIT FINDINGS:\n" + JSON.stringify(findings, null, 2));
	if (consoleErrors.length > 0 || failedRequests.length > 0 || findings.length > 0) {
		process.exitCode = 1;
	}
} finally {
	await browser?.close().catch(() => {});
	if (server?.pid) {
		try {
			server.kill("SIGKILL");
		} catch {}
	}
	try {
		rmSync(base, { recursive: true, force: true });
	} catch {}
}
