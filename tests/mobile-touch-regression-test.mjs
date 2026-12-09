import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { BROWSER_LAUNCH_TIMEOUT_MS, CHROME_PATH } from "./lib/chrome.mjs";

/**
 * 5.4 Playwright 桌面 + 移动端触屏自动化回归门禁
 *
 * 隔离起服（mkdtemp WORK / DATA_DIR / AGENT_DIR + 随机高位端口）后，用 CDP 真实触屏事件跑 6 项断言：
 * 1. 移动端流式追加期间手指上滑离开底部并停留 >2.5s，scrollTop 稳定在阅读位置不被拉回底部；
 * 2. 屏幕中部斜滑不误拉抽屉且不吞下一次点击；左边缘水平右滑可正常拉出抽屉；
 * 3. 非粘底阅读态下输入框多行换行增高，.messages scrollTop 不跳动；
 * 4. 长路径 / 长代码块 / 宽表格 / 长工具卡头 → 页面与消息区零横向溢出；
 * 5. 上拉到顶部附近触发加载更早消息（真实分页前插），视口不异常跳回底部；
 * 6. 移动端 + 桌面端（1280x800）全流程零 console.error / pageerror；
 * 7. 超长最终回复底部阅读时模拟软键盘弹出/收起（视口缩扩），视口稳停底部不倒车回拉到回复开头；
 * 8. 移动端点击发送后自动收起软键盘（textarea 失焦），且首帧立即出现用户气泡与 Working 等待行。
 */

const REPO = fileURLToPath(new URL("../", import.meta.url));
// 随机高位端口（>=21000），禁止占用 8787
const PORT = 21000 + Math.floor(Math.random() * 3000);
const base = mkdtempSync(join(tmpdir(), "pi-mobile-touch-"));
const WORK = join(base, "work");
const DATA_DIR = join(base, "data");
const AGENT_DIR = join(base, "agent");
mkdirSync(WORK, { recursive: true });
mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(AGENT_DIR, { recursive: true });

// 假模型：baseUrl 指向不可达端口，便于快速失败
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
// 开启倒序分页：首屏 initialWindow 条，向上翻触发 load_earlier_messages，使断言 5 走真实分页前插
writeFileSync(
	join(DATA_DIR, "client-state.json"),
	JSON.stringify({ __settings__: { projects: [], settings: { reversePagination: true } } }),
);

// 预置长会话：120 条消息（60 轮），最后一条含长路径 / 长代码块 / 宽表格，用于溢出检测
const sessionId = "mobile-touch-seed-1";
const SEED_TITLE = "第 1 轮测试消息";
const SESSIONS_DIR = join(AGENT_DIR, "sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });
const sessionFile = join(SESSIONS_DIR, `2026-12-06T00-00-00-000Z_${sessionId}.jsonl`);
const baseTs = Date.now() - 300_000;
const lines = [
	JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: WORK, timestamp: new Date(baseTs).toISOString() }),
];
const OVERFLOW_BODY = [
	"窄屏溢出检测样本：",
	"超长路径：`/very/long/nested/workspace/directory/segment_alpha_beta_gamma_delta/sub_module_component_implementation_detail/index.mobile.touch.regression.tsx:1234-5678`",
	"",
	"```ts",
	"export const veryLongUnbrokenIdentifierForHorizontalOverflowCheck = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';",
	"```",
	"",
	"| Col1 | Col2 | Col3 | Col4 | Col5 | Col6 | Col7 | Col8 |",
	"| --- | --- | --- | --- | --- | --- | --- | --- |",
	"| val_alpha_1 | val_beta_2 | val_gamma_3 | val_delta_4 | val_epsilon_5 | val_zeta_6 | val_eta_7 | val_theta_8 |",
	"",
	...Array.from(
		{ length: 24 },
		(_, idx) => `超长最终回复第 ${idx + 1} 段：用于撑开单条回复高度超过两屏，验证软键盘收起时不会倒车拉回开头。`,
	),
].join("\n");
let prevId = null;
for (let i = 1; i <= 60; i++) {
	const uId = `u-${i}`;
	const aId = `a-${i}`;
	const ts = baseTs + i * 2000;
	lines.push(
		JSON.stringify({
			type: "message",
			id: uId,
			parentId: prevId,
			timestamp: new Date(ts).toISOString(),
			message: {
				role: "user",
				timestamp: ts,
				content: [{ type: "text", text: `第 ${i} 轮测试消息：请检查窄屏触控与滚动稳定性。` }],
			},
		}),
	);
	const body =
		i === 60 ? OVERFLOW_BODY : `第 ${i} 轮回复：${"移动端触控滚动回归校验文本，用于撑开消息列表高度。".repeat(4)}`;
	lines.push(
		JSON.stringify({
			type: "message",
			id: aId,
			parentId: uId,
			timestamp: new Date(ts + 500).toISOString(),
			message: { role: "assistant", timestamp: ts + 500, content: [{ type: "text", text: body }] },
		}),
	);
	prevId = aId;
}
writeFileSync(sessionFile, lines.join("\n") + "\n", "utf-8");

/**
 * 浏览器可执行文件查找：优先 ./lib/chrome.mjs；为空时先试全局 playwright 的 chromium.executablePath()，
 * 再扫 ~/.cache/ms-playwright/ 下的 chrome / chromium / chrome-headless-shell；都找不到返回空串。
 */
function resolveChromiumPath() {
	if (CHROME_PATH && existsSync(CHROME_PATH)) return CHROME_PATH;
	// createRequire 只做路径解析；失败静默后继续往下扫
	try {
		const req = createRequire("/usr/local/lib/node_modules/playwright");
		const pw = req("playwright");
		const p = pw?.chromium?.executablePath?.();
		if (p && existsSync(p)) return p;
	} catch {}
	const cacheRoot = join(homedir(), ".cache", "ms-playwright");
	if (existsSync(cacheRoot)) {
		for (const entry of readdirSync(cacheRoot).sort().reverse()) {
			if (!/chromium|chrome/i.test(entry)) continue;
			const dir = join(cacheRoot, cacheRoot.includes("win") ? entry : entry);
			for (const sub of readdirSync(dir)) {
				for (const bin of ["chrome", "chrome-headless-shell", "chromium"]) {
					const candidate = join(dir, sub, bin);
					if (existsSync(candidate)) return candidate;
				}
			}
		}
	}
	return "";
}

const executablePath = resolveChromiumPath();
if (!executablePath) {
	console.log("SKIP: 未找到 Chromium 可执行文件（可设 PI_WEB_CHROME）");
	rmSync(base, { recursive: true, force: true });
	process.exit(0);
}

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

async function startServer() {
	// 隔离环境：清除宿主服务注入的 PI_WEB_* 认证/引擎/域名白名单变量，避免干扰隔离测试服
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
			// 缩小服务端消息窗口，使 120 条消息首屏只下发尾部一页，向上翻触发真实分页前插
			PI_WEB_HISTORY_WINDOW: "40",
		},
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	const outBuf = [];
	server.stdout.on("data", (d) => outBuf.push(`[out] ${d}`));
	server.stderr.on("data", (d) => outBuf.push(`[err] ${d}`));
	for (let i = 0; i < 160; i++) {
		if (server.exitCode !== null) {
			throw new Error(`隔离测试服务端提前退出 (code=${server.exitCode}):\n${outBuf.join("")}`);
		}
		await sleep(200);
		try {
			const r = await fetch(`http://127.0.0.1:${PORT}/api/health`);
			if (r.ok) return;
			outBuf.push(`[health] status=${r.status}\n`);
		} catch (e) {
			if (i === 10 || i === 50) outBuf.push(`[health-err] ${e?.message || e}\n`);
		}
	}
	throw new Error(`隔离测试服务端启动超时:\n${outBuf.join("")}`);
}

/** 按负 PID 杀整个进程组；失败时退回单进程 kill；随后关闭 stdio 管道 */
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
		return { st: m.scrollTop, sh: m.scrollHeight, ch: m.clientHeight };
	});

const drawerLeft = (page) =>
	page.evaluate(() => {
		const el = document.querySelector(".panel-drawer.drawer-left");
		if (!el) return { open: false, tx: -999 };
		const cs = getComputedStyle(el);
		const tx = Math.round(new DOMMatrixReadOnly(cs.transform === "none" ? "" : cs.transform).m41);
		return { open: el.classList.contains("open"), tx };
	});

/** 用 CDP 派发真实触屏事件序列（与 swipe-drawer-ui-test.mjs 同手法） */
function makeSwipe(cdp) {
	return async (x0, y0, x1, y1, { steps = 10, stepMs = 0, end = true } = {}) => {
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

/** 弧线滑动：以给定步数沿二次贝塞尔曲线派发触点 */
function makeArcSwipe(cdp) {
	return async (p0, p1, p2, { steps = 12, stepMs = 25 } = {}) => {
		await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p0.x, y: p0.y }] });
		for (let i = 1; i <= steps; i++) {
			const t = i / steps;
			const x = (1 - t) * (1 - t) * p0.x + 2 * (1 - t) * t * p1.x + t * t * p2.x;
			const y = (1 - t) * (1 - t) * p0.y + 2 * (1 - t) * t * p1.y + t * t * p2.y;
			await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
			if (stepMs) await sleep(stepMs);
		}
		await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	};
}

try {
	console.log(`启动隔离测试服 (port=${PORT}, chrome=${executablePath})`);
	await startServer();
	browser = await chromium.launch({
		executablePath,
		headless: true,
		timeout: BROWSER_LAUNCH_TIMEOUT_MS,
		args: ["--js-flags=--max-old-space-size=512"],
	});

	const errors = [];
	const bindErrorCollectors = (page, tag) => {
		page.on("pageerror", (e) => errors.push(`[${tag}] PAGEERROR: ${e.message}`));
		page.on("console", (msg) => {
			if (msg.type() === "error") errors.push(`[${tag}] CONSOLE_ERROR: ${msg.text()}`);
		});
	};

	// ===== 移动端（390x844, hasTouch: true, isMobile: true）=====
	const mobileCtx = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		isMobile: true,
		locale: "zh-CN",
		// 必须携带 Android Mobile UA，使 detectTouchFirstDevice() 与真机一致（否则 Linux 无头浏览器默认 UA 会被判为桌面 Linux）
		userAgent:
			"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
	});
	const page = await mobileCtx.newPage();
	bindErrorCollectors(page, "mobile");
	const cdp = await mobileCtx.newCDPSession(page);

	await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded" });
	await page.waitForSelector(".messages", { timeout: 30_000 });
	await sleep(800);

	// 从左栏历史列表打开预置会话（走真实的会话切换路径）
	const menuBtn = page.locator(".topbar button, button.menu-btn").first();
	if (await menuBtn.count()) await menuBtn.click().catch(() => {});
	await sleep(500);
	const historyRow = page.locator(".panel-left .lp-row").filter({ hasText: SEED_TITLE }).first();
	await historyRow.waitFor({ state: "visible", timeout: 15_000 });
	await historyRow.click();
	// 等待消息渲染并自动贴底
	await page.waitForFunction(() => document.querySelectorAll(".messages .msg").length >= 10, undefined, {
		timeout: 15_000,
	});
	await sleep(1200);
	// 关闭抽屉（若仍打开）
	if ((await drawerLeft(page)).open) {
		await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 350, y: 420 }] });
		for (let i = 1; i <= 10; i++) {
			await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 350 - i * 25, y: 420 }] });
			await sleep(40);
		}
		await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
		await sleep(600);
	}

	const init = await metrics(page);
	check(
		"移动端预置长会话已加载且可滚动",
		Boolean(init && init.sh > init.ch + 500),
		init ? `sh=${init.sh} ch=${init.ch} st=${Math.round(init.st)}` : "no .messages",
	);

	// ---- 断言 1：流式追加期间手指上滑离开底部并停留 >2.5s ----
	// 先回到底部并开始持续向最后一条消息追加文本（模拟流式输出）
	await page.evaluate(() => {
		const m = document.querySelector(".messages");
		m.scrollTop = m.scrollHeight;
	});
	await sleep(500);
	await page.evaluate(() => {
		const msgs = document.querySelectorAll(".messages .msg");
		const last = msgs[msgs.length - 1] || document.querySelector(".messages").lastElementChild;
		const probe = document.createElement("div");
		probe.id = "pw-stream-probe";
		probe.style.whiteSpace = "pre-wrap";
		last.appendChild(probe);
		let n = 0;
		window.__streamTimer = setInterval(() => {
			n++;
			probe.textContent += `流式追加第 ${n} 段：验证用户上滑阅读时不被拉回底部。\n`;
		}, 120);
	});
	await sleep(300);
	const swipeUp = makeSwipe(cdp);
	// 手指向下滑（y 220→640）：内容向下拉动，scrollTop 减小，用户离开底部向上阅读历史消息
	// 取消息区中部坐标，避开顶部指示条与底部输入区
	const pullDownY0 = 220;
	const pullDownY1 = 640;
	await swipeUp(195, pullDownY0, 195, pullDownY1, { steps: 14, stepMs: 25 });
	await sleep(180);
	await swipeUp(195, pullDownY0, 195, pullDownY1, { steps: 14, stepMs: 25 });
	await sleep(350);
	const s1 = await metrics(page);
	await sleep(2600);
	const s2 = await metrics(page);
	await page.evaluate(() => clearInterval(window.__streamTimer));
	const probeExists = await page.evaluate(() => Boolean(document.getElementById("pw-stream-probe")));
	if (probeExists) await page.evaluate(() => document.getElementById("pw-stream-probe")?.remove());
	// 判据：上滑后距底 >300，且停留 2.6s 期间 scrollTop 漂移 <120（>1.8s 保护窗后也不被拉回）
	check(
		"1. 流式追加中手指上滑停留 >2.5s 不被拉回底部",
		s1 && s2 && s1.sh - s1.st - s1.ch > 300 && Math.abs(s2.st - s1.st) < 120 && s2.sh - s2.st - s2.ch > 300,
		`afterSwipe st=${Math.round(s1?.st)} gap=${Math.round(s1 ? s1.sh - s1.st - s1.ch : 0)} → settled st=${Math.round(s2?.st)} gap=${Math.round(s2 ? s2.sh - s2.st - s2.ch : 0)}`,
	);

	// ---- 断言 2：中部斜滑不误拉抽屉且不吞点击；边缘右滑可拉出 ----
	if ((await drawerLeft(page)).open) {
		await swipeUp(350, 420, 100, 420, { steps: 10, stepMs: 40 });
		await sleep(500);
	}
	const arc = makeArcSwipe(cdp);
	// 屏幕中部斜向/弧线滑动（x 195→260, y 420→320）
	await arc({ x: 195, y: 420 }, { x: 230, y: 360 }, { x: 260, y: 320 }, { steps: 12, stepMs: 25 });
	await sleep(400);
	const dMid = await drawerLeft(page);
	// 紧接着用真实触屏点击消息区，验证不被 suppressNextClick 吞掉
	await page.evaluate(() => {
		let hit = false;
		window.__clickProbe = () => hit;
		document.querySelector(".messages").addEventListener("click", () => (hit = true), { once: true });
	});
	await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 195, y: 420 }] });
	await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	await sleep(300);
	const clickOk = await page.evaluate(() => window.__clickProbe());
	// 从左半屏内部纯水平右滑（x 120→260, y 420）应拉出左侧抽屉（锁死半屏触发定制不退化，并验证底部聚焦输入框自动失焦防止光标水滴穿透）
	await page.locator(".inputbar textarea").focus();
	await swipeUp(120, 420, 260, 420, { steps: 8, stepMs: 45 });
	await sleep(500);
	await page.evaluate(() => delete window.__clickProbe);
	const dHalf = await drawerLeft(page);
	const inputBlurred = await page.evaluate(() => {
		const ta = document.querySelector(".inputbar textarea");
		return !ta || document.activeElement !== ta;
	});
	check(
		"2. 中部斜滑不误拉抽屉且不吞点击；左半屏纯横滑可拉出抽屉且失焦底部输入框",
		!dMid.open && clickOk && dHalf.open && inputBlurred,
		`midOpen=${dMid.open} clickOk=${clickOk} halfOpen=${dHalf.open} halfTx=${dHalf.tx} blurred=${inputBlurred}`,
	);

	// 关回抽屉以便继续后续断言
	if (dHalf.open) {
		await swipeUp(350, 420, 100, 420, { steps: 10, stepMs: 45 });
		await sleep(500);
	}

	// ---- 断言 3：非粘底阅读态下输入框多行增高，.messages scrollTop 不跳动 ----
	// 先用真实触摸下拉进入非粘底阅读态（触发 touchstart/touchmove 正常脱离吸底）
	await swipeUp(195, 220, 195, 640, { steps: 12, stepMs: 25 });
	await sleep(180);
	await swipeUp(195, 220, 195, 640, { steps: 12, stepMs: 25 });
	await sleep(400);
	const cBefore = await metrics(page);
	await page.locator(".inputbar textarea").fill("第一行\n第二行\n第三行\n第四行\n第五行\n第六行");
	await sleep(500);
	const cAfter = await metrics(page);
	await page.locator(".inputbar textarea").fill("");
	await sleep(300);
	// 判据：输入框增高后 scrollTop 漂移 <=20px（非粘底态下不得把阅读位置拉走）
	// 输入区增高会让 .messages 的 clientHeight 变小，这是「确实增高了」的直接证据
	const composerGrew = cBefore && cAfter && cAfter.ch < cBefore.ch - 4;
	check(
		"3. 非粘底阅读态下输入框多行增高不引起消息区跳动",
		composerGrew && Math.abs(cAfter.st - cBefore.st) <= 20,
		`st ${Math.round(cBefore?.st)} → ${Math.round(cAfter?.st)} (Δ${Math.round((cAfter?.st ?? 0) - (cBefore?.st ?? 0))}px), messages clientHeight ${cBefore?.ch} → ${cAfter?.ch}`,
	);

	// ---- 断言 3b：贴底态下在输入框逐字输入文字，.messages scrollTop 零回流钳位上跳 ----
	await page.evaluate(() => {
		const m = document.querySelector(".messages");
		m.scrollTop = m.scrollHeight;
	});
	await sleep(300);
	const typeProbe = await page.evaluate(async () => {
		const m = document.querySelector(".messages");
		const ta = document.querySelector(".inputbar textarea");
		if (!m || !ta) return { ok: false, reason: "missing-el" };
		const startSt = m.scrollTop;
		const startGap = m.scrollHeight - m.scrollTop - m.clientHeight;
		let minSt = startSt;
		let maxDrop = 0;
		const onScroll = () => {
			if (m.scrollTop < minSt) minSt = m.scrollTop;
			const drop = startSt - m.scrollTop;
			if (drop > maxDrop) maxDrop = drop;
		};
		m.addEventListener("scroll", onScroll);
		const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		for (const txt of ["你", "你好", "你好世", "你好世界测试单行打字不跳动"]) {
			setter?.call(ta, txt);
			ta.dispatchEvent(new Event("input", { bubbles: true }));
			await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			const drop = startSt - m.scrollTop;
			if (drop > maxDrop) maxDrop = drop;
		}
		setter?.call(ta, "");
		ta.dispatchEvent(new Event("input", { bubbles: true }));
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
		m.removeEventListener("scroll", onScroll);
		const endGap = m.scrollHeight - m.scrollTop - m.clientHeight;
		return { ok: maxDrop <= 2 && endGap <= 8, startSt, minSt, maxDrop, startGap, endGap };
	});
	check("3b. 贴底态下输入框逐字输入单行文字不引起消息区上跳抖动", Boolean(typeProbe?.ok), JSON.stringify(typeProbe));

	// ---- 断言 4：窄屏长路径 / 长代码块 / 宽表格 / 长工具卡头 → 零横向溢出 ----
	await page.evaluate(() => {
		const m = document.querySelector(".messages");
		m.scrollTop = m.scrollHeight;
	});
	await sleep(600);
	const ov = await page.evaluate(() => {
		const doc = document.documentElement;
		const m = document.querySelector(".messages");
		return { docW: doc.scrollWidth, innerW: window.innerWidth, msgW: m.scrollWidth, msgCW: m.clientWidth };
	});
	check("4. 窄屏长路径/代码块/宽表格零横向溢出", ov.docW <= ov.innerW && ov.msgW <= ov.msgCW + 2, JSON.stringify(ov));

	// ---- 断言 5：上拉到顶部附近触发加载更早消息，视口不异常跳回底部 ----
	const p5Before = await metrics(page);
	await page.evaluate(() => {
		const m = document.querySelector(".messages");
		m.scrollTop = 0;
	});
	await sleep(600);
	const topBtn = page.locator(".messages-top-btn").first();
	const hasTopBtn = (await topBtn.count()) > 0 && (await topBtn.isVisible().catch(() => false));
	if (hasTopBtn) {
		await topBtn.click();
		// 等待分页前插完成（earlier_messages 回包 + settlePrepend 锚点补偿）
		await sleep(1500);
	} else {
		// 若触顶已自动触发分页前插，给 settlePrepend 留出落位时间
		await sleep(1000);
	}
	const p5 = await metrics(page);
	const gap5 = p5.sh - p5.st - p5.ch;
	// 判据：(a) 触顶自动或点击按钮完成分页前插 → scrollHeight 明显增长；(b) 加载后距底仍 >300，未被拉回底部
	check(
		"5. 上拉到顶部附近触发加载更早消息后视口不跳回底部",
		Boolean(p5Before && p5.sh > p5Before.sh + 100 && gap5 > 300),
		`hadBtn=${hasTopBtn} sh ${p5Before?.sh} → ${p5.sh} st=${Math.round(p5.st)} gap=${Math.round(gap5)}`,
	);

	// ---- 断言 7：超长最终回复底部阅读时模拟软键盘弹出/收起，不倒车拉回长回复顶部 ----
	// 先模拟软键盘弹出（视口变矮到 520px），再用真实手势/滚动滑到底部阅读超长末尾回复
	await page.setViewportSize({ width: 390, height: 520 });
	await sleep(300);
	await page.evaluate(() => {
		const m = document.querySelector(".messages");
		if (m) m.scrollTop = m.scrollHeight;
	});
	await sleep(250);
	// 向上微滑再滑回到底部，模拟用户触摸滑到长回复最底端阅读
	await swipeUp(195, 220, 195, 360, { steps: 6, stepMs: 15 });
	await sleep(120);
	await swipeUp(195, 380, 195, 160, { steps: 8, stepMs: 15 });
	await sleep(250);
	await page.evaluate(() => {
		const m = document.querySelector(".messages");
		if (m) m.scrollTop = m.scrollHeight;
	});
	await sleep(250);
	const kbdBefore = await metrics(page);
	// 模拟软键盘收起（视口恢复 844px，触发 ResizeObserver grew > 0 + 浏览器向下钳位 scrollTop）
	await page.setViewportSize({ width: 390, height: 844 });
	await sleep(450);
	const kbdAfter = await metrics(page);
	const kbdPadAfter = await page.evaluate(() =>
		getComputedStyle(document.documentElement).getPropertyValue("--kbd-dismiss-pad").trim(),
	);
	const kbdGapBefore = kbdBefore ? kbdBefore.sh - kbdBefore.st - kbdBefore.ch : 9999;
	const kbdGapAfter = kbdAfter ? kbdAfter.sh - kbdAfter.st - kbdAfter.ch : 9999;
	check(
		"7. 超长回复底部阅读时软键盘收起（视口变高）不倒车拉回回复顶部",
		Boolean(
			kbdBefore &&
			kbdAfter &&
			kbdAfter.ch > kbdBefore.ch + 200 &&
			kbdGapBefore < 40 &&
			kbdGapAfter < 40 &&
			(kbdPadAfter === "" || kbdPadAfter === "0px"),
		),
		`ch ${kbdBefore?.ch}→${kbdAfter?.ch} gap ${Math.round(kbdGapBefore)}→${Math.round(kbdGapAfter)} pad="${kbdPadAfter}"`,
	);

	// ---- 断言 8：移动端点击发送后自动收起软键盘，且首帧立即出现用户气泡与 Working 等待行 ----
	await page.evaluate(() => {
		window.__sendProbe = { sawWaitLine: false, waitDelayMs: -1, t0: 0 };
		const root = document.querySelector(".messages");
		if (!root) return;
		const obs = new MutationObserver(() => {
			if (!window.__sendProbe.t0) return;
			if (!window.__sendProbe.sawWaitLine && document.querySelector(".work-cluster.is-working")) {
				window.__sendProbe.sawWaitLine = true;
				window.__sendProbe.waitDelayMs = Math.round(performance.now() - window.__sendProbe.t0);
			}
		});
		obs.observe(root, { childList: true, subtree: true });
		window.__sendProbeObs = obs;
	});
	const ta = page.locator(".inputbar textarea");
	await ta.focus();
	await ta.fill("移动端回归测试发送");
	await sleep(100);
	const focusedBeforeSend = await page.evaluate(
		() => document.activeElement === document.querySelector(".inputbar textarea"),
	);
	await page.evaluate(() => {
		if (window.__sendProbe) window.__sendProbe.t0 = performance.now();
	});
	const sendBtn = page.locator(".inputbar .send-btn, .inputbar button.send").first();
	await sendBtn.click();
	await sleep(300);
	const sendCheck = await page.evaluate(() => {
		window.__sendProbeObs?.disconnect();
		const activeIsTa = document.activeElement === document.querySelector(".inputbar textarea");
		const hasUserBubble = Array.from(document.querySelectorAll(".messages .msg-user")).some((el) =>
			(el.textContent || "").includes("移动端回归测试发送"),
		);
		const probe = window.__sendProbe || { sawWaitLine: false, waitDelayMs: -1 };
		delete window.__sendProbe;
		delete window.__sendProbeObs;
		return { activeIsTa, hasUserBubble, sawWaitLine: probe.sawWaitLine, waitDelayMs: probe.waitDelayMs };
	});
	check(
		"8. 移动端点击发送后自动收起键盘（textarea 失焦）且首帧出现用户气泡与 Working 等待行",
		Boolean(focusedBeforeSend && !sendCheck.activeIsTa && sendCheck.hasUserBubble && sendCheck.sawWaitLine),
		`focusedBefore=${focusedBeforeSend} blurredAfter=${!sendCheck.activeIsTa} hasBubble=${sendCheck.hasUserBubble} sawWaitLine=${sendCheck.sawWaitLine} (${sendCheck.waitDelayMs}ms)`,
	);

	await mobileCtx.close();

	// ===== 桌面端冒烟（1280x800）=====
	const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
	const desktopPage = await desktopCtx.newPage();
	bindErrorCollectors(desktopPage, "desktop");
	await desktopPage.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded" });
	await desktopPage.waitForSelector(".messages", { timeout: 20_000 });
	await sleep(500);
	await desktopCtx.close();

	check(
		"6. 移动端 + 桌面端全流程零 console.error 与 pageerror",
		errors.length === 0,
		errors.length === 0 ? "0 errors" : errors.join(" | "),
	);

	console.log(`\n移动端触屏回归完成：${passed} passed, ${failed} failed`);
} finally {
	await browser?.close().catch(() => {});
	killServer();
	rmSync(base, { recursive: true, force: true });
}
