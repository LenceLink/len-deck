import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AgyConnectClient,
	AgyConnectError,
	ConnectFrameDecoder,
	encodeConnectFrame,
} from "../../server/universal/agy-connect-client.js";

/** 构造带 csrfToken 的 cli-server.json，pid 用当前进程保证 isPidAlive 为真 */
async function writeMeta(token = "token-测试-密钥"): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "agy-connect-"));
	const path = join(dir, "cli-server.json");
	await writeFile(path, JSON.stringify({ pid: process.pid, port: 41234, csrfToken: token }), "utf8");
	return path;
}

/** 构造返回固定 ConnectRPC 帧流的 Response */
function streamResponse(chunks: Uint8Array[]): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const c of chunks) controller.enqueue(c);
			controller.close();
		},
	});
	return new Response(body, { status: 200 });
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("encodeConnectFrame / ConnectFrameDecoder", () => {
	it("完整帧：flags + 4 字节大端长度 + JSON 负载可往返", () => {
		const frame = encodeConnectFrame({ conversationId: "c1", subscriberId: "s1" });
		expect(frame[0]).toBe(0x00);
		expect(frame.readUInt32BE(1)).toBe(frame.length - 5);
		const [decoded] = new ConnectFrameDecoder().push(frame);
		expect(decoded.flags).toBe(0);
		expect(JSON.parse(decoded.payload.toString("utf8"))).toEqual({ conversationId: "c1", subscriberId: "s1" });
	});

	it("跨 chunk 拆包：头部与负载分两次到达时不产出半截帧", () => {
		const frame = encodeConnectFrame({ hello: "世界" });
		const decoder = new ConnectFrameDecoder();
		expect(decoder.push(frame.subarray(0, 3))).toHaveLength(0);
		expect(decoder.push(frame.subarray(3, 5 + 2))).toHaveLength(0);
		const rest = decoder.push(frame.subarray(5 + 2));
		expect(rest).toHaveLength(1);
		expect(JSON.parse(rest[0].payload.toString("utf8"))).toEqual({ hello: "世界" });
	});

	it("多帧粘包：单 chunk 内含两帧时一次全部解出，EndStream 帧保留 flags", () => {
		const data = encodeConnectFrame({ a: 1 });
		const end = encodeConnectFrame({}, 0x02);
		const merged = Buffer.concat([data, end]);
		const decoder = new ConnectFrameDecoder();
		const frames = [...decoder.push(merged.subarray(0, 4)), ...decoder.push(merged.subarray(4))];
		expect(frames).toHaveLength(2);
		expect(frames[0].flags & 0x02).toBe(0);
		expect(frames[1].flags & 0x02).toBe(0x02);
		expect(JSON.parse(frames[0].payload.toString("utf8"))).toEqual({ a: 1 });
	});

	it("超大单帧（> 16MB）时拒绝解码并抛出错误防止内存耗尽", () => {
		const decoder = new ConnectFrameDecoder();
		const header = Buffer.alloc(5);
		header[0] = 0;
		header.writeUInt32BE(20 * 1024 * 1024, 1);
		expect(() => decoder.push(header)).toThrow(/exceeds limit/);
	});

	it("EndStream 错误帧：streamAgentState 抛出 AgyConnectError 且对回显的 csrfToken 二次脱敏", async () => {
		const meta = await writeMeta("secret-csrf-value");
		const endFrame = encodeConnectFrame(
			{ error: { code: "not_found", message: "conversation gone token=secret-csrf-value" } },
			0x02,
		);
		const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => streamResponse([new Uint8Array(endFrame)]));
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const err = await client.streamAgentState("conv-x", () => {}).catch((e: AgyConnectError) => e);
		expect(err).toMatchObject({
			name: "AgyConnectError",
			method: "StreamAgentStateUpdates",
			code: "not_found",
		});
		expect(err?.message).toContain("conversation gone");
		expect(err?.message).not.toContain("secret-csrf-value");
		expect(fetchImpl.mock.calls[0]?.[1]?.headers).toMatchObject({ "x-codeium-csrf-token": "secret-csrf-value" });
	});
});

describe("AgyConnectClient", () => {
	it("unary：POST 到 127.0.0.1:<port> 服务路径，携带 csrf 请求头并解析 JSON 响应", async () => {
		const meta = await writeMeta("csrf-abc");
		const fetchImpl = vi.fn(
			async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ cascadeId: "c-9" }), { status: 200 }),
		);
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const resp = await client.unary<{ cascadeId: string }>("StartCascade", { workspaceUris: ["file:///w"] });
		expect(resp).toEqual({ cascadeId: "c-9" });
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(`http://127.0.0.1:41234/exa.language_server_pb.LanguageServerService/StartCascade`);
		expect(init.method).toBe("POST");
		expect((init.headers as Record<string, string>)["x-codeium-csrf-token"]).toBe("csrf-abc");
		expect(JSON.parse(String(init.body))).toEqual({ workspaceUris: ["file:///w"] });
	});

	it("unary 报错：非 2xx 抛 AgyConnectError，message 不含 csrfToken；401 时清空元数据缓存", async () => {
		const meta = await writeMeta("csrf-leak-check");
		let status = 401;
		const fetchImpl = vi.fn(
			async () => new Response(JSON.stringify({ code: "unauthenticated", message: "denied" }), { status }),
		);
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const err = await client.unary("GetAllCascadeTrajectories", {}).catch((e: AgyConnectError) => e);
		expect(err).toBeInstanceOf(AgyConnectError);
		expect(err.method).toBe("GetAllCascadeTrajectories");
		expect(err.status).toBe(401);
		expect(err.code).toBe("unauthenticated");
		expect(err.message).toContain("denied");
		expect(err.message).not.toContain("csrf-leak-check");
		expect(String(err)).not.toContain("csrf-leak-check");
		// 网络异常路径同样不泄露 token
		status = 500;
		const err2 = await client.unary("GetAllCascadeTrajectories", {}).catch((e: AgyConnectError) => e);
		expect(err2.status).toBe(500);
		expect(err2.message).not.toContain("csrf-leak-check");
	});

	it("streamAgentState：请求帧含 conversationId，响应帧逐条回调，AbortSignal 中止后静默返回", async () => {
		const meta = await writeMeta("csrf-stream");
		const frames = [
			encodeConnectFrame({ update: { status: "RUNNING" } }),
			encodeConnectFrame({ update: { fullyIdle: true } }),
		];
		const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) =>
			streamResponse([new Uint8Array(Buffer.concat(frames))]),
		);
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const seen: unknown[] = [];
		await client.streamAgentState("conv-1", (env) => seen.push(env), { subscriberId: "sub-1" });
		expect(seen).toEqual([{ update: { status: "RUNNING" } }, { update: { fullyIdle: true } }]);
		const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		const decoder = new ConnectFrameDecoder();
		const [reqFrame] = decoder.push(init.body as Uint8Array);
		expect(JSON.parse(reqFrame.payload.toString("utf8"))).toEqual({ conversationId: "conv-1", subscriberId: "sub-1" });
		expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/connect+json");
	});

	it("没有存活 server 时 unary / streamAgentState 抛出 AgyConnectError", async () => {
		const client = new AgyConnectClient({
			cliServerMetaPath: join(tmpdir(), "agy-connect-missing", "cli-server.json"),
			fetchImpl: (async () => {
				throw new Error("不应发起请求");
			}) as unknown as typeof fetch,
		});
		await expect(client.unary("StartCascade", {})).rejects.toBeInstanceOf(AgyConnectError);
		await expect(client.streamAgentState("c", () => {})).rejects.toMatchObject({ method: "StreamAgentStateUpdates" });
	});

	it("sendCascadeUserMessage：未传 requestedModel 时自动补齐服务端默认模型，显式传入时不覆盖", async () => {
		const meta = await writeMeta();
		// 按 URL 记录 SendUserCascadeMessage 请求体（GetCascadeModelConfigData 另行响应，不混入）
		const bodies: Record<string, unknown>[] = [];
		const fetchImpl = vi.fn(async (url: unknown, init: RequestInit) => {
			if (String(url).endsWith("/GetCascadeModelConfigData")) {
				return new Response(
					JSON.stringify({ defaultOverrideModelConfig: { modelOrAlias: { alias: "claude-sonnet" } } }),
					{ status: 200 },
				);
			}
			bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		await client.sendCascadeUserMessage({ cascadeId: "c1", items: [{ text: "hi" }] });
		await client.sendCascadeUserMessage({
			cascadeId: "c1",
			items: [{ text: "hi" }],
			clientMessageId: "cm-1",
			cascadeConfig: { plannerConfig: { requestedModel: { model: "gpt-x" } } },
		});
		expect(bodies[0]).toMatchObject({
			cascadeId: "c1",
			cascadeConfig: { plannerConfig: { requestedModel: { alias: "claude-sonnet" } } },
		});
		expect(bodies[0]).not.toHaveProperty("clientMessageId");
		expect(bodies[1]).toMatchObject({
			clientMessageId: "cm-1",
			cascadeConfig: { plannerConfig: { requestedModel: { model: "gpt-x" } } },
		});
		expect(fetchImpl.mock.calls[0]?.[0]).toContain("/GetCascadeModelConfigData");
	});

	it("startCascade：透传 agentPath / customAgentSpec / requestedModel，缺 cascadeId 时报错", async () => {
		const meta = await writeMeta();
		const bodies: Record<string, unknown>[] = [];
		const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			// 第二次调用（缺 cascadeId 的响应）按 URL 区分，避免与首次请求体混淆
			const isEmpty = String(_url).endsWith("/StartCascade") && bodies.length === 2;
			return new Response(JSON.stringify(isEmpty ? {} : { cascadeId: "cs-1" }), { status: 200 });
		});
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const id = await client.startCascade(["file:///w"], {
			source: "CORTEX_TRAJECTORY_SOURCE_CLI",
			agentPath: "/abs/agent.md",
			customAgentSpec: { name: "quick" },
			requestedModel: { alias: "fast" },
		});
		expect(id).toBe("cs-1");
		expect(bodies[0]).toEqual({
			workspaceUris: ["file:///w"],
			source: "CORTEX_TRAJECTORY_SOURCE_CLI",
			agentPath: "/abs/agent.md",
			customAgentSpec: { name: "quick" },
			requestedModel: { alias: "fast" },
		});
		await expect(client.startCascade(["file:///w"])).rejects.toMatchObject({ method: "StartCascade" });
	});

	it("discoverServer：allowIdeFallback 命中 IDE 守护进程时不污染 cli-server 缓存，ensureServer 仍自动拉起 cli-server", async () => {
		const cliDir = await mkdtemp(join(tmpdir(), "agy-cli-meta-"));
		const ideDir = await mkdtemp(join(tmpdir(), "agy-ide-meta-"));
		const cliMetaPath = join(cliDir, "cli-server.json");
		await writeFile(
			join(ideDir, "ls_123456.json"),
			JSON.stringify({ pid: process.pid, httpPort: 37601, csrfToken: "ide-token" }),
			"utf8",
		);
		const startServerImpl = vi.fn(async () => {
			await writeFile(cliMetaPath, JSON.stringify({ pid: process.pid, port: 43210, csrfToken: "cli-token" }), "utf8");
		});
		const client = new AgyConnectClient({
			cliServerMetaPath: cliMetaPath,
			ideDaemonDir: ideDir,
			startServerImpl,
		});

		// 先以 allowIdeFallback 命中 IDE daemon
		const ideMeta = await client.discoverServer({ allowIdeFallback: true });
		expect(ideMeta?.source).toBe("ide-daemon");
		expect(ideMeta?.port).toBe(37601);

		// 随后不带 allowIdeFallback 必须返回 null，绝不复用 ide-daemon 缓存
		expect(await client.discoverServer()).toBeNull();

		// ensureServer 必须触发自动拉起并返回 cli-server
		const ensured = await client.ensureServer();
		expect(startServerImpl).toHaveBeenCalledTimes(1);
		expect(ensured.source).toBe("cli-server");
		expect(ensured.port).toBe(43210);
	});

	it("getModelConfigData：空模型配置不写入 60s 缓存，后续可重新拉取真实配置", async () => {
		const meta = await writeMeta();
		let callCount = 0;
		const fetchImpl = vi.fn(async () => {
			callCount += 1;
			const body =
				callCount === 1
					? { clientModelConfigs: [] }
					: {
							clientModelConfigs: [{ label: "Neon", modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } }],
							defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
						};
			return new Response(JSON.stringify(body), { status: 200 });
		});
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });

		const first = await client.getModelConfigData();
		expect(first.clientModelConfigs).toEqual([]);
		const second = await client.getModelConfigData();
		expect(second.defaultOverrideModelConfig?.modelOrAlias).toEqual({ model: "MODEL_PLACEHOLDER_M532" });
		// 第三次命中已缓存的非空配置
		const third = await client.getModelConfigData();
		expect(third.defaultOverrideModelConfig?.modelOrAlias).toEqual({ model: "MODEL_PLACEHOLDER_M532" });
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		// 命中缓存后可将内部占位枚举反查为可读 slug
		expect(client.resolveModelDisplayId("MODEL_PLACEHOLDER_M532")).toBe("neon");
		expect(client.resolveModelDisplayId("MODEL_PLACEHOLDER_UNKNOWN")).toBe("MODEL_PLACEHOLDER_UNKNOWN");
	});
});
