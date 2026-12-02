import { brotliCompressSync, constants } from "node:zlib";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const assetsDir = join(__dirname, "..", "web", "dist", "assets");

let count = 0;
let rawTotal = 0;
let brTotal = 0;

for (const name of readdirSync(assetsDir)) {
	if (!name.endsWith(".js") && !name.endsWith(".css")) continue;
	const full = join(assetsDir, name);
	const st = statSync(full);
	if (!st.isFile() || st.size < 512) continue;
	const buf = readFileSync(full);
	const br = brotliCompressSync(buf, {
		params: {
			[constants.BROTLI_PARAM_QUALITY]: 11,
			[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
		},
	});
	if (br.length < buf.length) {
		writeFileSync(`${full}.br`, br);
		count++;
		rawTotal += buf.length;
		brTotal += br.length;
	}
}

console.log(
	`[precompress-assets] brotli compressed ${count} files: ${(rawTotal / 1024).toFixed(1)} KiB -> ${(brTotal / 1024).toFixed(1)} KiB`,
);
