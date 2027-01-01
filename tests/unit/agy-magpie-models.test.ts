import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_AGY_MAGPIE_GATEWAY_URL,
	getAgyCliDataDirs,
	hasAgyConversationDb,
	isMagpieGatewayModelId,
	normalizeAgyMagpieGatewayUrl,
	parseMagpieAntigravityModels,
	resolveAgyCliDataDirForModel,
	resolveAgyGeminiRoute,
	resolveAgyTranscriptPath,
	setAgyMagpieDualRoute,
	setAgyMagpieGatewayUrl,
} from "../../server/domains/agy-magpie-route.js";
import { setEngineKeepCount } from "../../server/domains/engine-idle-timeout.js";
import { disposeAllIdleDrivers } from "../../server/universal/driver-pool.js";
import { BaseAgentDriver, type AgentEventSink } from "../../server/universal/driver-base.js";
import { buildAgyAcpSpawnArgs } from "../../server/universal/drivers/agy-acp.js";
import { AGY_DEFAULT_MODELS, mergeAgyModels } from "../../server/universal/drivers/agy.js";
import { seedDefaultAgyModels, type AgyModelEntry } from "../../server/universal/agy/agy-session-helpers.js";
import {
	namespacedAgyModelId,
	parseAgyModelsOutput,
	resolveAgyModelAndEffort,
	stripAgyEnginePrefix,
} from "../../server/universal/index.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { UniversalSession } from "../../server/universal/universal-session.js";

// agy 接上网关（magpie 的 ~/.gemini/config/config.json gateway 块）后，
// `agy models` 列的是 magpie 的目录：id 是 "provider/model:level"，名字里带
// "· provider (Level)"。以前按「字母数字开头的 id」切，这些行会被整行丢掉，
// 模型选择器里只剩内置的 Gemini/Claude 条目。
const GATEWAY_OUTPUT = [
	"gemini-web/gemini-video\tgemini-video · gemini-web",
	"gemini-web/gemini-3.1-pro:low\tGemini 3.1 Pro Preview · gemini-web (Low)",
	"gemini-web/gemini-3.1-pro:medium\tGemini 3.1 Pro Preview · gemini-web (Medium)",
	"deepseek/deepseek-chat\tDeepSeek Chat",
].join("\n");

const BUILTIN_OUTPUT = ["gemini-4-neon-high\tGemini 4 Neon (High)", "claude-opus-5-5-low\tClaude Opus 5.5 (Low)"].join(
	"\n",
);

describe("agy 模型清单解析（magpie 网关目录）", () => {
	it("保留带 / 与 : 的目录 id", () => {
		expect(parseAgyModelsOutput(GATEWAY_OUTPUT)).toEqual([
			{ id: "gemini-web/gemini-video", name: "gemini-video · gemini-web" },
			{ id: "gemini-web/gemini-3.1-pro:low", name: "Gemini 3.1 Pro Preview · gemini-web (Low)" },
			{ id: "gemini-web/gemini-3.1-pro:medium", name: "Gemini 3.1 Pro Preview · gemini-web (Medium)" },
			{ id: "deepseek/deepseek-chat", name: "DeepSeek Chat" },
		]);
	});

	it("内置清单照旧解析，容忍 CRLF 与 ANSI", () => {
		expect(parseAgyModelsOutput(`\u001b[2K${BUILTIN_OUTPUT.replace(/\n/g, "\r\n")}\r\n`)).toEqual([
			{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
			{ id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
		]);
	});

	it("不把表头当成模型", () => {
		expect(parseAgyModelsOutput("Fetching available models...")).toEqual([]);
		expect(parseAgyModelsOutput("")).toEqual([]);
	});
});

describe("agy 模型 id 的引擎命名空间", () => {
	it("给目录 id 加引擎前缀，内置 id 原样", () => {
		expect(namespacedAgyModelId("agy-acp", "gemini-web/gemini-3.1-pro:high")).toBe(
			"agy-acp/gemini-web/gemini-3.1-pro:high",
		);
		expect(namespacedAgyModelId("agy-acp", "gemini-4-neon-high")).toBe("gemini-4-neon-high");
		expect(namespacedAgyModelId("agy-acp", "agy-acp/gemini-web/x")).toBe("agy-acp/gemini-web/x");
	});

	it("只剥引擎前缀，不切 provider 段", () => {
		expect(stripAgyEnginePrefix("agy-acp/gemini-web/gemini-3.1-pro:high")).toBe("gemini-web/gemini-3.1-pro:high");
		expect(stripAgyEnginePrefix("agy/gemini-4-neon-high")).toBe("gemini-4-neon-high");
		expect(stripAgyEnginePrefix("gemini-web/gemini-3.1-pro:high")).toBe("gemini-web/gemini-3.1-pro:high");
		expect(stripAgyEnginePrefix(undefined)).toBe("");
	});
});

describe("agy 模型与思考档位", () => {
	it("目录模型的 provider 段不被切掉", () => {
		expect(resolveAgyModelAndEffort("agy-acp/gemini-web/gemini-3.1-pro", "high", "agy-acp")).toEqual({
			bareModel: "gemini-web/gemini-3.1-pro",
			effort: "high",
		});
	});

	it("档位已写在模型名里（:level 或 -level）就不再叠 --effort", () => {
		expect(resolveAgyModelAndEffort("agy-acp/gemini-web/gemini-3.1-pro:high", "high", "agy-acp")).toEqual({
			bareModel: "gemini-web/gemini-3.1-pro:high",
			effort: "",
		});
		expect(resolveAgyModelAndEffort("agy/gemini-4-neon-high", "medium", "agy")).toEqual({
			bareModel: "gemini-4-neon-high",
			effort: "",
		});
	});

	it("内置模型仍按选中档位传 --effort", () => {
		expect(resolveAgyModelAndEffort("agy/gemini-4-neon", "max", "agy")).toEqual({
			bareModel: "gemini-4-neon",
			effort: "max",
		});
	});
});

describe("agy-acp Magpie 双路模型路由（方案 B+）", () => {
	afterEach(() => {
		setAgyMagpieDualRoute(false);
		setAgyMagpieGatewayUrl(DEFAULT_AGY_MAGPIE_GATEWAY_URL);
	});

	it("网关地址规范化：去末尾斜杠，非法协议回退默认值", () => {
		expect(normalizeAgyMagpieGatewayUrl("http://127.0.0.1:3425///")).toBe("http://127.0.0.1:3425");
		expect(normalizeAgyMagpieGatewayUrl("https://magpie.example.com/")).toBe("https://magpie.example.com");
		expect(normalizeAgyMagpieGatewayUrl("ftp://bad")).toBe(DEFAULT_AGY_MAGPIE_GATEWAY_URL);
		expect(normalizeAgyMagpieGatewayUrl("")).toBe(DEFAULT_AGY_MAGPIE_GATEWAY_URL);
	});

	it("识别网关目录模型 ID 与官方扁平模型 ID", () => {
		expect(isMagpieGatewayModelId("wb2api/deepseek-v4.1-flash-merge")).toBe(true);
		expect(isMagpieGatewayModelId("gemini-web/gemini-3.1-pro:high")).toBe(true);
		expect(isMagpieGatewayModelId("gemini-4-neon-high")).toBe(false);
		expect(isMagpieGatewayModelId("claude-opus-5-5-high")).toBe(false);
		expect(isMagpieGatewayModelId("default")).toBe(false);
	});

	it("开关关闭时完全还原官方行为，不走 --gemini-dir", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "agy-magpie-off-"));
		try {
			setAgyMagpieDualRoute(false);
			expect(resolveAgyGeminiRoute("wb2api/deepseek-v4.1-flash-merge", fakeHome)).toEqual({
				geminiDir: null,
				routeKey: "",
			});
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	it("开关开启时仅对网关模型分流，并自动同步 config.json", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "agy-magpie-on-"));
		try {
			setAgyMagpieGatewayUrl("http://127.0.0.1:4567/");
			setAgyMagpieDualRoute(true);
			// 官方模型仍走默认 .gemini
			expect(resolveAgyGeminiRoute("gemini-4-neon-high", fakeHome)).toEqual({
				geminiDir: null,
				routeKey: "",
			});
			// magpie 模型分流至 .gemini-magpie 并写入自定义网关地址
			const route = resolveAgyGeminiRoute("wb2api/deepseek-v4.1-flash-merge", fakeHome);
			expect(route).toEqual({
				geminiDir: ".gemini-magpie",
				routeKey: ".gemini-magpie@http://127.0.0.1:4567",
			});
			const cfg = JSON.parse(readFileSync(join(fakeHome, ".gemini-magpie", "config", "config.json"), "utf8"));
			expect(cfg).toEqual({
				gateway: {
					enabled: true,
					url: "http://127.0.0.1:4567",
					wireProtocol: "openai",
				},
				models: {
					listSource: "http://127.0.0.1:4567/v1/models?format=antigravity",
				},
			});
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	it("同步全量软链（hooks/rules/skills/MCP/GEMINI.md）并合并源 config.json 其他字段", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "agy-magpie-sync-"));
		try {
			const srcGemini = join(fakeHome, ".gemini");
			const srcConfig = join(srcGemini, "config");
			mkdirSync(join(srcGemini, "antigravity-cli"), { recursive: true });
			mkdirSync(join(srcConfig, "rules"), { recursive: true });
			mkdirSync(join(srcConfig, "skills"), { recursive: true });
			mkdirSync(join(srcConfig, "projects"), { recursive: true });
			writeFileSync(join(srcGemini, "GEMINI.md"), "# global rules\n", "utf8");
			writeFileSync(join(srcConfig, "hooks.json"), '{"hooks":[]}\n', "utf8");
			writeFileSync(join(srcConfig, "mcp_config.json"), '{"mcpServers":{}}\n', "utf8");
			writeFileSync(
				join(srcConfig, "config.json"),
				JSON.stringify({
					plugins: { swarm: { enabled: true } },
					userSettings: { themeMode: "THEME_MODE_INHERIT" },
				}),
				"utf8",
			);

			// 模拟 agy 之前在隔离目录中生成的 0 字节 mcp_config.json 和空 projects 目录
			const dstConfig = join(fakeHome, ".gemini-magpie", "config");
			mkdirSync(join(dstConfig, "projects"), { recursive: true });
			writeFileSync(join(dstConfig, "mcp_config.json"), "", "utf8");

			setAgyMagpieGatewayUrl("http://127.0.0.1:3425");
			setAgyMagpieDualRoute(true);
			resolveAgyGeminiRoute("wb2api/deepseek-v4.1-flash-merge", fakeHome);

			// 1. 顶层（除 config 与 antigravity-cli）与 config/（除 config.json）均软链到源目录
			expect(lstatSync(join(fakeHome, ".gemini-magpie", "GEMINI.md")).isSymbolicLink()).toBe(true);
			expect(readlinkSync(join(fakeHome, ".gemini-magpie", "GEMINI.md"))).toBe(join(srcGemini, "GEMINI.md"));
			// antigravity-cli 必须保持独立真实目录，不能软链到 ~/.gemini/antigravity-cli，防止原生 cli-server 冷启动抢跑 Magpie 会话
			expect(lstatSync(join(fakeHome, ".gemini-magpie", "antigravity-cli")).isSymbolicLink()).toBe(false);
			expect(lstatSync(join(fakeHome, ".gemini-magpie", "antigravity-cli")).isDirectory()).toBe(true);
			expect(lstatSync(join(dstConfig, "hooks.json")).isSymbolicLink()).toBe(true);
			expect(readlinkSync(join(dstConfig, "hooks.json"))).toBe(join(srcConfig, "hooks.json"));
			expect(lstatSync(join(dstConfig, "rules")).isSymbolicLink()).toBe(true);
			expect(lstatSync(join(dstConfig, "skills")).isSymbolicLink()).toBe(true);
			// 0 字节占位文件与空目录被安全替换为软链
			expect(lstatSync(join(dstConfig, "mcp_config.json")).isSymbolicLink()).toBe(true);
			expect(lstatSync(join(dstConfig, "projects")).isSymbolicLink()).toBe(true);

			// 2. config.json 保留源字段并写入 gateway
			const cfg = JSON.parse(readFileSync(join(dstConfig, "config.json"), "utf8"));
			expect(cfg).toEqual({
				plugins: { swarm: { enabled: true } },
				userSettings: { themeMode: "THEME_MODE_INHERIT" },
				gateway: {
					enabled: true,
					url: "http://127.0.0.1:3425",
					wireProtocol: "openai",
				},
				models: {
					listSource: "http://127.0.0.1:3425/v1/models?format=antigravity",
				},
			});
			// 源 config.json 未被污染
			const srcCfg = JSON.parse(readFileSync(join(srcConfig, "config.json"), "utf8"));
			expect(srcCfg.gateway).toBeUndefined();
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	it("解析 /v1/models?format=antigravity 列表并去重", () => {
		expect(
			parseMagpieAntigravityModels({
				list: [
					{ modelId: "wb2api/deepseek-v4.1-flash-merge", displayName: "Deepseek-V4.1-Flash · wb2api" },
					{ modelId: "wb2api/deepseek-v4.1-flash-merge", displayName: "Duplicate" },
					{ modelId: "wb2api/glm-5.4" },
				],
			}),
		).toEqual([
			{ id: "wb2api/deepseek-v4.1-flash-merge", name: "Deepseek-V4.1-Flash · wb2api" },
			{ id: "wb2api/glm-5.4", name: "wb2api/glm-5.4" },
		]);
	});

	it("buildAgyAcpSpawnArgs 按需追加 --gemini-dir，且不覆盖用户显式参数", () => {
		const withDir = buildAgyAcpSpawnArgs("/tmp", { geminiDir: ".gemini-magpie", quickAskDir: "/tmp" });
		expect(withDir).toContain("--gemini-dir");
		expect(withDir[withDir.indexOf("--gemini-dir") + 1]).toBe(".gemini-magpie");

		const withoutDir = buildAgyAcpSpawnArgs("/tmp", { geminiDir: null, quickAskDir: "/tmp" });
		expect(withoutDir).not.toContain("--gemini-dir");

		const explicit = buildAgyAcpSpawnArgs("/tmp", {
			geminiDir: ".gemini-magpie",
			extraArgs: ["--gemini-dir", ".custom"],
			quickAskDir: "/tmp",
		});
		expect(explicit.filter((x) => x === "--gemini-dir")).toHaveLength(1);
	});
});

class FakePooledDriver extends BaseAgentDriver {
	readonly id = "agy-acp";
	readonly name = "FakeAgyAcp";
	readonly capabilities = {} as any;
	alive = false;
	disposed = false;
	invalidatedSids: string[] = [];
	prompts: string[] = [];
	holdTurn = false;
	private pendingDone: (() => void) | null = null;
	private startedResolve: (() => void) | null = null;
	readonly startedPromise: Promise<void>;

	constructor(cwd: string) {
		super(cwd);
		this.startedPromise = new Promise<void>((resolve) => {
			this.startedResolve = resolve;
		});
	}

	async createSession(): Promise<string> {
		return "shared-sid-1";
	}

	async resumeSession(_sessionId: string): Promise<void> {}

	override hasLiveProcess(): boolean {
		return this.alive && !this.disposed;
	}

	override invalidateSession(sessionId: string): void {
		this.invalidatedSids.push(sessionId);
	}

	async sendPrompt(prompt: string, _attachments: unknown, sink: AgentEventSink): Promise<void> {
		this.alive = true;
		this.prompts.push(prompt);
		this.startedResolve?.();
		this.startedResolve = null;
		if (this.holdTurn) {
			await new Promise<void>((resolve) => {
				this.pendingDone = () => {
					sink.onTurnComplete({ sessionId: "shared-sid-1" });
					resolve();
				};
			});
			return;
		}
		sink.onTurnComplete({ sessionId: "shared-sid-1" });
	}

	finishHeldTurn(): void {
		const done = this.pendingDone;
		this.pendingDone = null;
		done?.();
	}

	async abort(): Promise<void> {}

	dispose(): void {
		this.alive = false;
		this.disposed = true;
	}
}

describe("UniversalSession 同标签页多槽常驻 driver 复用", () => {
	afterEach(() => {
		setAgyMagpieDualRoute(false);
		setAgyMagpieGatewayUrl(DEFAULT_AGY_MAGPIE_GATEWAY_URL);
		setEngineKeepCount(0);
		disposeAllIdleDrivers();
	});

	it("同目录官方 ↔ API 路线切换保留各自活 driver，切回复用并刷新会话缓存", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "agy-slot-data-"));
		const dirA = mkdtempSync(join(tmpdir(), "agy-slot-a-"));
		const created: FakePooledDriver[] = [];
		try {
			setAgyMagpieDualRoute(true);
			setEngineKeepCount(2);
			const store = new UniversalSessionStore(dataDir);
			const first = new FakePooledDriver(dirA);
			created.push(first);
			const session = new UniversalSession({
				clientId: "test-client",
				cwd: dirA,
				dataDir,
				send: () => {},
				store,
				driver: first,
				driverFactory: (cwd) => {
					const d = new FakePooledDriver(cwd);
					created.push(d);
					return d;
				},
				engine: "agy-acp",
			});

			// 1. 官方模型跑一轮 → first 进入活状态
			await session.setModel("agy-acp/gemini-4-neon-high");
			await session.prompt("hello official");
			expect(created).toHaveLength(1);
			expect(first.alive).toBe(true);
			expect(first.disposed).toBe(false);

			// 2. 切到 Magpie API 模型发消息 → 新建 second，first 不被杀
			await session.setModel("agy-acp/wb2api/deepseek-v4.1-flash-merge");
			await session.prompt("hello api");
			expect(created).toHaveLength(2);
			const second = created[1]!;
			expect(first.disposed).toBe(false);
			expect(second.alive).toBe(true);

			// 3. 切回官方模型发消息 → 直接复用 first（不新建第 3 个），且 invalidateSession 刷新上下文
			await session.setModel("agy-acp/gemini-4-neon-high");
			await session.prompt("back to official");
			expect(created).toHaveLength(2);
			expect(first.prompts).toEqual(["hello official", "back to official"]);
			expect(first.invalidatedSids).toContain("shared-sid-1");

			session.dispose();
			// 标签页销毁时，空闲且存活的 agy-acp driver 会归还全局闲置池，由池统一释放
			expect(first.disposed).toBe(false);
			expect(second.disposed).toBe(false);
			disposeAllIdleDrivers();
			expect(first.disposed).toBe(true);
			expect(second.disposed).toBe(true);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
			rmSync(dirA, { recursive: true, force: true });
		}
	});

	it("engineKeepCount === 1 时切路线直接释放旧空闲 driver，不重叠保活", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "agy-slot1-data-"));
		const dirA = mkdtempSync(join(tmpdir(), "agy-slot1-a-"));
		const created: FakePooledDriver[] = [];
		try {
			setAgyMagpieDualRoute(true);
			setEngineKeepCount(1);
			const store = new UniversalSessionStore(dataDir);
			const first = new FakePooledDriver(dirA);
			created.push(first);
			const session = new UniversalSession({
				clientId: "test-client-1",
				cwd: dirA,
				dataDir,
				send: () => {},
				store,
				driver: first,
				driverFactory: (cwd) => {
					const d = new FakePooledDriver(cwd);
					created.push(d);
					return d;
				},
				engine: "agy-acp",
			});

			await session.setModel("agy-acp/gemini-4-neon-high");
			await session.prompt("turn 1");
			expect(first.alive).toBe(true);

			await session.setModel("agy-acp/wb2api/deepseek-v4.1-flash-merge");
			await session.prompt("turn 2");
			expect(first.disposed).toBe(true);
			expect(created).toHaveLength(2);

			session.dispose();
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
			rmSync(dirA, { recursive: true, force: true });
		}
	});

	it("后台 Magpie 轮次运行中，切新会话用官方模型发消息绝不复用忙碌的 Magpie driver", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "agy-slot-bg-data-"));
		const dirA = mkdtempSync(join(tmpdir(), "agy-slot-bg-a-"));
		const created: FakePooledDriver[] = [];
		try {
			setAgyMagpieDualRoute(true);
			setEngineKeepCount(2);
			const store = new UniversalSessionStore(dataDir);
			const first = new FakePooledDriver(dirA);
			first.holdTurn = true;
			created.push(first);
			const session = new UniversalSession({
				clientId: "test-client-bg",
				cwd: dirA,
				dataDir,
				send: () => {},
				store,
				driver: first,
				driverFactory: (cwd) => {
					const d = new FakePooledDriver(cwd);
					created.push(d);
					return d;
				},
				engine: "agy-acp",
			});

			// 1. 会话 1 启动 Magpie 路线轮次并保持流式进行中
			await session.setModel("agy-acp/wb2api/deepseek-v4.1-flash-merge");
			const magpieTurn = session.prompt("running magpie");
			await first.startedPromise;
			expect(first.prompts).toEqual(["running magpie"]);

			// 2. 新开会话 2 并切换官方模型发消息 → 应使用独立官方 driver，不复用忙碌的 first
			await session.newChat();
			await session.setModel("agy-acp/gemini-4-neon-medium");
			await session.prompt("official while magpie busy");

			expect(first.prompts).toEqual(["running magpie"]);
			expect(first.disposed).toBe(false);
			const officialDriver = created.find((d) => d !== first && d.prompts.includes("official while magpie busy"));
			expect(officialDriver).toBeDefined();

			first.finishHeldTurn();
			await magpieTurn;
			session.dispose();
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
			rmSync(dirA, { recursive: true, force: true });
		}
	});
});

describe("mergeAgyModels 原生与 Magpie 模型合并兜底", () => {
	it("official 为空且开启 magpie 时仍保留 AGY_DEFAULT_MODELS 原生模型兜底", () => {
		const magpie = [{ id: "wb2api/deepseek-v4.1-flash:high", name: "DeepSeek V4.1 Flash · wb2api (High)" }];
		const merged = mergeAgyModels([], magpie);
		expect(merged[0]).toEqual(AGY_DEFAULT_MODELS[0]);
		expect(merged.some((m) => m.id === "gemini-4-neon-high")).toBe(true);
		expect(merged.some((m) => m.id === "claude-opus-5-5-high")).toBe(true);
		expect(merged.some((m) => m.id === "wb2api/deepseek-v4.1-flash:high")).toBe(true);
	});

	it("official 与 magpie 均非空时合并去重且不混入多余静态项", () => {
		const official = [
			{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
			{ id: "default", name: "Ignored duplicate default" },
		];
		const magpie = [
			{ id: "wb2api/hy4flash-free", name: "Hy4 flash · wb2api" },
			{ id: "gemini-4-neon-high", name: "Duplicate" },
		];
		expect(mergeAgyModels(official, magpie)).toEqual([
			AGY_DEFAULT_MODELS[0],
			{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
			{ id: "wb2api/hy4flash-free", name: "Hy4 flash · wb2api" },
		]);
	});

	it("seedDefaultAgyModels 填充的默认模型标记 vision=true 避免前端误报不支持识图", () => {
		const map = new Map<string, AgyModelEntry>();
		seedDefaultAgyModels(map, "agy-q");
		expect(map.get("gemini-4-neon-medium")).toMatchObject({
			id: "gemini-4-neon-medium",
			provider: "agy-q",
			vision: true,
		});
		expect(map.get("agy-q/gemini-4-neon-medium")?.vision).toBe(true);
		expect([...map.values()].every((m) => m.vision === true)).toBe(true);
	});
});

describe("Magpie antigravity-cli 隔离与双目录兼容", () => {
	afterEach(() => {
		setAgyMagpieDualRoute(false);
		setAgyMagpieGatewayUrl(DEFAULT_AGY_MAGPIE_GATEWAY_URL);
	});

	it("自动拆开旧版遗留的 .gemini-magpie/antigravity-cli 软链并转为独立真实目录", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "agy-magpie-unlink-"));
		try {
			const srcCli = join(fakeHome, ".gemini", "antigravity-cli");
			const magpieRoot = join(fakeHome, ".gemini-magpie");
			mkdirSync(srcCli, { recursive: true });
			mkdirSync(magpieRoot, { recursive: true });
			symlinkSync(srcCli, join(magpieRoot, "antigravity-cli"), "dir");
			expect(lstatSync(join(magpieRoot, "antigravity-cli")).isSymbolicLink()).toBe(true);

			setAgyMagpieDualRoute(true);
			resolveAgyGeminiRoute("wb2api/deepseek-v4.1-flash:high", fakeHome);

			const st = lstatSync(join(magpieRoot, "antigravity-cli"));
			expect(st.isSymbolicLink()).toBe(false);
			expect(st.isDirectory()).toBe(true);
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	it("双目录解析能同时命中官方与 Magpie 隔离目录下的 transcript 与 conversation db", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "agy-magpie-dual-dir-"));
		try {
			setAgyMagpieDualRoute(true);
			const [officialCli, magpieCli] = getAgyCliDataDirs(fakeHome);
			expect(resolveAgyCliDataDirForModel("gemini-4-neon-high", fakeHome)).toBe(officialCli);
			expect(resolveAgyCliDataDirForModel("wb2api/deepseek-v4.1-flash:high", fakeHome)).toBe(magpieCli);

			const magpieLogDir = join(magpieCli, "brain", "sid-magpie", ".system_generated", "logs");
			mkdirSync(magpieLogDir, { recursive: true });
			const magpieTranscript = join(magpieLogDir, "transcript.jsonl");
			writeFileSync(magpieTranscript, '{"step_index":1}\n', "utf8");
			expect(resolveAgyTranscriptPath("sid-magpie", "transcript.jsonl", fakeHome)).toBe(magpieTranscript);

			// 文件尚未落盘时，应优先回退到 preferredCliDataDir（Magpie 隔离目录）而非盲退官方目录
			const expectedPendingMagpie = join(
				magpieCli,
				"brain",
				"sid-pending",
				".system_generated",
				"logs",
				"transcript.jsonl",
			);
			expect(resolveAgyTranscriptPath("sid-pending", "transcript.jsonl", fakeHome, magpieCli)).toBe(
				expectedPendingMagpie,
			);

			mkdirSync(join(magpieCli, "conversations"), { recursive: true });
			writeFileSync(join(magpieCli, "conversations", "sid-magpie.db"), "stub", "utf8");
			expect(hasAgyConversationDb("sid-magpie", magpieCli)).toBe(true);
			expect(hasAgyConversationDb("sid-magpie", officialCli)).toBe(false);
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});
});
