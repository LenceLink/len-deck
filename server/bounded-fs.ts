import { open } from "node:fs/promises";

/**
 * 按严格字节上界分块读取完整二进制文件。
 * 使用单一文件句柄并按 `cap + 1` 上界分块读取，防止 stat 与 read 之间文件并发增长导致内存溢出（TOCTOU）。
 */
export async function readBoundedBuffer(absPath: string, maxBytes: number): Promise<Buffer> {
	const fh = await open(absPath, "r");
	try {
		const st = await fh.stat();
		if (st.size > maxBytes) {
			throw new Error(`File too large for plugin read (${st.size} bytes > ${maxBytes} bytes limit)`);
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const bufSize = Math.min(256 * 1024, maxBytes + 1);
		while (total <= maxBytes) {
			const toRead = Math.min(bufSize, maxBytes + 1 - total);
			const buf = Buffer.allocUnsafe(toRead);
			const { bytesRead } = await fh.read(buf, 0, toRead, total);
			if (bytesRead <= 0) break;
			total += bytesRead;
			if (total > maxBytes) {
				throw new Error(`File too large for plugin read (>${maxBytes} bytes limit)`);
			}
			chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
		}
		return Buffer.concat(chunks, total);
	} finally {
		await fh.close();
	}
}

/**
 * 按严格字节上界截断读取 UTF-8 文本文件，不将超出上界的尾部读入内存。
 */
export async function readBoundedText(absPath: string, maxBytes: number): Promise<string> {
	const fh = await open(absPath, "r");
	try {
		const st = await fh.stat();
		const toRead = Math.min(st.size, maxBytes);
		if (toRead <= 0) return "";
		const buf = Buffer.allocUnsafe(toRead);
		let offset = 0;
		while (offset < toRead) {
			const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		return buf.subarray(0, offset).toString("utf8");
	} finally {
		await fh.close();
	}
}
