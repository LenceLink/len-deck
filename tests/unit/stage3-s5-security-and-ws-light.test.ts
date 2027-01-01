import { describe, expect, it } from "vitest";
import { isCustomPrivilegedAction } from "../../desktop/browser-policy.js";
import { SnapshotEmitter } from "../../server/domains/session-core/snapshot-emitter.js";
import type { UiMessage, UiState } from "../../server/protocol.js";

function makeMsg(id: string, text: string): UiMessage {
	return { id, role: "assistant", content: [{ type: "text", text }], timestamp: 1 } as unknown as UiMessage;
}

function makeLightState(rev: number, isStreaming: boolean): Omit<UiState, "messages" | "rev"> & { rev: number } {
	return {
		rev,
		conversationId: "c1",
		isStreaming,
		cwd: "/tmp",
	} as unknown as Omit<UiState, "messages" | "rev"> & { rev: number };
}

describe("Stage3-S5 安全加固与流式快照收敛", () => {
	it("isCustomPrivilegedAction 封禁自定义新标签页访问 files/scripts/vault/totp/passkey 特权", () => {
		expect(isCustomPrivilegedAction("files.read")).toBe(true);
		expect(isCustomPrivilegedAction("scripts.save")).toBe(true);
		expect(isCustomPrivilegedAction("vault.list")).toBe(true);
		expect(isCustomPrivilegedAction("totp.origins")).toBe(true);
		expect(isCustomPrivilegedAction("passkey.list")).toBe(true);
		expect(isCustomPrivilegedAction("kernel.restart")).toBe(true);
		// 普通导航/外观动作仍放行
		expect(isCustomPrivilegedAction("tabs.create")).toBe(false);
		expect(isCustomPrivilegedAction("settings.set")).toBe(false);
	});

	it("SnapshotEmitter 在流式期禁止退化为全量 snapshot，终态自动全量对齐", () => {
		const emitter = new SnapshotEmitter();
		const m1 = makeMsg("m1", "a");
		const m2 = makeMsg("m2", "b");

		// 建连首帧：全量 snapshot
		const f1 = emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [m1, m2],
			streaming: false,
			mutationSeq: 1,
			buildLightState: () => makeLightState(1, false),
		});
		expect(f1.type).toBe("snapshot");

		// 流式进行中即使 mutationSeq 变化（原本会退化为全量），也强制收敛为 snapshot_delta
		const m3 = makeMsg("m3", "streaming...");
		const f2 = emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [m1, m2, m3],
			streaming: true,
			mutationSeq: 2,
			buildLightState: () => makeLightState(2, true),
		});
		expect(f2.type).toBe("snapshot_delta");
		if (f2.type === "snapshot_delta") {
			expect(f2.baseRev).toBe(1);
			expect(f2.appended).toEqual([]);
		}

		// 流式终态（streaming=false）：自动回落全量 snapshot 补齐历史
		const f3 = emitter.buildFrame({
			conversationId: "c1",
			rev: 3,
			messages: [m1, m2, m3],
			streaming: false,
			mutationSeq: 2,
			buildLightState: () => makeLightState(3, false),
		});
		expect(f3.type).toBe("snapshot");
		if (f3.type === "snapshot") {
			expect(f3.state.messages).toHaveLength(3);
		}
	});

	it("SnapshotEmitter 在流式期 forceFull=true（如重连补齐）仍下发全量 snapshot", () => {
		const emitter = new SnapshotEmitter();
		const m1 = makeMsg("m1", "a");
		emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [m1],
			streaming: false,
			buildLightState: () => makeLightState(1, false),
		});
		const f2 = emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [m1],
			forceFull: true,
			streaming: true,
			buildLightState: () => makeLightState(2, true),
		});
		expect(f2.type).toBe("snapshot");
	});
});
