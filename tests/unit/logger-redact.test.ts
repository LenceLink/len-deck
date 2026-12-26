import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, flushLogger, initLogger, installConsoleCapture, redactUrl } from "../../server/logger.js";

describe("server/logger 脱敏与预截断", () => {
	const tempDirs: string[] = [];

	function makeTempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "len-deck-logger-redact-"));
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

	it("redactUrl 剥离 userinfo 与敏感 query 参数，非合法 URL 原样返回", () => {
		const redacted = redactUrl(
			"https://alice:s3cret@example.com/api/v1?token=tok123&api_key=key123&apikey=k2&secret=s&password=p&auth=a&access_token=at&key=k3&safe=ok",
		);
		expect(redacted).not.toContain("alice");
		expect(redacted).not.toContain("s3cret");
		expect(redacted).not.toContain("tok123");
		expect(redacted).not.toContain("key123");
		expect(redacted).not.toContain("access_token");
		expect(redacted).toContain("safe=ok");
		expect(redacted.startsWith("https://example.com/api/v1?")).toBe(true);

		expect(redactUrl("https://example.com/path?a=1")).toBe("https://example.com/path?a=1");
		expect(redactUrl("not a url")).toBe("not a url");
		expect(redactUrl("")).toBe("");
	});

	it("sanitizeFields 对敏感 key 脱敏但不误伤统计/布尔/路径元字段", async () => {
		const dataDir = makeTempDir();
		initLogger({ dataDir, level: "info", console: false, file: true });

		const log = createLogger("redact-check");
		log.info("fields_check", {
			token: "secret-raw-token",
			accessToken: "secret-access",
			refreshToken: "secret-refresh",
			apiKey: "secret-api-key",
			authHeader: "Bearer secret",
			authorization: "Bearer xyz",
			cookie: "sid=abc",
			password: "p@ss",
			api_key: "k",
			clientSecret: "cs",
			tokens: 12,
			tokenCount: 3,
			maxTokens: 4096,
			inputTokens: 10,
			outputTokens: 20,
			hasToken: true,
			hasTokenCandidate: false,
			hadCookie: true,
			secretPath: "/tmp/secret.txt",
			secretFile: "secret.txt",
		});
		await flushLogger();

		const record = JSON.parse(readFileSync(join(dataDir, "logs", "server.ndjson"), "utf8").trim());
		for (const key of [
			"token",
			"accessToken",
			"refreshToken",
			"apiKey",
			"authHeader",
			"authorization",
			"cookie",
			"password",
			"api_key",
			"clientSecret",
		]) {
			expect(record[key]).toBe("[REDACTED]");
		}
		expect(record.tokens).toBe(12);
		expect(record.tokenCount).toBe(3);
		expect(record.maxTokens).toBe(4096);
		expect(record.inputTokens).toBe(10);
		expect(record.outputTokens).toBe(20);
		expect(record.hasToken).toBe(true);
		expect(record.hasTokenCandidate).toBe(false);
		expect(record.hadCookie).toBe(true);
		expect(record.secretPath).toBe("/tmp/secret.txt");
		expect(record.secretFile).toBe("secret.txt");
	});

	it("sanitizeValue 对字符串内嵌 URL 凭据脱敏", async () => {
		const dataDir = makeTempDir();
		initLogger({ dataDir, level: "info", console: false, file: true });

		const log = createLogger("redact-url");
		log.warn("fetch_failed", {
			err: new Error("request to https://bob:hunter2@example.com/a failed"),
			detail: "proxy=http://user:pass@proxy.local:8080",
		});
		await flushLogger();

		const record = JSON.parse(readFileSync(join(dataDir, "logs", "server.ndjson"), "utf8").trim());
		expect(record.err).toContain("https://[REDACTED]@example.com/a");
		expect(record.err).not.toContain("hunter2");
		expect(record.detail).toContain("http://[REDACTED]@proxy.local:8080");
		expect(record.detail).not.toContain("user:pass");
	});

	it("captureConsoleArgs 对超长字符串与大对象做预截断", async () => {
		const dataDir = makeTempDir();
		initLogger({ dataDir, level: "info", console: false, file: true });

		const uninstall = installConsoleCapture();
		const hugeString = "s".repeat(10_000);
		try {
			const hugeObject = {
				rows: Array.from({ length: 5000 }, (_, i) => ({ i, text: "x".repeat(100) })),
				blob: "b".repeat(10_000),
			};
			console.log("[preview] long", hugeString);
			console.log("[preview] obj", hugeObject);
			await flushLogger();
		} finally {
			uninstall();
		}

		const records = readFileSync(join(dataDir, "logs", "server.ndjson"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(records).toHaveLength(2);
		expect(records[0].msg.length).toBeLessThanOrEqual(2100);
		expect(records[0].msg).not.toContain(hugeString);
		expect(records[1].msg.length).toBeLessThanOrEqual(2100);
		expect(records[1].msg).not.toContain("x".repeat(300));
		expect(records[1].msg).not.toContain("b".repeat(1000));
	});
});
