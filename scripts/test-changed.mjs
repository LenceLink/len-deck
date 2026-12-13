#!/usr/bin/env node
/**
 * 按改动面精准选测脚本（ARCH-03）。
 *
 * 用法：
 *   node scripts/test-changed.mjs                  # 基于未提交改动或 HEAD~1 自动选测并运行
 *   node scripts/test-changed.mjs --base origin/main
 *   node scripts/test-changed.mjs --dry-run        # 仅打印选中的单测，不执行 vitest
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 关键目录/路径前缀到核心守卫单测的确定性映射（补充 vitest --changed 静态依赖图盲区）。 */
const PATH_RULE_TESTS = [
	{ match: /^server\/data-dir\.ts$/, tests: ["tests/unit/data-dir-single-source.test.ts"] },
	{ match: /^server\/domains\/session-core\//, tests: ["tests/unit/session-core-hosts.test.ts"] },
	{ match: /^server\/universal\/acp\//, tests: ["tests/unit/acp-stdio-rpc.test.ts"] },
	{ match: /^server\/universal\/drivers\/(agy|codebuddy)-acp\.ts$/, tests: ["tests/unit/acp-stdio-rpc.test.ts"] },
	{
		match: /^server\/(agent-service|universal\/universal-session|dsh\/dsh-agent-service)\.ts$/,
		tests: ["tests/unit/session-capability-matrix.test.ts", "tests/unit/session-core-hosts.test.ts"],
	},
	{ match: /^server\/conversation-delivery\.ts$/, tests: ["tests/unit/delivery-gate-single-source.test.ts"] },
	{ match: /^server\/workspace-queue\.ts$/, tests: ["tests/unit/workspace-queue.test.ts"] },
	{ match: /^web\/src\/api-client\.ts$/, tests: ["tests/unit/api-client-single-source.test.ts"] },
	{ match: /^desktop\/(main|browser-host|browser-policy)\.ts$/, tests: ["tests/unit/wave2-desktop-ipc-trust.test.ts"] },
];

function parseArgs(argv) {
	let base = "";
	let dryRun = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--dry-run") {
			dryRun = true;
		} else if (arg === "--base" && argv[i + 1]) {
			base = argv[++i];
		} else if (arg.startsWith("--base=")) {
			base = arg.slice("--base=".length);
		}
	}
	return { base, dryRun };
}

function gitLines(args) {
	try {
		const out = execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		return out
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
	} catch {
		return [];
	}
}

/** 收集当前工作区（含暂存/未暂存/未跟踪）或相对 base 的改动文件列表。 */
export function collectChangedFiles(base = "") {
	const files = new Set();
	if (base) {
		for (const f of gitLines(["diff", "--name-only", `${base}...HEAD`])) files.add(f);
	}
	for (const f of gitLines(["diff", "--name-only"])) files.add(f);
	for (const f of gitLines(["diff", "--cached", "--name-only"])) files.add(f);
	for (const f of gitLines(["ls-files", "--others", "--exclude-standard"])) files.add(f);
	return [...files].sort();
}

/** 根据改动文件列表推导应追加运行的守卫与直连单测。 */
export function selectGuardTests(changedFiles) {
	const selected = new Set();
	for (const file of changedFiles) {
		if (/^tests\/unit\/.*\.test\.ts$/.test(file) && existsSync(resolve(ROOT, file))) {
			selected.add(file);
		}
		for (const rule of PATH_RULE_TESTS) {
			if (rule.match.test(file)) {
				for (const t of rule.tests) {
					if (existsSync(resolve(ROOT, t))) selected.add(t);
				}
			}
		}
	}
	return [...selected].sort();
}

function main() {
	const { base, dryRun } = parseArgs(process.argv.slice(2));
	const changed = collectChangedFiles(base);
	const guardTests = selectGuardTests(changed);

	if (dryRun) {
		console.log(
			JSON.stringify(
				{
					base: base || null,
					changedCount: changed.length,
					guardTests,
					vitestChangedArg: base ? ["--changed", base] : ["--changed"],
				},
				null,
				2,
			),
		);
		return;
	}

	const vitestBin = process.platform === "win32" ? "npx.cmd" : "npx";
	const vitestArgs = ["vitest", "run", ...(base ? ["--changed", base] : ["--changed"]), ...guardTests];
	const res = spawnSync(vitestBin, vitestArgs, { cwd: ROOT, stdio: "inherit" });
	process.exit(res.status ?? 1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
	main();
}
