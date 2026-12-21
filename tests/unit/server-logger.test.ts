import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, flushLogger, getLogFilePath, initLogger, installConsoleCapture } from "../../server/logger.js";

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
});
