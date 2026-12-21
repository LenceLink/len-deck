import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearSourceMapCacheForTest,
	getSourceMapCacheSizeForTest,
	mapGeneratedLineToSource,
} from "../../server/log-source-map.js";
import {
	createLogger,
	flushLogger,
	getLogContext,
	getLogFilePath,
	initLogger,
	installConsoleCapture,
	updateLogContext,
	withLogContext,
} from "../../server/logger.js";

describe("server/logger", () => {
	const tempDirs: string[] = [];

	function makeTempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "len-deck-logger-test-"));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(() => {
		vi.restoreAllMocks();
		initLogger({ level: "silent", console: false, file: false });
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes structured NDJSON records to <dataDir>/logs/server.ndjson and respects level filter", async () => {
		const dataDir = makeTempDir();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		initLogger({ dataDir, level: "info", console: true, file: true });
		expect(getLogFilePath()).toBe(join(dataDir, "logs", "server.ndjson"));

		const log = createLogger("agy-native");
		log.debug("debug_skipped", { convId: "uconv-1" });
		log.info("title_updated", { convId: "uconv-1", sid: "sid-1", title: "测试标题" });
		log.warn("title_fetch_failed", { convId: "uconv-1", sid: "sid-1", err: new Error("timeout") });
		await flushLogger();

		expect(logSpy).toHaveBeenCalledTimes(1);
		expect(logSpy.mock.calls[0]?.[0]).toContain("[INFO] [agy-native] title_updated conv=uconv-1 sid=sid-1");
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]?.[0]).toContain("err=timeout");

		const lines = readFileSync(getLogFilePath(), "utf8").trim().split("\n");
		expect(lines).toHaveLength(2);
		const first = JSON.parse(lines[0]!);
		expect(first.level).toBe("info");
		expect(first.scope).toBe("agy-native");
		expect(first.event).toBe("title_updated");
		expect(first.convId).toBe("uconv-1");
		expect(first.sid).toBe("sid-1");
		expect(first.title).toBe("测试标题");
		expect(typeof first.ts).toBe("string");

		const second = JSON.parse(lines[1]!);
		expect(second.level).toBe("warn");
		expect(second.err).toBe("timeout");
	});

	it("rotates log files when exceeding maxBytes and caps retained history", async () => {
		const dataDir = makeTempDir();
		initLogger({
			dataDir,
			level: "info",
			console: false,
			file: true,
			maxBytes: 1024,
			maxFiles: 2,
		});

		const log = createLogger("universal-session");
		const padding = "x".repeat(300);
		for (let i = 0; i < 12; i++) {
			log.info("turn_complete", { convId: `uconv-${i}`, padding });
		}
		await flushLogger();

		const filePath = getLogFilePath();
		expect(existsSync(filePath)).toBe(true);
		expect(existsSync(`${filePath}.1`)).toBe(true);
		expect(existsSync(`${filePath}.2`)).toBe(true);
		expect(existsSync(`${filePath}.3`)).toBe(false);
	});

	it("captures legacy console.* calls into server.ndjson without duplicating structured logger lines", async () => {
		const dataDir = makeTempDir();
		initLogger({ dataDir, level: "info", console: false, file: true });

		const uninstall = installConsoleCapture();
		try {
			console.log("[agy-acp] connected session=abc");
			console.warn("[mcp] tool timeout");
			console.log("plain startup line");
			const log = createLogger("server");
			log.info("server_init", { port: 8787 });
			await flushLogger();
		} finally {
			uninstall();
		}

		const lines = readFileSync(getLogFilePath(), "utf8").trim().split("\n");
		const parsed = lines.map((line) => JSON.parse(line));
		expect(parsed).toHaveLength(4);

		expect(parsed[0]).toMatchObject({
			level: "info",
			scope: "agy-acp",
			event: "console",
			msg: "connected session=abc",
		});
		expect(parsed[1]).toMatchObject({
			level: "warn",
			scope: "mcp",
			event: "console",
			msg: "tool timeout",
		});
		expect(parsed[2]).toMatchObject({
			level: "info",
			scope: "console",
			event: "console",
			msg: "plain startup line",
		});
		expect(parsed[3]).toMatchObject({
			level: "info",
			scope: "server",
			event: "server_init",
			port: 8787,
		});
	});

	it("disables file writing by default under vitest when no explicit dataDir/logDir is provided", async () => {
		const prevLogDir = process.env.PI_WEB_LOG_DIR;
		delete process.env.PI_WEB_LOG_DIR;
		try {
			initLogger({ level: "info", console: false });
			const log = createLogger("test-guard");
			log.info("should_not_write");
			await flushLogger();
			// 不报错且未显式指定目录时不触发真实落盘（若全局文件已存在则仅验证无新增写入）
			const filePath = getLogFilePath();
			if (existsSync(filePath)) {
				expect(readFileSync(filePath, "utf8")).not.toContain("should_not_write");
			}
		} finally {
			if (prevLogDir !== undefined) process.env.PI_WEB_LOG_DIR = prevLogDir;
		}
	});

	it("auto-attaches AsyncLocalStorage context and child() fields to structured logs and console captures", async () => {
		const dataDir = makeTempDir();
		initLogger({ dataDir, level: "info", console: false, file: true });

		const uninstall = installConsoleCapture();
		try {
			const baseLog = createLogger("universal-session");
			const childLog = baseLog.child({ component: "runner" });

			await withLogContext({ convId: "uconv-ctx-1", engine: "agy" }, async () => {
				baseLog.info("step_before_sid");
				await Promise.resolve();
				updateLogContext({ sid: "sid-ctx-1", driverId: "agy-native" });
				expect(getLogContext()).toMatchObject({
					convId: "uconv-ctx-1",
					engine: "agy",
					sid: "sid-ctx-1",
					driverId: "agy-native",
				});
				childLog.info("step_with_child");
				// 显式参数优先覆盖上下文同名字段
				childLog.info("step_override", { convId: "uconv-explicit" });
				console.warn("[agy] legacy warning inside context");
			});

			// 退出上下文后不再泄漏
			expect(getLogContext()).toBeUndefined();
			baseLog.info("outside_context");
			await flushLogger();
		} finally {
			uninstall();
		}

		const records = readFileSync(getLogFilePath(), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(records).toHaveLength(5);

		expect(records[0]).toMatchObject({
			event: "step_before_sid",
			convId: "uconv-ctx-1",
			engine: "agy",
		});
		expect(records[0].sid).toBeUndefined();

		expect(records[1]).toMatchObject({
			event: "step_with_child",
			convId: "uconv-ctx-1",
			engine: "agy",
			sid: "sid-ctx-1",
			driverId: "agy-native",
			component: "runner",
		});

		expect(records[2]).toMatchObject({
			event: "step_override",
			convId: "uconv-explicit",
			engine: "agy",
			sid: "sid-ctx-1",
			component: "runner",
		});

		expect(records[3]).toMatchObject({
			level: "warn",
			scope: "agy",
			event: "console",
			convId: "uconv-ctx-1",
			engine: "agy",
			sid: "sid-ctx-1",
			driverId: "agy-native",
			msg: "legacy warning inside context",
		});

		expect(records[4]).toMatchObject({ event: "outside_context" });
		expect(records[4].convId).toBeUndefined();
	});

	it("auto-records caller source file and line number for structured logs and console captures", async () => {
		const dataDir = makeTempDir();
		initLogger({ dataDir, level: "info", console: false, file: true });

		const uninstall = installConsoleCapture();
		try {
			const log = createLogger("caller-check");
			log.info("structured_here");
			console.warn("[caller-check] console_here");
			await flushLogger();
		} finally {
			uninstall();
		}

		const records = readFileSync(getLogFilePath(), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(records).toHaveLength(2);
		expect(records[0].src).toMatch(/^tests\/unit\/server-logger\.test\.ts:\d+$/);
		expect(records[1].src).toMatch(/^tests\/unit\/server-logger\.test\.ts:\d+$/);
		// console.warn 紧跟在 log.info 的下一行
		const line0 = Number(String(records[0].src).split(":").pop());
		const line1 = Number(String(records[1].src).split(":").pop());
		expect(line1).toBe(line0 + 1);
	});

	it("maps compiled .js lines back to .ts source lines via compact VLQ decoder with LRU cap", () => {
		clearSourceMapCacheForTest();
		const dir = makeTempDir();
		const jsFile = join(dir, "demo.js");
		const mapFile = `${jsFile}.map`;
		writeFileSync(jsFile, "line1\nline2\nline3\n", "utf8");
		// mappings:
		// genLine 1 -> origLine 10 (0-based 9 = 'S')
		// genLine 2 -> origLine 25 (+15 = 'e')
		// genLine 3 -> empty (回溯至 genLine 2 -> origLine 25)
		writeFileSync(
			mapFile,
			JSON.stringify({
				version: 3,
				file: "demo.js",
				sources: ["demo.ts"],
				names: [],
				// segment 顺序：genCol, srcIdx, origLineDelta, origColDelta
				mappings: "AASA;AAeA;",
			}),
			"utf8",
		);

		expect(mapGeneratedLineToSource(jsFile, 1)).toBe(`${join(dir, "demo.ts")}:10`);
		expect(mapGeneratedLineToSource(jsFile, 2)).toBe(`${join(dir, "demo.ts")}:25`);
		expect(mapGeneratedLineToSource(jsFile, 3)).toBe(`${join(dir, "demo.ts")}:25`);
		expect(getSourceMapCacheSizeForTest()).toBe(1);

		// 验证超过 64 个文件时 LRU 生效，不无限增长
		for (let i = 0; i < 80; i++) {
			mapGeneratedLineToSource(join(dir, `missing-${i}.js`), 1);
		}
		expect(getSourceMapCacheSizeForTest()).toBeLessThanOrEqual(64);
		clearSourceMapCacheForTest();
	});

	it("formats ts with local timezone offset and protects reserved top-level metadata keys", async () => {
		const dataDir = makeTempDir();
		initLogger({ dataDir, level: "info", console: false, file: true });

		const uninstall = installConsoleCapture();
		try {
			const log = createLogger("plugins");
			log.info("plugins_loaded", { scope: "alwaysOn", event: "fake", level: "debug", ts: "bad", total: 2 });
			console.log("[plugins] legacy console line");
			await flushLogger();
		} finally {
			uninstall();
		}

		const [record, consoleRecord] = readFileSync(getLogFilePath(), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		// 必须是合法 ISO-8601（带本地偏移或 Z）且能被 Date.parse 正确解析
		for (const item of [record, consoleRecord]) {
			expect(item.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2})$/);
			expect(Number.isNaN(Date.parse(item.ts))).toBe(false);
		}
		const offsetMin = -new Date().getTimezoneOffset();
		if (offsetMin === 0) {
			expect(record.ts.endsWith("Z")).toBe(true);
			expect(consoleRecord.ts.endsWith("Z")).toBe(true);
		} else {
			const sign = offsetMin > 0 ? "+" : "-";
			const absMin = Math.abs(offsetMin);
			const expectedSuffix = `${sign}${String(Math.floor(absMin / 60)).padStart(2, "0")}:${String(absMin % 60).padStart(2, "0")}`;
			expect(record.ts.endsWith(expectedSuffix)).toBe(true);
			expect(consoleRecord.ts.endsWith(expectedSuffix)).toBe(true);
		}

		// 顶层元数据不被同名业务字段覆盖，原字段降级到 field_*
		expect(record.scope).toBe("plugins");
		expect(record.event).toBe("plugins_loaded");
		expect(record.level).toBe("info");
		expect(record.field_scope).toBe("alwaysOn");
		expect(record.field_event).toBe("fake");
		expect(record.field_level).toBe("debug");
		expect(record.field_ts).toBe("bad");
		expect(record.total).toBe(2);
	});
});
