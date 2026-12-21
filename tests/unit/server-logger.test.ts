import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, flushLogger, getLogFilePath, initLogger } from "../../server/logger.js";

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
});
