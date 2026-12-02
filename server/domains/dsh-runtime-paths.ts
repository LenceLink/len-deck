import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 枚举 DSH 运行时与预设目录候选 `node_modules` 路径（供 `engine-probe` 与 `dsh/preset-clones` 共享）。
 */
export function runtimeBaseCandidates(): string[] {
	const out: string[] = [];
	const explicit = process.env.PI_WEB_DSH_RUNTIME;
	if (explicit) out.push(resolve(explicit));
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 5; i++) {
		const nm = join(dir, "node_modules");
		if (existsSync(nm)) {
			out.push(resolve(nm));
			break;
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	out.push(join(dirname(process.execPath), "node_modules"));
	try {
		const prefixes = [
			process.env.NPM_CONFIG_PREFIX,
			process.env.npm_config_prefix,
			join(dirname(process.execPath), ".."),
		];
		for (const prefix of prefixes) {
			if (!prefix) continue;
			out.push(join(prefix, "lib", "node_modules"));
			out.push(join(prefix, "node_modules"));
		}
	} catch {}
	return [...new Set(out)];
}
