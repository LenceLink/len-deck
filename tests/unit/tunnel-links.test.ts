import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
	AllowAllEntitlementGate,
	DEFAULT_TUNNEL_LIMITS,
	deriveManagedDeviceId,
	isValidManagedClientKey,
	managedOwnerScope,
	type TunnelEntitlementDecision,
	type TunnelEntitlementGate,
} from "../../server/device-center/tunnel-entitlement.js";
import { hashTunnelToken, TunnelLinkManager } from "../../server/device-center/tunnel-links.js";

const tempDirs: string[] = [];
function makeTempDir() {
	const dir = mkdtempSync(join(tmpdir(), "len-tunnel-links-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("tunnel-entitlement & TunnelLinkManager", () => {
	it("deriveManagedDeviceId 确定性派生且满足合法路由 deviceId 正则", () => {
		const clientKey = "ck_abcdef0123456789ABCDEF";
		expect(isValidManagedClientKey(clientKey)).toBe(true);
		expect(isValidManagedClientKey("short")).toBe(false);
		expect(isValidManagedClientKey("bad:char:1234567890123456")).toBe(false);

		const id1 = deriveManagedDeviceId(clientKey);
		const id2 = deriveManagedDeviceId(clientKey);
		expect(id1).toBe(id2);
		expect(id1).toMatch(/^t-[a-f0-9]{24}$/);
		expect(id1).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
		expect(managedOwnerScope(clientKey)).toBe(`managed:${clientKey}`);
	});

	it("SQLite WAL 持久化重启恢复且永不落盘明文 linkToken", async () => {
		const dir = makeTempDir();
		const clientKey = "client-key-persist-1234567890";
		const deviceId = deriveManagedDeviceId(clientKey);
		const ownerScope = managedOwnerScope(clientKey);

		const mgr1 = new TunnelLinkManager({ dataDir: dir });
		const created = await mgr1.createLink({
			ownerScope,
			deviceId,
			ttlMode: "follow_entitlement",
			passcode: "654321",
		});
		expect(created.ok).toBe(true);
		if (!created.ok) throw new Error("unexpected");
		expect(created.token).toBeTruthy();
		const rawToken = created.token!;
		mgr1.close();

		// 核对 SQLite 中仅存 token_hash，无明文 token
		const db = new DatabaseSync(join(dir, "tunnel.db"));
		const row = db
			.prepare("SELECT id, token_hash, passcode_hash FROM tunnel_links WHERE id = ?")
			.get(created.link.id) as {
			id: string;
			token_hash: string;
			passcode_hash: string;
		};
		db.close();
		expect(row.token_hash).toBe(hashTunnelToken(rawToken));
		expect(row.token_hash).not.toBe(rawToken);
		expect(row.passcode_hash).toContain("scrypt:");

		// 重启重新加载后仍能通过原 token 校验
		const mgr2 = new TunnelLinkManager({ dataDir: dir });
		const inspected = await mgr2.inspectToken(rawToken, () => true);
		expect(inspected.state).toBe("ready");
		expect(inspected.requiresPasscode).toBe(true);
		const redeemed = await mgr2.verifyRedeem({
			linkToken: rawToken,
			passcode: "654321",
			remoteIp: "203.0.113.10",
			isDeviceOnline: () => true,
		});
		expect(redeemed.ok).toBe(true);
		mgr2.close();
	});

	it("口令失败限速（8次拦截）与正确口令清零、并发上限拦截", async () => {
		let now = 1_700_000_000_000;
		const mgr = new TunnelLinkManager({ dbPath: ":memory:", now: () => now });
		const clientKey = "client-key-rate-1234567890";
		const deviceId = deriveManagedDeviceId(clientKey);
		const ownerScope = managedOwnerScope(clientKey);

		const created = await mgr.createLink({
			ownerScope,
			deviceId,
			passcode: "998877",
			maxSessions: 1,
		});
		if (!created.ok) throw new Error("unexpected");
		const token = created.token!;

		// 连续 7 次错误返回 401，第 8 次触发 429
		for (let i = 0; i < 7; i++) {
			const res = await mgr.verifyRedeem({
				linkToken: token,
				passcode: "000000",
				remoteIp: "198.51.100.7",
				isDeviceOnline: () => true,
			});
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.reason).toBe("passcode_invalid");
		}
		const blocked = await mgr.verifyRedeem({
			linkToken: token,
			passcode: "000000",
			remoteIp: "198.51.100.7",
			isDeviceOnline: () => true,
		});
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) expect(blocked.reason).toBe("rate_limited");

		// 另一 IP 不受影响，输对一次后 verifyRedeem 已在同步临界区原子占满 1 个名额，第 2 人被 session_limit 拒绝
		const ok1 = await mgr.verifyRedeem({
			linkToken: token,
			passcode: "998877",
			remoteIp: "198.51.100.8",
			isDeviceOnline: () => true,
		});
		expect(ok1.ok).toBe(true);
		if (!ok1.ok) throw new Error("unexpected");

		const over = await mgr.verifyRedeem({
			linkToken: token,
			passcode: "998877",
			remoteIp: "198.51.100.9",
			isDeviceOnline: () => true,
		});
		expect(over.ok).toBe(false);
		if (!over.ok) expect(over.reason).toBe("session_limit");

		// 窗口期过后释放原原子占位 cap，原被限速 IP 恢复且正确口令清零失败计数
		now += 61_000;
		mgr.unregisterCapability(ok1.capabilityToken);
		const recovered = await mgr.verifyRedeem({
			linkToken: token,
			passcode: "998877",
			remoteIp: "198.51.100.7",
			isDeviceOnline: () => true,
		});
		expect(recovered.ok).toBe(true);
		if (recovered.ok) mgr.unregisterCapability(recovered.capabilityToken);

		// 回归 P1-3：并发 redeem 严格不突破 maxSessions=1（无 TOCTOU）
		const concurrent = await Promise.all([
			mgr.verifyRedeem({ linkToken: token, passcode: "998877", remoteIp: "198.51.100.11", isDeviceOnline: () => true }),
			mgr.verifyRedeem({ linkToken: token, passcode: "998877", remoteIp: "198.51.100.12", isDeviceOnline: () => true }),
			mgr.verifyRedeem({ linkToken: token, passcode: "998877", remoteIp: "198.51.100.13", isDeviceOnline: () => true }),
		]);
		expect(concurrent.filter((r) => r.ok).length).toBe(1);
		expect(concurrent.filter((r) => !r.ok && r.reason === "session_limit").length).toBe(2);
		mgr.close();
	});

	it("rotateLink 单事务永久作废旧链并级联吊销旧 capability，新链无损生效", async () => {
		const revokedCalls: Array<{ linkId: string; caps: string[]; reason: string }> = [];
		const mgr = new TunnelLinkManager({
			dbPath: ":memory:",
			onRevokeCapabilities: (linkId, _deviceId, caps, reason) => {
				revokedCalls.push({ linkId, caps, reason });
			},
		});
		const clientKey = "client-key-rotate-1234567890";
		const deviceId = deriveManagedDeviceId(clientKey);
		const ownerScope = managedOwnerScope(clientKey);

		const created = await mgr.createLink({ ownerScope, deviceId });
		if (!created.ok) throw new Error("unexpected");
		const oldToken = created.token!;
		mgr.registerCapability(created.link.id, "cap-old-1");
		mgr.registerCapability(created.link.id, "cap-old-2");
		expect(mgr.isCapabilityActiveSync("cap-old-1")).toBe(true);

		const rotated = await mgr.rotateLink({
			ownerScope,
			deviceId,
			linkId: created.link.id,
		});
		expect(rotated.ok).toBe(true);
		if (!rotated.ok) throw new Error("unexpected");
		expect(rotated.token).toBeTruthy();
		expect(rotated.token).not.toBe(oldToken);
		expect(revokedCalls).toHaveLength(1);
		expect(revokedCalls[0].linkId).toBe(created.link.id);
		expect(revokedCalls[0].caps.sort()).toEqual(["cap-old-1", "cap-old-2"]);
		expect(mgr.isCapabilityActiveSync("cap-old-1")).toBe(false);

		// 旧链永久作废，不可再兑换
		const oldInspect = await mgr.inspectToken(oldToken, () => true);
		expect(oldInspect.state).toBe("revoked");
		// 新链可用
		const newInspect = await mgr.inspectToken(rotated.token!, () => true);
		expect(newInspect.state).toBe("ready");
		mgr.close();
	});

	it("权益到期实时派生 paused_expired（不依赖轮询），续费后原固定链自动复活", async () => {
		let now = 1_700_000_000_000;
		let expiresAt = now + 60_000;
		const dynamicGate: TunnelEntitlementGate = {
			async checkConnect(): Promise<TunnelEntitlementDecision> {
				const allowed = now < expiresAt;
				return {
					allowed,
					reason: allowed ? "ok" : "license_expired",
					expiresAt,
					plan: "monthly",
					limits: DEFAULT_TUNNEL_LIMITS,
				};
			},
			async checkCreateLink(): Promise<TunnelEntitlementDecision> {
				return this.checkConnect({ clientKeyId: "" });
			},
			async checkRuntime(): Promise<TunnelEntitlementDecision> {
				return this.checkConnect({ clientKeyId: "" });
			},
		};

		const mgr = new TunnelLinkManager({
			dbPath: ":memory:",
			entitlementGate: dynamicGate,
			now: () => now,
		});
		const clientKey = "client-key-renew-1234567890";
		const deviceId = deriveManagedDeviceId(clientKey);
		const ownerScope = managedOwnerScope(clientKey);

		const created = await mgr.createLink({ ownerScope, deviceId, ttlMode: "follow_entitlement" });
		if (!created.ok) throw new Error("unexpected");
		const fixedToken = created.token!;
		mgr.registerCapability(created.link.id, "cap-live");
		expect(mgr.isCapabilityActiveSync("cap-live")).toBe(true);

		// 时间跨过 expiresAt：未经巡检，热路径和 GET / POST 均立刻判定到期冻结
		now = expiresAt + 5_000;
		expect(mgr.isCapabilityActiveSync("cap-live")).toBe(false);
		const expiredInspect = await mgr.inspectToken(fixedToken, () => true);
		expect(expiredInspect.state).toBe("paused_expired");
		const expiredRedeem = await mgr.verifyRedeem({
			linkToken: fixedToken,
			remoteIp: "198.51.100.20",
			isDeviceOnline: () => true,
		});
		expect(expiredRedeem.ok).toBe(false);
		if (!expiredRedeem.ok) expect(expiredRedeem.reason).toBe("paused_expired");

		// 续费后，原固定链接自动复活，无需更换 URL
		expiresAt = now + 30 * 24 * 60 * 60_000;
		const revivedInspect = await mgr.inspectToken(fixedToken, () => true);
		expect(revivedInspect.state).toBe("ready");
		const revivedRedeem = await mgr.verifyRedeem({
			linkToken: fixedToken,
			remoteIp: "198.51.100.20",
			isDeviceOnline: () => true,
		});
		expect(revivedRedeem.ok).toBe(true);
		mgr.close();
	});

	it("AllowAllEntitlementGate 默认放行并返回配额；无活跃 cap 时 sweepActiveEntitlements 仍能检出到期在线设备", async () => {
		const gate = new AllowAllEntitlementGate({ maxActiveLinks: 3 });
		const decision = await gate.checkConnect();
		expect(decision.allowed).toBe(true);
		expect(decision.plan).toBe("free");
		expect(decision.limits.maxActiveLinks).toBe(3);

		// 回归 P1-1：即便没有活跃访客 capability，到期在线设备也必须被 sweepActiveEntitlements 检出以便关闭设备 WS
		const expiredGate: TunnelEntitlementGate = {
			async checkConnect() {
				return { allowed: false, reason: "license_expired", limits: DEFAULT_TUNNEL_LIMITS };
			},
			async checkCreateLink() {
				return { allowed: true, reason: "ok", limits: DEFAULT_TUNNEL_LIMITS };
			},
			async checkRuntime() {
				return { allowed: false, reason: "license_expired", limits: DEFAULT_TUNNEL_LIMITS };
			},
		};
		const mgr = new TunnelLinkManager({ dbPath: ":memory:", entitlementGate: expiredGate });
		const devId = deriveManagedDeviceId("sweep-online-client-key-0123456");
		const scope = managedOwnerScope("sweep-online-client-key-0123456");
		const swept = await mgr.sweepActiveEntitlements([{ deviceId: devId, ownerScope: scope }]);
		expect(swept).toEqual([{ deviceId: devId, ownerScope: scope, reason: "license_expired" }]);
		mgr.close();
	});

	it("固定链接禁止撤销，临时链接允许正常撤销并级联断开 capability", async () => {
		const mgr = new TunnelLinkManager({ dbPath: ":memory:" });
		const clientKey = "client-key-revoke-guard-123456";
		const deviceId = deriveManagedDeviceId(clientKey);
		const ownerScope = managedOwnerScope(clientKey);

		const fixed = await mgr.createLink({ ownerScope, deviceId, ttlMode: "follow_entitlement" });
		if (!fixed.ok) throw new Error("unexpected");
		mgr.registerCapability(fixed.link.id, "cap-fixed");

		const fixedRevoke = mgr.revokeLink(ownerScope, deviceId, fixed.link.id);
		expect(fixedRevoke.ok).toBe(false);
		expect(fixedRevoke.error).toBe("fixed_link_cannot_revoke");
		expect(fixedRevoke.revokedCapabilities).toEqual([]);
		expect(mgr.isCapabilityActiveSync("cap-fixed")).toBe(true);

		const temp = await mgr.createLink({ ownerScope, deviceId, ttlMode: "fixed_duration", ttlMs: 60_000 });
		if (!temp.ok) throw new Error("unexpected");
		mgr.registerCapability(temp.link.id, "cap-temp");

		// 新生成的临时链接不应排在固定链接前面
		const listed = mgr.listDeviceLinks(ownerScope, deviceId);
		expect(listed.map((item) => item.id)).toEqual([fixed.link.id, temp.link.id]);

		const tempRevoke = mgr.revokeLink(ownerScope, deviceId, temp.link.id);
		expect(tempRevoke.ok).toBe(true);
		expect(tempRevoke.revokedCapabilities).toEqual(["cap-temp"]);
		expect(mgr.isCapabilityActiveSync("cap-temp")).toBe(false);
		mgr.close();
	});
});
