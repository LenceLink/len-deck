import { describe, expect, it } from "vitest";
import { fitTopbar, MOBILE_ASIDE_TOPBAR_IDS, sortOverflowMenuItems } from "../../web/src/topbar-fit.js";

const items = (list: [string, number][]) => list.map(([id, width]) => ({ id, width }));

describe("fitTopbar", () => {
	const gap = 8;
	const five = items([
		["a", 60],
		["b", 60],
		["c", 60],
		["d", 60],
		["e", 60],
	]);

	it("全都放得下时不丢任何条目", () => {
		expect(fitTopbar(five, 1000, gap, 48).size).toBe(0);
		expect(fitTopbar(five, 388, gap, 48).size).toBe(0);
		// 5 个 60px 条目 + 4 个 8px 间距 = 332px，末项不多算一个 gap
		expect(fitTopbar(five, 332, gap, 0).size).toBe(0);
	});

	it("放不下时从尾部丢，剩下的保持原相对顺序", () => {
		const drop = fitTopbar(five, 300, gap, 48);
		expect([...drop]).toEqual(["d", "e"]);
	});

	it("一旦开始丢，后续条目一律跟着丢（不抽空隙回填）", () => {
		const rows = items([
			["a", 40],
			["b", 40],
			["c", 200],
			["d", 10],
		]);
		expect([...fitTopbar(rows, 200, gap, 48)]).toEqual(["c", "d"]);
	});

	it("宽度为 0 的条目（CSS 藏起来的抽屉开关）既不占位也不进溢出", () => {
		const rows = items([
			["host:history", 0],
			["a", 60],
			["b", 60],
			["host:files", 0],
			["c", 60],
		]);
		const keep = new Set(["host:history", "host:files"]);
		expect(fitTopbar(rows, 388, gap, 48, keep).size).toBe(0);
		expect([...fitTopbar(rows, 208, gap, 48, keep)]).toEqual(["c"]);
	});

	it("实测为 0 的普通条目直接进溢出，避免留在主栏被裁成窄条", () => {
		expect([
			...fitTopbar(
				items([
					["a", 0],
					["b", 60],
				]),
				100,
				gap,
				0,
			),
		]).toEqual(["a"]);
	});

	it("尚未测量（-1）的条目先保留，等第一轮 DOM 实测后再决定", () => {
		expect([
			...fitTopbar(
				items([
					["a", -1],
					["b", 60],
				]),
				100,
				gap,
				0,
			),
		]).toEqual([]);
	});

	it("未测量（available ≤ 0 / NaN）时全保留，不清空顶栏", () => {
		expect(fitTopbar(five, 0, gap, 48).size).toBe(0);
		expect(fitTopbar(five, Number.NaN, gap, 48).size).toBe(0);
		expect([...fitTopbar(five, 20, gap, 48)]).toEqual(["a", "b", "c", "d", "e"]);
	});

	it("⋯ 预留宽度影响结果（预留越大，越早开始丢）", () => {
		expect([...fitTopbar(five, 300, gap, 0)]).toEqual(["e"]);
		expect([...fitTopbar(five, 300, gap, 200)]).toEqual(["b", "c", "d", "e"]);
	});

	it("常驻项永不进入溢出，其它条目为它让出空间", () => {
		const rows = items([
			["chat", 60],
			["plugin", 60],
			["host:settings", 60],
		]);
		expect([...fitTopbar(rows, 150, gap, 0, new Set(["host:settings"]))]).toEqual(["plugin"]);
		expect(fitTopbar(items([["host:settings", 200]]), 20, gap, 0, new Set(["host:settings"])).size).toBe(0);
	});
});

describe("手机端固定位", () => {
	it("固定位目前只有 📁 文件列表", () => {
		expect([...MOBILE_ASIDE_TOPBAR_IDS]).toEqual(["host:files"]);
	});
});

describe("sortOverflowMenuItems", () => {
	const menu = [
		{ id: "sound", align: "end" },
		{ id: "chat", align: "start" },
		{ id: "terminal", align: "center" },
		{ id: "files", align: "end" },
		{ id: "history", align: "start" },
	];
	const rank = new Map(menu.map((m, i) => [m.id, i]));
	const rankOf = (id: string) => rank.get(id) ?? 999999;

	it("统一按布局序号排序，align 不再分区", () => {
		expect(sortOverflowMenuItems(menu, rankOf).map((m) => m.id)).toEqual([
			"sound",
			"chat",
			"terminal",
			"files",
			"history",
		]);
	});

	it("只认布局序号，与传入（拼接）顺序无关", () => {
		const shuffled = [menu[3]!, menu[1]!, menu[0]!, menu[4]!, menu[2]!];
		expect(sortOverflowMenuItems(shuffled, rankOf).map((m) => m.id)).toEqual([
			"sound",
			"chat",
			"terminal",
			"files",
			"history",
		]);
	});

	it("隐藏项不再因 align=start 置顶，按真实布局序号排", () => {
		const items = [
			{ id: "browser", align: "start" },
			{ id: "tasks", align: "end" },
			{ id: "search", align: "end" },
		];
		const r = new Map([
			["tasks", 0],
			["search", 1],
			["browser", 2],
		]);
		expect(sortOverflowMenuItems(items, (id) => r.get(id) ?? 999999).map((m) => m.id)).toEqual([
			"tasks",
			"search",
			"browser",
		]);
	});

	it("未知 id 沉到末尾，且保持传入顺序", () => {
		const items = [{ id: "x" }, { id: "y", align: "end" }, ...(menu as { id: string; align?: string }[])];
		expect(sortOverflowMenuItems(items, rankOf).map((m) => m.id)).toEqual([
			"sound",
			"chat",
			"terminal",
			"files",
			"history",
			"x",
			"y",
		]);
	});

	it("不改动原数组（返回新数组）", () => {
		const src = [menu[0]!, menu[1]!];
		const out = sortOverflowMenuItems(src, rankOf);
		expect(out).not.toBe(src);
		expect(src.map((m) => m.id)).toEqual(["sound", "chat"]);
	});
});
