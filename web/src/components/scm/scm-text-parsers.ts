/** git 文本输出净化与 blame / stash 列表纯解析（无 DOM、无 hooks），供 SCMPanel 使用 */

export interface ScmStashEntry {
	ref: string;
	message: string;
}

export interface ScmBlameLine {
	hash: string;
	shortHash: string;
	author: string;
	date: string;
	lineNo: number;
	content: string;
}

/** 去掉 git / bash readline 混入输出的 ANSI 转义序列与 CR */
export function stripAnsiForScm(s: string): string {
	return (
		s
			.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
			.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
			.replace(/\x1b\(B/g, "")
			// bash/readline 会在行首插 DEC 双字符序列（\x1b> = DECKPNM、\x1b= = DECKPAM），
			// 它们会跟着 git 输出一起进缓冲：不去掉的话 marker 行永远配不上（追溯/储藏列表解析不出东西）。
			.replace(/\x1b[=>NO78c]/g, "")
			.replace(/\x1b/g, "")
			.replace(/\r/g, "")
	);
}

export function parseStashListText(text: string): ScmStashEntry[] {
	const out: ScmStashEntry[] = [];
	for (const raw of stripAnsiForScm(text).split("\n")) {
		const ln = raw.trim();
		if (!ln) continue;
		const m = /^(stash@\{\d+\}):\s*(.*)$/.exec(ln);
		if (m) out.push({ ref: m[1], message: m[2] });
	}
	return out;
}

function formatBlameDate(authorTimeSec: number): string {
	if (!Number.isFinite(authorTimeSec) || authorTimeSec <= 0) return "";
	try {
		return new Date(authorTimeSec * 1000).toISOString().slice(0, 10);
	} catch {
		return "";
	}
}

export function parseBlamePorcelainText(text: string): ScmBlameLine[] {
	const clean = stripAnsiForScm(text);
	const lines = clean.split("\n");
	const out: ScmBlameLine[] = [];
	let hash = "";
	let author = "";
	let authorTime = 0;
	let finalStart = 0;
	let blockCount = 0;
	let inBlock = false;
	const flushContent = (content: string) => {
		if (!inBlock || blockCount <= 0) return;
		const lineNo = finalStart + blockCountConsumedRef.value;
		out.push({
			hash,
			shortHash: /^[0]+$/.test(hash) ? "0000000" : hash.slice(0, 7),
			author: author || "?",
			date: formatBlameDate(authorTime),
			lineNo,
			content,
		});
		blockCountConsumedRef.value += 1;
	};
	const blockCountConsumedRef = { value: 0 };
	for (const raw of lines) {
		const ln = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		const hm = /^([0-9a-f]{40}|0{40}) \d+ (\d+) (\d+)$/.exec(ln);
		if (hm) {
			hash = hm[1];
			author = "";
			authorTime = 0;
			finalStart = Number(hm[2]);
			blockCount = Number(hm[3]);
			blockCountConsumedRef.value = 0;
			inBlock = true;
			continue;
		}
		if (!inBlock) continue;
		if (ln.startsWith("author ") && !ln.startsWith("author-mail") && !ln.startsWith("author-time")) {
			author = ln.slice("author ".length);
			continue;
		}
		if (ln.startsWith("author-time ")) {
			authorTime = Number(ln.slice("author-time ".length).trim());
			continue;
		}
		if (ln.startsWith("\t")) {
			flushContent(ln.slice(1));
			if (blockCountConsumedRef.value >= blockCount) {
				inBlock = false;
			}
			continue;
		}
		if (ln.startsWith("filename ")) continue;
		if (ln.startsWith("boundary")) continue;
	}
	return out.slice(0, 3000);
}
