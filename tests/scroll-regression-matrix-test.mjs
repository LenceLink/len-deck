import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { BROWSER_LAUNCH_TIMEOUT_MS, CHROME_PATH } from "./lib/chrome.mjs";
import { ensureBuild } from "./lib/ensure-build.mjs";

/**
 * 消息列表滚动回归矩阵 — 真实 Chromium 桌面 + 移动端
 *
 * 覆盖：
 * 1. 首屏打开长会话直达底部且不显示回底浮标；
 * 2. 视口变矮（模拟软键盘弹起）重贴底、保持底部且尾部不截断，恢复高度后仍贴底；
 * 3. 自由上滑脱离跟随：浮标显示、流式内容增长/视口变化不被拉回底部；
 * 4. 吸底态流式内容增长自动跟随到底部、浮标隐藏；
 * 5. 回到底部浮标点击后回底并隐藏；
 * 6. 横向滑动/横向滚轮（代码块/宽表格）不误触发浮标、不破坏吸底态；
 * 7. 工作小窗内层滚动：上翻锁定外层，回底后恢复外层跟随；
 * 8. 桌面端从自由浏览态切换会话后直达新会话底部。
 */

const REPO = fileURLToPath(new URL("../", import.meta.url));
// 随机高位端口（>=8900），严禁占用 8787 / 8910
const PORT = 30000 + Math.floor(Math.random() * 10000);
const base = mkdtempSync(join(tmpdir(), "pi-scroll-matrix-"));
const WORK = join(base, "work");
const DATA_DIR = join(base, "data");
const AGENT_DIR = join(base, "agent");
const SESSIONS_DIR = join(AGENT_DIR, "sessions");
mkdirSync(WORK, { recursive: true });
mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(AGENT_DIR, { recursive: true });
mkdirSync(SESSIONS_DIR, { recursive: true });

writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify({ dummy: { type: "api_key", key: "dummy" } }));
writeFileSync(
	join(AGENT_DIR, "models.json"),
	JSON.stringify({
		providers: {
			dummy: {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:1",
				apiKey: "dummy",
				models: [{ id: "dummy-1", name: "Dummy" }],
			},
		},
	}),
);

function resolveChromiumPath() {
	if (CHROME_PATH && existsSync(CHROME_PATH)) return CHROME_PATH;
	const cacheRoot = join(homedir(), ".cache", "ms-playwright");
	if (existsSync(cacheRoot)) {
		for (const entry of readdirSync(cacheRoot).sort().reverse()) {
			if (!/chromium|chrome/i.test(entry)) continue;
			const dir = join(cacheRoot, entry);
			if (!existsSync(dir)) continue;
			for (const sub of readdirSync(dir)) {
				for (const bin of ["chrome", "chrome-headless-shell", "headless_shell"]) {
					const candidate = join(dir, sub, bin);
					if (existsSync(candidate)) return candidate;
				}
			}
		}
	}
	return "";
}

const FINAL_BODY = [
	"最终回复开头：以下是用于撑开单条回复高度的长文本，验证视口变矮时不会跳回回复开头截断尾部。",
	...Array.from(
		{ length: 34 },
		(_, idx) => `第 ${idx + 1} 段：移动端软键盘弹起与桌面视口收缩时，吸底态必须保持底部并完整露出最终回复尾部。`,
	),
	"",
	"```ts",
	"export const horizontalScrollProbe = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';",
	"```",
	"",
	"| Col1 | Col2 | Col3 | Col4 | Col5 | Col6 | Col7 | Col8 |",
	"| --- | --- | --- | --- | --- | --- | --- | --- |",
	"| val_alpha_1 | val_beta_2 | val_gamma_3 | val_delta_4 | val_epsilon_5 | val_zeta_6 | val_eta_7 | val_theta_8 |",
	"",
	"最终回复结尾：尾部必须可见，不能被跳到回复开头截断。",
	// 把横向溢出探针放在回复末尾，保证流式撑高后仍处于视口内可交互
	"",
	"| Col1 | Col2 | Col3 | Col4 | Col5 | Col6 | Col7 | Col8 |",
	"| --- | --- | --- | --- | --- | --- | --- | --- |",
	"| val_alpha_1 | val_beta_2 | val_gamma_3 | val_delta_4 | val_epsilon_5 | val_zeta_6 | val_eta_7 | val_theta_8 |",
].join("\n");

function seedSession({ sessionId, title, turns, withWorkCluster }) {
	const sessionFile = join(SESSIONS_DIR, `2026-12-06T00-00-00-000Z_${sessionId}.jsonl`);
	const baseTs = Date.now() - 600_000;
	const lines = [
		JSON.stringify({
			type: "session",
			version: 3,
			id: sessionId,
			cwd: WORK,
			timestamp: new Date(baseTs).toISOString(),
		}),
	];
	let prevId = null;
	let ts = baseTs;
	const pushMessage = (id, role, content, extra = {}) => {
		ts += 1000;
		lines.push(
			JSON.stringify({
				type: "message",
				id,
				parentId: prevId,
				timestamp: new Date(ts).toISOString(),
				message: { role, timestamp: ts, content, ...extra },
			}),
		);
		prevId = id;
	};

	for (let i = 1; i <= turns; i++) {
		const isFirst = i === 1;
		pushMessage(`u-${sessionId}-${i}`, "user", [
			{ type: "text", text: isFirst ? title : `${title} 第 ${i} 轮问题：请检查滚动回归矩阵。` },
		]);
		const body = withWorkCluster && i === turns ? null : `${title} 第 ${i} 轮回复：${"滚动回归校验文本。".repeat(6)}`;
		if (body) {
			pushMessage(`a-${sessionId}-${i}`, "assistant", [{ type: "text", text: body }]);
		}
	}
	if (withWorkCluster) {
		// 最后一轮：长思考 + 工具调用 + 长最终回复，形成可展开的工作小窗与超长最终回复
		const longThinking = Array.from({ length: 28 }, (_, idx) => `过程步骤 ${idx + 1}：分析滚动状态机与视口变化。`).join(
			"\n",
		);
		pushMessage(`a-${sessionId}-work-1`, "assistant", [{ type: "thinking", thinking: longThinking }]);
		pushMessage(`a-${sessionId}-work-2`, "assistant", [
			{ type: "toolCall", id: `tc-${sessionId}-1`, name: "bash", arguments: { command: "echo scroll-matrix" } },
		]);
		pushMessage(`tr-${sessionId}-1`, "toolResult", [{ type: "text", text: "scroll-matrix" }], {
			toolCallId: `tc-${sessionId}-1`,
		});
		pushMessage(`a-${sessionId}-final`, "assistant", [{ type: "text", text: FINAL_BODY }]);
	}
	writeFileSync(sessionFile, lines.join("\n") + "\n", "utf-8");
}

const TITLE_A = "滚动矩阵会话A";
const TITLE_B = "滚动矩阵会话B";
seedSession({ sessionId: "scroll-matrix-a", title: TITLE_A, turns: 24, withWorkCluster: true });
seedSession({ sessionId: "scroll-matrix-b", title: TITLE_B, turns: 16, withWorkCluster: false });

let passed = 0;
let failed = 0;
function check(name, cond, detail = "") {
	if (cond) {
		passed++;
		console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ""}`);
	} else {
		failed++;
		console.error(`  ✗ FAIL: ${name}${detail ? ` — ${detail}` : ""}`);
		process.exitCode = 1;
	}
}

let server;
let browser;
let serverLogs = [];

async function startServer() {
	const cleanEnv = { ...process.env };
	for (const k of [
		"PI_WEB_TOKEN",
		"PI_WEB_ENGINE",
		"PI_WEB_ALLOW_HOSTS",
		"PI_WEB_ALLOW_ORIGINS",
		"PI_WEB_LAUNCHED_BY",
		"PI_WEB_SERVICE_NAME",
	]) {
		delete cleanEnv[k];
	}
	server = spawn(process.execPath, [join(REPO, "dist", "server", "index.js")], {
		cwd: REPO,
		env: {
			...cleanEnv,
			PI_WEB_PORT: String(PORT),
			PI_WEB_HOST: "127.0.0.1",
			PI_WEB_CWD: WORK,
			PI_WEB_DATA_DIR: DATA_DIR,
			PI_CODING_AGENT_DIR: AGENT_DIR,
			PI_CODING_AGENT_SESSION_DIR: SESSIONS_DIR,
		},
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	server.stdout.on("data", (d) => serverLogs.push(`[out] ${d}`));
	server.stderr.on("data", (d) => serverLogs.push(`[err] ${d}`));
	for (let i = 0; i < 200; i++) {
		if (server.exitCode !== null) {
			throw new Error(`隔离测试服务端提前退出 (code=${server.exitCode}):\n${serverLogs.join("")}`);
		}
		try {
			const r = await fetch(`http://127.0.0.1:${PORT}/api/health`);
			if (r.ok) return;
		} catch {}
		await sleep(200);
	}
	throw new Error(`隔离测试服务端启动超时:\n${serverLogs.join("")}`);
}

function killServer() {
	if (!server?.pid) return;
	try {
		process.kill(-server.pid, "SIGKILL");
	} catch {
		try {
			server.kill("SIGKILL");
		} catch {}
	}
	server.stdout?.destroy();
	server.stderr?.destroy();
	server = undefined;
}

const metrics = (page) =>
	page.evaluate(() => {
		const m = document.querySelector(".messages");
		if (!m) return null;
		return {
			st: m.scrollTop,
			sh: m.scrollHeight,
			ch: m.clientHeight,
			gap: m.scrollHeight - m.scrollTop - m.clientHeight,
		};
	});

const chipVisible = (page) =>
	page
		.locator(".scroll-bottom")
		.isVisible()
		.catch(() => false);

const drawerLeft = (page) =>
	page.evaluate(() => {
		const el = document.querySelector(".panel-drawer.drawer-left");
		if (!el) return { open: false };
		return { open: el.classList.contains("open") };
	});

function makeSwipe(cdp) {
	return async (x0, y0, x1, y1, { steps = 10, stepMs = 16, end = true } = {}) => {
		await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y: y0 }] });
		for (let i = 1; i <= steps; i++) {
			const k = i / steps;
			await cdp.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: [{ x: x0 + (x1 - x0) * k, y: y0 + (y1 - y0) * k }],
			});
			if (stepMs) await sleep(stepMs);
		}
		if (end) await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	};
}

/** 关闭错误通知条，避免通知浮层遮挡滚轮/触摸落点造成偶发不稳定 */
async function dismissNotices(page) {
	await page.evaluate(() => {
		document.querySelectorAll(".notices .notice").forEach((el) => el.click());
	});
	await sleep(120);
}

async function waitBottom(page, timeout = 6000) {
	try {
		await page.waitForFunction(
			() => {
				const m = document.querySelector(".messages");
				return !!m && m.scrollHeight - m.scrollTop - m.clientHeight < 40;
			},
			undefined,
			{ timeout },
		);
		return true;
	} catch {
		return false;
	}
}

async function openSession(page, title) {
	const row = page.locator(".panel-left .lp-row").filter({ hasText: title }).first();
	// 移动端历史行在屏外抽屉里时 isVisible 仍为 true，必须按视口几何判断
	const rowInViewport = async () =>
		row
			.evaluate((el) => {
				const r = el.getBoundingClientRect();
				return (
					r.width > 0 &&
					r.height > 0 &&
					r.right > 0 &&
					r.left < window.innerWidth &&
					r.bottom > 0 &&
					r.top < window.innerHeight
				);
			})
			.catch(() => false);
	if (!(await rowInViewport())) {
		const menuBtn = page.locator(".topbar button, button.menu-btn").first();
		if (await menuBtn.count()) await menuBtn.click().catch(() => {});
		await sleep(600);
	}
	await row.waitFor({ state: "visible", timeout: 15_000 });
	await row.scrollIntoViewIfNeeded().catch(() => {});
	await row.click();
	await page.waitForFunction(
		(t) => {
			const m = document.querySelector(".messages");
			return !!m && (m.textContent || "").includes(t);
		},
		title,
		{ timeout: 15_000 },
	);
	await page.waitForFunction(() => document.querySelectorAll(".messages .msg").length >= 8, undefined, {
		timeout: 15_000,
	});
	await sleep(700);
}

async function closeDrawerIfOpen(page, cdp, swipe) {
	if (!(await drawerLeft(page)).open) return;
	await swipe(350, 420, 80, 420, { steps: 10, stepMs: 40 });
	await sleep(600);
	if ((await drawerLeft(page)).open) {
		// 兜底 1：点击抽屉右侧露出的遮罩区域（点遮罩中心会落在抽屉上）
		await page.mouse.click(375, 420).catch(() => {});
		await sleep(450);
	}
	if ((await drawerLeft(page)).open) {
		// 兜底 2：Escape 关闭抽屉
		await page.keyboard.press("Escape").catch(() => {});
		await sleep(350);
	}
	if ((await drawerLeft(page)).open) {
		// 兜底 3：直接触发遮罩的点击处理
		await page.evaluate(() => document.querySelector(".drawer-backdrop")?.click());
		await sleep(350);
	}
}

/** 在消息内容尾部持续追加高度，模拟流式吐字撑高；返回采样结果 */
async function runGrowth(page, ticks = 6) {
	return page.evaluate(async (n) => {
		const el = document.querySelector(".messages");
		const content = el.querySelector(".messages-content") || el;
		let maxGap = 0;
		let ticksDone = 0;
		const append = () => {
			const d = document.createElement("div");
			d.style.height = "140px";
			d.dataset.matrixGrowth = "1";
			d.textContent = `stream growth ${ticksDone}`;
			content.appendChild(d);
		};
		for (let i = 0; i < n; i++) {
			append();
			ticksDone++;
			await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
			if (gap > maxGap) maxGap = gap;
		}
		await new Promise((r) => setTimeout(r, 180));
		const finalGap = el.scrollHeight - el.scrollTop - el.clientHeight;
		if (finalGap > maxGap) maxGap = finalGap;
		return { maxGap, finalGap, st: el.scrollTop };
	}, ticks);
}

/** 清理 runGrowth 追加的流式假体，避免把最终回复尾部顶出视口 */
async function clearGrowth(page) {
	await page.evaluate(() => {
		document.querySelectorAll("[data-matrix-growth]").forEach((el) => el.remove());
	});
	await sleep(200);
}

async function expandLastWorkCluster(page) {
	const cluster = page
		.locator(".work-cluster")
		.filter({ has: page.locator(".work-cluster-toggle") })
		.last();
	await cluster.waitFor({ state: "visible", timeout: 8000 });
	const toggle = cluster.locator(".work-cluster-toggle").first();
	const expanded = await toggle.getAttribute("aria-expanded");
	if (expanded !== "true") await toggle.click();
	await sleep(350);
	const workScroll = cluster.locator(".work-cluster-scroll").first();
	await workScroll.waitFor({ state: "visible", timeout: 5000 });
	// 注入足够高的内容，确保小窗内部可滚动（不依赖具体主题/折叠态高度）
	await workScroll.evaluate((scroll) => {
		const inner = scroll.querySelector(".work-cluster-scroll-inner");
		if (!inner) return;
		if (inner.dataset.__matrixInjected) return;
		inner.dataset.__matrixInjected = "1";
		for (let i = 0; i < 14; i++) {
			const d = document.createElement("div");
			d.style.height = "64px";
			d.style.flex = "0 0 auto";
			d.textContent = `work cluster item ${i}`;
			inner.appendChild(d);
		}
	});
	await sleep(250);
	return { cluster, workScroll };
}

async function scrollProbeDebug(page) {
	return page.evaluate(() => {
		const msgs = document.querySelector(".messages");
		if (!msgs) return "no messages";
		const all = Array.from(
			msgs.querySelectorAll(
				"table, pre, .codeblock, .md-table-wrap, .codemode-code, [class*='table'], [class*='code']",
			),
		);
		const last = all.slice(-10).map((el) => {
			const r = el.getBoundingClientRect();
			return `${el.tagName}.${String(el.className).slice(0, 30)} sw=${el.scrollWidth} cw=${el.clientWidth} top=${Math.round(r.top)} bot=${Math.round(r.bottom)}`;
		});
		const cs = getComputedStyle(msgs);
		return `vh=${window.innerHeight} pb=${cs.paddingBottom} count=${all.length} | ${last.join(" || ")}`;
	});
}

async function openCodeBlockBox(page) {
	return page.evaluate(() => {
		const msgs = document.querySelector(".messages");
		if (!msgs) return null;
		const candidates = Array.from(
			msgs.querySelectorAll("pre, .codemode-code, .codeblock, table, .md-table-wrap, .table-wrap, .markdown-table"),
		);
		for (const el of candidates) {
			if (el.scrollWidth - el.clientWidth > 8) {
				const r = el.getBoundingClientRect();
				if (r.width > 20 && r.height > 10 && r.top >= 0 && r.bottom <= window.innerHeight) {
					return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 24), scrollLeft: el.scrollLeft };
				}
			}
		}
		return null;
	});
}

async function runDesktop(browser) {
	console.log("\n=== 桌面端（1280x800） ===");
	const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
	const page = await ctx.newPage();
	const errors = [];
	page.on("pageerror", (e) => errors.push(`[desktop] PAGEERROR: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(`[desktop] CONSOLE_ERROR: ${m.text()}`);
	});

	await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded" });
	await page.waitForSelector(".messages", { timeout: 30_000 });
	await openSession(page, TITLE_A);
	await waitBottom(page);

	// 1. 首屏直达底部
	let m0 = await metrics(page);
	check(
		"首屏打开长会话直达底部且不显示回底浮标",
		Boolean(m0 && m0.gap < 40 && !(await chipVisible(page))),
		m0 ? `gap=${Math.round(m0.gap)} chip=${await chipVisible(page)}` : "no .messages",
	);

	// 2. 视口变矮 / 恢复（吸底态）
	await page.setViewportSize({ width: 1280, height: 520 });
	await sleep(500);
	let mShrink = await metrics(page);
	let tailVisible = await page.evaluate(() => {
		const m = document.querySelector(".messages");
		const msgs = m?.querySelectorAll(".messages .msg");
		const last = msgs?.[msgs.length - 1];
		if (!m || !last) return false;
		const mr = m.getBoundingClientRect();
		const lr = last.getBoundingClientRect();
		return lr.bottom <= mr.bottom + 4 && lr.bottom >= mr.top;
	});
	check(
		"桌面视口变矮：吸底态重贴底且最终回复尾部不被截断",
		Boolean(mShrink && mShrink.gap < 40 && tailVisible && !(await chipVisible(page))),
		mShrink ? `gap=${Math.round(mShrink.gap)} tailVisible=${tailVisible}` : "no metrics",
	);
	await page.setViewportSize({ width: 1280, height: 800 });
	await sleep(500);
	let mRestore = await metrics(page);
	check(
		"桌面视口恢复：吸底态仍保持底部且浮标隐藏",
		Boolean(mRestore && mRestore.gap < 40 && !(await chipVisible(page))),
		mRestore ? `gap=${Math.round(mRestore.gap)}` : "no metrics",
	);

	// 3. 自由上滑不被拉回（含视口变化 + 流式增长）
	await dismissNotices(page);
	await page.mouse.move(640, 420);
	await page.mouse.wheel(0, -1200);
	await sleep(350);
	let mFree = await metrics(page);
	const chipShown = await chipVisible(page);
	check(
		"自由上滑后显示回到底部浮标且离开底部",
		Boolean(mFree && mFree.gap > 300 && chipShown),
		mFree ? `gap=${Math.round(mFree.gap)} chip=${chipShown}` : "no metrics",
	);

	await page.setViewportSize({ width: 1280, height: 520 });
	await sleep(350);
	await page.setViewportSize({ width: 1280, height: 800 });
	await sleep(450);
	let mFreeAfterResize = await metrics(page);
	check(
		"自由浏览态视口变矮/恢复不被拉回底部",
		Boolean(mFreeAfterResize && mFreeAfterResize.gap > 300 && Math.abs(mFreeAfterResize.st - mFree.st) < 120),
		mFreeAfterResize
			? `st ${Math.round(mFree.st)}→${Math.round(mFreeAfterResize.st)} gap=${Math.round(mFreeAfterResize.gap)}`
			: "no metrics",
	);

	const freeGrowth = await runGrowth(page, 5);
	check(
		"自由浏览态流式增长保留锚点不抖动",
		Boolean(freeGrowth.maxGap > 300 && Math.abs(freeGrowth.st - mFreeAfterResize.st) < 120),
		`Δst=${Math.round(freeGrowth.st - mFreeAfterResize.st)} maxGap=${Math.round(freeGrowth.maxGap)}`,
	);

	// 清理流式假体后点击回到底部浮标，确保回复末尾横向探针可见
	await clearGrowth(page);
	// 4. 点击回到底部浮标
	await sleep(500);
	await page.locator(".scroll-bottom").click();
	await sleep(800);
	let mBack = await metrics(page);
	check(
		"点击回到底部浮标后回底并隐藏浮标",
		Boolean(mBack && mBack.gap < 40 && !(await chipVisible(page))),
		mBack ? `gap=${Math.round(mBack.gap)}` : "no metrics",
	);

	// 5. 横向滚轮不误触发浮标、不破坏吸底（此时回复末尾的横向探针可见）
	await dismissNotices(page);
	await page.mouse.move(640, 420);
	await page.mouse.wheel(400, 0);
	await sleep(350);
	let mHoriz = await metrics(page);
	check(
		"桌面横向滚轮不误显示回底浮标、不破坏吸底态",
		Boolean(mHoriz && mHoriz.gap < 40 && !(await chipVisible(page))),
		mHoriz ? `gap=${Math.round(mHoriz.gap)}` : "no metrics",
	);
	const codeBox = await openCodeBlockBox(page);
	check(
		"桌面端找到可见的横向可滚动代码块/表格",
		Boolean(codeBox),
		codeBox ? `x=${Math.round(codeBox.x)}` : await scrollProbeDebug(page),
	);
	if (codeBox) {
		const scrollQuery = ".messages pre, .messages .codemode-code, .messages .md-table-wrap, .messages table";
		const beforeScroll = await page.evaluate(
			(sel) => Array.from(document.querySelectorAll(sel)).map((el) => el.scrollLeft),
			scrollQuery,
		);
		await page.mouse.move(codeBox.x, codeBox.y);
		await page.mouse.wheel(300, 0);
		await sleep(300);
		const afterScroll = await page.evaluate(
			(sel) => Array.from(document.querySelectorAll(sel)).map((el) => el.scrollLeft),
			scrollQuery,
		);
		const maxDelta = Math.max(0, ...afterScroll.map((v, i) => Math.abs(v - (beforeScroll[i] ?? 0))));
		const mAfterCodeWheel = await metrics(page);
		check(
			"代码块上横向滚动不误显示回底浮标",
			Boolean(mAfterCodeWheel && maxDelta > 0 && mAfterCodeWheel.gap < 40 && !(await chipVisible(page))),
			mAfterCodeWheel ? `gap=${Math.round(mAfterCodeWheel.gap)} scrollLeftΔ=${Math.round(maxDelta)}` : "no metrics",
		);
	}

	// 6. 吸底态流式增长自动跟随
	const stickGrowth = await runGrowth(page, 6);
	check(
		"吸底态流式增长自动跟随到底部（无回底浮标）",
		Boolean(stickGrowth.maxGap < 90 && stickGrowth.finalGap < 40 && !(await chipVisible(page))),
		`maxGap=${Math.round(stickGrowth.maxGap)} finalGap=${Math.round(stickGrowth.finalGap)}`,
	);

	// 7. 工作小窗内层滚动：上翻锁外层，回底恢复外层跟随
	const { workScroll } = await expandLastWorkCluster(page);
	await waitBottom(page);
	await workScroll.evaluate((el) => {
		el.scrollTop = el.scrollHeight;
		el.dispatchEvent(new Event("scroll"));
	});
	await sleep(300);
	const outerBeforeWork = await metrics(page);
	const workBox = await workScroll.boundingBox();
	check(
		"工作小窗已展开且可滚动",
		Boolean(workBox && (await workScroll.evaluate((el) => el.scrollHeight - el.clientHeight > 20))),
		workBox ? `box=${Math.round(workBox.width)}x${Math.round(workBox.height)}` : "no box",
	);
	if (workBox) {
		// 小窗位于视口上方（最终回复很长），用真实事件派发到小窗节点触发 React 处理器
		await workScroll.evaluate((el) => {
			el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
			el.scrollTop = 0;
			el.dispatchEvent(new Event("scroll"));
		});
		await sleep(350);
		const outerLocked = await metrics(page);
		check(
			"工作小窗上翻时锁定外层并显示回底浮标",
			Boolean(outerLocked && Math.abs(outerLocked.st - outerBeforeWork.st) < 2 && (await chipVisible(page))),
			outerLocked
				? `outerΔ=${Math.round(outerLocked.st - outerBeforeWork.st)} chip=${await chipVisible(page)}`
				: "no metrics",
		);
		// 滚回小窗底部：恢复外层跟随
		await workScroll.evaluate((el) => {
			el.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
			el.scrollTop = el.scrollHeight;
			el.dispatchEvent(new Event("scroll"));
		});
		await sleep(450);
		const outerResumed = await metrics(page);
		check(
			"工作小窗滑回底部后恢复外层跟随并隐藏浮标",
			Boolean(outerResumed && outerResumed.gap < 40 && !(await chipVisible(page))),
			outerResumed ? `gap=${Math.round(outerResumed.gap)} chip=${await chipVisible(page)}` : "no metrics",
		);
	}

	// 8. 从自由浏览态切换会话直达新会话底部
	await dismissNotices(page);
	await page.mouse.move(640, 420);
	await page.mouse.wheel(0, -1000);
	await sleep(350);
	const mBeforeSwitch = await metrics(page);
	const chipBeforeSwitch = await chipVisible(page);
	check(
		"切会话前已进入自由浏览态",
		chipBeforeSwitch,
		mBeforeSwitch
			? `st=${Math.round(mBeforeSwitch.st)} gap=${Math.round(mBeforeSwitch.gap)} chip=${chipBeforeSwitch}`
			: "no metrics",
	);
	await openSession(page, TITLE_B);
	await waitBottom(page);
	const mSwitch = await metrics(page);
	check(
		"桌面端切换会话后直达新会话底部并隐藏浮标",
		Boolean(mSwitch && mSwitch.gap < 40 && !(await chipVisible(page))),
		mSwitch ? `gap=${Math.round(mSwitch.gap)}` : "no metrics",
	);

	check(
		"桌面端零 pageerror / console.error",
		errors.length === 0,
		errors.length ? errors.slice(0, 3).join(" | ") : "0 errors",
	);
	await ctx.close();
}

async function runMobile(browser) {
	console.log("\n=== 移动端（390x844 + hasTouch） ===");
	const ctx = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		isMobile: true,
		locale: "zh-CN",
		userAgent:
			"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
	});
	const page = await ctx.newPage();
	const errors = [];
	page.on("pageerror", (e) => errors.push(`[mobile] PAGEERROR: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(`[mobile] CONSOLE_ERROR: ${m.text()}`);
	});
	const cdp = await ctx.newCDPSession(page);
	const swipe = makeSwipe(cdp);

	await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded" });
	await page.waitForSelector(".messages", { timeout: 30_000 });
	await openSession(page, TITLE_A);
	await closeDrawerIfOpen(page, cdp, swipe);
	await waitBottom(page);

	// 1. 首屏直达底部
	let m0 = await metrics(page);
	check(
		"移动端首屏打开长会话直达底部且不显示回底浮标",
		Boolean(m0 && m0.gap < 40 && !(await chipVisible(page))),
		m0 ? `gap=${Math.round(m0.gap)} chip=${await chipVisible(page)}` : "no .messages",
	);

	// 2. 视口变矮（软键盘弹起）/ 恢复
	await page.setViewportSize({ width: 390, height: 520 });
	await sleep(550);
	let mShrink = await metrics(page);
	let tailVisible = await page.evaluate(() => {
		const m = document.querySelector(".messages");
		const msgs = m?.querySelectorAll(".messages .msg");
		const last = msgs?.[msgs.length - 1];
		if (!m || !last) return false;
		const mr = m.getBoundingClientRect();
		const lr = last.getBoundingClientRect();
		return lr.bottom <= mr.bottom + 4 && lr.bottom >= mr.top;
	});
	check(
		"移动端软键盘弹起（视口变矮）：吸底态重贴底且最终回复尾部不被截断",
		Boolean(mShrink && mShrink.gap < 40 && tailVisible && !(await chipVisible(page))),
		mShrink ? `gap=${Math.round(mShrink.gap)} tailVisible=${tailVisible}` : "no metrics",
	);
	await page.setViewportSize({ width: 390, height: 844 });
	await sleep(550);
	let mRestore = await metrics(page);
	check(
		"移动端软键盘收起（视口恢复）：吸底态保持底部且浮标隐藏",
		Boolean(mRestore && mRestore.gap < 40 && !(await chipVisible(page))),
		mRestore ? `gap=${Math.round(mRestore.gap)}` : "no metrics",
	);

	// 3. 自由上滑脱离跟随，不被视口恢复/流式增长拉回
	await dismissNotices(page);
	await swipe(195, 220, 195, 640, { steps: 14, stepMs: 22 });
	await sleep(180);
	await swipe(195, 220, 195, 640, { steps: 14, stepMs: 22 });
	await sleep(400);
	let mFree = await metrics(page);
	const chipShown = await chipVisible(page);
	check(
		"移动端自由上滑后显示回到底部浮标且离开底部",
		Boolean(mFree && mFree.gap > 300 && chipShown),
		mFree ? `gap=${Math.round(mFree.gap)} chip=${chipShown}` : "no metrics",
	);

	await page.setViewportSize({ width: 390, height: 520 });
	await sleep(350);
	await page.setViewportSize({ width: 390, height: 844 });
	await sleep(450);
	let mFreeAfterResize = await metrics(page);
	check(
		"移动端自由浏览态视口变矮/恢复不被拉回底部",
		Boolean(mFreeAfterResize && mFreeAfterResize.gap > 300 && Math.abs(mFreeAfterResize.st - mFree.st) < 140),
		mFreeAfterResize
			? `st ${Math.round(mFree.st)}→${Math.round(mFreeAfterResize.st)} gap=${Math.round(mFreeAfterResize.gap)}`
			: "no metrics",
	);

	const freeGrowth = await runGrowth(page, 5);
	check(
		"移动端自由浏览态流式增长保留锚点不抖动",
		Boolean(freeGrowth.maxGap > 300 && Math.abs(freeGrowth.st - mFreeAfterResize.st) < 140),
		`Δst=${Math.round(freeGrowth.st - mFreeAfterResize.st)} maxGap=${Math.round(freeGrowth.maxGap)}`,
	);

	// 清理流式假体后点击回到底部浮标，确保回复末尾横向探针可见
	await clearGrowth(page);
	// 4. 点击回到底部浮标
	await sleep(600);
	await page.locator(".scroll-bottom").click();
	await sleep(900);
	let mBack = await metrics(page);
	check(
		"移动端点击回到底部浮标后回底并隐藏浮标",
		Boolean(mBack && mBack.gap < 40 && !(await chipVisible(page))),
		mBack ? `gap=${Math.round(mBack.gap)}` : "no metrics",
	);

	// 5. 横向滑动不误触发浮标、不破坏吸底态（此时回复末尾的横向探针可见）
	await dismissNotices(page);
	const codeBox = await openCodeBlockBox(page);
	check(
		"移动端找到可见的横向可滚动代码块/表格",
		Boolean(codeBox),
		codeBox ? `x=${Math.round(codeBox.x)} y=${Math.round(codeBox.y)}` : await scrollProbeDebug(page),
	);
	if (codeBox) {
		const scrollQuery = ".messages pre, .messages .codemode-code, .messages .md-table-wrap, .messages table";
		const beforeScroll = await page.evaluate((sel) => {
			const els = Array.from(document.querySelectorAll(sel));
			return els.map((el) => el.scrollLeft);
		}, scrollQuery);
		await swipe(codeBox.x + 80, codeBox.y, codeBox.x - 80, codeBox.y + 3, { steps: 8, stepMs: 20 });
		await sleep(400);
		const afterScroll = await page.evaluate((sel) => {
			const els = Array.from(document.querySelectorAll(sel));
			return els.map((el) => el.scrollLeft);
		}, scrollQuery);
		const maxDelta = Math.max(0, ...afterScroll.map((v, i) => Math.abs(v - (beforeScroll[i] ?? 0))));
		const mAfterCode = await metrics(page);
		check(
			"移动端代码块横向滑动不误显示回底浮标、不破坏吸底态",
			Boolean(
				mAfterCode &&
				maxDelta > 0 &&
				mAfterCode.gap < 40 &&
				!(await chipVisible(page)) &&
				!(await drawerLeft(page)).open,
			),
			mAfterCode
				? `gap=${Math.round(mAfterCode.gap)} scrollLeftΔ=${Math.round(maxDelta)} chip=${await chipVisible(page)}`
				: "no metrics",
		);
	} else {
		// 兜底：仅做小于轴锁阈值的横向微滑，验证不误触发浮标
		await swipe(200, 420, 192, 422, { steps: 4, stepMs: 20 });
		await sleep(400);
		const mAfterSwipe = await metrics(page);
		check(
			"移动端消息区横向微滑不误显示回底浮标、不破坏吸底态",
			Boolean(mAfterSwipe && mAfterSwipe.gap < 40 && !(await chipVisible(page))),
			mAfterSwipe ? `gap=${Math.round(mAfterSwipe.gap)} chip=${await chipVisible(page)}` : "no metrics",
		);
	}

	// 6. 吸底态流式增长自动跟随（横向滑动后吸底态未被破坏）
	const stickGrowth = await runGrowth(page, 6);
	check(
		"移动端吸底态流式增长自动跟随到底部（无回底浮标）",
		Boolean(stickGrowth.maxGap < 90 && stickGrowth.finalGap < 40 && !(await chipVisible(page))),
		`maxGap=${Math.round(stickGrowth.maxGap)} finalGap=${Math.round(stickGrowth.finalGap)}`,
	);

	// 7. 移动端工作小窗触摸内层滚动：上翻脱离，松手贴底恢复外层跟随
	const { workScroll } = await expandLastWorkCluster(page);
	await waitBottom(page);
	await workScroll.evaluate((el) => {
		el.scrollTop = el.scrollHeight;
		el.dispatchEvent(new Event("scroll"));
	});
	await sleep(300);
	const outerBeforeWork = await metrics(page);
	const workBox = await workScroll.boundingBox();
	const workScrollable = await workScroll.evaluate((el) => el.scrollHeight - el.clientHeight);
	check(
		"移动端工作小窗已展开且可滚动",
		Boolean(workBox && workBox.height > 80 && workScrollable > 20),
		workBox ? `box=${Math.round(workBox.width)}x${Math.round(workBox.height)} overflow=${workScrollable}` : "no box",
	);
	if (workBox) {
		// 小窗在视口上方，直接在其节点上派发带 touches 的合成触摸事件，真实执行 React/原生监听器
		await workScroll.evaluate((el) => {
			const fire = (type, x, y) => {
				const ev = new Event(type, { bubbles: true, cancelable: true });
				const point = { identifier: 1, target: el, clientX: x, clientY: y, pageX: x, pageY: y };
				const touches = type === "touchend" ? [] : [point];
				Object.defineProperty(ev, "touches", { value: touches });
				Object.defineProperty(ev, "targetTouches", { value: touches });
				Object.defineProperty(ev, "changedTouches", { value: [point] });
				el.dispatchEvent(ev);
			};
			fire("touchstart", 120, 200);
			fire("touchmove", 120, 260);
			fire("touchmove", 120, 320);
			el.scrollTop = 0;
			el.dispatchEvent(new Event("scroll"));
		});
		await sleep(300);
		const outerLocked = await metrics(page);
		check(
			"移动端工作小窗上翻时锁定外层并显示回底浮标",
			Boolean(outerLocked && Math.abs(outerLocked.st - outerBeforeWork.st) < 2 && (await chipVisible(page))),
			outerLocked
				? `outerΔ=${Math.round(outerLocked.st - outerBeforeWork.st)} chip=${await chipVisible(page)}`
				: "no metrics",
		);
		// 小窗滚回底部并松手：恢复外层跟随
		await workScroll.evaluate((el) => {
			const fire = (type, x, y) => {
				const ev = new Event(type, { bubbles: true, cancelable: true });
				const point = { identifier: 1, target: el, clientX: x, clientY: y, pageX: x, pageY: y };
				const touches = type === "touchend" ? [] : [point];
				Object.defineProperty(ev, "touches", { value: touches });
				Object.defineProperty(ev, "targetTouches", { value: touches });
				Object.defineProperty(ev, "changedTouches", { value: [point] });
				el.dispatchEvent(ev);
			};
			fire("touchmove", 120, 140);
			el.scrollTop = el.scrollHeight;
			el.dispatchEvent(new Event("scroll"));
			fire("touchend", 120, 140);
		});
		await sleep(500);
		const outerResumed = await metrics(page);
		check(
			"移动端工作小窗松手贴底后恢复外层跟随并隐藏浮标",
			Boolean(outerResumed && outerResumed.gap < 40 && !(await chipVisible(page))),
			outerResumed ? `gap=${Math.round(outerResumed.gap)} chip=${await chipVisible(page)}` : "no metrics",
		);
	}

	check(
		"移动端零 pageerror / console.error",
		errors.length === 0,
		errors.length ? errors.slice(0, 3).join(" | ") : "0 errors",
	);
	await ctx.close();
}

async function main() {
	ensureBuild(REPO, "scroll-regression-matrix");
	const executablePath = resolveChromiumPath();
	if (!executablePath) throw new Error("未找到 Chromium 可执行文件（可设 PI_WEB_CHROME）");
	console.log(`启动隔离测试服 (port=${PORT}, chrome=${executablePath})`);
	await startServer();
	browser = await chromium.launch({
		executablePath,
		headless: true,
		timeout: BROWSER_LAUNCH_TIMEOUT_MS,
	});
	await runDesktop(browser);
	await runMobile(browser);
	console.log(`\n滚动回归矩阵完成：${passed} passed, ${failed} failed`);
}

process.on("exit", () => {
	if (server?.pid) {
		try {
			process.kill(-server.pid, "SIGKILL");
		} catch {}
	}
});

try {
	await main();
} catch (e) {
	console.error("❌", e?.stack || e?.message || e);
	process.exitCode = 1;
} finally {
	await browser?.close().catch(() => {});
	killServer();
	rmSync(base, { recursive: true, force: true });
}
