import { brotliCompress, constants } from "node:zlib";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { availableParallelism, cpus } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const brotliCompressAsync = promisify(brotliCompress);
const __dirname = dirname(fileURLToPath(import.meta.url));
const assetsDir = join(__dirname, "..", "web", "dist", "assets");
const force = process.argv.includes("--force");

const concurrency = Math.max(
	1,
	Math.min(4, typeof availableParallelism === "function" ? availableParallelism() : cpus().length),
);

const entries = (await readdir(assetsDir)).filter((name) => name.endsWith(".js") || name.endsWith(".css"));

let count = 0;
let skipped = 0;
let rawTotal = 0;
let brTotal = 0;
let cursor = 0;

async function worker() {
	while (true) {
		const idx = cursor++;
		if (idx >= entries.length) return;
		const name = entries[idx];
		const full = join(assetsDir, name);
		const st = await stat(full);
		if (!st.isFile() || st.size < 512) continue;

		const brPath = `${full}.br`;
		if (!force) {
			try {
				const brSt = await stat(brPath);
				if (brSt.isFile() && brSt.size > 0 && brSt.mtimeMs >= st.mtimeMs) {
					count++;
					skipped++;
					rawTotal += st.size;
					brTotal += brSt.size;
					continue;
				}
			} catch {}
		}

		const buf = await readFile(full);
		const br = await brotliCompressAsync(buf, {
			params: {
				[constants.BROTLI_PARAM_QUALITY]: 11,
				[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
			},
		});
		if (br.length < buf.length) {
			await writeFile(brPath, br);
			count++;
			rawTotal += buf.length;
			brTotal += br.length;
		}
	}
}

await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, () => worker()));

console.log(
	`[precompress-assets] brotli compressed ${count} files (${skipped} cached, concurrency=${concurrency}): ${(rawTotal / 1024).toFixed(1)} KiB -> ${(brTotal / 1024).toFixed(1)} KiB`,
);
