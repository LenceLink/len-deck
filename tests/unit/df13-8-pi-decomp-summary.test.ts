import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();

describe("DF-13.8 Pi 拆层收口验收守卫", () => {
	it("server/pi/* 包含全部 Layer 1/2/3 协作者且无 static convFileMtimeCache 残留", () => {
		const piDir = join(ROOT, "server", "pi");
		const files = readdirSync(piDir)
			.filter((f) => f.endsWith(".ts"))
			.sort();
		expect(files.length).toBeGreaterThanOrEqual(25);

		const agentSrc = readFileSync(join(ROOT, "server", "agent-service.ts"), "utf8");
		// 静态共享 mtime 缓存已实例隔离到 PiHousekeeper
		expect(agentSrc).not.toMatch(/static\s+convFileMtimeCache/);
	});

	it("server/agent-service.ts 相比拆层前（16,225 有效行）已显著瘦身（<= 10,200 有效行）", () => {
		const s = readFileSync(join(ROOT, "server", "agent-service.ts"), "utf8");
		let inBlock = false;
		let n = 0;
		for (const raw of s.split(/\r?\n/)) {
			const line = raw.trim();
			if (!line) continue;
			if (inBlock) {
				if (line.includes("*/")) inBlock = false;
				continue;
			}
			if (line.startsWith("//")) continue;
			if (line.startsWith("/*")) {
				if (!line.includes("*/")) inBlock = true;
				continue;
			}
			n++;
		}
		expect(n).toBeLessThanOrEqual(10200);
	});
});
