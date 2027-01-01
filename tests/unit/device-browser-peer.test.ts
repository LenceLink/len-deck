import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { gunzipSync } from "node:zlib";
import { WebSocketServer } from "ws";
import { createDeviceLanServer, probeDeviceTunnel } from "../../server/device-center/device-lan.js";
import { createBrowserPeerGateway } from "../../server/device-center/browser-peer-gateway.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});
function record(type: number, payload = Buffer.alloc(0)) {
	const header = Buffer.alloc(5);
	header[0] = type;
	header.writeUInt32BE(payload.length, 1);
	return Buffer.concat([header, payload]);
}
async function fixture() {
	const hits: http.IncomingHttpHeaders[] = [];
	const app = http.createServer((req, res) => {
		if (req.url === "/api/health") return res.end("ok");
		hits.push(req.headers);
		req.resume();
		res.setHeader("set-cookie", "secret=response");
		res.end("target response");
	});
	app.listen(0, "127.0.0.1");
	await once(app, "listening");
	const port = (app.address() as net.AddressInfo).port;
	expect(port).toBeGreaterThanOrEqual(8900);
	cleanup.push(() => {
		app.closeAllConnections();
		app.close();
	});
	const lan = createDeviceLanServer({ localOrigin: `http://127.0.0.1:${port}`, localAuthToken: "device-secret" });
	cleanup.push(lan.close);
	const grant = await lan.issueGrant({ loopbackOnly: true });
	expect(grant).toBeTruthy();
	const connection = await probeDeviceTunnel(grant!, grant!.port, { timeoutMs: 2000 });
	expect(connection).toBeTruthy();
	const gateway = await createBrowserPeerGateway(connection!);
	cleanup.push(gateway.close);
	const connect = async () => {
		const socket = net.connect(gateway.port, "127.0.0.1");
		socket.on("error", () => {});
		cleanup.push(() => {
			socket.destroy();
		});
		await once(socket, "connect");
		return socket;
	};
	const open = (extra: object = {}) =>
		record(
			0,
			Buffer.from(
				JSON.stringify({
					key: gateway.key,
					kind: "http",
					method: "GET",
					path: "/api/echo",
					headers: {},
					...extra,
				}),
			),
		);
	return { hits, gateway, connect, open };
}
describe("browser peer gateway boundaries", () => {
	it("authenticates fragmented streams, strips browser credentials and keeps device credentials local", async () => {
		const f = await fixture(),
			socket = await f.connect();
		const output: Buffer[] = [];
		let pending = Buffer.alloc(0);
		const ended = new Promise<void>((resolve) =>
			socket.on("data", (data) => {
				pending = Buffer.concat([pending, Buffer.from(data)]);
				while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
					const size = pending.readUInt32BE(1),
						type = pending[0],
						data = pending.subarray(5, size + 5);
					if (type === 1) expect(JSON.parse(data.toString()).headers["set-cookie"]).toBeUndefined();
					if (type === 2) output.push(data);
					pending = pending.subarray(size + 5);
					if (type === 3) resolve();
				}
			}),
		);
		const open = f.open({
			headers: {
				authorization: "Bearer browser-secret",
				cookie: "hub=secret",
				origin: "https://other.invalid",
				"x-test": "kept",
			},
		});
		for (let i = 0; i < open.length; i += 7) socket.write(open.subarray(i, i + 7));
		socket.write(record(3));
		await ended;
		expect(Buffer.concat(output).toString()).toBe("target response");
		expect(f.hits).toHaveLength(1);
		expect(f.hits[0].authorization).toBe("Bearer device-secret");
		expect(f.hits[0].cookie).toBeUndefined();
		expect(f.hits[0]["x-test"]).toBe("kept");
	});
	it("rejects unauthorized keys, management paths, external targets and malformed records before forwarding", async () => {
		const f = await fixture();
		for (const bytes of [
			f.open({ key: "0".repeat(64) }),
			f.open({ path: "/setup" }),
			f.open({ path: "/api/device-desktop/local/enable" }),
			f.open({ path: "//other.invalid/api/echo" }),
			f.open({ path: "/__browser_p2p" }),
			f.open({ method: "CONNECT" }),
			record(2, Buffer.from("not opened")),
			Buffer.from([0, 0, 1, 0, 1]),
		]) {
			const socket = await f.connect(),
				closed = once(socket, "close");
			socket.write(bytes);
			await closed;
		}
		expect(f.hits).toHaveLength(0);
	});
	it("closes active streams on session revocation", async () => {
		const f = await fixture(),
			socket = await f.connect(),
			closed = once(socket, "close");
		f.gateway.close();
		await closed;
		expect(socket.destroyed).toBe(true);
	});
	it("compresses large WebSocket text frames with gzip when negotiated and preserves compatibility", async () => {
		const largePayload = JSON.stringify({
			type: "snapshot",
			messages: Array.from({ length: 400 }, (_, i) => ({
				id: `m-${i}`,
				role: "assistant",
				text: "repetitive conversation history payload for compression verification ".repeat(4),
			})),
		});
		const smallPayload = JSON.stringify({ type: "pong" });
		const app = http.createServer((req, res) => {
			if (req.url === "/api/health") return res.end("ok");
			res.statusCode = 404;
			res.end();
		});
		const wss = new WebSocketServer({ noServer: true });
		app.on("upgrade", (req, sock, head) => {
			wss.handleUpgrade(req, sock, head, (ws) => {
				ws.send(largePayload);
				ws.send(smallPayload);
			});
		});
		app.listen(0, "127.0.0.1");
		await once(app, "listening");
		const port = (app.address() as net.AddressInfo).port;
		cleanup.push(() => {
			wss.close();
			app.closeAllConnections();
			app.close();
		});
		const lan = createDeviceLanServer({ localOrigin: `http://127.0.0.1:${port}` });
		cleanup.push(lan.close);
		const grant = await lan.issueGrant({ loopbackOnly: true });
		const connection = await probeDeviceTunnel(grant!, grant!.port, { timeoutMs: 2000 });
		const gateway = await createBrowserPeerGateway(connection!);
		cleanup.push(gateway.close);

		const readTwoMessages = async (wsCompress?: string) => {
			const socket = net.connect(gateway.port, "127.0.0.1");
			socket.on("error", () => {});
			cleanup.push(() => {
				socket.destroy();
			});
			await once(socket, "connect");
			const frames: Array<{ flag: string; payload: Buffer }> = [];
			let pending = Buffer.alloc(0);
			let parts: Buffer[] = [];
			const done = new Promise<void>((resolve, reject) => {
				socket.on("close", () => {
					if (frames.length < 2) reject(new Error("socket closed early"));
				});
				socket.on("data", (chunk) => {
					pending = Buffer.concat([pending, Buffer.from(chunk)]);
					while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
						const size = pending.readUInt32BE(1);
						const type = pending[0];
						const body = Buffer.from(pending.subarray(5, 5 + size));
						pending = pending.subarray(5 + size);
						if (type === 2) parts.push(body);
						else if (type === 4) {
							frames.push({ flag: body.toString("ascii"), payload: Buffer.concat(parts) });
							parts = [];
							if (frames.length === 2) resolve();
						}
					}
				});
			});
			socket.write(
				record(
					0,
					Buffer.from(
						JSON.stringify({
							key: gateway.key,
							kind: "ws",
							method: "GET",
							path: "/ws",
							headers: {},
							...(wsCompress ? { wsCompress } : {}),
						}),
					),
				),
			);
			await done;
			return frames;
		};

		// 协商 gzip：大文本消息压缩为 'g' 帧，体积显著下降且解压完全一致；小消息保持 '0' 原样发送
		const compressedFrames = await readTwoMessages("gzip");
		expect(compressedFrames[0].flag).toBe("g");
		expect(compressedFrames[0].payload.length).toBeLessThan(Buffer.byteLength(largePayload) / 5);
		expect(gunzipSync(compressedFrames[0].payload).toString("utf8")).toBe(largePayload);
		expect(compressedFrames[1].flag).toBe("0");
		expect(compressedFrames[1].payload.toString("utf8")).toBe(smallPayload);

		// 旧客户端未声明 wsCompress：大小消息均保持 '0' 未压缩
		const plainFrames = await readTwoMessages();
		expect(plainFrames[0].flag).toBe("0");
		expect(plainFrames[0].payload.toString("utf8")).toBe(largePayload);
		expect(plainFrames[1].flag).toBe("0");
		expect(plainFrames[1].payload.toString("utf8")).toBe(smallPayload);
	});
});
