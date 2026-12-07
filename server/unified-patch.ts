const MAX_PATCH_CHARS_PER_FILE = 120_000;

/**
 * 基于行序列计算轻量 unified diff（用于非 Git / 跨目录文件对比）
 */
export function buildUnifiedPatch(
	displayPath: string,
	oldText: string,
	newText: string,
): {
	patch: string;
	additions: number;
	deletions: number;
	truncated: boolean;
} {
	const oldLines = oldText === "" ? [] : oldText.replace(/\r\n/g, "\n").split("\n");
	const newLines = newText === "" ? [] : newText.replace(/\r\n/g, "\n").split("\n");
	if (oldLines.length > 4000 || newLines.length > 4000) {
		const additions = Math.max(0, newLines.length - oldLines.length);
		const deletions = Math.max(0, oldLines.length - newLines.length);
		return {
			patch: `--- a/${displayPath}\n+++ b/${displayPath}\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n (文件过大，已省略逐行 Diff)\n`,
			additions,
			deletions,
			truncated: true,
		};
	}

	const m = oldLines.length;
	const n = newLines.length;
	let prefix = 0;
	while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) prefix++;
	let suffix = 0;
	while (suffix < m - prefix && suffix < n - prefix && oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]) {
		suffix++;
	}

	const midOld = oldLines.slice(prefix, m - suffix);
	const midNew = newLines.slice(prefix, n - suffix);
	const mo = midOld.length;
	const mn = midNew.length;

	type Op = { type: "eq" | "del" | "add"; oldIdx: number; newIdx: number; line: string };
	const midOps: Op[] = [];
	if (mo * mn <= 2_500_000) {
		const dp = new Int32Array((mo + 1) * (mn + 1));
		const w = mn + 1;
		for (let i = mo - 1; i >= 0; i--) {
			for (let j = mn - 1; j >= 0; j--) {
				if (midOld[i] === midNew[j]) {
					dp[i * w + j] = dp[(i + 1) * w + (j + 1)] + 1;
				} else {
					const a = dp[(i + 1) * w + j];
					const b = dp[i * w + (j + 1)];
					dp[i * w + j] = a >= b ? a : b;
				}
			}
		}
		let i = 0;
		let j = 0;
		while (i < mo && j < mn) {
			if (midOld[i] === midNew[j]) {
				midOps.push({ type: "eq", oldIdx: prefix + i, newIdx: prefix + j, line: midOld[i] });
				i++;
				j++;
			} else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
				midOps.push({ type: "del", oldIdx: prefix + i, newIdx: prefix + j, line: midOld[i] });
				i++;
			} else {
				midOps.push({ type: "add", oldIdx: prefix + i, newIdx: prefix + j, line: midNew[j] });
				j++;
			}
		}
		while (i < mo) {
			midOps.push({ type: "del", oldIdx: prefix + i, newIdx: prefix + j, line: midOld[i] });
			i++;
		}
		while (j < mn) {
			midOps.push({ type: "add", oldIdx: prefix + i, newIdx: prefix + j, line: midNew[j] });
			j++;
		}
	} else {
		for (let i = 0; i < mo; i++) midOps.push({ type: "del", oldIdx: prefix + i, newIdx: prefix, line: midOld[i] });
		for (let j = 0; j < mn; j++) midOps.push({ type: "add", oldIdx: prefix + mo, newIdx: prefix + j, line: midNew[j] });
	}

	const allOps: Op[] = [];
	for (let i = 0; i < prefix; i++) allOps.push({ type: "eq", oldIdx: i, newIdx: i, line: oldLines[i] });
	allOps.push(...midOps);
	for (let s = 0; s < suffix; s++) {
		allOps.push({ type: "eq", oldIdx: m - suffix + s, newIdx: n - suffix + s, line: oldLines[m - suffix + s] });
	}

	let additions = 0;
	let deletions = 0;
	const changeIndices: number[] = [];
	allOps.forEach((op, idx) => {
		if (op.type === "add") {
			additions++;
			changeIndices.push(idx);
		} else if (op.type === "del") {
			deletions++;
			changeIndices.push(idx);
		}
	});
	if (changeIndices.length === 0) {
		return { patch: "", additions: 0, deletions: 0, truncated: false };
	}

	const ctx = 3;
	const ranges: Array<[number, number]> = [];
	for (const idx of changeIndices) {
		const start = Math.max(0, idx - ctx);
		const end = Math.min(allOps.length - 1, idx + ctx);
		if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 1) {
			ranges[ranges.length - 1][1] = end;
		} else {
			ranges.push([start, end]);
		}
	}

	const out: string[] = [`--- a/${displayPath}`, `+++ b/${displayPath}`];
	for (const [start, end] of ranges) {
		const slice = allOps.slice(start, end + 1);
		const firstOld = slice.find((x) => x.type !== "add")?.oldIdx ?? slice[0].oldIdx;
		const firstNew = slice.find((x) => x.type !== "del")?.newIdx ?? slice[0].newIdx;
		const oldCount = slice.filter((x) => x.type !== "add").length;
		const newCount = slice.filter((x) => x.type !== "del").length;
		out.push(
			`@@ -${oldCount === 0 ? firstOld : firstOld + 1},${oldCount} +${newCount === 0 ? firstNew : firstNew + 1},${newCount} @@`,
		);
		for (const op of slice) {
			const prefixChar = op.type === "add" ? "+" : op.type === "del" ? "-" : " ";
			out.push(`${prefixChar}${op.line}`);
		}
	}

	let patch = out.join("\n") + "\n";
	let truncated = false;
	if (patch.length > MAX_PATCH_CHARS_PER_FILE) {
		patch = patch.slice(0, MAX_PATCH_CHARS_PER_FILE) + "\n... (Diff 已截断)\n";
		truncated = true;
	}
	return { patch, additions, deletions, truncated };
}
