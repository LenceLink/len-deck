/** Serialized into the trusted wrapper and its opaque child; no ambient server state. */
function peerSocketClass(open: any) {
	const win = Reflect.get(globalThis, "window") as any;
	return class PeerSocket extends win.EventTarget {
		static CONNECTING = 0;
		static OPEN = 1;
		static CLOSING = 2;
		static CLOSED = 3;
		CONNECTING = 0;
		OPEN = 1;
		CLOSING = 2;
		CLOSED = 3;
		readyState = 0;
		binaryType = "blob";
		bufferedAmount = 0;
		protocol = "";
		extensions = "";
		onopen: any;
		onmessage: any;
		onerror: any;
		onclose: any;
		url: string;
		bridge: any;
		sending = Promise.resolve();
		constructor(url: string, protocols?: any) {
			super();
			this.url = String(url);
			void open(this.url, protocols, (kind: string, data: any) => {
				if (this.readyState === 3) return;
				if (kind === "open") this.readyState = 1;
				if (kind === "close") this.readyState = 3;
				let event: any;
				if (kind === "message")
					event = new win.MessageEvent(kind, {
						data: typeof data === "string" || this.binaryType === "arraybuffer" ? data : new win.Blob([data]),
					});
				else if (kind === "close")
					event = new win.CloseEvent(kind, {
						code: data?.code || 1006,
						reason: typeof data?.reason === "string" ? data.reason : "",
						wasClean: data?.code === 1000 || data?.code === 4100 || data?.code === 4101,
					});
				else event = new win.Event(kind);
				this.dispatchEvent(event);
				(this as any)["on" + kind]?.call(this, event);
			})
				.then((bridge: any) => {
					this.bridge = bridge;
					if (this.readyState >= 2) bridge.close();
				})
				.catch(() => {
					if (this.readyState === 3) return;
					this.readyState = 3;
					const error = new win.Event("error"),
						close = new win.CloseEvent("close", { code: 1006 });
					this.dispatchEvent(error);
					this.onerror?.(error);
					this.dispatchEvent(close);
					this.onclose?.(close);
				});
		}
		send(value: any) {
			if (this.readyState !== 1) throw new win.DOMException("WebSocket is not open", "InvalidStateError");
			const binary = typeof value !== "string";
			const size =
				typeof value === "string" ? new TextEncoder().encode(value).length : (value.size ?? value.byteLength);
			if (!Number.isSafeInteger(size) || this.bufferedAmount + size > 8 * 1024 * 1024) {
				this.close();
				return;
			}
			this.bufferedAmount += size;
			this.sending = this.sending
				.then(async () => {
					const data =
						typeof value === "string"
							? value
							: value instanceof win.Blob
								? await value.arrayBuffer()
								: ArrayBuffer.isView(value)
									? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
									: value;
					await this.bridge.send(data, binary);
					this.bufferedAmount -= size;
				})
				.catch(() => this.close());
		}
		close() {
			if (this.readyState >= 2) return;
			this.readyState = 2;
			this.bridge?.close();
		}
	};
}

/** Runs in the trusted browser wrapper. Stats are diagnostic only and cannot tear down a working peer. */
export function watchBrowserPeerRoute(pc: any, report: (route: "lan" | "p2p" | "turn" | "peer") => void, win: any) {
	const ice = pc.sctp?.transport?.iceTransport;
	let stopped = false,
		reading = false,
		changedDuringRead = false;
	function route(local: any, remote: any) {
		const a = local?.candidateType || local?.type,
			b = remote?.candidateType || remote?.type;
		if (a === "relay" || b === "relay") return "turn";
		const directTypes = ["host", "srflx", "prflx"];
		if (!directTypes.includes(a) || !directTypes.includes(b)) return null;
		if (a !== "host" || b !== "host") return "p2p";
		const address = (candidate: any) =>
			String(candidate.address || candidate.ip || "")
				.toLowerCase()
				.replace(/^\[|\]$/g, "")
				.replace(/%.*$/, "")
				.replace(/^::ffff:(?=\d+\.)/, "");
		const dest = address(remote);
		if (!dest || dest === "0.0.0.0" || dest === "::") return "peer";
		if (
			/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.|169\.254\.|f[cd][\da-f]{2}:|fe[89ab][\da-f]:)|^::1$|\.local\.?$/.test(
				dest,
			)
		)
			return "lan";
		// Globally addressed IPv6 peers may also share an on-link /64.
		const prefix64 = (ip: string) => {
			if (!/^[23][\da-f]{3}:[\da-f:]+$/.test(ip)) return;
			const [left, right] = ip.split("::");
			const head = left.split(":"),
				tail = right ? right.split(":") : [];
			const parts =
				right === undefined ? head : head.concat(Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), tail);
			if (parts.length === 8)
				return parts
					.slice(0, 4)
					.map((part) => parseInt(part, 16))
					.join(":");
		};
		const prefix = prefix64(dest);
		if (prefix && !address(local)) return "peer";
		return prefix && prefix === prefix64(address(local)) ? "lan" : "p2p";
	}
	async function read() {
		let pair;
		try {
			pair = ice?.getSelectedCandidatePair?.();
		} catch {}
		const known = route(pair?.local, pair?.remote);
		if (known && known !== "peer") return known;
		const stats = await pc.getStats?.();
		if (!stats) return known;
		let nominated,
			count = 0;
		for (const item of stats.values()) {
			if (item.type === "transport" && item.selectedCandidatePairId) {
				const selected = stats.get(item.selectedCandidatePairId);
				return route(stats.get(selected?.localCandidateId), stats.get(selected?.remoteCandidateId)) ?? known;
			}
			if (item.type === "candidate-pair" && item.nominated && item.state === "succeeded") {
				nominated = item;
				count++;
			}
		}
		return count === 1
			? (route(stats.get(nominated.localCandidateId), stats.get(nominated.remoteCandidateId)) ?? known)
			: known;
	}
	async function refresh() {
		if (reading || stopped) return;
		reading = true;
		try {
			const result = await read();
			if (!stopped && !changedDuringRead && result) report(result);
		} catch {
			// A browser can withhold ICE telemetry even after the business health check succeeds.
		} finally {
			reading = false;
			if (changedDuringRead) {
				changedDuringRead = false;
				void refresh();
			}
		}
	}
	const change = () => {
		if (reading) changedDuringRead = true;
		else void refresh();
	};
	ice?.addEventListener?.("selectedcandidatepairchange", change);
	const timer = win.setInterval(refresh, 5000);
	void refresh();
	return () => {
		stopped = true;
		ice?.removeEventListener?.("selectedcandidatepairchange", change);
		win.clearInterval(timer);
	};
}

/**
 * 两阶段 ICE 候选收集早停（完全自包含，便于 .toString() 注入包装页与单元测试直接复用）：
 * - 收到 complete 立即结束；
 * - 收到首个 srflx 候选后仅宽限 400ms 即提前发出 Offer，避免慢 STUN 拖满全量超时；
 * - 无 srflx 但已有 host 候选（含 .local）时，在 4500ms 早停加速纯内网直连（同时保留公网慢 STUN 足够空间）；
 * - 总兜底上限 6500ms，结束时清理所有监听与定时器。
 */
export function gatherIceCandidatesWithEarlyStop(
	pc: any,
	win: any,
	options?: { srflxGraceMs?: number; hostOnlyMs?: number; maxWaitMs?: number },
): Promise<{ reason: "complete" | "srflx_grace" | "host_fallback" | "timeout"; hasHost: boolean; hasSrflx: boolean }> {
	const srflxGraceMs = options?.srflxGraceMs ?? 400;
	const hostOnlyMs = options?.hostOnlyMs ?? 4500;
	const maxWaitMs = options?.maxWaitMs ?? 6500;
	return new Promise((resolve) => {
		if (pc.iceGatheringState === "complete") {
			resolve({ reason: "complete", hasHost: true, hasSrflx: false });
			return;
		}
		let settled = false;
		let hasHost = false;
		let hasSrflx = false;
		let srflxTimer: any;
		let hostTimer: any;
		let maxTimer: any;
		const finish = (reason: "complete" | "srflx_grace" | "host_fallback" | "timeout") => {
			if (settled) return;
			settled = true;
			win.clearTimeout(srflxTimer);
			win.clearTimeout(hostTimer);
			win.clearTimeout(maxTimer);
			pc.removeEventListener?.("icecandidate", onCandidate);
			pc.removeEventListener?.("icegatheringstatechange", onStateChange);
			resolve({ reason, hasHost, hasSrflx });
		};
		const onCandidate = (event: any) => {
			const cand = event?.candidate;
			if (!cand) {
				finish("complete");
				return;
			}
			const raw = String(cand.candidate || "");
			const type = cand.type || (/\btyp\s+([a-z]+)/i.exec(raw)?.[1] || "").toLowerCase();
			if (type === "host") {
				hasHost = true;
				if (!hostTimer && !hasSrflx) {
					hostTimer = win.setTimeout(() => {
						if (!hasSrflx && hasHost) finish("host_fallback");
					}, hostOnlyMs);
				}
			} else if (type === "srflx") {
				hasSrflx = true;
				win.clearTimeout(hostTimer);
				if (!srflxTimer) {
					srflxTimer = win.setTimeout(() => finish("srflx_grace"), srflxGraceMs);
				}
			}
		};
		const onStateChange = () => {
			if (pc.iceGatheringState === "complete") finish("complete");
		};
		pc.addEventListener?.("icecandidate", onCandidate);
		pc.addEventListener?.("icegatheringstatechange", onStateChange);
		maxTimer = win.setTimeout(() => finish("timeout"), maxWaitMs);
	});
}

function peerParent(
	config: { base: string; signal: string; routeReport?: string; accessMode?: "full" | "readonly" },
	SocketClass: typeof peerSocketClass,
	watchRoute: typeof watchBrowserPeerRoute,
	gatherIce: typeof gatherIceCandidatesWithEarlyStop,
) {
	const win = Reflect.get(globalThis, "window") as any;
	const nativeFetch = win.fetch.bind(win),
		NativeSocket = win.WebSocket;
	const base = new URL(config.base, win.location.href),
		signalUrl = config.signal,
		routeReportUrl = config.routeReport || "",
		readonlySuffix = config.accessMode === "readonly" ? " · 只读旁观 / Read-only" : "";
	// 中继侧注册 capability 时初始默认即记为 "hub"，避免首屏初始态白耗 5s 限频配额而吞掉秒级 P2P 升级上报
	let lastReportedRoute = "hub",
		lastRouteReportAt = 0;
	let routeReportTimer: number | undefined;
	let pc: any,
		bootstrap: any,
		key = "",
		active = false,
		serial = 0,
		mode = "hub",
		closing = false,
		failed = false;
	let disconnectTimer: number | undefined;
	let stopMonitoring: (() => void) | undefined;
	const streams = new Set<any>();
	const frame = win.document.querySelector("iframe");
	const badge = win.document.createElement("div");
	badge.id = "browser-route";
	badge.setAttribute("role", "status");
	badge.textContent = "服务器中转（后台尝试直连…）/ Hub relay (trying direct in background…)" + readonlySuffix;
	win.document.body.prepend(badge);
	const encoder = new TextEncoder(),
		decoder = new TextDecoder();
	const route = (value: any) => {
		try {
			const url = new URL(typeof value === "string" ? value : (value.href ?? value.url), base);
			url.protocol = url.protocol.replace(/^ws/, "http");
			if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return null;
			const path = "/" + url.pathname.slice(base.pathname.length) + url.search;
			if (path.startsWith("/__") || /^\/api\/device-center\/(?:status|chat-status)(?:\?|$)/.test(path)) return null;
			return path;
		} catch {
			return null;
		}
	};
	const announce = () => {
		win.__piBrowserTransport = mode;
		badge.textContent =
			(
				{
					lan: "局域网直连 / LAN direct",
					p2p: "P2P 直连 / P2P direct",
					peer: "设备已连接（线路未确认）/ Peer connected (route unconfirmed)",
					turn: "TURN 中转 / TURN relay",
					hub: "服务器中转 / Hub relay",
				} as any
			)[mode] + readonlySuffix;
		const transport = mode === "turn" || mode === "peer" ? "p2p" : mode;
		const message = { type: "device-access-transport", transport, route: mode, relayed: mode === "turn" };
		frame?.contentWindow?.postMessage(message, "*");
		if (win.parent !== win) win.parent.postMessage(message, "*");
		// 向中继节流上报当前传输线路（leading + trailing 补报，防止 5s 冷却期内秒级升级的 lan/p2p 被静默丢弃）
		if (routeReportUrl) {
			const sendRouteReport = () => {
				routeReportTimer = undefined;
				const current = mode === "peer" ? "p2p" : mode;
				if (current === lastReportedRoute) return;
				const now = Date.now();
				const waitMs = 5000 - (now - lastRouteReportAt);
				if (lastRouteReportAt > 0 && waitMs > 0) {
					routeReportTimer = win.setTimeout(sendRouteReport, waitMs + 20);
					return;
				}
				lastRouteReportAt = now;
				void nativeFetch(routeReportUrl, {
					method: "POST",
					credentials: "omit",
					cache: "no-store",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ route: current }),
				})
					.then((res: any) => {
						if (res?.ok) {
							lastReportedRoute = current;
							routeReportFailures = 0;
						} else if (
							!unloading &&
							routeReportTimer === undefined &&
							res?.status !== 400 &&
							res?.status !== 403 &&
							res?.status !== 404 &&
							routeReportFailures < 3
						) {
							routeReportFailures++;
							routeReportTimer = win.setTimeout(sendRouteReport, 5020);
						}
					})
					.catch(() => {
						if (!unloading && routeReportTimer === undefined && routeReportFailures < 3) {
							routeReportFailures++;
							routeReportTimer = win.setTimeout(sendRouteReport, 5020);
						}
					});
			};
			if (routeReportTimer !== undefined) {
				win.clearTimeout(routeReportTimer);
				routeReportTimer = undefined;
			}
			sendRouteReport();
		}
	};
	let closeSent = false;
	let unloading = false;
	let routeReportFailures = 0;
	const sendSessionClose = () => {
		if (!key || closeSent) return;
		closeSent = true;
		void nativeFetch(signalUrl, {
			method: "POST",
			credentials: "omit",
			keepalive: true,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ close: true, session: key }),
		}).catch(() => {});
	};
	const fallback = () => {
		if (closing) return;
		closing = true;
		stopMonitoring?.();
		win.clearTimeout(disconnectTimer);
		if (routeReportTimer !== undefined) {
			win.clearTimeout(routeReportTimer);
			routeReportTimer = undefined;
		}
		failed = true;
		const wasActive = active;
		active = false;
		mode = "hub";
		announce();
		sendSessionClose();
		if (wasActive) frame?.contentWindow?.postMessage({ type: "device-p2p-lost" }, "*");
		for (const stream of streams) stream.close();
		streams.clear();
		pc?.close();
	};
	let checkingPeer = false;
	// Each request has its own data channel. Verify the shared path before
	// disconnecting unrelated chat and desktop sockets after a stream error.
	const checkPeer = async () => {
		if (!active || closing || checkingPeer) return;
		checkingPeer = true;
		try {
			const response = await directFetch(new URL("api/health", base).href, { signal: win.AbortSignal.timeout(4000) });
			if (!response.ok) throw new Error("Peer unavailable");
			await response.arrayBuffer();
		} catch {
			fallback();
		} finally {
			checkingPeer = false;
		}
	};
	const channel = (meta: any, record: (type: number, data: Uint8Array) => void, failed: () => void) => {
		if (!pc || streams.size >= 28) throw new Error("P2P stream limit");
		const dc = pc.createDataChannel("stream-" + ++serial, { ordered: true });
		dc.binaryType = "arraybuffer";
		let buffer = new Uint8Array(0),
			stopped = false,
			queued = 0,
			sending = Promise.resolve();
		const closed = () => {
			if (stopped) return;
			stopped = true;
			streams.delete(stream);
			failed();
		};
		const ready = new Promise<void>((resolve, reject) => {
			const timeout = win.setTimeout(() => {
				reject(new Error("P2P stream timeout"));
				stream.close();
			}, 12000);
			dc.addEventListener(
				"open",
				() => {
					win.clearTimeout(timeout);
					resolve();
				},
				{ once: true },
			);
			dc.addEventListener(
				"close",
				() => {
					win.clearTimeout(timeout);
					reject(new Error("P2P stream closed"));
				},
				{ once: true },
			);
		});
		const send = (type: number, data: Uint8Array = new Uint8Array(0)) => {
			if (data.length > 65536 || queued + data.length > 8 * 1024 * 1024)
				return Promise.reject(new Error("P2P queue full"));
			const bytes = new Uint8Array(data.length + 5);
			bytes[0] = type;
			new DataView(bytes.buffer).setUint32(1, data.length);
			bytes.set(data, 5);
			queued += bytes.length;
			const result = sending.then(async () => {
				await ready;
				const start = Date.now();
				for (let offset = 0; offset < bytes.length; offset += 16384) {
					while (dc.bufferedAmount > 256 * 1024 && dc.readyState === "open") {
						if (Date.now() - start > 30000) throw new Error("P2P send stalled");
						await new Promise((r) => win.setTimeout(r, 10));
					}
					if (dc.readyState !== "open") throw new Error("P2P stream closed");
					dc.send(bytes.subarray(offset, offset + 16384));
				}
				queued -= bytes.length;
			});
			sending = result.catch(() => stream.close());
			return result;
		};
		const stream = {
			send,
			async data(data: Uint8Array) {
				for (let offset = 0; offset < data.length; offset += 32768)
					await send(2, data.subarray(offset, offset + 32768));
			},
			close() {
				dc.close();
				closed();
			},
			finish() {
				void send(6)
					.catch(() => {})
					.finally(() => win.setTimeout(() => stream.close(), 100));
			},
		};
		streams.add(stream);
		dc.onclose = closed;
		dc.onerror = () => stream.close();
		dc.onmessage = (event: any) => {
			try {
				const data = new Uint8Array(event.data);
				if (buffer.length) {
					const next = new Uint8Array(buffer.length + data.length);
					next.set(buffer);
					next.set(data, buffer.length);
					buffer = next;
				} else buffer = data;
				while (buffer.length >= 5) {
					const length = new DataView(buffer.buffer, buffer.byteOffset).getUint32(1);
					if (length > 65536) throw new Error("Invalid P2P frame");
					if (buffer.length < length + 5) break;
					const type = buffer[0],
						payload = buffer.slice(5, length + 5);
					buffer = buffer.subarray(length + 5);
					record(type, payload);
				}
			} catch {
				stream.close();
			}
		};
		void send(0, encoder.encode(JSON.stringify({ ...meta, key }))).catch(() => stream.close());
		return stream;
	};
	const directFetch = async (input: any, init?: any) => {
		const request = new win.Request(input, init),
			path = route(request);
		if (!path) throw new Error("Invalid P2P request");
		let controller: any,
			header = false,
			ended = false,
			finished = false,
			queue: Uint8Array[] = [],
			stream: any;
		let resolveResponse: any, rejectResponse: any;
		const response = new Promise<any>((resolve, reject) => {
			resolveResponse = resolve;
			rejectResponse = reject;
		});
		const cancel = () => {
			if (finished) return;
			finished = true;
			request.signal.removeEventListener("abort", cancel);
			stream?.close();
			const error = new win.DOMException("Aborted", "AbortError");
			rejectResponse(error);
			controller.error(error);
		};
		const pump = () => {
			while (queue.length && controller.desiredSize > 0) {
				const data = queue.shift()!;
				controller.enqueue(data);
				const ack = new Uint8Array(4);
				new DataView(ack.buffer).setUint32(0, data.length);
				void stream.send(5, ack).catch(() => stream.close());
			}
			if (ended && !queue.length && !finished) {
				finished = true;
				request.signal.removeEventListener("abort", cancel);
				controller.close();
				stream.finish();
			}
		};
		const body = new win.ReadableStream(
			{
				start(value: any) {
					controller = value;
				},
				pull() {
					pump();
				},
				cancel() {
					cancel();
				},
			},
			{ highWaterMark: 65536, size: (chunk: Uint8Array) => chunk.byteLength },
		);
		stream = channel(
			{ kind: "http", path, method: request.method, headers: Object.fromEntries(request.headers) },
			(type, data) => {
				if (type === 1) {
					const value = JSON.parse(decoder.decode(data));
					if (header || value.kind !== "response") throw new Error("Invalid P2P response");
					header = true;
					const result = new win.Response(
						request.method === "HEAD" || [204, 205, 304].includes(value.status) ? null : body,
						{ status: value.status, headers: value.headers },
					);
					Object.defineProperty(result, "url", { value: request.url });
					resolveResponse(result);
				} else if (type === 2 && header && !ended) {
					queue.push(data);
					pump();
				} else if (type === 3 && header) {
					ended = true;
					pump();
				} else throw new Error("Invalid P2P response frame");
			},
			() => {
				if (finished) return;
				finished = true;
				request.signal.removeEventListener("abort", cancel);
				const error = new Error("Direct connection lost; retry the operation");
				rejectResponse(error);
				controller.error(error);
				void checkPeer();
			},
		);
		if (request.signal.aborted) cancel();
		else request.signal.addEventListener("abort", cancel, { once: true });
		void (async () => {
			if (request.body) {
				const reader = request.body.getReader();
				for (;;) {
					const item = await reader.read();
					if (item.done) break;
					await stream.data(item.value);
				}
			}
			await stream.send(3);
		})().catch(() => stream.close());
		return response;
	};
	const openSocket = async (url: string, protocols: any, event: any) => {
		if (protocols?.length) throw new Error("P2P WebSocket subprotocol unsupported");
		const supportsGzip = typeof win.DecompressionStream === "function";
		const gunzipText = async (compressed: Uint8Array) => {
			const ds = new win.DecompressionStream("gzip");
			const writer = ds.writable.getWriter();
			void writer.write(compressed).then(
				() => writer.close(),
				() => {},
			);
			const reader = ds.readable.getReader();
			const out: Uint8Array[] = [];
			let total = 0;
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > 16 * 1024 * 1024) {
					await reader.cancel().catch(() => {});
					throw new Error("P2P decompressed message too large");
				}
				out.push(value);
			}
			const merged = out.length === 1 ? out[0] : new Uint8Array(total);
			if (out.length > 1) {
				let offset = 0;
				for (const chunk of out) {
					merged.set(chunk, offset);
					offset += chunk.byteLength;
				}
			}
			return decoder.decode(merged);
		};
		let parts: Uint8Array[] = [],
			bytes = 0,
			ended = false,
			pendingAsync = 0,
			dispatch = Promise.resolve();
		const enqueueEvent = (run: () => void | Promise<void>) => {
			if (!pendingAsync) {
				const result = run();
				if (!result) return;
				pendingAsync++;
				dispatch = Promise.resolve(result)
					.catch(() => stream.close())
					.finally(() => {
						pendingAsync--;
					});
				return;
			}
			pendingAsync++;
			dispatch = dispatch
				.then(run)
				.catch(() => stream.close())
				.finally(() => {
					pendingAsync--;
				});
		};
		const stream = channel(
			{
				kind: "ws",
				path: route(url),
				method: "GET",
				headers: {},
				...(supportsGzip ? { wsCompress: "gzip" } : {}),
			},
			(type, data) => {
				if (type === 1) {
					const value = JSON.parse(decoder.decode(data));
					if (value.kind === "close") {
						ended = true;
						stream.finish();
					}
					enqueueEvent(() => event(value.kind, value));
				} else if (type === 2) {
					bytes += data.length;
					if (bytes > 16 * 1024 * 1024) throw new Error("P2P message too large");
					parts.push(data);
				} else if (type === 4) {
					const message = parts.length === 1 ? parts[0] : new Uint8Array(bytes);
					if (parts.length > 1) {
						let offset = 0;
						for (const part of parts) {
							message.set(part, offset);
							offset += part.length;
						}
					}
					parts = [];
					bytes = 0;
					const flag = data[0];
					if (flag === 103) {
						if (!supportsGzip) throw new Error("P2P gzip unsupported");
						// 异步解压大消息并通过串行队列严格保序，防止后续小消息插队
						enqueueEvent(async () => {
							const text = await gunzipText(message);
							event("message", text);
						});
					} else {
						enqueueEvent(() => event("message", flag === 49 ? message.buffer : decoder.decode(message)));
					}
				} else throw new Error("Invalid P2P socket frame");
			},
			() => {
				if (!ended) {
					ended = true;
					enqueueEvent(() => {
						event("close", { code: 1006 });
						void checkPeer();
					});
				}
			},
		);
		return {
			async send(data: any, binary: boolean) {
				await stream.data(binary ? new Uint8Array(data) : encoder.encode(data));
				await stream.send(4, encoder.encode(binary ? "1" : "0"));
			},
			close() {
				ended = true;
				stream.finish();
				event("close", { code: 1000 });
			},
		};
	};
	const DirectSocket = SocketClass(openSocket);
	win.fetch = (input: any, init: any) => (active && route(input) ? directFetch(input, init) : nativeFetch(input, init));
	win.WebSocket = class extends NativeSocket {
		constructor(url: string, protocols: any) {
			if (active && route(url)) return new DirectSocket(url, protocols) as any;
			super(url, protocols);
		}
	};
	win.addEventListener("message", (event: any) => {
		if (
			event.source !== frame?.contentWindow ||
			event.origin !== "null" ||
			event.data?.type !== "pi-browser-peer" ||
			event.ports.length !== 1
		)
			return;
		const port = event.ports[0],
			data = event.data;
		if (!active || !route(data.url) || !["fetch", "ws"].includes(data.kind)) {
			port.postMessage({ type: "fallback" });
			port.close();
			return;
		}
		port.postMessage({ type: "direct" });
		if (data.kind === "ws") {
			let ws: any;
			try {
				ws = new DirectSocket(data.url, data.protocols);
				ws.binaryType = "arraybuffer";
			} catch {
				port.postMessage({ type: "error" });
				port.postMessage({ type: "close", code: 1006 });
				port.close();
				return;
			}
			ws.onopen = () => port.postMessage({ type: "open" });
			ws.onmessage = (e: any) =>
				port.postMessage({ type: "message", data: e.data }, e.data instanceof ArrayBuffer ? [e.data] : []);
			ws.onclose = (e: any) => {
				port.postMessage({ type: "close", code: e.code });
				port.close();
			};
			port.onmessage = (e: any) => {
				if (e.data?.type === "close") ws.close();
				else if (e.data?.type === "send" && ws.readyState === 1) ws.send(e.data.data);
			};
			return;
		}
		const controller = new win.AbortController();
		let reader: any,
			pulling = false;
		port.onmessage = async (e: any) => {
			if (e.data?.type === "cancel") {
				controller.abort();
				void reader?.cancel().catch(() => {});
				port.close();
				return;
			}
			if (e.data?.type !== "pull" || !reader || pulling) return;
			pulling = true;
			try {
				const item = await reader.read();
				port.postMessage(item.done ? { type: "end" } : { type: "data", data: item.value });
				if (item.done) port.close();
			} catch {
				port.postMessage({ type: "error" });
				port.close();
			} finally {
				pulling = false;
			}
		};
		void directFetch(data.url, {
			method: data.method,
			headers: data.headers,
			body: data.body,
			signal: controller.signal,
			credentials: "omit",
		})
			.then((response: any) => {
				reader = response.body?.getReader();
				port.postMessage({
					type: "response",
					status: response.status,
					headers: Object.fromEntries(response.headers),
					body: !!reader,
				});
				if (!reader) port.close();
			})
			.catch(() => {
				port.postMessage({ type: "error" });
				port.close();
			});
	});
	const waitState = (test: () => boolean, ms: number) =>
		new Promise<void>((resolve, reject) => {
			if (test()) {
				resolve();
				return;
			}
			const start = Date.now();
			const timer = win.setInterval(() => {
				if (test()) {
					win.clearInterval(timer);
					resolve();
				} else if (failed || closing || bootstrap?.readyState === "closed") {
					win.clearInterval(timer);
					reject(new Error("P2P connection closed"));
				} else if (Date.now() - start > ms) {
					win.clearInterval(timer);
					reject(new Error("P2P connection timeout"));
				}
			}, 25);
		});
	const negotiate = async () => {
		if (!win.RTCPeerConnection) {
			fallback();
			return;
		}
		pc = new win.RTCPeerConnection({
			iceServers: ["stun:stun.l.google.com:19302", "stun:stun.miwifi.com:3478", "stun:stun.cloudflare.com:3478"].map(
				(urls) => ({ urls }),
			),
		});
		bootstrap = pc.createDataChannel("bootstrap", { ordered: true });
		bootstrap.onclose = fallback;
		pc.onconnectionstatechange = () => {
			win.clearTimeout(disconnectTimer);
			if (["failed", "closed"].includes(pc.connectionState)) fallback();
			else if (pc.connectionState === "disconnected")
				disconnectTimer = win.setTimeout(() => {
					void checkPeer();
				}, 3000);
		};
		await pc.setLocalDescription(await pc.createOffer());
		if (failed || closing) return;
		await gatherIce(pc, win);
		if (failed || closing) return;
		const response = await nativeFetch(signalUrl, {
			method: "POST",
			credentials: "omit",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ version: 1, sdp: pc.localDescription.sdp }),
			signal: win.AbortSignal.timeout(15000),
		});
		if (!response.ok) throw new Error("Device browser P2P unavailable");
		const answer = await response.json();
		if (answer.version !== 1 || !/^[a-f0-9]{64}$/.test(answer.key) || typeof answer.signal?.sdp !== "string")
			throw new Error("Invalid browser P2P answer");
		key = answer.key;
		if (failed || closing) {
			sendSessionClose();
			return;
		}
		await pc.setRemoteDescription({ type: "answer", sdp: answer.signal.sdp });
		if (failed || closing) return;
		await waitState(() => bootstrap.readyState === "open", 12000);
		if (failed || closing) return;
		const health = await directFetch(new URL("api/health", base).href, { signal: win.AbortSignal.timeout(8000) });
		if (!health.ok) throw new Error("P2P health failed");
		await health.arrayBuffer();
		if (failed || closing) return;
		mode = "peer";
		active = true;
		announce();
		stopMonitoring = watchRoute(
			pc,
			(route) => {
				if (route !== mode) {
					mode = route;
					announce();
				}
			},
			win,
		);
		// 页面已经在中转上跑着了：让子页面把长连接重开到直连通道（新的 fetch/WS 本来就走 active 通道）
		frame?.contentWindow?.postMessage({ type: "device-p2p-upgraded" }, "*");
	};
	win.__piBrowserPeerReady = Promise.race([
		negotiate(),
		new Promise((_resolve: unknown, reject: (error: Error) => void) => {
			win.setTimeout(() => reject(new Error("P2P deadline")), 20000);
		}),
	]).catch((error: any) => {
		win.console.warn("[browser-p2p]", error && error.message ? error.message : error);
		fallback();
	});
	win.addEventListener("message", (event: any) => {
		if (event.source === frame?.contentWindow && event.data?.type === "device-portal-ready") announce();
	});
	win.addEventListener("pagehide", () => {
		unloading = true;
		fallback();
		sendSessionClose();
	});
}

function peerChild(basePath: string, SocketClass: typeof peerSocketClass) {
	const win = Reflect.get(globalThis, "window") as any;
	if (win.parent === win) return;
	const base = new URL(basePath, win.location.href),
		nativeFetch = win.fetch.bind(win),
		NativeSocket = win.WebSocket;
	const route = (value: any) => {
		try {
			const url = new URL(typeof value === "string" ? value : (value.href ?? value.url), base);
			url.protocol = url.protocol.replace(/^ws/, "http");
			return url.origin === base.origin && url.pathname.startsWith(base.pathname);
		} catch {
			return false;
		}
	};
	const connect = (data: any, receive: any) => {
		const channel = new win.MessageChannel();
		channel.port1.onmessage = (event: any) => receive(event.data, channel.port1);
		win.parent.postMessage({ type: "pi-browser-peer", ...data }, "*", [channel.port2]);
		return channel.port1;
	};
	// A same-device desktop is embedded directly in the remote chat. Its immediate
	// parent is this application, one level below the wrapper that owns the peer.
	const desktopFrames = () =>
		Array.from(win.document.querySelectorAll("iframe[src]")).filter((frame: any) => {
			if (!route(frame.src)) return false;
			const path = new URL(frame.src, base).pathname.slice(base.pathname.length);
			return path === "desktop" || path === "desktop-preview";
		}) as any[];
	win.addEventListener("message", (event: any) => {
		const message = event.data;
		if (
			event.origin !== "null" ||
			message?.type !== "pi-browser-peer" ||
			event.ports.length !== 1 ||
			!desktopFrames().some((frame) => frame.contentWindow === event.source)
		)
			return;
		const port = event.ports[0];
		const path =
			typeof message.url === "string" && route(message.url)
				? new URL(message.url, base).pathname.slice(base.pathname.length)
				: "";
		if (
			!["ws", "fetch"].includes(message.kind) ||
			!/^(?:desktop(?:-clipboard)?-ws$|api\/device-desktop\/)/.test(path)
		) {
			port.postMessage({ type: "error" });
			port.postMessage({ type: "close", code: 1006 });
			port.close();
			return;
		}
		win.parent.postMessage(message, "*", [port]);
	});
	win.fetch = async (input: any, init?: any) => {
		if (!route(input)) return nativeFetch(input, init);
		const request = new win.Request(input, init),
			body = request.body ? await request.clone().arrayBuffer() : undefined;
		if (body && body.byteLength > 64 * 1024 * 1024) throw new Error("Request too large");
		return new Promise((resolve, reject) => {
			let controller: any,
				received = false,
				port: any;
			const cancel = () => {
				request.signal.removeEventListener("abort", cancel);
				port?.postMessage({ type: "cancel" });
				port?.close();
				const error = new win.DOMException("Aborted", "AbortError");
				reject(error);
				controller?.error(error);
			};
			const done = () => {
				request.signal.removeEventListener("abort", cancel);
				port.close();
			};
			port = connect(
				{ kind: "fetch", url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body },
				(message: any) => {
					if (message.type === "fallback") {
						done();
						resolve(nativeFetch(request));
					} else if (message.type === "response") {
						received = true;
						const stream = message.body
							? new win.ReadableStream({
									start(value: any) {
										controller = value;
									},
									pull() {
										port.postMessage({ type: "pull" });
									},
									cancel() {
										cancel();
									},
								})
							: null;
						const response = new win.Response(stream, { status: message.status, headers: message.headers });
						Object.defineProperty(response, "url", { value: request.url });
						resolve(response);
						if (!stream) done();
					} else if (message.type === "data") controller.enqueue(message.data);
					else if (message.type === "end") {
						controller.close();
						done();
					} else if (message.type === "error") {
						const error = new Error("Direct request failed; retry after reconnecting");
						if (received) controller?.error(error);
						else reject(error);
						done();
					}
				},
			);
			if (request.signal.aborted) cancel();
			else request.signal.addEventListener("abort", cancel, { once: true });
		});
	};
	const BridgedSocket = SocketClass(
		(url: string, protocols: any, event: any) =>
			new Promise((resolve) => {
				let socket: any;
				let isDirect = false;
				const port = connect({ kind: "ws", url, protocols }, (data: any) => {
					if (data.type === "fallback") {
						port.close();
						socket = new NativeSocket(url, protocols);
						relaySockets.add(socket);
						socket.binaryType = "arraybuffer";
						socket.onopen = () => event("open");
						socket.onmessage = (e: any) => event("message", e.data);
						socket.onerror = () => event("error");
						socket.onclose = (e: any) => {
							relaySockets.delete(socket);
							if (migratingSockets.has(socket)) {
								migratingSockets.delete(socket);
								event("close", { code: 4100, reason: "transport-switch" });
								return;
							}
							event("close", { code: e.code, reason: e.reason || "" });
						};
						resolve({ send: (value: any) => socket.send(value), close: () => socket.close() });
						if (upgraded) {
							migratingSockets.add(socket);
							socket.close();
						}
					} else if (data.type === "direct") {
						isDirect = true;
						directPorts.add(port);
						resolve({
							send: (value: any) => port.postMessage({ type: "send", data: value }),
							close: () => {
								port.postMessage({ type: "close" });
							},
						});
					} else if (data.type === "message") event("message", data.data);
					else if (["open", "close", "error"].includes(data.type)) {
						if (data.type === "close") {
							directPorts.delete(port);
							if (
								isDirect &&
								(migratingDirectPorts.has(port) ||
									(typeof win.__piTransportSwitchingUntil === "number" && Date.now() < win.__piTransportSwitchingUntil))
							) {
								migratingDirectPorts.delete(port);
								event("close", { code: 4101, reason: "transport-fallback" });
								port.close();
								return;
							}
						}
						event(data.type, data);
						if (data.type === "close") port.close();
					}
				});
			}),
	);
	const relaySockets = new Set<any>();
	const directPorts = new Set<any>();
	const migratingSockets = new WeakSet<any>();
	const migratingDirectPorts = new WeakSet<any>();
	let upgraded = false;
	win.WebSocket = class extends NativeSocket {
		constructor(url: string, protocols: any) {
			if (route(url)) return new BridgedSocket(url, protocols) as any;
			super(url, protocols);
		}
	};
	// Only migrate sockets actually using the old route. The parent closes
	// direct streams itself on loss; relay sockets may already have reconnected.
	win.addEventListener("message", (event: any) => {
		if (event.source !== win.parent) return;
		const type = event.data && event.data.type;
		if (type !== "device-p2p-upgraded" && type !== "device-p2p-lost") return;
		const nextUpgraded = type === "device-p2p-upgraded";
		// 切流静默窗口收敛至 2000ms，兼顾重连耗时并尽量避免把普通断网误判为切流
		const until = Date.now() + 2000;
		win.__piTransportSwitchingUntil = until;
		try {
			win.dispatchEvent(
				new win.CustomEvent("pi-transport-switching", {
					detail: { reason: nextUpgraded ? "p2p-upgrade" : "p2p-fallback", until },
				}),
			);
		} catch {}
		upgraded = nextUpgraded;
		for (const frame of desktopFrames()) frame.contentWindow?.postMessage({ type }, "*");
		if (!upgraded) {
			for (const port of directPorts) migratingDirectPorts.add(port);
			return;
		}
		for (const socket of relaySockets) {
			migratingSockets.add(socket);
			try {
				socket.close();
			} catch {}
		}
		relaySockets.clear();
	});
}

export function browserPeerParentScript(
	base: string,
	signal: string,
	routeReport?: string,
	accessMode?: "full" | "readonly",
) {
	return `{const __name=(value)=>value;(${peerParent.toString()})(${JSON.stringify({ base, signal, ...(routeReport ? { routeReport } : {}), ...(accessMode ? { accessMode } : {}) })},${peerSocketClass.toString()},${watchBrowserPeerRoute.toString()},${gatherIceCandidatesWithEarlyStop.toString()});}`;
}
export function browserPeerChildScript(base: string) {
	return `{const __name=(value)=>value;(${peerChild.toString()})(${JSON.stringify(base)},${peerSocketClass.toString()});}`;
}
