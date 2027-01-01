import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scheduleAgyTurnFinalizeRefresh } from "../../server/universal/agy/agy-session-adapter.js";
import { findAgyTurnLiveUsage, prefetchAgyBiliSamples } from "../../server/universal/agy/agy-session-sync.js";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status });
}

/** 每个用例重置模块级缓存，避免 bili 样本/别名/统计缓存相互污染 */
async function freshBiliSamplesModule() {
	vi.resetModules();
	return await import("../../server/domains/bili-samples.js");
}

describe("bili 会话样本反查（agy-quick 经 magpie 转发场景）", () => {
	const realFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	it("直接按 convId 查询 404 时按 token 签名反查真实 bili 会话，优先命中步数最多者并缓存别名", async () => {
		const mod = await freshBiliSamplesModule();
		const now = Date.now();
		const calls: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			const session = url.searchParams.get("session");
			calls.push(session ? `${url.pathname}?session=${session}` : url.pathname);
			if (url.pathname === "/__bili/cache-samples") {
				if (session === "driver-quick-1") return jsonResponse({ error: "unknown session" }, 404);
				if (session === "magpie-abc") {
					return jsonResponse({
						samples: [
							// 内部压缩中间轮（被覆盖的 round 1）
							{
								seq: 1,
								at: now - 50_000,
								input: 176138,
								cached: 174336,
								output: 400,
								captureId: "cap-1",
								captureRound: 1,
								acpTools: ["compress"],
							},
							// 本轮第 1 步尾轮（与 transcript 签名一致）
							{
								seq: 2,
								at: now - 50_000,
								input: 180251,
								cached: 158208,
								output: 418,
								captureId: "cap-1",
								captureRound: 2,
								acpTools: ["read_file"],
							},
							// 本轮第 2 步（掉缓存步骤，cached=0 也能匹配）
							{
								seq: 3,
								at: now - 40_000,
								input: 37874,
								cached: 0,
								output: 290,
								captureId: "cap-2",
								captureRound: 1,
								acpTools: ["read_file"],
							},
						],
					});
				}
				// 仅命中 1 步但 lastSeen 更新的候选，应输给命中 2 步的会话
				if (session === "cand-1hit") {
					return jsonResponse({
						samples: [
							{ seq: 1, at: now - 40_000, input: 37874, cached: 0, output: 290, captureId: "x", captureRound: 1 },
						],
					});
				}
				if (session === "other-session") {
					return jsonResponse({ samples: [{ seq: 1, at: now - 30_000, input: 999, cached: 100, output: 10 }] });
				}
				if (session === "old-session") {
					return jsonResponse({
						samples: [
							{ seq: 1, at: now - 40_000, input: 180251, cached: 158208, output: 418, captureId: "o", captureRound: 1 },
						],
					});
				}
				return jsonResponse({ error: "unknown session" }, 404);
			}
			if (url.pathname === "/__bili/stats") {
				return jsonResponse({
					sessions: [
						{ id: "cand-1hit", lastSeen: new Date(now - 5_000).toISOString(), requests: 3 },
						{ id: "magpie-abc", lastSeen: new Date(now - 10_000).toISOString(), requests: 67 },
						{ id: "other-session", lastSeen: new Date(now - 8_000).toISOString(), requests: 12 },
						// 超出 turnStartMs - 5min 窗口，不应被拉取
						{ id: "old-session", lastSeen: new Date(now - 30 * 60_000).toISOString(), requests: 9 },
					],
				});
			}
			return jsonResponse({}, 404);
		}) as typeof fetch;

		const probe = {
			steps: [
				{ totalInput: 180251, cacheReadTokens: 158208, tsMs: now - 50_000 },
				{ totalInput: 37874, cacheReadTokens: 0, tsMs: now - 40_000 },
			],
			sinceMs: now - 60_000,
		};
		await mod.prefetchBiliCacheSamples("driver-quick-1", false, probe);
		expect(mod.getCachedBiliSamples("driver-quick-1")).toHaveLength(3);
		expect(calls).toContain("/__bili/stats");
		expect(calls).toContain("/__bili/cache-samples?session=magpie-abc");
		expect(calls).not.toContain("/__bili/cache-samples?session=old-session");

		// 别名已缓存：后续强制刷新直接查真实会话，不再扫描 stats
		calls.length = 0;
		await mod.prefetchBiliCacheSamples("driver-quick-1", true);
		expect(calls).toEqual(["/__bili/cache-samples?session=magpie-abc"]);
	});

	it("已缓存别名返回 404 时清理映射并重新反查新会话", async () => {
		const mod = await freshBiliSamplesModule();
		const now = Date.now();
		let activeSession = "magpie-old";
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			const session = url.searchParams.get("session");
			if (url.pathname === "/__bili/cache-samples") {
				if (session === "driver-quick-2") return jsonResponse({ error: "unknown session" }, 404);
				if (session === activeSession) {
					return jsonResponse({
						samples: [
							{ seq: 1, at: now - 1000, input: 5000, cached: 4000, output: 100, captureId: "c1", captureRound: 1 },
						],
					});
				}
				return jsonResponse({ error: "unknown session" }, 404);
			}
			if (url.pathname === "/__bili/stats") {
				return jsonResponse({
					sessions: [
						{ id: "magpie-old", lastSeen: new Date(now - 1000).toISOString(), requests: 2 },
						{ id: "magpie-new", lastSeen: new Date(now - 500).toISOString(), requests: 2 },
					],
				});
			}
			return jsonResponse({}, 404);
		}) as typeof fetch;

		const probe = {
			steps: [{ totalInput: 5000, cacheReadTokens: 4000, tsMs: now - 1000 }],
			sinceMs: now - 60_000,
		};
		await mod.prefetchBiliCacheSamples("driver-quick-2", false, probe);
		expect(mod.getCachedBiliSamples("driver-quick-2")).toHaveLength(1);

		// 旧别名会话在 bili 侧失效（404），应删除别名并重新反查
		activeSession = "magpie-new";
		await mod.prefetchBiliCacheSamples("driver-quick-2", true, probe);
		expect(mod.getCachedBiliSamples("driver-quick-2")).toHaveLength(1);
	});

	it("无探针的 404 不触发 stats 反查，并保持错误冷却", async () => {
		const mod = await freshBiliSamplesModule();
		let fetchCount = 0;
		let statsCount = 0;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			fetchCount++;
			const url = new URL(String(input));
			if (url.pathname === "/__bili/stats") statsCount++;
			return jsonResponse({ error: "unknown session" }, 404);
		}) as typeof fetch;

		await mod.prefetchBiliCacheSamples("driver-quick-3", true);
		expect(statsCount).toBe(0);
		expect(fetchCount).toBe(1);
		// 非强制调用在冷却期内应直接跳过
		await mod.prefetchBiliCacheSamples("driver-quick-3", false);
		expect(fetchCount).toBe(1);
	});

	it("countProbeMatches 按 token 签名与 120s 时间窗精确匹配", async () => {
		const mod = await freshBiliSamplesModule();
		const samples = [
			{ seq: 1, at: 100_000, input: 180251, cached: 158208, output: 418 },
			{ seq: 2, at: 200_000, input: 37874, cached: 0, output: 290 },
		];
		expect(
			mod.countProbeMatches(samples, {
				steps: [
					{ totalInput: 180251, cacheReadTokens: 158208, tsMs: 150_000 },
					{ totalInput: 37874, cacheReadTokens: 0, tsMs: 200_000 },
					// 时间差超过 120s，不应命中
					{ totalInput: 180251, cacheReadTokens: 158208, tsMs: 400_000 },
				],
				sinceMs: null,
			}),
		).toBe(2);
	});
});

describe("findAgyTurnLiveUsage 结合反查样本补回 bili 内部步骤", () => {
	let origHome: string | undefined;
	let tempHome: string;
	const realFetch = globalThis.fetch;

	beforeEach(() => {
		origHome = process.env.HOME;
		tempHome = mkdtempSync(join(tmpdir(), "pi-bili-probe-"));
		process.env.HOME = tempHome;
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
		if (origHome === undefined) delete process.env.HOME;
		else process.env.HOME = origHome;
		rmSync(tempHome, { recursive: true, force: true });
	});

	function writeTranscript(convId: string, steps: Array<Record<string, unknown>>): void {
		const dir = join(tempHome, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "transcript.jsonl"), steps.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf-8");
	}

	it("driverSessionId 在 bili 中不存在时，按探针反查 magpie 会话并融合 compress 内部步骤", async () => {
		const convId = "driver-quick-live-1";
		const now = Date.now();
		const t0 = now - 70_000;
		const t1 = now - 50_000;
		const t2 = now - 40_000;
		writeTranscript(convId, [
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>排查掉缓存</USER_REQUEST>",
				created_at: new Date(t0).toISOString(),
			},
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				content: "",
				tool_calls: [{ name: "read_file" }],
				input_tokens: 22043,
				cache_read_tokens: 158208,
				output_tokens: 418,
				created_at: new Date(t1).toISOString(),
			},
			{
				step_index: 3,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				content: "",
				tool_calls: [{ name: "read_file" }],
				input_tokens: 37874,
				cache_read_tokens: 0,
				output_tokens: 290,
				created_at: new Date(t2).toISOString(),
			},
		]);
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			const session = url.searchParams.get("session");
			if (url.pathname === "/__bili/cache-samples") {
				if (session === convId) return jsonResponse({ error: "unknown session" }, 404);
				if (session === "magpie-live-1") {
					return jsonResponse({
						samples: [
							// bili 内部 compress 轮（被 agy 侧用量覆盖）
							{
								seq: 1,
								at: t1 - 2000,
								input: 176138,
								cached: 174336,
								output: 400,
								captureId: "cap-compress",
								captureRound: 1,
								acpTools: ["compress"],
							},
							// 第 1 步尾轮
							{
								seq: 2,
								at: t1,
								input: 180251,
								cached: 158208,
								output: 418,
								captureId: "cap-compress",
								captureRound: 2,
								acpTools: ["read_file"],
							},
							// 第 2 步（掉缓存）
							{
								seq: 3,
								at: t2,
								input: 37874,
								cached: 0,
								output: 290,
								captureId: "cap-step2",
								captureRound: 1,
								acpTools: ["read_file"],
							},
						],
					});
				}
				return jsonResponse({ error: "unknown session" }, 404);
			}
			if (url.pathname === "/__bili/stats") {
				return jsonResponse({
					sessions: [{ id: "magpie-live-1", lastSeen: new Date(t2).toISOString(), requests: 67 }],
				});
			}
			return jsonResponse({}, 404);
		}) as typeof fetch;

		await prefetchAgyBiliSamples(convId, true);
		const live = findAgyTurnLiveUsage(convId);
		expect(live).not.toBeNull();
		expect(live!.stepUsages).toHaveLength(3);
		expect(live!.stepUsages[0]!.source).toBe("bili");
		expect(live!.stepUsages[0]!.label).toBe("compress");
		// 中间轮未缓存输入 = input - cached
		expect(live!.stepUsages[0]!.inputTokens).toBe(176138 - 174336);
		expect(live!.stepUsages[0]!.cacheReadTokens).toBe(174336);
		expect(live!.stepUsages[1]!.source).toBeUndefined();
		expect(live!.stepUsages[1]!.cacheReadTokens).toBe(158208);
		expect(live!.stepUsages[2]!.cacheReadTokens).toBe(0);
		// 本轮累计用量需计入 bili 中间轮额外 token
		expect(live!.turnUsage.cacheReadTokens).toBe(174336 + 158208 + 0);
	});

	it("steer 分段封口锁定 lastStepIndex 后，即使后续已进入新一轮流式仍能回写 compress 内部步且不污染 turnTiming", async () => {
		vi.useFakeTimers();
		try {
			const convId = "driver-steer-compress-1";
			const now = Date.now();
			const t0 = now - 60_000;
			const t1 = now - 5_000;
			const t2 = now - 2_000;
			const t3 = now - 1_000;
			writeTranscript(convId, [
				{
					step_index: 10,
					type: "USER_INPUT",
					content: "<USER_REQUEST>第一段问题</USER_REQUEST>",
					created_at: new Date(t0).toISOString(),
				},
				{
					step_index: 11,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					content: "第一段最终回复",
					input_tokens: 9062,
					cache_read_tokens: 21065,
					output_tokens: 536,
					created_at: new Date(t1).toISOString(),
				},
				// 用户在第一段收尾时提前插队（steer）
				{
					step_index: 12,
					type: "USER_INPUT",
					content: "<USER_REQUEST>插队新问题</USER_REQUEST>",
					created_at: new Date(t2).toISOString(),
				},
			]);

			// 封口时刻先用 preSteer=true 提取上界：此时 bili 样本尚未拉取到，仅含原生 1 步
			globalThis.fetch = (async () => jsonResponse({ samples: [] })) as typeof fetch;
			const preSteerLive = findAgyTurnLiveUsage(convId, { preSteer: true });
			expect(preSteerLive).not.toBeNull();
			expect(preSteerLive!.lastStepIndex).toBe(11);
			expect(preSteerLive!.stepUsages).toHaveLength(1);

			// 紧接着新一段开始产生 PLANNER_RESPONSE（step_index=13），且 bili 样本已包含第 11 步的 compress 中间轮
			writeTranscript(convId, [
				{
					step_index: 10,
					type: "USER_INPUT",
					content: "<USER_REQUEST>第一段问题</USER_REQUEST>",
					created_at: new Date(t0).toISOString(),
				},
				{
					step_index: 11,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					content: "第一段最终回复",
					input_tokens: 9062,
					cache_read_tokens: 21065,
					output_tokens: 536,
					created_at: new Date(t1).toISOString(),
				},
				{
					step_index: 12,
					type: "USER_INPUT",
					content: "<USER_REQUEST>插队新问题</USER_REQUEST>",
					created_at: new Date(t2).toISOString(),
				},
				{
					step_index: 13,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					content: "第二段回复",
					input_tokens: 2902,
					cache_read_tokens: 27981,
					output_tokens: 141,
					created_at: new Date(t3).toISOString(),
				},
			]);

			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = new URL(String(input));
				if (url.pathname === "/__bili/cache-samples" && url.searchParams.get("session") === convId) {
					return jsonResponse({
						samples: [
							{
								seq: 129,
								at: t1 - 5_000,
								input: 143741,
								cached: 141603,
								output: 1523,
								captureId: "cap-steer-compress",
								captureRound: 1,
								acpTools: ["compress"],
							},
							{
								seq: 130,
								at: t1,
								input: 30127,
								cached: 21065,
								output: 536,
								captureId: "cap-steer-compress",
								captureRound: 2,
							},
						],
					});
				}
				return jsonResponse({}, 404);
			}) as typeof fetch;

			const prevStreamMsg: any = {
				id: "a-seg-1",
				role: "assistant",
				content: [{ type: "text", text: "第一段最终回复" }],
				timestamp: t0,
				stepUsages: preSteerLive!.stepUsages,
				usage: { inputTokens: 9062, outputTokens: 536, cacheReadTokens: 21065, cacheWriteTokens: 0 },
			};
			const activeTurnTiming: any = {
				startedAt: t2,
				stepUsages: [
					{ label: "第二段实时步", inputTokens: 2902, outputTokens: 141, cacheReadTokens: 27981, cacheWriteTokens: 0 },
				],
			};
			const conv: any = {
				id: "uconv-steer-1",
				driverSessionId: convId,
				messages: [
					{ id: "u-seg-1", role: "user", content: [{ type: "text", text: "第一段问题" }], timestamp: t0 },
					prevStreamMsg,
					{ id: "u-seg-2", role: "user", content: [{ type: "text", text: "插队新问题" }], timestamp: t2 },
				],
				stats: { tokens: { input: 9062, output: 536, cacheRead: 21065, cacheWrite: 0 } },
				turnTiming: activeTurnTiming,
			};
			const saveConversation = vi.fn();
			const flushSnapshot = vi.fn();
			const host: any = {
				disposed: false,
				activeConvId: conv.id,
				isConvStreaming: () => true,
				reconcileAgyStatsFromMessages: vi.fn(() => false),
				store: { saveConversation },
				flushSnapshot,
			};

			scheduleAgyTurnFinalizeRefresh(host, conv, prevStreamMsg, "/tmp/cwd", convId, {
				value: preSteerLive!.lastStepIndex,
			});

			await vi.advanceTimersByTimeAsync(400);

			expect(prevStreamMsg.stepUsages).toHaveLength(2);
			expect(prevStreamMsg.stepUsages[0]).toMatchObject({
				label: "compress",
				source: "bili",
				inputTokens: 143741 - 141603,
				cacheReadTokens: 141603,
				outputTokens: 1523,
			});
			expect(prevStreamMsg.stepUsages[1]).toMatchObject({
				label: "回复",
				inputTokens: 9062,
				cacheReadTokens: 21065,
				outputTokens: 536,
			});
			expect(prevStreamMsg.usage.cacheReadTokens).toBe(141603 + 21065);
			expect(prevStreamMsg.usage.outputTokens).toBe(1523 + 536);
			// 新一轮实时 turnTiming 绝不能被历史分段补刷覆盖
			expect(conv.turnTiming.stepUsages).toEqual([
				{ label: "第二段实时步", inputTokens: 2902, outputTokens: 141, cacheReadTokens: 27981, cacheWriteTokens: 0 },
			]);
			expect(saveConversation).toHaveBeenCalledTimes(1);
			expect(flushSnapshot).toHaveBeenCalledWith(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("未锁定 maxStepIndex（-1）且已出现后续 user 消息时，仍跳过回写防止串台", async () => {
		vi.useFakeTimers();
		try {
			const convId = "driver-unbounded-guard-1";
			const now = Date.now();
			writeTranscript(convId, [
				{
					step_index: 1,
					type: "USER_INPUT",
					content: "<USER_REQUEST>新问题</USER_REQUEST>",
					created_at: new Date(now - 2_000).toISOString(),
				},
				{
					step_index: 2,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					content: "新回复",
					input_tokens: 1000,
					cache_read_tokens: 5000,
					output_tokens: 100,
					created_at: new Date(now - 1_000).toISOString(),
				},
			]);
			globalThis.fetch = (async () => jsonResponse({ samples: [] })) as typeof fetch;

			const prevStreamMsg: any = {
				id: "a-old-1",
				role: "assistant",
				content: [{ type: "text", text: "旧回复" }],
				timestamp: now - 10_000,
				stepUsages: [{ label: "回复", inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0 }],
			};
			const conv: any = {
				id: "uconv-unbounded-1",
				driverSessionId: convId,
				messages: [
					prevStreamMsg,
					{ id: "u-next-1", role: "user", content: [{ type: "text", text: "新问题" }], timestamp: now - 2_000 },
				],
				stats: { tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 0 } },
			};
			const saveConversation = vi.fn();
			const host: any = {
				disposed: false,
				activeConvId: conv.id,
				isConvStreaming: () => false,
				reconcileAgyStatsFromMessages: vi.fn(() => false),
				store: { saveConversation },
				flushSnapshot: vi.fn(),
			};

			scheduleAgyTurnFinalizeRefresh(host, conv, prevStreamMsg, "/tmp/cwd", convId, { value: -1 });
			await vi.advanceTimersByTimeAsync(400);

			expect(prevStreamMsg.stepUsages).toHaveLength(1);
			expect(prevStreamMsg.stepUsages[0].inputTokens).toBe(10);
			expect(saveConversation).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});
