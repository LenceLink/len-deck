import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { request as httpRequest } from "node:http";
import { createDeviceHub } from "../../server/device-center/hub.js";
import {
	RELAY_LIMITS,
	resolveConnectorHeartbeatConfig,
	resolveRelayHeartbeatConfig,
} from "../../server/device-center/protocol-constants.js";
import { RELAY_LIMITS as RELAY_LIMITS_COMPAT } from "../../server/device-center/relay.js";
import {
	buildTaskBotConfigSnapshot,
	isTaskBotExecutionAllowed,
	resolveTaskBotConfig,
} from "../../server/device-center/task-bot-snapshot.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("DF-11 弱网心跳配置与协议常量单源", () => {
	it("Relay/Connector 心跳默认值保持旧行为兼容", () => {
		expect(resolveRelayHeartbeatConfig({})).toEqual({ intervalMs: 15_000, missedLimit: 1 });
		expect(resolveConnectorHeartbeatConfig({})).toEqual({ intervalMs: 15_000, timeoutMs: 45_000 });
		expect(resolveRelayHeartbeatConfig({})).toEqual(resolveRelayHeartbeatConfig());
		expect(resolveConnectorHeartbeatConfig({})).toEqual(resolveConnectorHeartbeatConfig());
	});

	it("环境变量可灰度调整，非法值回退默认值，越界值钳制到合法区间", () => {
		expect(
			resolveRelayHeartbeatConfig({
				PI_RELAY_HEARTBEAT_INTERVAL_MS: "8000",
				PI_RELAY_HEARTBEAT_MISSED_LIMIT: "3",
			}),
		).toEqual({ intervalMs: 8_000, missedLimit: 3 });
		expect(
			resolveRelayHeartbeatConfig({
				PI_RELAY_HEARTBEAT_INTERVAL_MS: "100",
				PI_RELAY_HEARTBEAT_MISSED_LIMIT: "0",
			}),
		).toEqual({ intervalMs: 3_000, missedLimit: 1 });
		expect(
			resolveRelayHeartbeatConfig({
				PI_RELAY_HEARTBEAT_INTERVAL_MS: "999999",
				PI_RELAY_HEARTBEAT_MISSED_LIMIT: "99",
			}),
		).toEqual({ intervalMs: 120_000, missedLimit: 10 });
		expect(
			resolveRelayHeartbeatConfig({
				PI_RELAY_HEARTBEAT_INTERVAL_MS: "not-a-number",
				PI_RELAY_HEARTBEAT_MISSED_LIMIT: "",
			}),
		).toEqual({ intervalMs: 15_000, missedLimit: 1 });

		expect(
			resolveConnectorHeartbeatConfig({
				PI_CONNECTOR_HEARTBEAT_INTERVAL_MS: "6000",
				PI_CONNECTOR_HEARTBEAT_TIMEOUT_MS: "30000",
			}),
		).toEqual({ intervalMs: 6_000, timeoutMs: 30_000 });
		expect(
			resolveConnectorHeartbeatConfig({
				PI_CONNECTOR_HEARTBEAT_INTERVAL_MS: "1",
				PI_CONNECTOR_HEARTBEAT_TIMEOUT_MS: "1",
			}),
		).toEqual({ intervalMs: 3_000, timeoutMs: 10_000 });
		expect(
			resolveConnectorHeartbeatConfig({
				PI_CONNECTOR_HEARTBEAT_INTERVAL_MS: "999999",
				PI_CONNECTOR_HEARTBEAT_TIMEOUT_MS: "999999",
			}),
		).toEqual({ intervalMs: 120_000, timeoutMs: 300_000 });
		expect(
			resolveConnectorHeartbeatConfig({
				PI_CONNECTOR_HEARTBEAT_INTERVAL_MS: "bad",
				PI_CONNECTOR_HEARTBEAT_TIMEOUT_MS: "bad",
			}),
		).toEqual({ intervalMs: 15_000, timeoutMs: 45_000 });
		// timeoutMs 必须不低于 intervalMs，避免放宽心跳间隔后立刻误判超时
		expect(
			resolveConnectorHeartbeatConfig({
				PI_CONNECTOR_HEARTBEAT_INTERVAL_MS: "60000",
				PI_CONNECTOR_HEARTBEAT_TIMEOUT_MS: "10000",
			}),
		).toEqual({ intervalMs: 60_000, timeoutMs: 60_000 });
	});

	it("RELAY_LIMITS 为单源导出且 hub.ts 不再反向依赖 relay.ts", async () => {
		expect(RELAY_LIMITS_COMPAT).toBe(RELAY_LIMITS);
		expect(RELAY_LIMITS).toMatchObject({
			frame: 512 * 1024,
			chunk: 32 * 1024,
			queue: 4 * 1024 * 1024,
			body: 64 * 1024 * 1024,
			streams: 128,
			devices: 128,
			sessions: 2048,
		});
		const hubSrc = await readFile(join(root, "server/device-center/hub.ts"), "utf8");
		expect(hubSrc).not.toMatch(/(?:from\s+|import\s*\(\s*)["']\.\/relay(?:\.js)?["']/);
		expect(hubSrc).toContain('from "./protocol-constants.js"');
		const constantsSrc = await readFile(join(root, "server/device-center/protocol-constants.ts"), "utf8");
		expect(constantsSrc).not.toMatch(/(?:from\s+|import\s*\(\s*)["']\.\/(?:relay|hub)(?:\.js)?["']/);
		expect(constantsSrc.split("\n").length).toBeLessThanOrEqual(200);
	});
});

describe("DF-11 在途任务 botConfigSnapshot", () => {
	const bot = {
		id: "bot-1",
		revision: 1,
		name: "Coder",
		description: "Writes code",
		tools: ["read", "write"],
	};

	it("buildTaskBotConfigSnapshot 仅捕获精简元数据并复制 tools 数组", () => {
		const snapshot = buildTaskBotConfigSnapshot(bot);
		expect(snapshot).toEqual({
			botId: "bot-1",
			revision: 1,
			name: "Coder",
			description: "Writes code",
			tools: ["read", "write"],
		});
		expect(snapshot).not.toHaveProperty("enabled");
		expect(snapshot.tools).not.toBe(bot.tools);
		expect(buildTaskBotConfigSnapshot(undefined)).toBeUndefined();
	});

	it("resolveTaskBotConfig 优先使用冻结快照，老任务无快照回退当前 Bot", () => {
		const snapshot = buildTaskBotConfigSnapshot(bot);
		const taskWithSnapshot = { botConfigSnapshot: snapshot };
		const changedBot = { ...bot, revision: 2, name: "Renamed", tools: ["read"] };
		expect(resolveTaskBotConfig(taskWithSnapshot, changedBot)).toEqual(snapshot);
		expect(resolveTaskBotConfig(taskWithSnapshot, undefined)).toEqual(snapshot);

		const legacyTask = {};
		expect(resolveTaskBotConfig(legacyTask, changedBot)).toEqual({
			botId: "bot-1",
			revision: 2,
			name: "Renamed",
			description: "Writes code",
			tools: ["read"],
		});
		expect(resolveTaskBotConfig(legacyTask, undefined)).toBeUndefined();
	});

	it("Bot 配置修订后在途任务快照不变，且仍启用的修订变更允许执行", () => {
		const snapshot = buildTaskBotConfigSnapshot(bot);
		const task = { botId: bot.id, botRevision: 1, botConfigSnapshot: snapshot };
		bot.name = "Changed";
		bot.revision = 2;
		expect(task.botConfigSnapshot).toEqual(snapshot);
		expect(resolveTaskBotConfig(task, bot)).toEqual(snapshot);
		expect(isTaskBotExecutionAllowed(task, { enabled: true, revision: 2 })).toBe(true);
		expect(isTaskBotExecutionAllowed({ botRevision: 1 }, { enabled: true, revision: 2 })).toBe(false);
		expect(isTaskBotExecutionAllowed(task, { enabled: false, revision: 1 })).toBe(false);
		expect(isTaskBotExecutionAllowed(task, undefined)).toBe(false);
	});

	async function hubFixture() {
		const dataDir = await mkdtemp(join(tmpdir(), "df11-hub-"));
		cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
		const hub = await createDeviceHub({
			dataDir,
			publicUrl: "https://hub.test",
			onTask: vi.fn(async () => {}),
		});
		cleanups.push(() => hub.close());
		return { hub, dataDir };
	}

	async function seedTask(
		hub: Awaited<ReturnType<typeof createDeviceHub>>,
		options: { enabled?: boolean; revision?: number; withSnapshot?: boolean; status?: "queued" | "running" } = {},
	) {
		const now = Date.now();
		const snapshot = buildTaskBotConfigSnapshot(bot);
		await hub.store.transact((draft) => {
			draft.accounts.push({ id: "acc-1", username: "alice", passwordHash: "hash", createdAt: now });
			draft.devices.push({
				id: "dev-1",
				accountId: "acc-1",
				name: "Laptop",
				credentialHash: "hash",
				createdAt: now,
			});
			draft.bots.push({
				id: "bot-1",
				deviceId: "dev-1",
				accountId: "acc-1",
				name: "Coder",
				description: "Writes code",
				tools: ["read", "write"],
				enabled: options.enabled ?? true,
				revision: options.revision ?? 1,
				createdAt: now,
				updatedAt: now,
			});
			draft.rooms.push({
				id: "room-1",
				accountId: "acc-1",
				name: "Room",
				botIds: ["bot-1"],
				createdAt: now,
			});
			draft.tasks.push({
				id: "task-1",
				attemptId: "att-1",
				roomId: "room-1",
				accountId: "acc-1",
				botId: "bot-1",
				botRevision: 1,
				deviceId: "dev-1",
				...(options.withSnapshot === false ? {} : { botConfigSnapshot: snapshot }),
				text: "work",
				status: options.status ?? "queued",
				leaseToken: "lease-1",
				leaseGeneration: 1,
				createdAt: now,
				updatedAt: now,
			});
		});
	}

	const claim = {
		taskId: "task-1",
		attemptId: "att-1",
		botId: "bot-1",
		leaseToken: "lease-1",
		leaseGeneration: 1,
	};

	it("Bot 仅配置修订变化时，携带快照的在途任务可继续 claim/renew；无快照老任务仍拒绝", async () => {
		const { hub } = await hubFixture();
		await seedTask(hub, { revision: 2, status: "queued" });
		expect(await hub.claimTask("dev-1", claim)).toMatchObject({ accepted: true });
		expect(await hub.renewTaskLease("dev-1", { ...claim, hasActivity: true })).toMatchObject({
			accepted: true,
		});

		const legacy = await hubFixture();
		await seedTask(legacy.hub, { revision: 2, withSnapshot: false, status: "queued" });
		expect(await legacy.hub.claimTask("dev-1", claim)).toMatchObject({
			accepted: false,
			reason: "Bot configuration changed or disabled",
		});
	});

	it("Bot 被禁用后，即便任务携带 botConfigSnapshot 也实时拒绝 claim 与 renew", async () => {
		const { hub } = await hubFixture();
		await seedTask(hub, { enabled: false, status: "queued" });
		expect(await hub.claimTask("dev-1", claim)).toMatchObject({
			accepted: false,
			reason: "Bot configuration changed or disabled",
		});

		const renewHub = await hubFixture();
		await seedTask(renewHub.hub, { enabled: false, status: "running" });
		expect(await renewHub.hub.renewTaskLease("dev-1", { ...claim, hasActivity: true })).toMatchObject({
			accepted: false,
			reason: "Bot configuration changed or disabled",
		});
	});

	it("Bot 被删除后，即便任务携带 botConfigSnapshot 也实时拒绝 claim 与 renew", async () => {
		const { hub } = await hubFixture();
		await seedTask(hub, { status: "queued" });
		await hub.store.transact((draft) => {
			draft.bots = draft.bots.filter((entry) => entry.id !== "bot-1");
		});
		expect(await hub.claimTask("dev-1", claim)).toMatchObject({
			accepted: false,
			reason: "Bot configuration changed or disabled",
		});

		const renewHub = await hubFixture();
		await seedTask(renewHub.hub, { status: "running" });
		await renewHub.hub.store.transact((draft) => {
			draft.bots = draft.bots.filter((entry) => entry.id !== "bot-1");
		});
		expect(await renewHub.hub.renewTaskLease("dev-1", { ...claim, hasActivity: true })).toMatchObject({
			accepted: false,
			reason: "Bot configuration changed or disabled",
		});
	});

	it("任务创建时自动写入目标 Bot 的 botConfigSnapshot", async () => {
		const { hub } = await hubFixture();
		await new Promise<void>((resolveListen) => hub.server.listen(0, "127.0.0.1", resolveListen));
		const address = hub.server.address() as { port: number };
		const request = async (
			path: string,
			body?: unknown,
			cookie = "",
			extra: Record<string, string> = {},
			method?: string,
		) => {
			const response = await new Promise<{ status: number; body: any; cookie: string }>((resolveRes, reject) => {
				const outgoing = httpRequest(
					`http://127.0.0.1:${address.port}${path}`,
					{
						method: method ?? (body === undefined ? "GET" : "POST"),
						headers: {
							Host: "hub.test",
							Origin: "https://hub.test",
							"Content-Type": "application/json",
							Cookie: cookie,
							...extra,
						},
					},
					(res) => {
						let buffer = "";
						res.on("data", (chunk) => (buffer += chunk));
						res.on("end", () => {
							let parsed: any;
							try {
								parsed = JSON.parse(buffer);
							} catch {
								parsed = buffer;
							}
							resolveRes({ status: res.statusCode ?? 500, body: parsed, cookie: res.headers["set-cookie"]?.[0] ?? "" });
						});
					},
				);
				outgoing.on("error", reject);
				if (body !== undefined) outgoing.write(JSON.stringify(body));
				outgoing.end();
			});
			return response;
		};
		const reg = await request("/api/auth/register", { username: "alice", password: "Password123!" });
		const cookie = reg.cookie;
		const start = await request("/api/pair/start", { name: "laptop" });
		await request("/api/pair/approve", { code: start.body.code }, cookie);
		const poll = await request("/api/pair/poll", { pollToken: start.body.pollToken });
		const device = poll.body;
		const botId = "bot-created";
		const botRes = await request(
			"/api/agent/bots",
			{
				bots: [
					{
						id: botId,
						name: "Created Bot",
						description: "Desc",
						enabled: true,
						revision: 3,
						tools: ["read"],
					},
				],
			},
			"",
			{ Authorization: `Bearer ${device.credential}`, "X-Device-Id": device.deviceId },
			"PUT",
		);
		expect(botRes.status).toBe(200);
		const roomRes = await request("/api/rooms", { name: "Team", botIds: [botId] }, cookie);
		const messageRes = await request(
			`/api/rooms/${roomRes.body.room.id}/messages`,
			{ text: "Hello", targetBotIds: [botId] },
			cookie,
		);
		expect(messageRes.status).toBe(200);
		const task = hub.store.snapshot().tasks.find((entry) => entry.botId === botId);
		expect(task?.botRevision).toBe(3);
		expect(task?.botConfigSnapshot).toEqual({
			botId,
			revision: 3,
			name: "Created Bot",
			description: "Desc",
			tools: ["read"],
		});
	});
});
