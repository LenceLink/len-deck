import { describe, expect, it } from "vitest";
import { extractStringField, isPlainRecord, isRecordObject } from "../../server/json-utils.js";
import { normalizeEvidencePath, samePath, samePathSuffix } from "../../server/path-utils.js";
import { compareNumericVersions, compareThreePartVersions, compareVersions } from "../../server/version-utils.js";
import { clampThinkingLevelToAvailable, THINKING_LEVELS } from "../../server/domains/thinking-levels.js";

describe("json-utils 共享类型原语", () => {
	it("isPlainRecord 排除数组与 null", () => {
		expect(isPlainRecord({})).toBe(true);
		expect(isPlainRecord({ a: 1 })).toBe(true);
		expect(isPlainRecord([])).toBe(false);
		expect(isPlainRecord(null)).toBe(false);
		expect(isPlainRecord("x")).toBe(false);
	});

	it("isRecordObject 不排除数组，仅排除 null 与非对象", () => {
		expect(isRecordObject({})).toBe(true);
		expect(isRecordObject([])).toBe(true);
		expect(isRecordObject(null)).toBe(false);
		expect(isRecordObject(1)).toBe(false);
	});

	it("extractStringField：skipInvalid 跳过非法字段继续尝试", () => {
		expect(extractStringField({ path: 42, file: "c.ts" }, ["path", "file"])).toBe("c.ts");
		expect(extractStringField({ path: "  ", file: "c.ts" }, ["path", "file"])).toBe("c.ts");
		expect(extractStringField(null, ["path"])).toBeNull();
	});

	it("extractStringField：firstPresent 遇首个非空字段即定案（保持 turn-diff 语义）", () => {
		expect(extractStringField({ Path: 42, path: "a.ts" }, ["Path", "path"], { mode: "firstPresent" })).toBeNull();
		expect(extractStringField({ Path: " a.ts " }, ["Path", "path"], { mode: "firstPresent", trimResult: true })).toBe(
			"a.ts",
		);
		expect(extractStringField({ Path: "   ", path: "a.ts" }, ["Path", "path"], { mode: "firstPresent" })).toBeNull();
	});
});

describe("version-utils 版本比较三口径", () => {
	it("compareVersions 保留 SemVer 预发布语义", () => {
		expect(compareVersions("1.0.0", "1.0.0-beta.1")).toBeGreaterThan(0);
		expect(compareVersions("1.0.0-beta.1", "1.0.0-beta.2")).toBeLessThan(0);
		expect(compareVersions("v1.0.0+build1", "1.0.0+build2")).toBe(0);
		expect(compareVersions("1.0.0.1", "1.0.0.0")).toBeGreaterThan(0);
	});

	it("compareThreePartVersions 只比较前三段", () => {
		expect(compareThreePartVersions("1.2.3.99", "1.2.3.1")).toBe(0);
		expect(compareThreePartVersions("1.2", "1.2.0")).toBe(0);
		expect(compareThreePartVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
	});

	it("compareNumericVersions 保持 sdk-origin 的数值段语义", () => {
		expect(compareNumericVersions("0.86", "0.86.0")).toBe(0);
		expect(compareNumericVersions("0.9.0", "0.10.0")).toBeLessThan(0);
		// 历史口径：预发布后缀按 parseInt 截断，等同于正式版
		expect(compareNumericVersions("1.2.3-beta", "1.2.3")).toBe(0);
	});
});

describe("path-utils 路径比较", () => {
	it("samePath 空值不相等、相对路径先 resolve", () => {
		expect(samePath(undefined, "a")).toBe(false);
		expect(samePath("", "a")).toBe(false);
		expect(samePath("a/b", "a/./b")).toBe(true);
	});

	it("samePathSuffix 支持声明相对路径与转录绝对路径的后缀匹配", () => {
		expect(normalizeEvidencePath(".\\src\\a.ts\\")).toBe("src/a.ts");
		expect(samePathSuffix("src/a.ts", "/repo/src/a.ts")).toBe(true);
		expect(samePathSuffix("src/a.ts", "/repo/src/b.ts")).toBe(false);
		expect(samePathSuffix("", "/repo/src/a.ts")).toBe(false);
	});
});

describe("thinking-levels 共享 clamp", () => {
	it("空可用集合原样返回；未知档位取首个可用档", () => {
		expect(clampThinkingLevelToAvailable("medium", [])).toBe("medium");
		expect(clampThinkingLevelToAvailable("bogus", ["low", "high"])).toBe("low");
	});

	it("优先向上对齐，无更高档则向下取最高可用档", () => {
		expect(clampThinkingLevelToAvailable("medium", ["high"])).toBe("high");
		expect(clampThinkingLevelToAvailable("max", ["low", "high"])).toBe("high");
		expect(clampThinkingLevelToAvailable("off", ["low", "high"])).toBe("low");
	});

	it("档位常量覆盖 Pi 的 7 个档位", () => {
		expect([...THINKING_LEVELS]).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	});
});
