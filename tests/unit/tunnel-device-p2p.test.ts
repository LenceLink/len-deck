import { describe, expect, it } from "vitest";
import { unpackBrowserP2PRequest } from "../../server/device-center/device-p2p.js";
import { validDeviceP2PSignal } from "../../server/device-center/device-p2p-protocol.js";

const VALID_SDP =
	"v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";

describe("unpackBrowserP2PRequest 兼容 2 键信令硬校验与嵌套隧道信封", () => {
	it("保持 validDeviceP2PSignal 严格 2 键约束不变", () => {
		expect(validDeviceP2PSignal({ version: 1, sdp: VALID_SDP })).toBe(true);
		expect(validDeviceP2PSignal({ version: 1, sdp: VALID_SDP, tunnelLinkId: "extra" })).toBe(false);
	});

	it("向下兼容旧版裸 { version: 1, sdp }", () => {
		const parsed = unpackBrowserP2PRequest({ version: 1, sdp: VALID_SDP });
		expect(parsed).toEqual({ signal: { version: 1, sdp: VALID_SDP } });
	});

	it("正确解包新版嵌套信封 { op: 'open', signal, tunnelLinkId, maxLifetimeMs, scope }", () => {
		const parsed = unpackBrowserP2PRequest({
			op: "open",
			signal: { version: 1, sdp: VALID_SDP },
			tunnelLinkId: "link-abc-123",
			maxLifetimeMs: 600_000,
			scope: "tunnel",
		});
		expect(parsed).toEqual({
			signal: { version: 1, sdp: VALID_SDP },
			tunnelLinkId: "link-abc-123",
			maxLifetimeMs: 600_000,
			scope: "tunnel",
		});
	});

	it("拒绝非法嵌套信封或无效 signal", () => {
		expect(unpackBrowserP2PRequest(null)).toBeNull();
		expect(unpackBrowserP2PRequest({ op: "open", signal: { version: 1, sdp: "bad" } })).toBeNull();
		expect(
			unpackBrowserP2PRequest({
				op: "open",
				signal: { version: 1, sdp: VALID_SDP, extra: 1 },
			}),
		).toBeNull();
		// 负数或非有限 maxLifetimeMs 被安全忽略而非放行脏值
		const clamped = unpackBrowserP2PRequest({
			op: "open",
			signal: { version: 1, sdp: VALID_SDP },
			maxLifetimeMs: -100,
		});
		expect(clamped?.maxLifetimeMs).toBeUndefined();
	});
});
