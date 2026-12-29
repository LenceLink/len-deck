import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { createDeviceHub } from "./hub.js";
import { createDeviceRelay } from "./relay.js";
import { renderDeviceHubPage } from "./hub-page.js";
import { installDeviceTransfers } from "./transfers.js";
import { createServer, type Server } from "node:http";
import { DevicePortals, parsePortalPorts } from "./device-portals.js";
import { randomUUID } from "node:crypto";
import { getPkgRoot } from "../pkg-info.js";
import { readFile } from "node:fs/promises";
import { createHubUpgradeManager } from "./hub-upgrade.js";
import { AllowAllEntitlementGate, type TunnelEntitlementGate } from "./tunnel-entitlement.js";
import { TunnelLinkManager } from "./tunnel-links.js";

export async function startDeviceHub(env: NodeJS.ProcessEnv = process.env) {
	const pkgRoot = env.PI_DEVICE_HUB_PACKAGE_ROOT ?? getPkgRoot();
	const version = (JSON.parse(await readFile(join(pkgRoot, "package.json"), "utf8")) as { version: string }).version;
	const publicUrl = env.PI_DEVICE_HUB_PUBLIC_URL;
	const legacyOrigins = JSON.parse(env.PI_DEVICE_HUB_LEGACY_ORIGINS || "[]") as string[];
	const deviceDomain = env.PI_DEVICE_HUB_DEVICE_DOMAIN || undefined;
	const pathAccess = env.PI_DEVICE_HUB_PATH_ACCESS !== "0";
	const managedTunnel = env.PI_DEVICE_HUB_MANAGED_TUNNEL === "1";
	if (!publicUrl) throw new Error("Set PI_DEVICE_HUB_PUBLIC_URL; see docs/device-center.md");
	const port = Number(env.PI_DEVICE_HUB_PORT ?? 8790);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid hub port");
	const dataDir = resolve(env.PI_DEVICE_HUB_DATA_DIR ?? join(homedir(), ".pi-device-hub"));
	// 托管中继独立轻量模式：不启账号/群组/Bot，只提供 /tunnel-connect、/t/<token>、中转与 /__browser_p2p
	if (managedTunnel) {
		return await startManagedTunnelRelay({
			publicUrl,
			legacyOrigins,
			port,
			host: env.PI_DEVICE_HUB_HOST ?? "127.0.0.1",
			dataDir,
			version,
		});
	}
	const portalPorts = parsePortalPorts(env.PI_DEVICE_HUB_PORTAL_PORTS);
	if (
		portalPorts.includes(port) ||
		portalPorts.includes(Number(new URL(publicUrl).port || (new URL(publicUrl).protocol === "https:" ? 443 : 80)))
	)
		throw new Error("Portal port must differ from hub port");
	const portals = await DevicePortals.open(dataDir, publicUrl, portalPorts, { pathAccess });
	const portalServers: Server[] = [];
	let relay: ReturnType<typeof createDeviceRelay> | undefined;
	const hub = await createDeviceHub({
		dataDir: resolve(env.PI_DEVICE_HUB_DATA_DIR ?? join(homedir(), ".pi-device-hub")),
		publicUrl,
		legacyOrigins,
		deviceDomain,
		pathAccess,
		portals,
		allowRegistration: env.PI_DEVICE_HUB_ALLOW_REGISTRATION === "1",
		upgradeManager: createHubUpgradeManager({
			dataDir,
			instanceId: env.PI_DEVICE_HUB_INSTANCE_ID,
			serviceConfigPath: env.PI_DEVICE_HUB_SERVICE_CONFIG,
			version,
			bootId: env.PI_DEVICE_HUB_BOOT_ID ?? randomUUID(),
			workerPath: join(pkgRoot, "bin", "hub-upgrade.mjs"),
		}),
		isOnline: (id) => relay?.isOnline(id) ?? false,
		onTask: (id, task) => {
			if (!relay?.sendTask(id, task)) throw new Error("Device unavailable; task was not delivered");
		},
		onRevoke: (id) => {
			relay?.revoke(id);
		},
	});
	relay = createDeviceRelay({
		server: hub.server,
		publicUrl,
		legacyOrigins,
		deviceDomain,
		deviceOrigins: () => portals.origins(),
		pathAccess,
		authenticateDevice: (id, credential) => hub.store.authenticateDevice(id, credential),
		getAccount: (req) => hub.getRelayAccount(req),
		ownsDevice: (accountId, id) => hub.store.getDeviceOwner(id) === accountId,
		getDeviceIds: (accountId) =>
			hub.store
				.snapshot()
				.devices.filter((device) => device.accountId === accountId)
				.map((device) => device.id),
		getDeviceName: (id) => hub.store.getDevice(id)?.name,
		getDeviceRemark: (id) => hub.store.getDevice(id)?.remark,
		onTaskEvent: (id, event) => hub.acceptTaskEvent(id, event),
		onDeviceConnect: async (id) => {
			await Promise.all([hub.resumeQueuedTasks(id), hub.reconcilePendingPublications(id)]);
		},
		onTaskInteractions: (id, event) => hub.acceptInteractions(id, event),
		onTaskProgress: (id, event) => hub.acceptTaskProgress(id, event),
		onTaskToolLifecycle: (id, frame) => hub.acceptTaskToolLifecycle(id, frame),
		onTaskPlanReady: (id, frame) => hub.acceptTaskPlanReady(id, frame),
		onTaskClaim: (id, claim) => hub.claimTask(id, claim),
		onTaskLeaseRenew: (id, renew) => hub.renewTaskLease(id, renew),
		onTaskDisconnect: (id, taskId, attemptId) => hub.onTaskDisconnect(id, taskId, attemptId),
	});
	hub.setRelay(relay);
	const transfers = await installDeviceTransfers({
		app: hub.app,
		hub,
		dataDir: resolve(env.PI_DEVICE_HUB_DATA_DIR ?? join(homedir(), ".pi-device-hub")),
		relay,
	});
	hub.app.get("/", (_req, res) => {
		res.setHeader(
			"Content-Security-Policy",
			"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
		);
		res.setHeader("Cache-Control", "no-store");
		res.type("html").send(renderDeviceHubPage());
	});
	const closePortals = async () => {
		await Promise.all(
			portalServers.map(
				(server) =>
					new Promise<void>((done) => {
						server.closeAllConnections();
						if (!server.listening) return done();
						server.close(() => done());
					}),
			),
		);
	};
	try {
		for (const portalPort of pathAccess ? [] : portalPorts) {
			const server = createServer((req, res) => {
				if (
					req.headers.host !==
						new URL(`${new URL(publicUrl).protocol}//${new URL(publicUrl).hostname}:${portalPort}`).host ||
					!relay?.handleRequest(req, res)
				)
					res.writeHead(403).end();
			});
			server.on("upgrade", (req, socket, head) => {
				if (
					req.headers.host !==
					new URL(`${new URL(publicUrl).protocol}//${new URL(publicUrl).hostname}:${portalPort}`).host
				)
					return socket.destroy();
				relay!.handleUpgrade(req, socket, head);
			});
			portalServers.push(server);
			await listen(server, portalPort);
		}
		await listen(hub.server, port);
	} catch (error) {
		await transfers.close();
		relay.close();
		await closePortals();
		await hub.close();
		throw error;
	}
	function listen(server: Server, listenPort: number) {
		return new Promise<void>((done, reject) => {
			server.once("error", reject);
			server.listen(listenPort, env.PI_DEVICE_HUB_HOST ?? "127.0.0.1", () => {
				server.off("error", reject);
				done();
			});
		});
	}
	console.log(
		`[device-hub] ${publicUrl} (listen ${port}; registration ${env.PI_DEVICE_HUB_ALLOW_REGISTRATION === "1" ? "enabled" : "disabled"})`,
	);
	return {
		...hub,
		portals,
		async close() {
			await transfers.close();
			relay?.close();
			await closePortals();
			await hub.close();
		},
	};
}

export interface ManagedTunnelRelayOptions {
	publicUrl: string;
	legacyOrigins?: string[];
	port: number;
	host?: string;
	dataDir: string;
	version?: string;
	entitlementGate?: TunnelEntitlementGate;
}

/**
 * 启动独立轻量托管中继节点（PI_DEVICE_HUB_MANAGED_TUNNEL=1）。
 * 仅提供 /tunnel-connect、/t/<token>、单端口中转与 /__browser_p2p 信令，不耦合账号与群组业务。
 */
export async function startManagedTunnelRelay(options: ManagedTunnelRelayOptions) {
	const entitlementGate = options.entitlementGate ?? new AllowAllEntitlementGate();
	let relay: ReturnType<typeof createDeviceRelay> | undefined;
	const tunnelLinks = new TunnelLinkManager({
		dataDir: options.dataDir,
		entitlementGate,
		onRevokeCapabilities: (linkId, deviceId, caps) => {
			relay?.revokeTunnelLink(deviceId, linkId, caps);
		},
		onRoutesChanged: (deviceId) => {
			relay?.pushTunnelRoutes(deviceId);
		},
	});
	const server = createServer((req, res) => {
		const pathname = (req.url || "/").split("?")[0];
		if (req.method === "GET" && pathname === "/api/health") {
			res
				.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
				.end(JSON.stringify({ ok: true, mode: "managed-tunnel", version: options.version ?? "unknown" }));
			return;
		}
		if (relay?.handleRequest(req, res)) return;
		if (req.method === "GET" && pathname === "/") {
			res
				.writeHead(200, {
					"content-type": "text/plain; charset=utf-8",
					"cache-control": "no-store",
					"x-content-type-options": "nosniff",
				})
				.end("LenDeck Managed Tunnel Relay");
			return;
		}
		res.writeHead(404).end();
	});
	relay = createDeviceRelay({
		server,
		publicUrl: options.publicUrl,
		legacyOrigins: options.legacyOrigins,
		pathAccess: true,
		managedTunnel: true,
		tunnelLinks,
		entitlementGate,
		authenticateDevice: () => false,
		getAccount: () => null,
		ownsDevice: () => false,
	});
	await new Promise<void>((done, reject) => {
		server.once("error", reject);
		server.listen(options.port, options.host ?? "127.0.0.1", () => {
			server.off("error", reject);
			done();
		});
	});
	const address = server.address();
	const actualPort = typeof address === "object" && address ? address.port : options.port;
	console.log(`[tunnel-relay] ${options.publicUrl} (listen ${options.host ?? "127.0.0.1"}:${actualPort})`);
	return {
		server,
		relay,
		tunnelLinks,
		port: actualPort,
		async close() {
			relay?.close();
			tunnelLinks.close();
			await new Promise<void>((done) => {
				server.closeAllConnections();
				if (!server.listening) return done();
				server.close(() => done());
			});
		},
	};
}
