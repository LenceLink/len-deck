import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AgyConnectClient,
	AgyConnectError,
	ConnectFrameDecoder,
	MAX_CONNECT_FRAME_BYTES,
	encodeConnectFrame,
} from "../../server/universal/agy/agy-connect-client.js";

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

	it("超大单帧（> MAX_CONNECT_FRAME_BYTES）时拒绝解码并抛出错误防止内存耗尽", () => {
		const decoder = new ConnectFrameDecoder();
		// 20MB 帧头在 128MB 上限内应等待后续负载而不直接拒收
		const okHeader = Buffer.alloc(5);
		okHeader[0] = 0;
		okHeader.writeUInt32BE(20 * 1024 * 1024, 1);
		expect(decoder.push(okHeader)).toHaveLength(0);

		const overDecoder = new ConnectFrameDecoder();
		const overHeader = Buffer.alloc(5);
		overHeader[0] = 0;
		overHeader.writeUInt32BE(MAX_CONNECT_FRAME_BYTES + 1, 1);
		expect(() => overDecoder.push(overHeader)).toThrow(/exceeds limit/);
	});

	it("逐字节拆包、零长度帧与外部复用 Uint8Array 缓冲区互不污染", () => {
		const emptyHeader = Buffer.alloc(5);
		emptyHeader[0] = 0x00;
		emptyHeader.writeUInt32BE(0, 1);
		const f1 = encodeConnectFrame({ seq: 1, text: "中文边界" });
		const f2 = encodeConnectFrame({ seq: 2 }, 0x02);
		const stream = Buffer.concat([emptyHeader, f1, f2]);

		const decoder = new ConnectFrameDecoder();
		const scratch = new Uint8Array(1);
		const out: Array<{ flags: number; payload: Buffer }> = [];
		for (let i = 0; i < stream.length; i++) {
			scratch[0] = stream[i];
			out.push(...decoder.push(scratch));
			// 立刻覆写外部复用的单字节缓冲区，验证内部已独立拷贝
			scratch[0] = 0xff;
		}
		expect(out).toHaveLength(3);
		expect(out[0].payload.length).toBe(0);
		expect(JSON.parse(out[1].payload.toString("utf8"))).toEqual({ seq: 1, text: "中文边界" });
		expect(out[2].flags).toBe(0x02);
		expect(JSON.parse(out[2].payload.toString("utf8"))).toEqual({ seq: 2 });
	});

	it("大帧分片（8MB 按 16KB 切 512 片）线性 O(N) 拼帧不退化", () => {
		const payloadSize = 8 * 1024 * 1024;
		const header = Buffer.alloc(5);
		header[0] = 0x00;
		header.writeUInt32BE(payloadSize, 1);
		const body = Buffer.alloc(payloadSize, 0x61); // 'a'
		body[0] = 0x7b; // '{'
		body[payloadSize - 1] = 0x7d; // '}'
		const full = Buffer.concat([header, body]);

		const decoder = new ConnectFrameDecoder();
		const chunkSize = 16 * 1024;
		const t0 = performance.now();
		let decoded: Array<{ flags: number; payload: Buffer }> = [];
		for (let off = 0; off < full.length; off += chunkSize) {
			const res = decoder.push(full.subarray(off, Math.min(off + chunkSize, full.length)));
			if (res.length > 0) decoded = res;
		}
		const elapsedMs = performance.now() - t0;
		expect(decoded).toHaveLength(1);
		expect(decoded[0].payload.length).toBe(payloadSize);
		expect(decoded[0].payload[0]).toBe(0x7b);
		expect(decoded[0].payload[payloadSize - 1]).toBe(0x7d);
		// 分块队列为 O(N) 线性拷贝，正常 <50ms；旧版 O(N²) 需拷贝 ~2GB 远超 500ms
		expect(elapsedMs).toBeLessThan(500);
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

	it("getSlashCommands：必传 cascadeConfig.plannerConfig.requestedModel，解析 commands[].info 结构", async () => {
		const meta = await writeMeta();
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const fetchImpl = vi.fn(async (url: unknown, init: RequestInit) => {
			calls.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
			return new Response(
				JSON.stringify({
					commands: [
						{
							info: { name: "goal", type: "BUILTIN", displayName: "Goal" },
							title: "目标",
							description: "Run until done",
						},
						{ name: "my-skill", title: "技能", description: "Skill desc", type: "SKILL" },
						{ info: { name: "  " }, title: "空命令" },
					],
				}),
				{ status: 200 },
			);
		});
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const cmds = await client.getSlashCommands({
			requestedModel: { model: "MODEL_PLACEHOLDER_M532" },
			workspaceUris: ["file:///w"],
		});
		expect(calls[0].url).toContain("/GetSlashCommands");
		expect(calls[0].body).toEqual({
			cascadeConfig: { plannerConfig: { requestedModel: { model: "MODEL_PLACEHOLDER_M532" } } },
			workspaceUris: ["file:///w"],
		});
		expect(cmds).toEqual([
			{ name: "goal", title: "目标", description: "Run until done", displayName: "Goal", type: "BUILTIN" },
			{ name: "my-skill", title: "技能", description: "Skill desc", type: "SKILL" },
		]);
	});

	it("forkConversation：透传 sourceCascadeId/forkAtStepIndex/sourceWorkspaceUris 并解析响应", async () => {
		const meta = await writeMeta();
		const bodies: Record<string, unknown>[] = [];
		const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
			return new Response(JSON.stringify({ newCascadeId: "c-new", forkedAtStepIndex: 3, warnings: ["w1", 2] }), {
				status: 200,
			});
		});
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const res = await client.forkConversation({
			sourceCascadeId: "c-old",
			forkAtStepIndex: 3,
			sourceWorkspaceUris: ["file:///w"],
			targetForkWorkspace: "file:///w2",
		});
		expect(bodies[0]).toEqual({
			sourceCascadeId: "c-old",
			forkAtStepIndex: 3,
			sourceWorkspaceUris: ["file:///w"],
			targetForkWorkspace: "file:///w2",
		});
		expect(res).toEqual({ newCascadeId: "c-new", forkedAtStepIndex: 3, warnings: ["w1"] });
		const res2 = await client.forkConversation({ sourceCascadeId: "c-old" });
		expect(bodies[1]).toEqual({ sourceCascadeId: "c-old" });
		expect(res2.newCascadeId).toBe("c-new");
	});

	it("loadTrajectory / revertToStep：透传请求参数且默认开启 autoStart", async () => {
		const meta = await writeMeta();
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const fetchImpl = vi.fn(async (url: unknown, init: RequestInit) => {
			calls.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
			return new Response(JSON.stringify({}), { status: 200 });
		});
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const ensureSpy = vi.spyOn(client, "ensureServer");

		await client.loadTrajectory("c-cold-1");
		await client.revertToStep("c-cold-1", 42);

		expect(calls).toEqual([
			{
				url: expect.stringContaining("/LoadTrajectory"),
				body: { cascadeId: "c-cold-1" },
			},
			{
				url: expect.stringContaining("/RevertToCascadeStep"),
				body: { cascadeId: "c-cold-1", stepIndex: 42, conversationOnly: true },
			},
		]);
		expect(ensureSpy).toHaveBeenCalledTimes(2);
	});

	it("getModelResponse：透传全部请求字段并兼容 response/text/content 返回", async () => {
		const meta = await writeMeta();
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		let nextResp: Record<string, unknown> = { response: "回答文本", model: "MODEL_X" };
		const fetchImpl = vi.fn(async (url: unknown, init: RequestInit) => {
			calls.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
			return new Response(JSON.stringify(nextResp), { status: 200 });
		});
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const res = await client.getModelResponse({
			prompt: "你好",
			model: "gemini-4-neon-high",
			media: [{ mimeType: "image/png", inlineData: "YWJj" }],
			systemPrompt: "sys",
			messages: [{ role: "user", content: "上一轮" }],
			thinkingLevel: 3,
			conversationId: "conv-1",
		});
		expect(calls[0].url).toContain("/GetModelResponse");
		expect(calls[0].body).toEqual({
			prompt: "你好",
			model: "gemini-4-neon-high",
			media: [{ mimeType: "image/png", inlineData: "YWJj" }],
			systemPrompt: "sys",
			messages: [{ role: "user", content: "上一轮" }],
			thinkingLevel: 3,
			conversationId: "conv-1",
		});
		expect(res).toEqual({ text: "回答文本", model: "MODEL_X", raw: { response: "回答文本", model: "MODEL_X" } });
		nextResp = { text: "text 字段" };
		const res2 = await client.getModelResponse({ prompt: "x" });
		expect(res2.text).toBe("text 字段");
		expect(res2.model).toBeUndefined();
		nextResp = { content: "content 字段", modelName: "M2" };
		const res3 = await client.getModelResponse({ prompt: "x" });
		expect(res3).toMatchObject({ text: "content 字段", model: "M2" });
	});

	it("requestAgentQuota / getPermissionSettings / updatePermissionSettings：路径与请求体正确", async () => {
		const meta = await writeMeta();
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const fetchImpl = vi.fn(async (url: unknown, init: RequestInit) => {
			const u = String(url);
			const body = JSON.parse(String(init.body)) as Record<string, unknown>;
			calls.push({ url: u, body });
			if (u.endsWith("/RequestAgentQuota")) {
				return new Response(JSON.stringify({ groups: [{ name: "Gemini" }] }), { status: 200 });
			}
			if (u.endsWith("/GetPermissionSettings")) {
				return new Response(JSON.stringify({ globalPreset: 1, globalArtifactReviewMode: 2 }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const quota = await client.requestAgentQuota();
		expect(quota).toEqual({ groups: [{ name: "Gemini" }] });
		const settings = await client.getPermissionSettings();
		expect(settings).toEqual({ globalPreset: 1, globalArtifactReviewMode: 2 });
		await client.updatePermissionSettings(3);
		expect(calls.map((c) => c.url.split("/").pop())).toEqual([
			"RequestAgentQuota",
			"GetPermissionSettings",
			"UpdatePermissionSettings",
		]);
		expect(calls[0].body).toEqual({});
		expect(calls[1].body).toEqual({});
		expect(calls[2].body).toEqual({ preset: 3 });
	});

	it("startCascade / sendCascadeUserMessage 透传 customAgentSpec、media 与 cascadeConfig 嵌套字段，不传时保持洁净", async () => {
		const meta = await writeMeta();
		const bodies: Record<string, unknown>[] = [];
		const fetchImpl = vi.fn(async (url: unknown, init: RequestInit) => {
			const body = JSON.parse(String(init.body)) as Record<string, unknown>;
			bodies.push(body);
			if (String(url).endsWith("/StartCascade")) {
				return new Response(JSON.stringify({ cascadeId: "c-1" }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const customAgentSpec = {
			mcpServers: [
				{ serverName: "pi_host", serverUrl: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer x" } },
			],
			promptSectionCustomization: {
				appendPromptSections: [{ title: "LenDeck Custom Instructions", content: "中文" }],
			},
		};
		await client.startCascade(["file:///w"], { customAgentSpec });
		expect(bodies[0].customAgentSpec).toEqual(customAgentSpec);

		const fullCascadeConfig = {
			plannerConfig: {
				requestedModel: { model: "MODEL_X" },
				completionConfigOverride: { thinkingLevel: 3 },
				promptSectionCustomizationConfig: { appendPromptSections: [{ title: "t", content: "c" }] },
			},
			toolConfig: { permissionConfig: { effectivePermissionPreset: 3 } },
		};
		await client.sendCascadeUserMessage({
			cascadeId: "c-1",
			items: [{ text: "看图" }],
			media: [{ mimeType: "image/png", inlineData: "YWJj" }],
			customAgentSpec,
			cascadeConfig: fullCascadeConfig,
		});
		expect(bodies[1]).toEqual({
			cascadeId: "c-1",
			items: [{ text: "看图" }],
			media: [{ mimeType: "image/png", inlineData: "YWJj" }],
			customAgentSpec,
			cascadeConfig: fullCascadeConfig,
		});

		await client.sendCascadeUserMessage({ cascadeId: "c-1", items: [{ text: "hi" }] });
		const cleanBody = bodies[bodies.length - 1];
		expect(cleanBody).not.toHaveProperty("media");
		expect(cleanBody).not.toHaveProperty("customAgentSpec");
	});

	it("sendCascadeUserMessage：带 media 使用 120s 超时，无 media 维持 15s 默认超时", async () => {
		const meta = await writeMeta();
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 }));
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		try {
			await client.sendCascadeUserMessage({
				cascadeId: "c-1",
				items: [{ text: "video" }],
				media: [{ mimeType: "video/mp4", inlineData: "AAAA" }],
				cascadeConfig: { plannerConfig: { requestedModel: { model: "MODEL_X" } } },
			});
			expect(timeoutSpy).toHaveBeenLastCalledWith(120_000);

			await client.sendCascadeUserMessage({
				cascadeId: "c-1",
				items: [{ text: "plain" }],
				cascadeConfig: { plannerConfig: { requestedModel: { model: "MODEL_X" } } },
			});
			expect(timeoutSpy).toHaveBeenLastCalledWith(15_000);
		} finally {
			timeoutSpy.mockRestore();
		}
	});

	it("unary：自身 timeoutSignal 超时不误清服务端与模型缓存", async () => {
		const meta = await writeMeta();
		const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
			return new Promise<Response>((_resolve, reject) => {
				const signal = init?.signal;
				if (!signal) {
					reject(new Error("missing signal"));
					return;
				}
				signal.addEventListener(
					"abort",
					() => reject(signal.reason ?? new Error("The operation was aborted due to timeout")),
					{ once: true },
				);
			});
		});
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const invalidateSpy = vi.spyOn(client, "invalidateServerCache");
		await expect(client.unary("SendUserCascadeMessage", {}, { autoStart: true, timeoutMs: 20 })).rejects.toThrow(
			/timeout|aborted/i,
		);
		expect(invalidateSpy).not.toHaveBeenCalled();
	});

	it("getModelConfigData：规范化 supportedMimeTypes 与 contextWindow（兼容 maxContextTokens/contextWindow/maxTokens），缺失不伪造", async () => {
		const meta = await writeMeta();
		const fetchImpl = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						clientModelConfigs: [
							{
								label: "Gemini 4 Neon (High)",
								modelOrAlias: { model: "MODEL_A" },
								supportsImages: true,
								supportedMimeTypes: { "image/png": true, "video/mp4": true, "application/pdf": false },
								maxContextTokens: 1048576,
							},
							{
								label: "Claude Sonnet 5.5",
								modelOrAlias: { model: "MODEL_B" },
								supportsImages: false,
								contextWindow: 200000,
							},
							{ label: "Gateway", modelOrAlias: { model: "gemini-web/x" }, maxTokens: 128000 },
							{ label: "NoMeta", modelOrAlias: { model: "MODEL_C" } },
						],
					}),
					{ status: 200 },
				),
		);
		const client = new AgyConnectClient({ cliServerMetaPath: meta, fetchImpl: fetchImpl as unknown as typeof fetch });
		const data = await client.getModelConfigData();
		const configs = data.clientModelConfigs ?? [];
		expect(configs[0]).toMatchObject({
			supportsImages: true,
			supportedMimeTypes: { "image/png": true, "video/mp4": true, "application/pdf": false },
			contextWindow: 1048576,
		});
		expect(configs[1]).toMatchObject({ supportsImages: false, contextWindow: 200000 });
		expect(configs[2]).toMatchObject({ contextWindow: 128000 });
		expect(configs[3].contextWindow).toBeUndefined();
		expect("contextWindow" in configs[3]).toBe(false);
		expect("supportedMimeTypes" in configs[3]).toBe(false);
	});

	it("spawnAgyServerStart：使用 resolveAgyProxyEnv 返回的环境变量拉起共享 agy server", async () => {
		vi.resetModules();
		const { EventEmitter } = await import("node:events");
		const mockEnv: NodeJS.ProcessEnv = {
			CLOUD_CODE_URL: "http://127.0.0.1:18788/bili/https://daily-cloudcode-pa.googleapis.com",
			NO_PROXY: "127.0.0.1,localhost",
			SSH_CONNECTION: "1",
		};
		const resolveAgyProxyEnv = vi.fn(async () => ({
			enabled: true,
			proxyKey: mockEnv.CLOUD_CODE_URL ?? "",
			env: mockEnv,
		}));
		const spawnChild = vi.fn(() => {
			const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
			queueMicrotask(() => child.emit("close", 0));
			return { child, stop: vi.fn(async () => {}) };
		});
		vi.doMock("../../server/domains/billion-context-proxy.js", () => ({
			resolveAgyProxyEnv,
		}));
		vi.doMock("../../server/spawn-child.js", () => ({
			spawnChild,
		}));
		vi.doMock("../../server/engine-cli.js", () => ({
			resolveEngineCliLaunch: () => ({ file: "agy", args: ["server", "start"] }),
		}));
		try {
			const mod = await import("../../server/universal/agy/agy-connect-client.js");
			await mod.spawnAgyServerStart();
			expect(resolveAgyProxyEnv).toHaveBeenCalledTimes(1);
			expect(spawnChild).toHaveBeenCalledWith(
				expect.objectContaining({
					cmd: "agy",
					args: ["server", "start"],
					inheritEnv: mockEnv,
				}),
			);
		} finally {
			vi.doUnmock("../../server/domains/billion-context-proxy.js");
			vi.doUnmock("../../server/spawn-child.js");
			vi.doUnmock("../../server/engine-cli.js");
			vi.resetModules();
		}
	});

	it("requestAgentQuota：真实 HTTP 501 Unimplemented 后按 server 实例短期缓存跳过 RPC，换端口或 invalidateServerCache 后重新探测", async () => {
		const metaPath = await writeMeta("tok-1");
		let fetchCalls = 0;
		const fetchImpl = vi.fn(async () => {
			fetchCalls += 1;
			return new Response(JSON.stringify({ code: "Unimplemented", message: "RequestAgentQuota: unimplemented" }), {
				status: 501,
				headers: { "content-type": "application/json" },
			});
		});
		const client = new AgyConnectClient({
			cliServerMetaPath: metaPath,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		await expect(client.requestAgentQuota()).rejects.toMatchObject({ status: 501, code: "Unimplemented" });
		expect(fetchCalls).toBe(1);

		// 同一 server (pid:port) 命中 5 分钟缓存，不再发起网络请求
		await expect(client.requestAgentQuota()).rejects.toMatchObject({ status: 501, code: "unimplemented" });
		expect(fetchCalls).toBe(1);

		// 切换 server 端口并通过 discoverServer(bypassCache) 发现新实例后，旧缓存失效并重新探测
		await writeFile(metaPath, JSON.stringify({ pid: process.pid, port: 43211, csrfToken: "tok-2" }), "utf8");
		await client.discoverServer({ bypassCache: true });
		await expect(client.requestAgentQuota()).rejects.toMatchObject({ status: 501, code: "Unimplemented" });
		expect(fetchCalls).toBe(2);

		// invalidateServerCache 后也清空缓存，允许重新探测
		client.invalidateServerCache();
		await expect(client.requestAgentQuota()).rejects.toMatchObject({ status: 501, code: "Unimplemented" });
		expect(fetchCalls).toBe(3);
	});

	it("streamAgentState 与 unary：自动探测持有会话的独立 TUI cli_<port>.json 路由，流结束后回退共享 cli-server", async () => {
		const metaPath = await writeMeta("shared-tok");
		const daemonDir = metaPath.replace(/[\\/][^\\/]+$/, "");
		// 写入一个与 cli-server 同 PID 的 cli_43210.json（应被排除）和一个模拟独立 TUI 的 cli_46108.json
		// 注意：使用当前进程 pid 确保 isPidAlive 为 true，同时给 cli-server.json 写入一个不同但存活的 pid 或同 pid 场景下先让 shared 为其他端口
		await writeFile(
			metaPath,
			JSON.stringify({ pid: process.ppid || 1, port: 43210, csrfToken: "shared-tok" }),
			"utf8",
		);
		await writeFile(
			join(daemonDir, "cli_46108.json"),
			JSON.stringify({ pid: process.pid, httpPort: 46108, csrfToken: "tui-tok" }),
			"utf8",
		);

		const hitUrls: Array<{ url: string; csrf: string | null }> = [];
		const streamFrame = encodeConnectFrame(
			{ update: { status: "CASCADE_RUN_STATUS_RUNNING" } },
			0x00,
		);
		const endFrame = encodeConnectFrame({}, 0x02);
		const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
			const u = String(url);
			const headers = new Headers(init?.headers);
			hitUrls.push({ url: u, csrf: headers.get("x-codeium-csrf-token") });
			if (u.includes(":46108/") && u.endsWith("/GetAllCascadeTrajectories")) {
				return new Response(
					JSON.stringify({
						trajectorySummaries: {
							"cid-tui-1": { status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 3 },
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (u.includes(":46108/") && u.endsWith("/StreamAgentStateUpdates")) {
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(streamFrame);
						controller.enqueue(endFrame);
						controller.close();
					},
				});
				return new Response(body, { status: 200, headers: { "content-type": "application/connect+json" } });
			}
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});

		const client = new AgyConnectClient({
			cliServerMetaPath: metaPath,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		const frames: unknown[] = [];
		// 建流时探测命中 46108；在流回调期间（流尚未结束）发出的 unary 也应路由到 46108
		let unaryPromise: Promise<unknown> | null = null;
		await client.streamAgentState("cid-tui-1", (env) => {
			frames.push(env);
			if (!unaryPromise) {
				unaryPromise = client.unary("SendUserCascadeMessage", { cascadeId: "cid-tui-1" });
			}
		});
		if (unaryPromise) await unaryPromise;
		expect(frames.length).toBe(1);
		expect(hitUrls.some((h) => h.url.includes(":46108/") && h.url.endsWith("/GetAllCascadeTrajectories") && h.csrf === "tui-tok")).toBe(true);
		expect(hitUrls.some((h) => h.url.includes(":46108/") && h.url.endsWith("/StreamAgentStateUpdates") && h.csrf === "tui-tok")).toBe(true);
		expect(hitUrls.some((h) => h.url.includes(":46108/") && h.url.endsWith("/SendUserCascadeMessage") && h.csrf === "tui-tok")).toBe(true);

		// 流自然结束（独立 TUI 关闭）后已自动清理 override，后续 unary 无缝回退到共享 cli-server 43210
		await client.unary("SendUserCascadeMessage", { cascadeId: "cid-tui-1" });
		const lastCall = hitUrls[hitUrls.length - 1];
		expect(lastCall.url).toContain(":43210/");
		expect(lastCall.url).toContain("/SendUserCascadeMessage");
		expect(lastCall.csrf).toBe("shared-tok");
	});
});
