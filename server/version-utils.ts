/**
 * 版本号比较工具（多语义单源）。
 *
 * 仓库里历史上存在三种比较口径，行为差异都是调用方契约的一部分，不能互相替换：
 * - `compareVersions`：完整 SemVer 口径（去 `v` 前缀 / 忽略 build 元数据 / 预发布低于正式版）；
 * - `compareThreePartVersions`：只比较前三个数字段（update-check 历史口径，忽略第四段）；
 * - `compareNumericVersions`：按 `.` 拆分全部数值段，预发布后缀按 `parseInt` 截断（sdk-origin 历史口径）。
 */

/** 完整 SemVer 语义的版本比较（plugin-updater 口径）。 */
export function compareVersions(a: string, b: string): number {
	const clean = (s: string) =>
		String(s ?? "")
			.trim()
			.replace(/^[vV]/, "")
			.split("+")[0]
			.trim();

	const cleanA = clean(a);
	const cleanB = clean(b);
	if (cleanA === cleanB) return 0;
	if (!cleanA && !cleanB) return 0;
	if (!cleanA) return -1;
	if (!cleanB) return 1;

	const dashA = cleanA.indexOf("-");
	const mainAStr = dashA >= 0 ? cleanA.slice(0, dashA) : cleanA;
	const preA = dashA >= 0 ? cleanA.slice(dashA + 1) : null;

	const dashB = cleanB.indexOf("-");
	const mainBStr = dashB >= 0 ? cleanB.slice(0, dashB) : cleanB;
	const preB = dashB >= 0 ? cleanB.slice(dashB + 1) : null;

	const segsA = mainAStr.split(".").map((n) => parseInt(n, 10) || 0);
	const segsB = mainBStr.split(".").map((n) => parseInt(n, 10) || 0);
	const maxLen = Math.max(segsA.length, segsB.length);

	for (let i = 0; i < maxLen; i++) {
		const x = segsA[i] ?? 0;
		const y = segsB[i] ?? 0;
		if (x !== y) return x - y;
	}

	if (preA === null && preB !== null) return 1;
	if (preA !== null && preB === null) return -1;
	if (preA !== null && preB !== null) {
		const partsA = preA.split(".");
		const partsB = preB.split(".");
		const maxPreLen = Math.max(partsA.length, partsB.length);
		for (let i = 0; i < maxPreLen; i++) {
			const pa = partsA[i];
			const pb = partsB[i];
			if (pa === undefined) return -1;
			if (pb === undefined) return 1;
			if (pa === pb) continue;
			const isNumA = /^\d+$/.test(pa);
			const isNumB = /^\d+$/.test(pb);
			if (isNumA && isNumB) {
				const diff = parseInt(pa, 10) - parseInt(pb, 10);
				if (diff !== 0) return diff;
			} else if (isNumA && !isNumB) {
				return -1;
			} else if (!isNumA && isNumB) {
				return 1;
			} else {
				return pa.localeCompare(pb);
			}
		}
	}

	return 0;
}

/** 只比较前三段数字的版本语义（update-check 口径，缺失段按 0）。 */
export function compareThreePartVersions(a: string, b: string): number {
	const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
	const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
	for (let i = 0; i < 3; i++) {
		const x = pa[i] ?? 0;
		const y = pb[i] ?? 0;
		if (x !== y) return x - y;
	}
	return 0;
}

/** 按全部 `.` 数值段比较（sdk-origin 口径，缺段按 0，非数字后缀按 parseInt 截断）。 */
export function compareNumericVersions(a: string, b: string): number {
	const pa = a.split(".");
	const pb = b.split(".");
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const na = Number.parseInt(pa[i] ?? "0", 10) || 0;
		const nb = Number.parseInt(pb[i] ?? "0", 10) || 0;
		if (na !== nb) return na < nb ? -1 : 1;
	}
	return 0;
}
