// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const requestJsonMock = vi.fn();

vi.mock("../../web/src/api-client.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../web/src/api-client.js")>();
	return {
		...actual,
		requestJson: (...args: unknown[]) => requestJsonMock(...args),
	};
});

import { ApiError } from "../../web/src/api-client.js";
import {
	canRevokeRemoteAccessLink,
	createRemoteAccessLink,
	disableRemoteAccess,
	enableRemoteAccess,
	fetchRemoteAccessStatus,
	findPrimaryRemoteAccessLink,
	formatRemoteAccessTime,
	isRemoteAccessEntitlementRestricted,
	isRemoteAccessForbiddenError,
	isRemoteAccessLinkPausedExpired,
	remoteAccessAccessModeLabelKey,
	remoteAccessAccessModeTone,
	remoteAccessConnectionLabelKey,
	remoteAccessConnectionTone,
	remoteAccessErrorMessage,
	remoteAccessLinkStatusLabelKey,
	remoteAccessRouteLabelKey,
	remoteAccessRouteTone,
	revokeRemoteAccessLink,
	rotateRemoteAccessLink,
	sortRemoteAccessLinks,
	totalRemoteAccessSessions,
	updateRemoteAccessConfig,
	type RemoteAccessStatus,
	type RemoteAccessTunnelLinkView,
} from "../../web/src/remote-access.js";
import { generateQrCodeDataUrl } from "../../web/src/qrcode.js";

function makeLink(overrides: Partial<RemoteAccessTunnelLinkView> = {}): RemoteAccessTunnelLinkView {
	return {
		id: "link-1",
		mode: "fixed",
		url: "https://relay.example/t/abc",
		hasPasscode: false,
		maxConcurrent: 2,
		activeSessions: 0,
		createdAt: 1_700_000_000_000,
		status: "active",
		...overrides,
	};
}

function makeStatus(overrides: Partial<RemoteAccessStatus> = {}): RemoteAccessStatus {
	return {
		enabled: true,
		relayUrl: "https://relay.example",
		deviceId: "device-1",
		clientKeyId: "key-1",
		connectionState: "connected",
		route: "p2p",
		links: [makeLink()],
		...overrides,
	};
}

beforeEach(() => {
	requestJsonMock.mockReset();
});

describe("远程访问 API 封装（全部走 requestJson）", () => {
	it("GET /api/remote-access/status", async () => {
		const status = makeStatus();
		requestJsonMock.mockResolvedValueOnce(status);
		await expect(fetchRemoteAccessStatus()).resolves.toEqual(status);
		expect(requestJsonMock).toHaveBeenCalledWith("/api/remote-access/status");
	});

	it("POST /api/remote-access/enable 默认空 body，并透传完整参数", async () => {
		const result = makeStatus();
		requestJsonMock.mockResolvedValueOnce(result);
		await expect(enableRemoteAccess()).resolves.toEqual(result);
		expect(requestJsonMock).toHaveBeenLastCalledWith("/api/remote-access/enable", {
			method: "POST",
			body: {},
		});

		const body = {
			mode: "temporary" as const,
			accessMode: "readonly" as const,
			ttlMs: 7_200_000,
			passcode: "1234",
			maxConcurrent: 3,
			relayUrl: "https://r.example",
		};
		requestJsonMock.mockResolvedValueOnce(result);
		await enableRemoteAccess(body);
		expect(requestJsonMock).toHaveBeenLastCalledWith("/api/remote-access/enable", {
			method: "POST",
			body,
		});
		expect(remoteAccessAccessModeLabelKey("readonly")).toBe("remoteAccessAccessModeReadonly");
		expect(remoteAccessAccessModeLabelKey("full")).toBe("remoteAccessAccessModeFull");
		expect(remoteAccessAccessModeLabelKey(undefined)).toBe("remoteAccessAccessModeFull");
		expect(remoteAccessAccessModeTone("readonly")).toBe("warn");
		expect(remoteAccessAccessModeTone("full")).toBe("muted");
	});

	it("POST /api/remote-access/disable", async () => {
		requestJsonMock.mockResolvedValueOnce(makeStatus({ enabled: false }));
		await disableRemoteAccess();
		expect(requestJsonMock).toHaveBeenCalledWith("/api/remote-access/disable", { method: "POST" });
	});

	it("POST /api/remote-access/links", async () => {
		const body = { mode: "temporary" as const, ttlMs: 86_400_000, passcode: "abcd" };
		const res = { link: makeLink({ id: "temp-1", mode: "temporary" }), status: makeStatus() };
		requestJsonMock.mockResolvedValueOnce(res);
		await expect(createRemoteAccessLink(body)).resolves.toEqual(res);
		expect(requestJsonMock).toHaveBeenCalledWith("/api/remote-access/links", { method: "POST", body });
	});

	it("POST /api/remote-access/links/:id/rotate 对 id 做 URL 编码，未传 body 时不带 body 字段", async () => {
		const res = { link: makeLink({ id: "a/b c" }), status: makeStatus() };
		requestJsonMock.mockResolvedValueOnce(res);
		await rotateRemoteAccessLink("a/b c");
		expect(requestJsonMock).toHaveBeenLastCalledWith("/api/remote-access/links/a%2Fb%20c/rotate", {
			method: "POST",
		});

		const body = { passcode: "9999", maxConcurrent: 5, ttlMs: 1000 };
		requestJsonMock.mockResolvedValueOnce(res);
		await rotateRemoteAccessLink("id-2", body);
		expect(requestJsonMock).toHaveBeenLastCalledWith("/api/remote-access/links/id-2/rotate", {
			method: "POST",
			body,
		});
	});

	it("DELETE /api/remote-access/links/:id 对 id 做 URL 编码", async () => {
		const res = { revoked: true, status: makeStatus({ links: [] }) };
		requestJsonMock.mockResolvedValueOnce(res);
		await expect(revokeRemoteAccessLink("x y/z")).resolves.toEqual(res);
		expect(requestJsonMock).toHaveBeenCalledWith("/api/remote-access/links/x%20y%2Fz", { method: "DELETE" });
	});

	it("PUT /api/remote-access/config", async () => {
		const res = makeStatus({ relayUrl: "" });
		requestJsonMock.mockResolvedValueOnce(res);
		await updateRemoteAccessConfig({ relayUrl: "" });
		expect(requestJsonMock).toHaveBeenCalledWith("/api/remote-access/config", {
			method: "PUT",
			body: { relayUrl: "" },
		});
	});

	it("API 失败错误原样透传，且仅访客受限 403 被识别为仅本机可用", async () => {
		const err = new ApiError(403, "本机端可用", "remote_access_local_only");
		requestJsonMock.mockRejectedValueOnce(err);
		await expect(fetchRemoteAccessStatus()).rejects.toBe(err);
		expect(isRemoteAccessForbiddenError(err)).toBe(true);
		expect(isRemoteAccessForbiddenError(new ApiError(403, "本机端可用", "REMOTE_ACCESS_LOCAL_ONLY"))).toBe(true);
		// CSRF 或权益拒绝类 403 不应被误判为访客受限
		expect(isRemoteAccessForbiddenError(new ApiError(403, "Cross-origin", "forbidden_origin"), true)).toBe(false);
		expect(isRemoteAccessForbiddenError(new ApiError(403, "Expired", "license_expired"), true)).toBe(false);
		expect(isRemoteAccessForbiddenError({ status: 403 }, true)).toBe(true);
		expect(isRemoteAccessForbiddenError({ status: 403 }, false)).toBe(false);
		expect(isRemoteAccessForbiddenError(new ApiError(500, "boom"))).toBe(false);
		expect(isRemoteAccessForbiddenError(new Error("boom"))).toBe(false);
	});
});

describe("远程访问状态派生 helper", () => {
	it("主链接优先有效固定链，其次有效链、带 URL 固定链、首项", () => {
		const activeTemp = makeLink({ id: "temp", mode: "temporary", status: "active", url: "https://t" });
		const pausedFixed = makeLink({ id: "paused", mode: "fixed", status: "paused_expired", url: "https://p" });
		const activeFixed = makeLink({ id: "fixed", mode: "fixed", status: "active", url: "https://f" });
		expect(findPrimaryRemoteAccessLink({ links: [activeTemp, pausedFixed, activeFixed] })?.id).toBe("fixed");
		expect(findPrimaryRemoteAccessLink({ links: [pausedFixed, activeTemp] })?.id).toBe("temp");
		expect(findPrimaryRemoteAccessLink({ links: [pausedFixed] })?.id).toBe("paused");
		expect(findPrimaryRemoteAccessLink({ links: [makeLink({ id: "no-url", url: undefined })] })?.id).toBe("no-url");
		expect(findPrimaryRemoteAccessLink({ links: [] })).toBeUndefined();
		expect(findPrimaryRemoteAccessLink(null)).toBeUndefined();
	});

	it("连接状态 / 线路 / 链接状态的文案 key 与色调映射", () => {
		expect(remoteAccessConnectionLabelKey("connected")).toBe("remoteAccessConnectionConnected");
		expect(remoteAccessConnectionLabelKey("disabled")).toBe("remoteAccessConnectionDisabled");
		expect(remoteAccessConnectionTone("connected")).toBe("ok");
		expect(remoteAccessConnectionTone("connecting")).toBe("busy");
		expect(remoteAccessConnectionTone("reconnecting")).toBe("busy");
		expect(remoteAccessConnectionTone("error")).toBe("error");
		expect(remoteAccessConnectionTone("disabled")).toBe("warn");

		expect(remoteAccessRouteLabelKey("lan")).toBe("remoteAccessRouteLan");
		expect(remoteAccessRouteLabelKey("p2p")).toBe("remoteAccessRouteP2p");
		expect(remoteAccessRouteLabelKey("turn")).toBe("remoteAccessRouteTurn");
		expect(remoteAccessRouteLabelKey("relay")).toBe("remoteAccessRouteRelay");
		expect(remoteAccessRouteLabelKey("unknown")).toBe("remoteAccessRouteWaiting");
		expect(remoteAccessRouteTone("lan")).toBe("ok");
		expect(remoteAccessRouteTone("p2p")).toBe("accent");
		expect(remoteAccessRouteTone("turn")).toBe("warn");
		expect(remoteAccessRouteTone("relay")).toBe("muted");
		expect(remoteAccessRouteTone("unknown")).toBe("muted");

		expect(remoteAccessLinkStatusLabelKey("active")).toBe("remoteAccessStatusActive");
		expect(remoteAccessLinkStatusLabelKey("paused_expired")).toBe("remoteAccessStatusPausedExpired");
		expect(remoteAccessLinkStatusLabelKey("revoked")).toBe("remoteAccessStatusRevoked");
		expect(remoteAccessLinkStatusLabelKey("expired")).toBe("remoteAccessStatusExpired");
	});

	it("权益受限 / 链接暂停态 / 活跃会话汇总 / 错误与时间格式化", () => {
		expect(
			isRemoteAccessEntitlementRestricted(
				makeStatus({ entitlement: { plan: "free", status: "expired", maxConcurrent: 1 } }),
			),
		).toBe(true);
		expect(
			isRemoteAccessEntitlementRestricted(
				makeStatus({ entitlement: { plan: "free", status: "suspended", maxConcurrent: 1 } }),
			),
		).toBe(true);
		expect(
			isRemoteAccessEntitlementRestricted(
				makeStatus({ entitlement: { plan: "licensed", status: "active", maxConcurrent: 5 } }),
			),
		).toBe(false);
		expect(isRemoteAccessEntitlementRestricted(null)).toBe(false);

		expect(isRemoteAccessLinkPausedExpired(makeLink({ status: "paused_expired" }))).toBe(true);
		expect(isRemoteAccessLinkPausedExpired(makeLink({ status: "active" }))).toBe(false);
		expect(isRemoteAccessLinkPausedExpired(undefined)).toBe(false);

		expect(canRevokeRemoteAccessLink(makeLink({ mode: "fixed", status: "active" }))).toBe(false);
		expect(canRevokeRemoteAccessLink(makeLink({ mode: "fixed", status: "paused_expired" }))).toBe(false);
		expect(canRevokeRemoteAccessLink(makeLink({ mode: "temporary", status: "active" }))).toBe(true);
		expect(canRevokeRemoteAccessLink(makeLink({ mode: "temporary", status: "expired" }))).toBe(true);
		expect(canRevokeRemoteAccessLink(makeLink({ mode: "temporary", status: "revoked" }))).toBe(false);
		expect(canRevokeRemoteAccessLink(undefined)).toBe(false);

		const olderFixed = makeLink({ id: "fixed-old", mode: "fixed", createdAt: 1000 });
		const tempOld = makeLink({ id: "temp-old", mode: "temporary", createdAt: 2000 });
		const tempNew = makeLink({ id: "temp-new", mode: "temporary", createdAt: 3000 });
		expect(sortRemoteAccessLinks([tempOld, tempNew, olderFixed]).map((l) => l.id)).toEqual([
			"fixed-old",
			"temp-new",
			"temp-old",
		]);

		expect(
			totalRemoteAccessSessions({
				links: [
					makeLink({ activeSessions: 2 }),
					makeLink({ activeSessions: 3 }),
					makeLink({ activeSessions: Number.NaN }),
					makeLink({ activeSessions: -4 }),
				],
			}),
		).toBe(5);
		expect(totalRemoteAccessSessions(null)).toBe(0);

		expect(remoteAccessErrorMessage(new Error("失败原因"))).toBe("失败原因");
		expect(remoteAccessErrorMessage("字符串错误")).toBe("字符串错误");
		expect(remoteAccessErrorMessage(null)).toBe("");
		expect(remoteAccessErrorMessage(new Error(""))).toBe("");

		expect(formatRemoteAccessTime(undefined)).toBe("");
		expect(formatRemoteAccessTime(Number.NaN)).toBe("");
		expect(formatRemoteAccessTime(1_700_000_000_000)).toBe(new Date(1_700_000_000_000).toLocaleString());
	});
});

describe("本地二维码生成", () => {
	it("生成有效 PNG data URL，且可自定义参数", async () => {
		const url = await generateQrCodeDataUrl("https://relay.example/t/abc");
		expect(url.startsWith("data:image/png;base64,")).toBe(true);
		const raw = Buffer.from(url.slice("data:image/png;base64,".length), "base64");
		// PNG 文件魔数
		expect(Array.from(raw.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

		const custom = await generateQrCodeDataUrl("hello", { width: 64, margin: 0, errorCorrectionLevel: "L" });
		expect(custom.startsWith("data:image/png;base64,")).toBe(true);
	});
});
