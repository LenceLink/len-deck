import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { countEffectiveCodeLines } from "../helpers/effective-lines.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * 存量 >3000 行有效代码的巨型 TS/TSX 文件白名单（排除空行与注释，只许变短，禁止新增，ARCH-03）。
 */
const LEGACY_OVERSIZED_TS_FILES = new Set([
	"server/agent-service.ts",
	"server/universal/universal-session.ts",
	"server/dsh/dsh-agent-service.ts",
	"server/plugins.ts",
	"server/device-center/hub.ts",
]);

const MAX_NEW_FILE_LINES = 3000;

/** 本次改造新建/收口的核心模块目录：禁止静默空 catch {}。 */
const STRICT_NO_EMPTY_CATCH_FILES = [
	"server/data-dir.ts",
	"server/domains/session-core/index.ts",
	"server/domains/session-core/snapshot-scheduler-host.ts",
	"server/domains/session-core/snapshot-emitter.ts",
	"server/domains/session-core/settings-preset-host.ts",
	"server/domains/session-core/workspace-files-host.ts",
];

function walkTsFiles(dir: string, out: string[]): void {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			walkTsFiles(full, out);
		} else if (/\.(ts|tsx)$/.test(entry.name)) {
			out.push(full);
		}
	}
}

describe("ARCH-03 · 大文件增量红线、关键模块空 catch 守卫与工程脚本闭环", () => {
	it("禁止新增超过 3000 行有效代码的 TS/TSX 源文件（排除空行与注释，仅存量白名单暂豁免）", () => {
		const roots = ["server", "web/src", "desktop", "browser"];
		const files: string[] = [];
		for (const r of roots) walkTsFiles(resolve(ROOT, r), files);

		const offenders: Array<{ file: string; lines: number }> = [];
		for (const full of files) {
			const rel = relative(ROOT, full).replace(/\\/g, "/");
			const lines = countEffectiveCodeLines(readFileSync(full, "utf8"));
			if (lines > MAX_NEW_FILE_LINES && !LEGACY_OVERSIZED_TS_FILES.has(rel)) {
				offenders.push({ file: rel, lines });
			}
		}
		expect(offenders, "发现新增 >3000 行有效代码的超大源文件，请拆分为领域模块").toEqual([]);
	});

	it("新建核心单源模块禁止出现静默空 catch {}", () => {
		const emptyCatchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
		const violations: string[] = [];
		for (const rel of STRICT_NO_EMPTY_CATCH_FILES) {
			const src = readFileSync(resolve(ROOT, rel), "utf8");
			if (emptyCatchRe.test(src)) violations.push(rel);
		}
		expect(violations, "核心单源模块不应包含静默空 catch").toEqual([]);
	});

	it("scripts/test-changed.mjs --dry-run 可正常输出选测结构", () => {
		const out = execFileSync(process.execPath, [resolve(ROOT, "scripts/test-changed.mjs"), "--dry-run"], {
			cwd: ROOT,
			encoding: "utf8",
		});
		const parsed = JSON.parse(out) as { changedCount: number; guardTests: string[]; vitestChangedArg: string[] };
		expect(typeof parsed.changedCount).toBe("number");
		expect(Array.isArray(parsed.guardTests)).toBe(true);
		expect(parsed.vitestChangedArg[0]).toBe("--changed");
	});

	it("scripts/benchmark-baseline.mjs 支持 --save 与 --compare 基线对比闭环", () => {
		const dir = mkdtempSync(join(tmpdir(), "len-bench-test-"));
		const baselineFile = join(dir, "baseline.json");
		try {
			execFileSync(process.execPath, [resolve(ROOT, "scripts/benchmark-baseline.mjs"), "--save", baselineFile], {
				cwd: ROOT,
				encoding: "utf8",
			});
			const compareOut = execFileSync(
				process.execPath,
				[resolve(ROOT, "scripts/benchmark-baseline.mjs"), "--compare", baselineFile, "--threshold", "10"],
				{ cwd: ROOT, encoding: "utf8" },
			);
			const report = JSON.parse(compareOut) as { regressed: boolean; diffs: Array<{ name: string; status: string }> };
			expect(report.regressed).toBe(false);
			expect(report.diffs.length).toBeGreaterThanOrEqual(3);
			expect(report.diffs.every((d) => d.status === "ok")).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
