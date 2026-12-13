#!/usr/bin/env node
/**
 * 轻量核心热路径性能基线与回归对比脚本（ARCH-03）。
 *
 * 特点：纯内存/临时目录、零外部依赖、秒级完成，用于日常 PR 或迭代对比关键热路径耗时。
 *
 * 用法：
 *   node scripts/benchmark-baseline.mjs                        # 运行并打印当前指标
 *   node scripts/benchmark-baseline.mjs --save baseline.json   # 保存基线 JSON
 *   node scripts/benchmark-baseline.mjs --compare baseline.json [--threshold 2.0]
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

function parseArgs(argv) {
	let savePath = "";
	let comparePath = "";
	let threshold = 2.0;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--save" && argv[i + 1]) savePath = argv[++i];
		else if (arg === "--compare" && argv[i + 1]) comparePath = argv[++i];
		else if (arg === "--threshold" && argv[i + 1]) threshold = Number(argv[++i]) || 2.0;
	}
	return { savePath, comparePath, threshold };
}

function measure(name, iterations, fn) {
	// 预热
	for (let i = 0; i < Math.min(5, iterations); i++) fn();
	const start = performance.now();
	for (let i = 0; i < iterations; i++) fn();
	const totalMs = performance.now() - start;
	return {
		name,
		iterations,
		totalMs: Number(totalMs.toFixed(3)),
		avgMs: Number((totalMs / iterations).toFixed(4)),
	};
}

/** 构造 1000 条嵌套路径的祖先冲突集合检测（对标 transfer-stream manifest 校验）。 */
function runManifestAncestorCheck(paths) {
	const seen = new Set();
	for (const p of paths) seen.add(p);
	let conflicts = 0;
	for (const p of paths) {
		let idx = p.indexOf("/");
		while (idx > 0) {
			if (seen.has(p.slice(0, idx))) conflicts++;
			idx = p.indexOf("/", idx + 1);
		}
	}
	return conflicts;
}

/** 构造 2000 行 JSONL 增量扫描开销基线（对标 agy-session-sync 增量读）。 */
function benchJsonlScan() {
	const dir = mkdtempSync(join(tmpdir(), "len-bench-"));
	const file = join(dir, "sample.jsonl");
	const lines = [];
	for (let i = 0; i < 2000; i++) {
		lines.push(JSON.stringify({ id: i, role: i % 2 === 0 ? "user" : "assistant", text: `line-${i}-payload` }));
	}
	writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
	try {
		return measure("jsonl_2000_lines_parse", 20, () => {
			const raw = readFileSync(file, "utf8");
			let count = 0;
			for (const line of raw.split("\n")) {
				if (!line) continue;
				JSON.parse(line);
				count++;
			}
			return count;
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export function runBenchmarks() {
	const samplePaths = Array.from({ length: 1000 }, (_, i) => `pkg-${i % 20}/sub-${i % 10}/file-${i}.ts`);
	const results = [
		measure("manifest_1000_paths_ancestor_check", 100, () => runManifestAncestorCheck(samplePaths)),
		benchJsonlScan(),
		measure("json_stringify_snapshot_500_items", 50, () => {
			const payload = Array.from({ length: 500 }, (_, i) => ({ id: `m-${i}`, role: "assistant", text: `chunk-${i}` }));
			return JSON.stringify(payload).length;
		}),
	];
	return {
		generatedAt: new Date().toISOString(),
		nodeVersion: process.version,
		metrics: Object.fromEntries(results.map((r) => [r.name, r])),
	};
}

export function compareBaseline(baseline, current, threshold = 2.0) {
	const diffs = [];
	let regressed = false;
	for (const [name, cur] of Object.entries(current.metrics)) {
		const prev = baseline.metrics?.[name];
		if (!prev || prev.avgMs <= 0) {
			diffs.push({ name, status: "new", prevAvgMs: null, curAvgMs: cur.avgMs, ratio: null });
			continue;
		}
		// 极小耗时（<0.05ms）避免噪声抖动误报，设定 0.05ms 下限分母
		const ratio = cur.avgMs / Math.max(prev.avgMs, 0.05);
		const isSlow = ratio > threshold;
		if (isSlow) regressed = true;
		diffs.push({
			name,
			status: isSlow ? "regressed" : "ok",
			prevAvgMs: prev.avgMs,
			curAvgMs: cur.avgMs,
			ratio: Number(ratio.toFixed(2)),
		});
	}
	return { regressed, threshold, diffs };
}

function main() {
	const { savePath, comparePath, threshold } = parseArgs(process.argv.slice(2));
	const current = runBenchmarks();

	if (savePath) {
		writeFileSync(resolve(savePath), `${JSON.stringify(current, null, 2)}\n`, "utf8");
		console.log(`已写入性能基线：${resolve(savePath)}`);
	}

	if (comparePath) {
		const baseline = JSON.parse(readFileSync(resolve(comparePath), "utf8"));
		const report = compareBaseline(baseline, current, threshold);
		console.log(JSON.stringify(report, null, 2));
		if (report.regressed) process.exit(2);
		return;
	}

	if (!savePath) {
		console.log(JSON.stringify(current, null, 2));
	}
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
	main();
}
