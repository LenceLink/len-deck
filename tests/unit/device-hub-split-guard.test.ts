import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const hubFile = join(root, "server", "device-center", "hub.ts");
const splitModules = [
	"server/device-center/hub-blackboard-routes.ts",
	"server/device-center/hub-room-message-route.ts",
	"server/device-center/hub-task-lifecycle.ts",
];

describe("device hub split guard", () => {
	it("server/device-center/hub.ts 行数不超过 3400", () => {
		const lineCount = readFileSync(hubFile, "utf8").split("\n").length;
		expect(lineCount).toBeLessThanOrEqual(3400);
	});

	it("三个新建子模块不反向导入 ./hub.js", () => {
		const violations: string[] = [];
		for (const rel of splitModules) {
			const src = readFileSync(join(root, rel), "utf8");
			if (/(?:from\s+|import\s*\(\s*)["']\.\/hub(?:\.js)?["']/.test(src)) violations.push(rel);
		}
		expect(violations).toEqual([]);
	});

	it("三个新建子模块不包含 as any / as unknown as / @ts-ignore", () => {
		const violations: string[] = [];
		for (const rel of splitModules) {
			const src = readFileSync(join(root, rel), "utf8");
			if (/\bas\s+any\b/.test(src)) violations.push(`${rel}: as any`);
			if (/\bas\s+unknown\s+as\b/.test(src)) violations.push(`${rel}: as unknown as`);
			if (/@ts-ignore/.test(src)) violations.push(`${rel}: @ts-ignore`);
		}
		expect(violations).toEqual([]);
	});
});
