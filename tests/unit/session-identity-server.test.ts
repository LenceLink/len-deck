import { describe, expect, it } from "vitest";
import { join, resolve } from "node:path";
import {
	collectSessionEntityKeys,
	expandSessionKeys,
	isPathLikeSessionKey,
	normalizeSessionKey,
	sessionEntitiesMatch,
	sessionEntityMatchesLookup,
} from "../../server/domains/session-identity.js";

/**
 * 服务端会话身份键单源守卫。
 *
 * 会话键的三种常见形态：
 * - pi 引擎：会话转录文件绝对路径（Linux `/…/x.jsonl`、Windows `E:\…\x.jsonl`、UNC `\\srv\share\…`）；
 * - universal 系引擎：会话 id 直接当 path 用（`uconv-*` / `cN`）；
 * - 任意引擎：`sessionId` 为 UUID。
 * 只要哪一处把非路径的 sessionId 交给 `path.resolve`，键就会随进程 cwd 漂移且永远匹配不上。
 */

const UUID = "01a1aa87-f85a-73f5-895d-f444ccb37fb1";

/** 平台原生绝对路径期望值（Windows 宿主下 normalizeSessionKey 会整体小写化）。 */
function platformPathExpectation(input: string): string {
	const abs = resolve(input);
	return process.platform === "win32" ? abs.toLowerCase() : abs;
}

describe("isPathLikeSessionKey", () => {
	it("识别 Unix 绝对路径、Windows 盘符/UNC、含分隔符的相对路径与 ssh 远程地址", () => {
		expect(isPathLikeSessionKey("/work/p/a.jsonl")).toBe(true);
		expect(isPathLikeSessionKey("E:\\work\\p\\a.jsonl")).toBe(true);
		expect(isPathLikeSessionKey("e:/work/p/a.jsonl")).toBe(true);
		expect(isPathLikeSessionKey("\\\\srv\\share\\p\\a.jsonl")).toBe(true);
		expect(isPathLikeSessionKey("sessions/x.jsonl")).toBe(true);
		expect(isPathLikeSessionKey("sessions\\x.jsonl")).toBe(true);
		expect(isPathLikeSessionKey("ssh://host/work/a.jsonl")).toBe(true);
	});

	it("不把 UUID / uconv-* / cN 之类的会话 id 当路径", () => {
		expect(isPathLikeSessionKey(UUID)).toBe(false);
		expect(isPathLikeSessionKey(UUID.toUpperCase())).toBe(false);
		expect(isPathLikeSessionKey("uconv-bg-1")).toBe(false);
		expect(isPathLikeSessionKey("c3")).toBe(false);
		expect(isPathLikeSessionKey("dsh-old-1")).toBe(false);
	});

	it("空值与纯空白视为非路径", () => {
		expect(isPathLikeSessionKey("")).toBe(false);
		expect(isPathLikeSessionKey("   ")).toBe(false);
		expect(isPathLikeSessionKey("\t\n")).toBe(false);
	});
});

describe("normalizeSessionKey", () => {
	it("Linux 绝对路径按当前平台语义归一（去尾部斜杠、消 . 与 ..）", () => {
		expect(normalizeSessionKey("/work/p/a.jsonl")).toBe(platformPathExpectation("/work/p/a.jsonl"));
		expect(normalizeSessionKey("  /work/p/a.jsonl  ")).toBe(platformPathExpectation("/work/p/a.jsonl"));
		expect(normalizeSessionKey("/work/p/")).toBe(normalizeSessionKey("/work/p"));
		expect(normalizeSessionKey("/work/p/../q/./a.jsonl")).toBe(normalizeSessionKey("/work/q/a.jsonl"));
	});

	it("Windows 盘符路径无论宿主平台都归一成小写正斜杠形式", () => {
		expect(normalizeSessionKey("C:\\Work\\P\\a.jsonl")).toBe("c:/work/p/a.jsonl");
		expect(normalizeSessionKey("c:/work/p/")).toBe("c:/work/p");
		expect(normalizeSessionKey("e:/work/../work/q")).toBe("e:/work/q");
		// 大小写不同写法必须收敛到同一个键
		expect(normalizeSessionKey("E:\\Work\\A.JSONL")).toBe(normalizeSessionKey("e:/work/a.jsonl"));
	});

	it("UNC 路径按 win32 语义归一", () => {
		expect(normalizeSessionKey("\\\\srv\\share\\p\\a.jsonl")).toBe("//srv/share/p/a.jsonl");
		expect(normalizeSessionKey("\\\\srv\\share\\p\\.\\a.jsonl")).toBe("//srv/share/p/a.jsonl");
	});

	it("相对路径拼上工作目录（路径形态才允许拼）", () => {
		expect(normalizeSessionKey("sessions/x.jsonl")).toBe(
			platformPathExpectation(join(process.cwd(), "sessions/x.jsonl")),
		);
	});

	it("非路径会话 id 只 trim，绝不拼工作目录", () => {
		expect(normalizeSessionKey(UUID)).toBe(UUID);
		expect(normalizeSessionKey(`  ${UUID}  `)).toBe(UUID);
		expect(normalizeSessionKey("uconv-bg-1")).toBe("uconv-bg-1");
		expect(normalizeSessionKey("c3")).toBe("c3");
		expect(normalizeSessionKey(UUID)).not.toContain(process.cwd());
	});

	it("ssh:// 远程地址原样保留（远端路径大小写敏感，也不做本地 resolve）", () => {
		expect(normalizeSessionKey("ssh://Host/Work/A.jsonl")).toBe("ssh://Host/Work/A.jsonl");
	});

	it("空值与纯空白归一为空串", () => {
		expect(normalizeSessionKey("")).toBe("");
		expect(normalizeSessionKey("   ")).toBe("");
	});
});

describe("expandSessionKeys", () => {
	it("保留原始与小写值，跳过空值与 null/undefined", () => {
		const keys = expandSessionKeys([UUID, null, undefined, "", "   ", "uconv-BG-1"]);
		expect(keys.has(UUID)).toBe(true);
		expect(keys.has(UUID.toLowerCase())).toBe(true);
		expect(keys.has("uconv-BG-1")).toBe(true);
		expect(keys.has("uconv-bg-1")).toBe(true);
		expect(keys.has("")).toBe(false);
	});

	it("路径形态额外加入归一化值，且不同写法在归一化键上取交集", () => {
		const a = expandSessionKeys(["  E:\\Work\\A.jsonl "]);
		const b = expandSessionKeys(["e:/work/a.jsonl"]);
		expect(a.has("e:/work/a.jsonl")).toBe(true);
		expect(b.has("e:/work/a.jsonl")).toBe(true);
		expect([...a].some((key) => b.has(key))).toBe(true);
	});

	it("非路径 id 不被 resolve 污染", () => {
		const keys = expandSessionKeys([UUID]);
		expect(keys.has(resolve(UUID))).toBe(false);
		expect(keys.has(UUID)).toBe(true);
	});

	it("空集合返回空 Set", () => {
		expect(expandSessionKeys([]).size).toBe(0);
	});
});

describe("collectSessionEntityKeys", () => {
	it("按 id / sessionId / sessionFile / path 顺序去重提取非空键", () => {
		expect(collectSessionEntityKeys({ id: "c1", sessionId: "c1", path: "c1" })).toEqual(["c1"]);
		expect(
			collectSessionEntityKeys({
				id: "c1",
				sessionId: UUID,
				sessionFile: "/work/p/a.jsonl",
				path: "c1",
			}),
		).toEqual(["c1", UUID, "/work/p/a.jsonl"]);
	});

	it("忽略空白与非字符串值的空位", () => {
		expect(collectSessionEntityKeys({})).toEqual([]);
		expect(collectSessionEntityKeys({ id: "  ", sessionId: "", path: "\t" })).toEqual([]);
		expect(collectSessionEntityKeys({ sessionId: ` ${UUID} ` })).toEqual([UUID]);
	});
});

describe("sessionEntityMatchesLookup", () => {
	it("路径形态两侧不同写法可互相命中", () => {
		const lookup = expandSessionKeys(["E:\\Work\\Sessions\\a.jsonl"]);
		expect(sessionEntityMatchesLookup({ sessionFile: "e:/work/sessions/A.jsonl" }, lookup)).toBe(true);
		expect(sessionEntityMatchesLookup({ path: "E:\\Work\\Sessions\\a.jsonl" }, lookup)).toBe(true);
	});

	it("非路径 sessionId 与条目 path 同值时可命中（universal 系引擎 path 即 id）", () => {
		const lookup = expandSessionKeys([UUID]);
		expect(sessionEntityMatchesLookup({ path: UUID, sessionId: UUID }, lookup)).toBe(true);
		expect(sessionEntityMatchesLookup({ path: "uconv-bg-1" }, expandSessionKeys(["uconv-bg-1"]))).toBe(true);
	});

	it("无关键、空查找集合与空实体都不命中", () => {
		expect(sessionEntityMatchesLookup({ sessionId: UUID }, expandSessionKeys(["c3"]))).toBe(false);
		expect(sessionEntityMatchesLookup({ path: "/work/p/a.jsonl" }, new Set<string>())).toBe(false);
		expect(sessionEntityMatchesLookup({}, expandSessionKeys([UUID]))).toBe(false);
	});
});

describe("sessionEntitiesMatch", () => {
	it("会话文件路径与 sessionId 任一相同即同一条会话", () => {
		expect(sessionEntitiesMatch({ sessionFile: "/work/p/a.jsonl" }, { sessionId: UUID, path: "/work/p/a.jsonl" })).toBe(
			true,
		);
		expect(sessionEntitiesMatch({ path: "uconv-1" }, { sessionId: "uconv-1" })).toBe(true);
		expect(sessionEntitiesMatch({ id: "c1", sessionFile: "E:\\a\\b.jsonl" }, { sessionFile: "e:/a/b.jsonl" })).toBe(
			true,
		);
	});

	it("无交集或任一侧为空时不等", () => {
		expect(sessionEntitiesMatch({ sessionId: UUID }, { sessionId: "c3" })).toBe(false);
		expect(sessionEntitiesMatch({}, { sessionId: UUID })).toBe(false);
		expect(sessionEntitiesMatch({ sessionId: UUID }, {})).toBe(false);
	});
});
