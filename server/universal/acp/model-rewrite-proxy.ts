import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

export interface ModelRewriteProxyOptions {
	/** Upstream OpenAI-compatible base URL, e.g. `http://127.0.0.1:3425/v1`. */
	upstreamBaseUrl: string;
	/** Real model id to substitute into JSON request bodies (`body.model`). */
	targetModel: string;
	/** Extra headers merged into upstream requests (e.g. Authorization). */
	headers?: Record<string, string>;
}

export interface ModelRewriteProxy {
	/** Local loopback base URL (`http://127.0.0.1:<port>/v1`) to pass as gateway baseUrl. */
	readonly baseUrl: string;
	close(): Promise<void>;
}

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
	"host",
	"connection",
	"content-length",
	"transfer-encoding",
	"keep-alive",
	"proxy-connection",
	"upgrade",
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
	"connection",
	"content-length",
	"content-encoding",
	"transfer-encoding",
	"keep-alive",
]);

function readBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

function buildUpstreamUrl(upstreamBaseUrl: string, reqUrl: string): string {
	const base = upstreamBaseUrl.replace(/\/+$/, "");
	let path = reqUrl || "/";
	// Strip leading `/v1` when upstreamBaseUrl already ends with `/v1` to avoid `/v1/v1/...`.
	if (/\/v1$/i.test(base) && (path === "/v1" || path.startsWith("/v1/"))) {
		path = path.slice(3) || "/";
	}
	return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

function rewriteModelInBody(raw: Buffer, contentType: string, targetModel: string): Buffer {
	if (!raw.length || !/json/i.test(contentType)) return raw;
	try {
		const parsed = JSON.parse(raw.toString("utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.model === "string") {
			parsed.model = targetModel;
			return Buffer.from(JSON.stringify(parsed), "utf8");
		}
	} catch {}
	return raw;
}

/**
 * Starts an ephemeral loopback HTTP proxy that rewrites `body.model` to `targetModel`
 * before forwarding requests to `upstreamBaseUrl`, streaming SSE/JSON responses back untouched.
 */
export async function startModelRewriteProxy(options: ModelRewriteProxyOptions): Promise<ModelRewriteProxy> {
	const extraHeaders = options.headers ?? {};
	const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
		void (async () => {
			try {
				const rawBody = req.method === "GET" || req.method === "HEAD" ? Buffer.alloc(0) : await readBody(req);
				const contentType = String(req.headers["content-type"] ?? "");
				const body = rawBody.length > 0 ? rewriteModelInBody(rawBody, contentType, options.targetModel) : undefined;

				const outHeaders: Record<string, string> = {};
				for (const [k, v] of Object.entries(req.headers)) {
					if (!v || HOP_BY_HOP_REQUEST_HEADERS.has(k.toLowerCase())) continue;
					outHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
				}
				for (const [k, v] of Object.entries(extraHeaders)) {
					if (!Object.keys(outHeaders).some((existing) => existing.toLowerCase() === k.toLowerCase())) {
						outHeaders[k] = v;
					}
				}

				const upstreamUrl = buildUpstreamUrl(options.upstreamBaseUrl, req.url ?? "/");
				const controller = new AbortController();
				res.on("close", () => {
					if (!res.writableEnded) controller.abort();
				});

				const upstream = await fetch(upstreamUrl, {
					method: req.method ?? "POST",
					headers: outHeaders,
					...(body ? { body: new Uint8Array(body) } : {}),
					signal: controller.signal,
				});

				const resHeaders: Record<string, string> = {};
				upstream.headers.forEach((value, key) => {
					if (!HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) {
						resHeaders[key] = value;
					}
				});
				res.writeHead(upstream.status, resHeaders);

				if (upstream.body) {
					const nodeStream = Readable.fromWeb(upstream.body as any);
					nodeStream.on("error", () => {
						if (!res.writableEnded) res.end();
					});
					nodeStream.pipe(res);
				} else {
					res.end();
				}
			} catch (err) {
				if (res.headersSent) {
					if (!res.writableEnded) res.end();
					return;
				}
				const message = err instanceof Error ? err.message : String(err);
				res.writeHead(502, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: `Model rewrite proxy error: ${message}` } }));
			}
		})();
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});

	const addr = server.address() as AddressInfo;
	const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
	let closed = false;

	return {
		baseUrl,
		close: () =>
			new Promise<void>((resolve) => {
				if (closed) {
					resolve();
					return;
				}
				closed = true;
				server.close(() => resolve());
				server.closeAllConnections?.();
			}),
	};
}
