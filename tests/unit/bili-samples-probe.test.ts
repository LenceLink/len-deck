import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findAgyTurnLiveUsage, prefetchAgyBiliSamples } from "../../server/universal/agy-session-sync.js";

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
});
