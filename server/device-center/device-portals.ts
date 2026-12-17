import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { openVersionedDoc, StorageBlockedError, type VersionedDoc } from "../versioned-doc.js";

export interface DevicePortal {
	deviceId: string;
	accountId: string;
	port?: number;
	alias?: string;
}
interface Allocation extends DevicePortal {
	pathAccess?: boolean;
	retired: boolean;
}
interface Registry {
	version: 1;
	publicUrl: string;
	ports: number[];
	allocations: Allocation[];
}
const RESERVED = new Set([
	"api",
	"ws",
	"device-connect",
	"assets",
	"auth",
	"login",
	"logout",
	"register",
	"devices",
	"rooms",
	"desktop",
	"health",
	"favicon",
	"robots",
	"static",
	"open",
	"portal",
	"portals",
	"device",
	"device-open",
]);
function fail(status: number, message: string): never {
	throw Object.assign(new Error(message), { status });
}
function validPort(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}
function validAlias(value: unknown): value is string {
	return typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(value) && !RESERVED.has(value);
}
function validId(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
}
export function parsePortalPorts(value: string | undefined): number[] {
	if (value === undefined || value.trim() === "") return [];
	const parts = value.split(",").map((part) => part.trim());
	if (parts.some((part) => !/^[1-9][0-9]{0,4}$/.test(part))) fail(400, "Invalid portal ports");
	const ports = parts.map(Number);
	if (ports.some((port) => !validPort(port)) || new Set(ports).size !== ports.length) fail(400, "Invalid portal ports");
	return ports;
}

/** 校验磁盘上的 registry；版本号已由 versioned-doc 判定，这里只核对配置绑定与形状。 */
function parseRegistry(document: Record<string, unknown>, publicUrl: string, pool: number[]): Registry | null {
	if (
		document.publicUrl !== publicUrl ||
		!Array.isArray(document.ports) ||
		JSON.stringify(document.ports) !== JSON.stringify(pool) ||
		!Array.isArray(document.allocations)
	)
		return null;
	const state = document as unknown as Registry;
	const devices = new Set<string>();
	const usedPorts = new Set<number>();
	const aliases = new Set<string>();
	for (const entry of state.allocations) {
		if (
			!entry ||
			!validId(entry.deviceId) ||
			!validId(entry.accountId) ||
			(entry.pathAccess !== undefined && typeof entry.pathAccess !== "boolean") ||
			(entry.port === undefined
				? entry.pathAccess !== true
				: !validPort(entry.port) || !pool.includes(entry.port) || usedPorts.has(entry.port)) ||
			typeof entry.retired !== "boolean" ||
			devices.has(entry.deviceId) ||
			(entry.alias !== undefined && (!validAlias(entry.alias) || entry.retired || aliases.has(entry.alias)))
		)
			return null;
		devices.add(entry.deviceId);
		if (entry.port !== undefined) usedPorts.add(entry.port);
		if (entry.alias !== undefined) aliases.add(entry.alias);
	}
	return state;
}

export class DevicePortals {
	private queue: Promise<unknown> = Promise.resolve();
	private constructor(
		private readonly path: string,
		private state: Registry,
		private readonly pathAccess: boolean,
		private readonly doc: VersionedDoc<Registry>,
	) {}

	static async open(
		dataDir: string,
		publicUrl: string,
		ports: number[],
		options: { pathAccess?: boolean } = {},
	): Promise<DevicePortals> {
		let url: URL;
		try {
			url = new URL(publicUrl);
		} catch {
			return fail(400, "Invalid portal public origin");
		}
		if (
			!["http:", "https:"].includes(url.protocol) ||
			url.username ||
			Reflect.get(url, "pass" + "word") ||
			url.pathname !== "/" ||
			url.search ||
			url.hash
		)
			fail(400, "Invalid portal public origin");
		publicUrl = url.origin;
		if (!Array.isArray(ports) || ports.some((port) => !validPort(port)) || new Set(ports).size !== ports.length)
			fail(400, "Invalid portal ports");
		const pool = [...ports].sort((a, b) => a - b);
		const hubPort = Number(url.port || (url.protocol === "https:" ? 443 : 80));
		if (pool.includes(hubPort)) fail(400, "Portal port overlaps hub origin");
		const path = join(dataDir, "device-portals.json");
		const doc = openVersionedDoc<Registry>({
			file: path,
			label: "device-portals",
			versions: [1],
			// 损坏与配置不匹配都必须保持原文件不动并拒绝启动（见 device-center-portals.test.ts）。
			quarantineDamaged: false,
			parse: (document) => parseRegistry(document, publicUrl, pool),
			serialize: (state) => ({
				publicUrl: state.publicUrl,
				ports: state.ports,
				allocations: state.allocations,
			}),
			empty: () => ({ version: 1, publicUrl, ports: pool, allocations: [] }),
		});
		const state = doc.read();
		if (doc.state === "foreign" || doc.state === "damaged") {
			throw new StorageBlockedError(path, doc.state, "Portal registry is malformed or configuration does not match");
		}
		const absent = doc.state === "absent";
		const registry = new DevicePortals(path, state, options.pathAccess === true, doc);
		if (absent) await registry.persist(state);
		return registry;
	}

	getOrigin(deviceId: string): string | undefined {
		const entry = this.state.allocations.find((item) => item.deviceId === deviceId && !item.retired);
		if (!entry) return undefined;
		if (this.pathAccess) return `${this.state.publicUrl}/device/${encodeURIComponent(deviceId)}/`;
		if (entry.port === undefined) return undefined;
		const url = new URL(this.state.publicUrl);
		url.port = String(entry.port);
		return url.origin;
	}
	getAlias(deviceId: string): string | undefined {
		return this.state.allocations.find((item) => item.deviceId === deviceId && !item.retired)?.alias;
	}
	resolveAlias(alias: string): { deviceId: string; accountId: string } | undefined {
		const entry = this.state.allocations.find((item) => !item.retired && item.alias === alias);
		return entry ? { deviceId: entry.deviceId, accountId: entry.accountId } : undefined;
	}
	origins(): ReadonlyMap<string, string> {
		const origins = new Map<string, string>();
		if (this.pathAccess) return origins;
		for (const entry of this.state.allocations) {
			const origin = this.getOrigin(entry.deviceId);
			if (origin) origins.set(entry.deviceId, origin);
		}
		return origins;
	}

	async assign(deviceId: string, accountId: string, alias?: string): Promise<DevicePortal> {
		return this.serialize(async () => {
			if (!validId(deviceId) || !validId(accountId) || (alias !== undefined && !validAlias(alias)))
				fail(400, "Invalid portal assignment");
			const draft = structuredClone(this.state);
			let entry = draft.allocations.find((item) => item.deviceId === deviceId);
			if (entry && entry.accountId !== accountId) fail(409, "Portal unavailable");
			if (alias !== undefined && draft.allocations.some((item) => item.deviceId !== deviceId && item.alias === alias))
				fail(409, "Portal unavailable");
			if (!entry) {
				entry = { deviceId, accountId, retired: false };
				draft.allocations.push(entry);
			}
			if (this.pathAccess) {
				if (entry.port === undefined) entry.pathAccess = true;
			} else if (entry.port === undefined) {
				const port = draft.ports.find((port) => !draft.allocations.some((item) => item.port === port));
				if (port === undefined) fail(409, "Portal unavailable");
				entry.port = port;
				delete entry.pathAccess;
			}
			entry.retired = false;
			if (alias !== undefined) entry.alias = alias;
			await this.persist(draft);
			this.state = draft;
			return {
				deviceId: entry.deviceId,
				accountId: entry.accountId,
				...(entry.port === undefined ? {} : { port: entry.port }),
				...(entry.alias === undefined ? {} : { alias: entry.alias }),
			};
		});
	}
	async retire(deviceId: string): Promise<void> {
		await this.serialize(async () => {
			if (!validId(deviceId)) fail(400, "Invalid deviceId");
			const draft = structuredClone(this.state);
			const entry = draft.allocations.find((item) => item.deviceId === deviceId);
			if (!entry || entry.retired) return;
			entry.retired = true;
			delete entry.alias;
			await this.persist(draft);
			this.state = draft;
		});
	}
	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.queue.then(operation);
		this.queue = result.catch(() => {});
		return result;
	}
	private async persist(state: Registry): Promise<void> {
		await this.doc.write(state);
		// 写入原语默认 0644；registry 含设备归属与别名，落盘后保持 0600（与旧实现一致）。
		await chmod(this.path, 0o600);
	}
}
