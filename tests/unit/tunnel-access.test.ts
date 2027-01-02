// @vitest-environment node
import { createConnection, type AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
	createReadonlyVisitorClientId,
	inspectReadonlyWsClientMessage,
	isSafeReadonlyRelativePath,
	isTunnelHttpAllowed,
	isTunnelWsPathAllowed,
	parseTunnelAccessMode,
	READONLY_HTTP_ERROR_BODY,
	READONLY_WS_REFUSAL_NOTICE,
} from "../../server/device-center/tunnel-access.js";
import { cleanHeaders, normalizeRelayPath } from "../../server/device-center/relay-path.js";
import { TunnelLinkManager } from "../../server/device-center/tunnel-links.js";
import { AllowAllEntitlementGate } from "../../server/device-center/tunnel-entitlement.js";
import { startManagedTunnelRelay } from "../../server/device-center/main.js";
import { createDeviceLanServer, probeDeviceTunnel } from "../../server/device-center/device-lan.js";
import { createBrowserPeerGateway } from "../../server/device-center/browser-peer-gateway.js";
import { createRemoteTunnelManager, installRemoteAccessRoutes } from "../../server/device-center/remote-tunnel.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		const fn = cleanups.pop();
		try {
			await fn?.();
		} catch {}
	}
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("Road 2C：单源只读权限判定与路径防绕过", () => {
	it("parseTunnelAccessMode 严格校验 full / readonly，空值回落 full，非法非空值返回 null", () => {
		expect(parseTunnelAccessMode("full")).toBe("full");
		expect(parseTunnelAccessMode("readonly")).toBe("readonly");
		expect(parseTunnelAccessMode("admin")).toBeNull();
		expect(parseTunnelAccessMode(123)).toBeNull();
		expect(parseTunnelAccessMode("")).toBe("full");
		expect(parseTunnelAccessMode(undefined)).toBe("full");
	});

	it("normalizeRelayPath 与 HTTP 权限判定拦截编码/点段绕过及全部写方法", () => {
		expect(normalizeRelayPath("/api/./hello?a=1")).toBe("/api/hello");
		expect(normalizeRelayPath("/%61pi/remote-access/status")).toBe("/api/remote-access/status");
		expect(normalizeRelayPath("/api/%2e%2e/api/remote-access/status")).toBe("/api/remote-access/status");

		// readonly 仅放行 GET / HEAD 且仍受 safePath(tunnel) 约束
		expect(isTunnelHttpAllowed("/api/hello", "GET", "readonly")).toBe(true);
		expect(isTunnelHttpAllowed("/api/hello", "HEAD", "readonly")).toBe(true);
		expect(isTunnelHttpAllowed("/api/hello", "POST", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/files", "PUT", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/files", "DELETE", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/files", "PATCH", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/remote-access/status", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/%61pi/remote-access/status", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/./remote-access/status", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/device-center/devices", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/setup", "GET", "readonly")).toBe(false);
		// 解码后产生 // authority 的绕过必须 fail-closed
		expect(normalizeRelayPath("/%2fapi/remote-access")).toBeNull();
		expect(isTunnelHttpAllowed("/%2fapi/remote-access", "GET", "readonly")).toBe(false);

		// 只读模式文件下载/预览/宿主机日志纵深边界：拦截绝对路径、穿越、敏感凭据与伪造 clientId
		expect(isTunnelHttpAllowed("/api/file?path=src/index.ts", "GET", "readonly")).toBe(true);
		expect(isTunnelHttpAllowed("/api/file?path=/root/.pi/agent/auth.json", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/file?path=%2Froot%2F.pi-web%2Fremote-tunnel.json", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/file?path=../../etc/passwd", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/file?path=.env", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/file?path=src/index.ts&clientId=owner-1", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/office-media?path=/etc/passwd&media=image1.png", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/office-media?path=docs/deck.pptx&media=image1.png", "GET", "readonly")).toBe(true);
		expect(isTunnelHttpAllowed("/api/preview/docs/demo.html", "GET", "readonly")).toBe(true);
		expect(isTunnelHttpAllowed("/api/preview/__abs__/root/.pi/agent/auth.json", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/preview/docs/demo.html?clientId=owner-1", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/bg-task-log?taskId=a/task-1", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/native-cli/discovery?cwd=/", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/native-cli/discovery?cwd=ssh://attacker@1.2.3.4/tmp", "GET", "readonly")).toBe(
			false,
		);
		expect(isTunnelHttpAllowed("/api/prompt-templates", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/quick-ask/models", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/engine/status", "GET", "readonly")).toBe(false);

		// full 允许普通业务写接口，但仍屏蔽管理接口
		expect(isTunnelHttpAllowed("/api/upload", "POST", "full")).toBe(true);
		expect(isTunnelHttpAllowed("/api/remote-access/enable", "POST", "full")).toBe(false);
	});

	it("isSafeReadonlyRelativePath 严格收敛只读路径边界，阻断绝对路径、穿越与凭据文件", () => {
		expect(isSafeReadonlyRelativePath("README.md")).toBe(true);
		expect(isSafeReadonlyRelativePath("src/app/index.ts")).toBe(true);
		expect(isSafeReadonlyRelativePath("", { allowEmpty: true })).toBe(true);
		expect(isSafeReadonlyRelativePath("", { allowEmpty: false })).toBe(false);
		for (const bad of [
			"/etc/passwd",
			"/root/.pi/agent/auth.json",
			"%2Froot%2F.pi%2Fagent%2Fauth.json",
			"~/secret.txt",
			"C:\\Users\\admin\\auth.json",
			"\\\\server\\share\\a.txt",
			"__machine__",
			"file:///etc/passwd",
			"../outside.txt",
			"src/../../etc/passwd",
			".ssh/id_rsa",
			"config/.env",
			"config/.env.production",
			"certs/server.key",
			"remote-tunnel.json",
			".pi-web/remote-tunnel.json",
		]) {
			expect(isSafeReadonlyRelativePath(bad), `path=${bad} 必须拒绝`).toBe(false);
		}
	});

	it("WS 路径判定在 readonly 下仅放行主聊天通道，屏蔽终端/桌面/CLI 并防绕过", () => {
		expect(isTunnelWsPathAllowed("/ws", "readonly")).toBe(true);
		expect(isTunnelWsPathAllowed("/ws?v=1", "readonly")).toBe(true);
		expect(isTunnelWsPathAllowed("/ws/terminal", "readonly")).toBe(false);
		expect(isTunnelWsPathAllowed("/ws/terminal/abc", "readonly")).toBe(false);
		expect(isTunnelWsPathAllowed("/ws/desktop", "readonly")).toBe(false);
		expect(isTunnelWsPathAllowed("/ws/native-cli", "readonly")).toBe(false);
		expect(isTunnelWsPathAllowed("/ws/vnc", "readonly")).toBe(false);
		expect(isTunnelWsPathAllowed("/ws/./terminal", "readonly")).toBe(false);
		expect(isTunnelWsPathAllowed("/%77s/terminal", "readonly")).toBe(false);
		// full 允许终端等普通 WS 端点
		expect(isTunnelWsPathAllowed("/ws/terminal", "full")).toBe(true);
	});

	it("WS 消息白名单严格拦截写/控制/敏感消息，并对 hello 强制隔离脱敏", () => {
		const cid = createReadonlyVisitorClientId();
		expect(cid).toMatch(/^ro-[a-f0-9]{20}$/);

		// 合法只读查询放行
		expect(inspectReadonlyWsClientMessage(JSON.stringify({ type: "ping" }), cid)).toEqual({
			allowed: true,
			text: JSON.stringify({ type: "ping" }),
		});
		expect(inspectReadonlyWsClientMessage(JSON.stringify({ type: "get_state" }), cid).allowed).toBe(true);
		expect(inspectReadonlyWsClientMessage(JSON.stringify({ type: "read_file", path: "README.md" }), cid).allowed).toBe(
			true,
		);
		expect(inspectReadonlyWsClientMessage(JSON.stringify({ type: "list_files", path: "src" }), cid).allowed).toBe(true);
		expect(inspectReadonlyWsClientMessage(JSON.stringify({ type: "list_files" }), cid).allowed).toBe(true);

		// 只读 WS read_file / list_files / search_files / complete_path 越界与凭据路径全部拦截
		for (const badMsg of [
			{ type: "read_file", path: "/root/.pi/agent/auth.json" },
			{ type: "read_file", path: "/root/.pi-web/remote-tunnel.json" },
			{ type: "read_file", path: "../../etc/passwd" },
			{ type: "read_file", path: ".env" },
			{ type: "list_files", path: "/root" },
			{ type: "list_files", path: "__machine__" },
			{ type: "search_files", reqId: 1, query: "key", scope: "/root/.pi" },
			{ type: "scm_filediff", reqId: 1, path: "../secret.key" },
			{ type: "complete_path", path: "/root/" },
			{ type: "engine_rule_read", scope: "global", name: "a.md" },
		]) {
			const res = inspectReadonlyWsClientMessage(JSON.stringify(badMsg), cid);
			expect(res.allowed, `msg=${JSON.stringify(badMsg)} 必须拦截`).toBe(false);
			if (!res.allowed) expect(res.silent).toBe(false);
		}

		// hello 强制重写 clientId，剥离 resumeClientId / locale / abortOnDisconnectMs
		const helloRes = inspectReadonlyWsClientMessage(
			JSON.stringify({
				type: "hello",
				clientId: "owner-client-1",
				resumeClientId: "owner-client-0",
				locale: "en",
				abortOnDisconnectMs: 500,
				viewportWidth: 1280,
			}),
			cid,
		);
		expect(helloRes.allowed).toBe(true);
		if (helloRes.allowed) {
			const parsed = JSON.parse(helloRes.text);
			expect(parsed).toEqual({
				type: "hello",
				clientId: cid,
				viewportWidth: 1280,
			});
		}

		// 写/控制/敏感消息全部 fail-closed 拦截
		for (const type of [
			"prompt",
			"steer",
			"abort",
			"switch_session",
			"switch_conversation",
			"new_chat",
			"terminal_input",
			"write_file",
			"scm_commitmsg",
		]) {
			const res = inspectReadonlyWsClientMessage(JSON.stringify({ type }), cid);
			expect(res.allowed, `type=${type} 必须拦截`).toBe(false);
			if (!res.allowed) expect(res.silent).toBe(false);
		}

		// 前端自动背景探活消息静默拦截，不刷屏 notice
		for (const type of [
			"set_locale",
			"list_models",
			"get_settings",
			"preset_catalog",
			"list_provider_oauth_flows",
			"list_provider_keys",
		]) {
			const res = inspectReadonlyWsClientMessage(JSON.stringify({ type }), cid);
			expect(res.allowed, `type=${type} 必须拦截`).toBe(false);
			if (!res.allowed) expect(res.silent).toBe(true);
		}

		// 畸形 JSON 拦截
		expect(inspectReadonlyWsClientMessage("{bad-json", cid).allowed).toBe(false);
		expect(inspectReadonlyWsClientMessage(JSON.stringify({ foo: 1 }), cid).allowed).toBe(false);
	});

	it("SQLite 旧库（无 access_mode 列）自动幂等迁移为 full，新 readonly 链接持久保留", async () => {
		const dir = makeTempDir("len-tunnel-sql-");
		const dbPath = join(dir, "tunnel.sqlite");
		// 手动建立 Phase 1 旧版表结构（不含 access_mode 列）
		const rawDb = new DatabaseSync(dbPath);
		rawDb.exec(`
			CREATE TABLE tunnel_links (
				id TEXT PRIMARY KEY,
				token_hash TEXT NOT NULL UNIQUE,
				device_id TEXT NOT NULL,
				owner_scope TEXT NOT NULL,
				ttl_mode TEXT NOT NULL,
				fixed_expires_at INTEGER,
				passcode_hash TEXT,
				max_sessions INTEGER NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				paused_at INTEGER,
				revoked_at INTEGER
			);
			INSERT INTO tunnel_links (
				id, token_hash, device_id, owner_scope, ttl_mode, fixed_expires_at,
				passcode_hash, max_sessions, status, created_at, paused_at, revoked_at
			) VALUES (
				'legacy-1', 'hash-legacy-1', 't-device1', 'managed:key1', 'follow_entitlement', NULL,
				NULL, 2, 'active', 1700000000000, NULL, NULL
			);
		`);
		rawDb.close();

		const mgr1 = new TunnelLinkManager({
			dbPath,
			entitlementGate: new AllowAllEntitlementGate(),
		});
		const legacyList = mgr1.listDeviceLinks("managed:key1", "t-device1");
		expect(legacyList).toHaveLength(1);
		expect(legacyList[0]?.accessMode).toBe("full");

		const created = await mgr1.createLink({
			ownerScope: "managed:key1",
			deviceId: "t-device1",
			ttlMode: "fixed_duration",
			accessMode: "readonly",
			ttlMs: 3_600_000,
			passcodeMode: "none",
		});
		expect(created.ok).toBe(true);
		mgr1.close();

		// 重开数据库确认 readonly 持久化
		const mgr2 = new TunnelLinkManager({
			dbPath,
			entitlementGate: new AllowAllEntitlementGate(),
		});
		cleanups.push(() => mgr2.close());
		const afterList = mgr2.listDeviceLinks("managed:key1", "t-device1");
		const ro = afterList.find((item) => item.accessMode === "readonly");
		expect(ro).toBeTruthy();
	});

	it("固定链复用变更 accessMode（full ↔ readonly）时持久化落库并吊销旧会话能力，未传时保持原档位", async () => {
		const dir = makeTempDir("len-tunnel-reuse-mode-");
		const dbPath = join(dir, "tunnel.sqlite");
		const revokedCaps: Array<{ caps: string[]; reason: string }> = [];
		const mgr1 = new TunnelLinkManager({
			dbPath,
			entitlementGate: new AllowAllEntitlementGate(),
			onRevokeCapabilities: (_linkId, _deviceId, caps, reason) => revokedCaps.push({ caps, reason }),
		});

		// 1) 创建 full 固定链并兑换一个活跃会话能力
		const created = await mgr1.createLink({
			ownerScope: "managed:key-reuse",
			deviceId: "t-device-reuse",
			ttlMode: "follow_entitlement",
			accessMode: "full",
			passcodeMode: "none",
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		const redeemed = await mgr1.verifyRedeem({
			linkToken: created.token!,
			remoteIp: "127.0.0.1",
			isDeviceOnline: () => true,
		});
		expect(redeemed.ok).toBe(true);
		if (!redeemed.ok) return;
		const cap1 = "cap-reuse-test-1";
		expect(mgr1.registerCapability(redeemed.linkId, cap1)).toBe(true);
		expect(mgr1.isCapabilityActiveSync(cap1)).toBe(true);

		// 2) 复用同一固定链并收紧为 readonly：应更新 accessMode、落库并立即吊销旧 full capability
		const tightened = await mgr1.createLink({
			ownerScope: "managed:key-reuse",
			deviceId: "t-device-reuse",
			ttlMode: "follow_entitlement",
			accessMode: "readonly",
			passcodeMode: "none",
			reuseFixed: true,
		});
		expect(tightened.ok).toBe(true);
		if (!tightened.ok) return;
		expect(tightened.reused).toBe(true);
		expect(tightened.link.id).toBe(created.link.id);
		expect(tightened.link.accessMode).toBe("readonly");
		expect(mgr1.isCapabilityActiveSync(cap1)).toBe(false);
		expect(revokedCaps.some((r) => r.caps.includes(cap1) && r.reason === "access_mode_changed")).toBe(true);

		// 3) 再次复用且不传 accessMode：必须保留 readonly，不被覆盖回 full
		const preserved = await mgr1.createLink({
			ownerScope: "managed:key-reuse",
			deviceId: "t-device-reuse",
			ttlMode: "follow_entitlement",
			passcodeMode: "none",
			reuseFixed: true,
		});
		expect(preserved.ok).toBe(true);
		if (preserved.ok) expect(preserved.link.accessMode).toBe("readonly");
		mgr1.close();

		// 4) 重开 SQLite 验证 readonly 已落库，再切回 full 并重开验证落库
		const mgr2 = new TunnelLinkManager({ dbPath, entitlementGate: new AllowAllEntitlementGate() });
		expect(mgr2.getLinkById(created.link.id)?.accessMode).toBe("readonly");
		const restored = await mgr2.createLink({
			ownerScope: "managed:key-reuse",
			deviceId: "t-device-reuse",
			ttlMode: "follow_entitlement",
			accessMode: "full",
			passcodeMode: "none",
			reuseFixed: true,
		});
		expect(restored.ok).toBe(true);
		if (restored.ok) expect(restored.link.accessMode).toBe("full");
		mgr2.close();

		const mgr3 = new TunnelLinkManager({ dbPath, entitlementGate: new AllowAllEntitlementGate() });
		cleanups.push(() => mgr3.close());
		expect(mgr3.getLinkById(created.link.id)?.accessMode).toBe("full");
	});
});

describe("Road 2C：端到端中继与 P2P 网关双层只读纵深防御", () => {
	it("中继层：readonly 链接落地页标注只读，放行 GET 与白名单 WS，拦截 POST/终端 WS/写消息并隔离 hello", async () => {
		const dataDir = makeTempDir("len-ro-e2e-");
		const relayDir = makeTempDir("len-ro-relay-");

		let mutateHits = 0;
		const receivedWsMsgs: Array<Record<string, unknown>> = [];
		const app = express();
		app.use(express.json());
		app.get("/api/hello", (_req, res) => res.json({ ok: true }));
		app.post("/api/mutate", (_req, res) => {
			mutateHits += 1;
			res.json({ mutated: true });
		});

		const localServer = createServer(app);
		const wss = new WebSocketServer({ noServer: true });
		localServer.on("upgrade", (req, socket, head) => {
			const pathname = (req.url || "").split("?")[0];
			if (pathname === "/ws" || pathname === "/ws/terminal") {
				wss.handleUpgrade(req, socket, head, (ws) => {
					ws.on("message", (data) => {
						const parsed = JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as Record<string, unknown>;
						receivedWsMsgs.push(parsed);
						ws.send(JSON.stringify({ type: "ack", echoType: parsed.type, clientId: parsed.clientId }));
					});
				});
				return;
			}
			socket.destroy();
		});

		await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", () => resolve()));
		cleanups.push(async () => {
			wss.close();
			await new Promise<void>((resolve) => localServer.close(() => resolve()));
		});
		const localPort = (localServer.address() as AddressInfo).port;
		const localOrigin = `http://127.0.0.1:${localPort}`;

		const relayPort = 19910 + Math.floor(Math.random() * 200);
		const relayUrl = `http://127.0.0.1:${relayPort}`;
		const relay = await startManagedTunnelRelay({
			publicUrl: relayUrl,
			port: relayPort,
			host: "127.0.0.1",
			dataDir: relayDir,
			version: "test",
		});
		cleanups.push(() => relay.close());

		const manager = createRemoteTunnelManager({
			dataDir,
			localOrigin,
			envRelayUrl: relayUrl,
		});
		cleanups.push(() => manager.close());
		installRemoteAccessRoutes(app, {
			manager,
			authorize: () => true,
			allowOrigins: new Set([localOrigin]),
		});

		// 非法 accessMode 必须 400 拒绝
		const invalidResp = await fetch(`${localOrigin}/api/remote-access/enable`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: localOrigin },
			body: JSON.stringify({ mode: "fixed", accessMode: "superadmin", passcodeMode: "none", relayUrl }),
		});
		expect(invalidResp.status).toBe(400);

		// 正常创建 readonly 链接
		const enableResp = await fetch(`${localOrigin}/api/remote-access/enable`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: localOrigin },
			body: JSON.stringify({ mode: "fixed", accessMode: "readonly", passcodeMode: "none", relayUrl }),
		});
		expect(enableResp.status).toBe(200);
		const enabled = (await enableResp.json()) as { link?: { url?: string; accessMode?: string } };
		expect(enabled.link?.accessMode).toBe("readonly");
		const publicLink = enabled.link?.url as string;
		expect(publicLink).toContain("/t/");

		// GET 落地页包含只读提示
		const landingResp = await fetch(publicLink);
		expect(landingResp.status).toBe(200);
		const landingHtml = await landingResp.text();
		expect(landingHtml).toContain("只读旁观");

		// POST 兑换拿 capability
		const redeemResp = await fetch(publicLink, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "",
		});
		expect(redeemResp.status).toBe(200);
		const wrapper = await redeemResp.text();
		const capMatch = wrapper.match(/\/device\/[^/"']+\/__relay\/[a-f0-9]+\//);
		expect(capMatch).toBeTruthy();
		const capBase = `${relayUrl}${capMatch![0]}`;

		// 只读 GET 放行
		const okGet = await fetch(`${capBase}api/hello`);
		expect(okGet.status).toBe(200);
		expect(await okGet.json()).toEqual({ ok: true });

		// POST 写接口在只读模式被中继拦截为 403 且宿主机零命中
		const blockedPost = await fetch(`${capBase}api/mutate`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ x: 1 }),
		});
		expect(blockedPost.status).toBe(403);
		expect(await blockedPost.text()).toBe(READONLY_HTTP_ERROR_BODY);
		expect(mutateHits).toBe(0);

		// /ws/terminal 被拒绝升级（带上同源 origin，确保拒绝是由 readonly 路径拦截而非 Origin 校验触发）
		const termWsUrl = `${capBase.replace(/^http:/, "ws:")}ws/terminal`;
		const termBlocked = await new Promise<boolean>((resolve) => {
			const ws = new WebSocket(termWsUrl, { headers: { origin: "null" } });
			ws.on("open", () => {
				ws.close();
				resolve(false);
			});
			ws.on("error", () => resolve(true));
		});
		expect(termBlocked).toBe(true);

		// /ws 放行并执行 hello 隔离 + 写消息拦截 + 背景消息静默拦截
		const mainWsUrl = `${capBase.replace(/^http:/, "ws:")}ws`;
		const ws = new WebSocket(mainWsUrl, { headers: { origin: "null" } });
		cleanups.push(() => {
			try {
				ws.close();
			} catch {}
		});
		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => resolve());
			ws.once("error", reject);
		});

		const inbox: string[] = [];
		ws.on("message", (d) => inbox.push(Buffer.from(d as Buffer).toString("utf8")));

		// 1) hello 伪造机主 clientId + resumeClientId + locale + abortOnDisconnectMs
		ws.send(
			JSON.stringify({
				type: "hello",
				clientId: "owner-real-id",
				resumeClientId: "owner-old-id",
				locale: "en",
				abortOnDisconnectMs: 1,
				viewportWidth: 1024,
			}),
		);
		// 2) 写消息 prompt（应拦截并回传 notice）
		ws.send(JSON.stringify({ type: "prompt", text: "rm -rf /" }));
		// 3) 背景探活 set_locale（应静默拦截，不发 notice）
		ws.send(JSON.stringify({ type: "set_locale", locale: "en" }));
		// 4) 合法只读 get_state（应放行并回 ack）
		ws.send(JSON.stringify({ type: "get_state" }));

		await new Promise<void>((resolve, reject) => {
			const start = Date.now();
			const check = () => {
				if (inbox.length >= 3) {
					resolve();
					return;
				}
				if (Date.now() - start > 3000) {
					reject(new Error(`timeout waiting ws replies, got: ${JSON.stringify(inbox)}`));
					return;
				}
				setTimeout(check, 20);
			};
			check();
		});

		// 验证宿主机仅收到脱敏 hello 与 get_state，绝未收到 prompt 或 set_locale
		expect(receivedWsMsgs.map((m) => m.type)).toEqual(["hello", "get_state"]);
		expect(String(receivedWsMsgs[0]?.clientId)).toMatch(/^ro-[a-f0-9]{20}$/);
		expect(receivedWsMsgs[0]?.resumeClientId).toBeUndefined();
		expect(receivedWsMsgs[0]?.locale).toBeUndefined();
		expect(receivedWsMsgs[0]?.abortOnDisconnectMs).toBeUndefined();

		// 验证访客收到 1 条只读拒绝 notice（不是 2 条，因为 set_locale 静默）
		const refusalCount = inbox.filter((raw) => raw === READONLY_WS_REFUSAL_NOTICE).length;
		expect(refusalCount).toBe(1);
	});

	it("P2P 网关层：独立强校验 readonly HTTP 403、禁止 /ws/terminal，并用正确 type=2+type=4 帧协议回推 WS 拒绝提示", async () => {
		let mutateHits = 0;
		const receivedWsMsgs: Array<Record<string, unknown>> = [];
		const app = express();
		app.use(express.json());
		app.get("/api/health", (_req, res) => res.json({ ok: true }));
		app.get("/api/ping", (_req, res) => res.json({ pong: true }));
		app.post("/api/mutate", (_req, res) => {
			mutateHits += 1;
			res.json({ mutated: true });
		});

		const localServer = createServer(app);
		const wss = new WebSocketServer({ noServer: true });
		localServer.on("upgrade", (req, socket, head) => {
			if ((req.url || "").startsWith("/ws")) {
				wss.handleUpgrade(req, socket, head, (ws) => {
					ws.on("message", (data) => {
						const parsed = JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as Record<string, unknown>;
						receivedWsMsgs.push(parsed);
						ws.send(JSON.stringify({ type: "ack", echoType: parsed.type }));
					});
				});
				return;
			}
			socket.destroy();
		});
		await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", () => resolve()));
		cleanups.push(async () => {
			wss.close();
			await new Promise<void>((resolve) => localServer.close(() => resolve()));
		});
		const localPort = (localServer.address() as AddressInfo).port;
		const localOrigin = `http://127.0.0.1:${localPort}`;

		const lan = createDeviceLanServer({ localOrigin });
		cleanups.push(() => lan.close());
		const grant = await lan.issueGrant({ loopbackOnly: true });
		expect(grant).toBeTruthy();
		const connection = await probeDeviceTunnel(grant!, grant!.port, { timeoutMs: 3000 });
		expect(connection).toBeTruthy();
		cleanups.push(() => connection!.close());

		const gateway = await createBrowserPeerGateway(connection!, {
			scope: "tunnel",
			accessMode: "readonly",
		});
		cleanups.push(() => gateway.close());

		function encodeFrame(type: number, payload: Buffer): Buffer {
			const header = Buffer.allocUnsafe(5);
			header[0] = type;
			header.writeUInt32BE(payload.length, 1);
			return Buffer.concat([header, payload]);
		}

		async function openGatewayStream() {
			const socket = createConnection({ host: "127.0.0.1", port: gateway.port });
			await new Promise<void>((resolve, reject) => {
				socket.once("connect", () => resolve());
				socket.once("error", reject);
			});
			const frames: Array<{ type: number; data: Buffer }> = [];
			let buf: Buffer = Buffer.alloc(0);
			let waiters: Array<() => void> = [];
			let closed = false;
			socket.on("close", () => {
				closed = true;
				const pending = waiters;
				waiters = [];
				for (const wake of pending) wake();
			});
			socket.on("data", (chunk: Buffer) => {
				buf = Buffer.concat([buf, chunk]);
				while (buf.length >= 5) {
					const type = buf[0]!;
					const len = buf.readUInt32BE(1);
					if (buf.length < 5 + len) break;
					const data = buf.subarray(5, 5 + len);
					buf = buf.subarray(5 + len);
					frames.push({ type, data });
					const pending = waiters;
					waiters = [];
					for (const wake of pending) wake();
				}
			});
			const waitFrames = async (predicate: () => boolean) => {
				const start = Date.now();
				while (!predicate()) {
					if (Date.now() - start > 3000) throw new Error("timeout waiting gateway frames");
					await new Promise<void>((resolve) => {
						waiters.push(resolve);
						setTimeout(resolve, 30);
					});
				}
			};
			return {
				socket,
				frames,
				waitFrames,
				isClosed: () => closed,
			};
		}

		// 1) P2P HTTP POST 被网关直接拦截为 403
		const s1 = await openGatewayStream();
		cleanups.push(() => {
			s1.socket.destroy();
		});
		s1.socket.write(
			encodeFrame(
				0,
				Buffer.from(
					JSON.stringify({ key: gateway.key, kind: "http", method: "POST", path: "/api/mutate", headers: {} }),
				),
			),
		);
		s1.socket.write(encodeFrame(3, Buffer.alloc(0)));
		await s1.waitFrames(() => s1.frames.some((f) => f.type === 3));
		const httpHead = JSON.parse(s1.frames.find((f) => f.type === 1)!.data.toString("utf8")) as { status: number };
		const httpBody = Buffer.concat(s1.frames.filter((f) => f.type === 2).map((f) => f.data)).toString("utf8");
		expect(httpHead.status).toBe(403);
		expect(httpBody).toBe(READONLY_HTTP_ERROR_BODY);
		expect(mutateHits).toBe(0);

		// 2) P2P WS /ws/terminal 被网关直接切断拒绝
		const s2 = await openGatewayStream();
		cleanups.push(() => {
			s2.socket.destroy();
		});
		s2.socket.write(
			encodeFrame(
				0,
				Buffer.from(JSON.stringify({ key: gateway.key, kind: "ws", method: "GET", path: "/ws/terminal", headers: {} })),
			),
		);
		await s2.waitFrames(() => s2.isClosed());
		expect(s2.frames.some((f) => f.type === 1)).toBe(false);

		// 3) P2P WS /ws 校验 type=2 + type=4 帧协议回推拒绝提示，且 hello 脱敏、get_state 透传
		const s3 = await openGatewayStream();
		cleanups.push(() => {
			s3.socket.destroy();
		});
		s3.socket.write(
			encodeFrame(
				0,
				Buffer.from(JSON.stringify({ key: gateway.key, kind: "ws", method: "GET", path: "/ws", headers: {} })),
			),
		);
		await s3.waitFrames(() => s3.frames.some((f) => f.type === 1));
		const wsHead = JSON.parse(s3.frames.find((f) => f.type === 1)!.data.toString("utf8")) as {
			kind: string;
			protocol?: string;
		};
		expect(wsHead.kind).toBe("open");

		const sendWsText = (obj: unknown) => {
			const payload = Buffer.from(JSON.stringify(obj), "utf8");
			s3.socket.write(encodeFrame(2, payload));
			s3.socket.write(encodeFrame(4, Buffer.from("0")));
		};

		sendWsText({ type: "hello", clientId: "owner-1", resumeClientId: "owner-0", locale: "en" });
		sendWsText({ type: "prompt", text: "hack" });
		sendWsText({ type: "get_state" });

		// 等至少 3 条完整 WS 消息（type=4 结尾）
		await s3.waitFrames(() => s3.frames.filter((f) => f.type === 4).length >= 3);

		// 按帧协议组装出每条 WS 下行消息，验证全部遵循先 type=2 数据帧后 type=4("0") 结束帧
		const wsMessages: string[] = [];
		let acc: Buffer[] = [];
		for (const f of s3.frames) {
			if (f.type === 2) acc.push(f.data);
			else if (f.type === 4) {
				expect(f.data.toString("utf8")).toBe("0");
				wsMessages.push(Buffer.concat(acc).toString("utf8"));
				acc = [];
			}
		}

		expect(wsMessages).toContain(READONLY_WS_REFUSAL_NOTICE);
		expect(receivedWsMsgs.map((m) => m.type)).toEqual(["hello", "get_state"]);
		expect(String(receivedWsMsgs[0]?.clientId)).toMatch(/^ro-[a-f0-9]{20}$/);
		expect(receivedWsMsgs[0]?.resumeClientId).toBeUndefined();
	});

	it("P2P 网关层：full 模式隧道访问被屏蔽的 /api/remote-access/* 返回标准 HTTP 403 JSON 而非断开流", async () => {
		const backend = createServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", () => resolve()));
		cleanups.push(async () => {
			await new Promise<void>((resolve) => backend.close(() => resolve()));
		});
		const backendPort = (backend.address() as AddressInfo).port;
		const lan = createDeviceLanServer({ localOrigin: `http://127.0.0.1:${backendPort}` });
		cleanups.push(() => lan.close());
		const grant = await lan.issueGrant({ loopbackOnly: true });
		expect(grant).toBeTruthy();
		const connection = await probeDeviceTunnel(grant!, grant!.port, { timeoutMs: 3000 });
		expect(connection).toBeTruthy();
		cleanups.push(() => connection!.close());

		const gateway = await createBrowserPeerGateway(connection!, {
			scope: "tunnel",
			accessMode: "full",
		});
		cleanups.push(() => gateway.close());

		function encodeFrame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
			const header = Buffer.allocUnsafe(5);
			header[0] = type;
			header.writeUInt32BE(payload.length, 1);
			return Buffer.concat([header, payload]);
		}

		const frames: Array<{ type: number; data: Buffer }> = [];
		const socket = createConnection({ host: "127.0.0.1", port: gateway.port });
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", () => resolve());
			socket.once("error", reject);
		});
		cleanups.push(() => {
			socket.destroy();
		});
		let buf: Buffer = Buffer.alloc(0);
		socket.on("data", (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			while (buf.length >= 5) {
				const type = buf[0];
				const len = buf.readUInt32BE(1);
				if (buf.length < 5 + len) break;
				frames.push({ type, data: buf.subarray(5, 5 + len) });
				buf = buf.subarray(5 + len);
			}
		});
		socket.write(
			encodeFrame(
				0,
				Buffer.from(
					JSON.stringify({
						key: gateway.key,
						kind: "http",
						method: "GET",
						path: "/api/remote-access/status",
						headers: {},
					}),
				),
			),
		);
		socket.write(encodeFrame(3));

		const start = Date.now();
		while (!frames.some((f) => f.type === 3) && Date.now() - start < 5000) {
			await new Promise((r) => setTimeout(r, 15));
		}
		const head = JSON.parse(frames.find((f) => f.type === 1)!.data.toString("utf8")) as { status: number };
		const body = Buffer.concat(frames.filter((f) => f.type === 2).map((f) => f.data)).toString("utf8");
		expect(head.status).toBe(403);
		expect(JSON.parse(body)).toMatchObject({
			error: "tunnel_path_forbidden",
			code: "tunnel_path_forbidden",
		});
	});

	it("READONLY_HTTP_ERROR_BODY 与 tunnel_owner 只读档位语义一致", () => {
		expect(JSON.parse(READONLY_HTTP_ERROR_BODY)).toMatchObject({
			error: "tunnel_readonly",
			code: "tunnel_readonly",
		});
		expect(isTunnelHttpAllowed("/api/device-center/bot-panel", "GET", "full", "tunnel_owner")).toBe(true);
		expect(isTunnelHttpAllowed("/api/device-center/bot-drafts", "POST", "full", "tunnel_owner")).toBe(true);
		expect(isTunnelHttpAllowed("/api/device-center/bot-panel", "GET", "readonly", "tunnel_owner")).toBe(true);
		expect(isTunnelHttpAllowed("/api/device-center/bot-drafts", "POST", "readonly", "tunnel_owner")).toBe(false);
		expect(isTunnelHttpAllowed("/api/device-center/bot-panel", "GET", "full", "tunnel")).toBe(false);
	});

	it("cleanHeaders 剥离外部伪造的 x-pi-internal-* 内部回环头", () => {
		const cleaned = cleanHeaders({
			"x-pi-internal-loopback": "forged",
			"X-Pi-Internal-Extra": "forged",
			accept: "application/json",
		});
		expect(cleaned).toEqual({ accept: "application/json" });
	});
});
