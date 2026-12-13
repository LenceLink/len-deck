// mobile/scripts/gen-app-icon.mjs
// 生成 Android 图标与启动图（仓库忽略 *.png，所以图标靠这个脚本复现，不要手改二进制）。
//
// 视觉与 web/public/favicon.svg 同一套：清透蓝渐变圆角底 + 白色柔和圆体 Len（纯矢量路径，不依赖字体）。
//
// 用法：node scripts/gen-app-icon.mjs
// 产物：
//   res/mipmap-*/ic_launcher.png          48/72/96/144/192
//   res/mipmap-*/ic_launcher_round.png    同上（圆形底）
//   res/mipmap-*/ic_launcher_foreground.png  108/162/216/324/432（透明底，图形在安全区内）
//   res/drawable*/splash.png              按现有各密度尺寸重绘（深底 + 居中品牌块）
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const res = join(root, "android", "app", "src", "main", "res");

// 与 web/public/favicon.svg 对齐的三段清透蓝渐变 + 左上柔光
const GRAD_0 = [0x53, 0xa4, 0xff]; // 0%
const GRAD_1 = [0x31, 0x78, 0xf6]; // 55%
const GRAD_2 = [0x1f, 0x54, 0xd8]; // 100%
const GLYPH = [0xff, 0xff, 0xff];
const SPLASH_BG = [0x10, 0x12, 0x16];
const SS = 4; // 超采样倍数：先画 4x 再盒式滤波缩小，边缘才不锯齿
const CORNER = 15 / 64;
const STROKE_HALF = 2.0; // viewBox 64 下 stroke-width="4.0" 的半宽

/** 将三次贝塞尔曲线采样为平滑折线段数组 [[x1,y1,x2,y2], ...] */
function sampleCubic(x0, y0, x1, y1, x2, y2, x3, y3, steps = 16) {
	const segs = [];
	let px = x0;
	let py = y0;
	for (let i = 1; i <= steps; i++) {
		const t = i / steps;
		const mt = 1 - t;
		const x = mt * mt * mt * x0 + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3;
		const y = mt * mt * mt * y0 + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3;
		segs.push([px, py, x, y]);
		px = x;
		py = y;
	}
	return segs;
}

// 与 web/public/favicon.svg（viewBox 64）完全一致的 Len 矢量线段表
const GLYPH_SEGMENTS = [
	// L
	[13.0, 22.0, 13.0, 38.8],
	...sampleCubic(13.0, 38.8, 13.0, 40.7, 14.3, 42.0, 16.2, 42.0, 12),
	[16.2, 42.0, 21.3, 42.0],
	// e
	[26.6, 35.0, 37.3, 35.0],
	...sampleCubic(37.3, 35.0, 37.4, 31.2, 35.1, 28.6, 31.9, 28.6, 16),
	...sampleCubic(31.9, 28.6, 28.6, 28.6, 26.4, 31.3, 26.4, 35.2, 16),
	...sampleCubic(26.4, 35.2, 26.4, 39.3, 29.0, 42.0, 32.5, 42.0, 16),
	...sampleCubic(32.5, 42.0, 34.5, 42.0, 36.1, 41.2, 37.0, 40.1, 10),
	// n
	[43.2, 29.3, 43.2, 42.0],
	...sampleCubic(43.2, 33.4, 43.4, 30.2, 45.4, 28.6, 47.9, 28.6, 14),
	...sampleCubic(47.9, 28.6, 50.4, 28.6, 51.9, 30.4, 51.9, 33.5, 14),
	[51.9, 33.5, 51.9, 42.0],
];

/** 判断 viewBox 64 坐标 (ux, uy) 是否落在 Len 圆头描边内 */
function insideGlyph(ux, uy) {
	if (ux < 10.5 || ux > 54.5 || uy < 19.5 || uy > 44.5) return false;
	const r2 = STROKE_HALF * STROKE_HALF;
	for (let i = 0; i < GLYPH_SEGMENTS.length; i++) {
		const seg = GLYPH_SEGMENTS[i];
		const dx = seg[2] - seg[0];
		const dy = seg[3] - seg[1];
		const len2 = dx * dx + dy * dy;
		let t = len2 > 0 ? ((ux - seg[0]) * dx + (uy - seg[1]) * dy) / len2 : 0;
		if (t < 0) t = 0;
		else if (t > 1) t = 1;
		const cx = seg[0] + t * dx - ux;
		const cy = seg[1] + t * dy - uy;
		if (cx * cx + cy * cy <= r2) return true;
	}
	return false;
}

/** 计算归一化坐标 (u, v) ∈ [0,1]² 下的清透蓝渐变 + 左上柔光 RGB */
function bgColorAt(u, v) {
	const t = Math.max(0, Math.min(1, (u + v) * 0.5));
	let r, g, b;
	if (t <= 0.55) {
		const k = t / 0.55;
		r = GRAD_0[0] + (GRAD_1[0] - GRAD_0[0]) * k;
		g = GRAD_0[1] + (GRAD_1[1] - GRAD_0[1]) * k;
		b = GRAD_0[2] + (GRAD_1[2] - GRAD_0[2]) * k;
	} else {
		const k = (t - 0.55) / 0.45;
		r = GRAD_1[0] + (GRAD_2[0] - GRAD_1[0]) * k;
		g = GRAD_1[1] + (GRAD_2[1] - GRAD_1[1]) * k;
		b = GRAD_1[2] + (GRAD_2[2] - GRAD_1[2]) * k;
	}
	// 左上柔光（cx=0.30, cy=0.15, r=0.75, opacity=0.18）
	const d = Math.hypot(u - 0.3, v - 0.15) / 0.75;
	if (d < 1) {
		const a = 0.18 * (1 - d);
		r = r + (255 - r) * a;
		g = g + (255 - g) * a;
		b = b + (255 - b) * a;
	}
	return [r, g, b, 1];
}

function insideRoundedRect(px, py, x, y, w, h, r) {
	if (px < x || px > x + w || py < y || py > y + h) return false;
	const cx = Math.min(Math.max(px, x + r), x + w - r);
	const cy = Math.min(Math.max(py, y + r), y + h - r);
	const dx = px - cx;
	const dy = py - cy;
	return dx * dx + dy * dy <= r * r;
}

function insideCircle(px, py, cx, cy, r) {
	const dx = px - cx;
	const dy = py - cy;
	return dx * dx + dy * dy <= r * r;
}

/** 在 w×h 的画布上按 supersample 逐像素决定 RGBA，再缩小。 */
function paint(width, height, shade) {
	const out = Buffer.alloc(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			let r = 0,
				g = 0,
				b = 0,
				a = 0;
			for (let sy = 0; sy < SS; sy++) {
				for (let sx = 0; sx < SS; sx++) {
					const px = x + (sx + 0.5) / SS;
					const py = y + (sy + 0.5) / SS;
					const rgba = shade(px, py);
					r += rgba[0] * rgba[3];
					g += rgba[1] * rgba[3];
					b += rgba[2] * rgba[3];
					a += rgba[3];
				}
			}
			const base = (y * width + x) * 4;
			const alpha = a / (SS * SS);
			if (alpha <= 0) continue;
			// 先把超采样里的 alpha 加权色还原成直通色，再写回（PNG 用直通 alpha）
			out[base] = Math.round(r / a);
			out[base + 1] = Math.round(g / a);
			out[base + 2] = Math.round(b / a);
			out[base + 3] = Math.round(alpha * 255);
		}
	}
	return out;
}

/** 画一整枚图标：底（圆角方块或圆形）+ 白 Len。 */
function iconShader(size, { round = false, withGlyph = true } = {}) {
	const corner = size * CORNER;
	const inv = 64 / size;
	return (px, py) => {
		const covered = round
			? insideCircle(px, py, size / 2, size / 2, size / 2)
			: insideRoundedRect(px, py, 0, 0, size, size, corner);
		if (!covered) return [0, 0, 0, 0];
		if (withGlyph && insideGlyph(px * inv, py * inv)) return [...GLYPH, 1];
		return bgColorAt(px / size, py / size);
	};
}

/** 自适应图标前景：透明底，Len 收进 66% 安全区（108dp 中实际按 0.66 倍缩放居中）。 */
function foregroundShader(size) {
	const scale = 0.66;
	return (px, py) => {
		const ux = (px / size - 0.5) * (64 / scale) + 32;
		const uy = (py / size - 0.5) * (64 / scale) + 32;
		return insideGlyph(ux, uy) ? [...GLYPH, 1] : [0, 0, 0, 0];
	};
}

/** 启动图：整屏深底 + 居中品牌块（与 App 深色背景、图标同色，起屏不闪白）。 */
function splashShader(width, height) {
	const side = Math.min(width, height) * 0.26;
	const left = (width - side) / 2;
	const top = (height - side) / 2;
	const inv = 64 / side;
	return (px, py) => {
		if (insideRoundedRect(px, py, left, top, side, side, side * CORNER)) {
			const lx = px - left;
			const ly = py - top;
			if (insideGlyph(lx * inv, ly * inv)) return [...GLYPH, 1];
			return bgColorAt(lx / side, ly / side);
		}
		return [...SPLASH_BG, 1];
	};
}

// ---- PNG 编码（无需第三方依赖） ----
const CRC_TABLE = (() => {
	const table = new Int32Array(256);
	for (let index = 0; index < 256; index++) {
		let value = index;
		for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		table[index] = value;
	}
	return table;
})();

function crc32(buffer) {
	let crc = -1;
	for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
	return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length, 0);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body), 0);
	return Buffer.concat([length, body, crc]);
}

function encodePng(width, height, rgba) {
	const stride = width * 4;
	const raw = Buffer.alloc((stride + 1) * height);
	for (let y = 0; y < height; y++) {
		raw[y * (stride + 1)] = 0; // filter: none
		rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw, { level: 9 })),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function write(path, width, height, rgba) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, encodePng(width, height, rgba));
	return path;
}

// ---- 产物 ----
const DENSITIES = [
	["mdpi", 48, 108],
	["hdpi", 72, 162],
	["xhdpi", 96, 216],
	["xxhdpi", 144, 324],
	["xxxhdpi", 192, 432],
];

const written = [];
for (const [density, launcher, foreground] of DENSITIES) {
	const dir = join(res, `mipmap-${density}`);
	written.push(
		write(join(dir, "ic_launcher.png"), launcher, launcher, paint(launcher, launcher, iconShader(launcher))),
	);
	written.push(
		write(
			join(dir, "ic_launcher_round.png"),
			launcher,
			launcher,
			paint(launcher, launcher, iconShader(launcher, { round: true })),
		),
	);
	written.push(
		write(
			join(dir, "ic_launcher_foreground.png"),
			foreground,
			foreground,
			paint(foreground, foreground, foregroundShader(foreground)),
		),
	);
}

const SPLASHES = [
	["drawable/splash.png", 480, 320],
	["drawable-land-mdpi/splash.png", 480, 320],
	["drawable-land-hdpi/splash.png", 800, 480],
	["drawable-land-xhdpi/splash.png", 1280, 720],
	["drawable-land-xxhdpi/splash.png", 1600, 960],
	["drawable-land-xxxhdpi/splash.png", 1920, 1280],
	["drawable-port-mdpi/splash.png", 320, 480],
	["drawable-port-hdpi/splash.png", 480, 800],
	["drawable-port-xhdpi/splash.png", 720, 1280],
	["drawable-port-xxhdpi/splash.png", 960, 1600],
	["drawable-port-xxxhdpi/splash.png", 1280, 1920],
];
for (const [relative, width, height] of SPLASHES) {
	written.push(write(join(res, relative), width, height, paint(width, height, splashShader(width, height))));
}

console.log(`✓ 生成 ${written.length} 个图标/启动图 → ${res}`);
for (const path of written) console.log("  " + path.slice(res.length + 1));
