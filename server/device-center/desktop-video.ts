import type { DesktopProfile } from "./desktop-quality.js";

export type VideoFrame = { data: Uint8Array; key: boolean; codec?: string; reset?: boolean; timestampMs?: number };

export function h264Codec(bytes: Uint8Array): string | undefined {
	for (let i = 0; i + 6 < bytes.length; i++)
		if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1 && (bytes[i + 3] & 31) === 7)
			return "avc1." + Buffer.from(bytes.subarray(i + 4, i + 7)).toString("hex");
}

/**
 * Split a raw Annex-B H.264 stream into access units (one per picture).
 *
 * NVENC emits one VCL NAL per picture, preceded by the parameter sets (SPS/PPS) and an SEI.
 * A picture therefore starts at a VCL NAL whose `first_mb_in_slice` is 0 (first bit of the RBSP),
 * and every non-VCL NAL seen between pictures belongs to the next one.
 */
export function createH264Splitter(emit: (frame: VideoFrame) => void) {
	let buffer: Buffer = Buffer.alloc(0);
	let pending: Buffer[] = [];
	let current: Buffer[] | undefined;
	let key = false;
	const finish = () => {
		if (!current?.length) return;
		emit({ data: Buffer.concat(current), key });
		current = undefined;
		key = false;
	};
	return (chunk: Buffer) => {
		if (
			buffer.length +
				chunk.length +
				pending.reduce((n, b) => n + b.length, 0) +
				(current?.reduce((n, b) => n + b.length, 0) ?? 0) >
			16 * 1024 * 1024
		)
			throw new Error("Video access unit exceeds limit");
		buffer = buffer.length ? Buffer.concat([buffer as Uint8Array, chunk as Uint8Array]) : chunk;
		let offset = 0;
		for (;;) {
			const at = buffer.indexOf(Buffer.from([0, 0, 1]), offset);
			if (at < 0) break;
			const header = at + 3;
			if (header >= buffer.length) break;
			const type = buffer[header] & 0x1f;
			// An AUD already proves the preceding picture is complete, even if this NAL is partial.
			if (type === 9 && current?.length) finish();
			const next = buffer.indexOf(Buffer.from([0, 0, 1]), header + 1);
			if (next < 0) break;
			// A previous 4-byte start code leaves a trailing zero inside this NAL; drop padding.
			let end = next;
			while (end > header + 1 && buffer[end - 1] === 0) end--;
			const nal = buffer.subarray(at, end);
			if (type === 1 || type === 5) {
				const pictureStart = header + 1 < buffer.length && (buffer[header + 1] & 0x80) !== 0;
				if (pictureStart || !current) {
					finish();
					current = pending;
					pending = [];
				}
				current.push(nal);
				if (type === 5) key = true;
			} else {
				// Parameter sets and SEI that follow a picture belong to the next one: they close the
				// current access unit, so a frame is emitted as soon as the next one starts (1 frame latency).
				if (current?.length) finish();
				pending.push(nal);
			}
			offset = next;
		}
		buffer = offset ? buffer.subarray(offset) : buffer;
	};
}

/** Bits per second for the H.264 session; JPEG used ~10x more for the same desktop. */
export function videoBitrate(profile: DesktopProfile): number {
	// A continuous budget avoids sudden detail loss when resizing across an old resolution tier.
	const baseKbps = Math.max(1500, 9000 * (profile.maxEdge / 1920) ** 2);
	const detail = profile.quality <= 70 ? (profile.quality / 70) ** 2 : 1 + (profile.quality - 70) / 25;
	const fpsFactor = Math.sqrt(Math.max(15, profile.fps) / 60);
	return 1000 * Math.round(Math.min(50_000, Math.max(600, baseKbps * detail * fpsFactor)));
}
