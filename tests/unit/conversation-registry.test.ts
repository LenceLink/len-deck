import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ConversationRegistry,
	DEFAULT_MAX_IDLE_ROOMS,
	DEFAULT_ROOM_GRACE_PERIOD_MS,
	normalizeSessionFileKey,
} from "../../server/conversation-registry.js";
import type { ServerMessage } from "../../server/protocol.js";

/** 构造一条最小的 Room 创建输入（引擎/来源/工作目录可用缺省值）。 */
function roomInput(overrides: Record<string, unknown> = {}) {
	return {
		engine: "pi" as const,
		origin: "user" as const,
		cwd: "/work",
		...overrides,
	};
}

function noticeMsg(text = "hi"): ServerMessage {
	return { type: "notice", level: "info", text } as unknown as ServerMessage;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("conversation-registry", () => {
	it("roomId 出生即永久不可变：自动生成唯一 conv_ 前缀、显式指定需唯一、禁止 updateRoomMeta 改 roomId", () => {
		const reg = new ConversationRegistry();
		const a = reg.createRoom(roomInput());
		const b = reg.createRoom(roomInput());
		expect(a.meta.roomId).toMatch(/^conv_/);
		expect(b.meta.roomId).toMatch(/^conv_/);
		expect(a.meta.roomId).not.toBe(b.meta.roomId);

		const custom = reg.createRoom(roomInput({ roomId: "conv_custom" }));
		expect(custom.meta.roomId).toBe("conv_custom");
		expect(() => reg.createRoom(roomInput({ roomId: "conv_custom" }))).toThrow(/已存在/);

		expect(() => reg.updateRoomMeta("conv_custom", { roomId: "conv_other" } as never)).toThrow(/不可变/);
		expect(reg.getRoom("conv_custom")?.meta.roomId).toBe("conv_custom");

		// 默认附着权限按来源推导：delegate / scheduler 只读，其余可写
		expect(reg.createRoom(roomInput({ origin: "delegate" })).meta.defaultAttachMode).toBe("ro");
		expect(reg.createRoom(roomInput({ origin: "scheduler" })).meta.defaultAttachMode).toBe("ro");
		expect(reg.createRoom(roomInput({ origin: "subagent" })).meta.defaultAttachMode).toBe("rw");
		expect(a.meta.defaultAttachMode).toBe("rw");
		expect(DEFAULT_ROOM_GRACE_PERIOD_MS).toBe(180_000);
		expect(DEFAULT_MAX_IDLE_ROOMS).toBe(64);
	});

	it("同 sessionFile（含不同写法归一化）确定性去重返回同一 Room，createRoom 冲突直接拒绝", () => {
		const reg = new ConversationRegistry();
		const factory = vi.fn(() => roomInput());
		const a = reg.ensureRoomBySessionFile("/tmp/sessions/a.jsonl", factory);
		const b = reg.ensureRoomBySessionFile("  /tmp/sessions/a.jsonl/  ", factory);
		expect(b.meta.roomId).toBe(a.meta.roomId);
		expect(factory).toHaveBeenCalledTimes(1);
		expect(reg.findBySessionFile("/tmp/sessions/a.jsonl")?.meta.roomId).toBe(a.meta.roomId);

		// Windows 盘符路径大小写/分隔符归一
		const c = reg.ensureRoomBySessionFile("C:\\Work\\Sessions\\B.jsonl", factory);
		const d = reg.ensureRoomBySessionFile("c:/work/sessions/b.jsonl/", factory);
		expect(d.meta.roomId).toBe(c.meta.roomId);
		expect(factory).toHaveBeenCalledTimes(2);
		expect(normalizeSessionFileKey("C:\\Work\\Sessions\\B.jsonl")).toBe("c:/work/sessions/b.jsonl");
		expect(reg.findBySessionFile("C:/WORK/SESSIONS/B.JSONL")?.meta.roomId).toBe(c.meta.roomId);

		// 同一转录文件不允许被第二个 Room 占用
		expect(() => reg.createRoom(roomInput({ sessionFile: "/tmp/sessions/a.jsonl" }))).toThrow(/占用/);
		// 空 sessionFile 拒绝
		expect(() => reg.ensureRoomBySessionFile("   ", factory)).toThrow(/不能为空/);
	});

	it("driverSessionId / sessionFile 索引随 updateRoomMeta 同步更新，目标被占用时抛错且不破坏原状态", () => {
		const reg = new ConversationRegistry();
		const a = reg.createRoom(roomInput({ driverSessionId: "agy-1", sessionFile: "/tmp/a.jsonl" }));
		const b = reg.createRoom(roomInput({ driverSessionId: "agy-2", sessionFile: "/tmp/b.jsonl" }));

		expect(reg.findByDriverSessionId("agy-1")?.meta.roomId).toBe(a.meta.roomId);
		expect(reg.findByDriverSessionId("agy-2")?.meta.roomId).toBe(b.meta.roomId);

		// 冲突拒绝（driverSessionId 与 sessionFile 两种索引）
		expect(() => reg.updateRoomMeta(a.meta.roomId, { driverSessionId: "agy-2" })).toThrow(/占用/);
		expect(() => reg.updateRoomMeta(b.meta.roomId, { sessionFile: "/tmp/a.jsonl" })).toThrow(/占用/);
		expect(reg.findByDriverSessionId("agy-1")?.meta.roomId).toBe(a.meta.roomId);
		expect(reg.findBySessionFile("/tmp/b.jsonl")?.meta.roomId).toBe(b.meta.roomId);

		// 正常更新：旧键删除、新键写入
		reg.updateRoomMeta(a.meta.roomId, { driverSessionId: "agy-3", sessionFile: "/tmp/c.jsonl" });
		expect(reg.findByDriverSessionId("agy-1")).toBeUndefined();
		expect(reg.findByDriverSessionId("agy-3")?.meta.roomId).toBe(a.meta.roomId);
		expect(reg.findBySessionFile("/tmp/a.jsonl")).toBeUndefined();
		expect(reg.findBySessionFile("/tmp/c.jsonl")?.meta.roomId).toBe(a.meta.roomId);

		// 显式清除
		reg.updateRoomMeta(a.meta.roomId, { driverSessionId: undefined });
		expect(reg.findByDriverSessionId("agy-3")).toBeUndefined();
	});

	it("draftOnlyForClientId 仅发起端可见，markPublished 后全端可见", () => {
		const reg = new ConversationRegistry();
		const draft = reg.createRoom(roomInput({ creatorClientId: "c1", draftOnlyForClientId: "c1" }));
		const other = reg.createRoom(roomInput({ creatorClientId: "c2" }));
		expect(reg.listVisibleRooms("c1").map((r) => r.meta.roomId)).toEqual([draft.meta.roomId, other.meta.roomId]);
		expect(reg.listVisibleRooms("c2").map((r) => r.meta.roomId)).toEqual([other.meta.roomId]);

		expect(reg.markPublished(draft.meta.roomId)).toBe(true);
		expect(reg.listVisibleRooms("c2").map((r) => r.meta.roomId)).toContain(draft.meta.roomId);
		expect(reg.listRooms()).toHaveLength(2);
		expect(reg.markPublished("missing")).toBe(false);
	});

	it("多端附着切换自动 detach 旧 Room、setMode 切换 rw/ro、广播容错与单播精准投递", () => {
		const reg = new ConversationRegistry();
		const r1 = reg.createRoom(roomInput());
		const r2 = reg.createRoom(roomInput());
		const sendA = vi.fn();
		const sendB = vi.fn();
		const sendBad = vi.fn(() => {
			throw new Error("socket closed");
		});

		reg.attach(r1.meta.roomId, { clientId: "a", mode: "rw", viewSeq: 1, send: sendA });
		expect(r1.subscribers.size).toBe(1);
		// 同一客户端附着到另一 Room 时自动 detach 旧 Room
		reg.attach(r2.meta.roomId, { clientId: "a", mode: "rw", viewSeq: 2, send: sendA });
		expect(r1.subscribers.size).toBe(0);
		expect(reg.getClientAttachment("a")?.room.meta.roomId).toBe(r2.meta.roomId);
		expect(reg.getClientAttachment("a")?.subscriber.viewSeq).toBe(2);

		reg.attach(r2.meta.roomId, { clientId: "b", mode: "ro", viewSeq: 1, send: sendB });
		expect(reg.setMode(r2.meta.roomId, "b", "rw")).toBe(true);
		expect(r2.subscribers.get("b")?.mode).toBe("rw");
		expect(reg.setMode(r2.meta.roomId, "b", "ro")).toBe(true);
		expect(r2.subscribers.get("b")?.mode).toBe("ro");
		expect(reg.setMode(r2.meta.roomId, "ghost", "ro")).toBe(false);
		expect(reg.setMode("missing-room", "b", "ro")).toBe(false);

		// 广播：单订阅者 send 抛错不中断其余端
		reg.attach(r2.meta.roomId, { clientId: "bad", mode: "ro", viewSeq: 1, send: sendBad });
		const m1 = noticeMsg("broadcast-1");
		expect(reg.broadcast(r2.meta.roomId, m1)).toBe(2);
		expect(sendA).toHaveBeenCalledWith(m1);
		expect(sendB).toHaveBeenCalledWith(m1);
		expect(sendBad).toHaveBeenCalledWith(m1);

		// 广播排除指定端
		const m2 = noticeMsg("broadcast-2");
		expect(reg.broadcast(r2.meta.roomId, m2, "a")).toBe(1);
		expect(sendA).toHaveBeenCalledTimes(1);
		expect(sendB).toHaveBeenLastCalledWith(m2);

		// 单播只投递给目标订阅者
		const m3 = noticeMsg("unicast");
		expect(reg.unicast(r2.meta.roomId, "b", m3)).toBe(true);
		expect(sendB).toHaveBeenLastCalledWith(m3);
		expect(sendA).toHaveBeenCalledTimes(1);
		expect(reg.unicast(r2.meta.roomId, "ghost", m3)).toBe(false);
		expect(reg.unicast("missing-room", "b", m3)).toBe(false);

		// detach 清理附着
		expect(reg.detach("a")).toBe(true);
		expect(reg.detach("a")).toBe(false);
		expect(reg.getClientAttachment("a")).toBeUndefined();
		expect(r2.subscribers.has("a")).toBe(false);
	});

	it("租约保护：有租约永不回收；释放后进入宽限期，到期自动回收并触发 onEvict", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		const onEvict = vi.fn();
		const reg = new ConversationRegistry({ gracePeriodMs: 1_000, onEvict });
		const room = reg.createRoom(roomInput());
		reg.attach(room.meta.roomId, { clientId: "a", mode: "rw", viewSeq: 1, send: vi.fn() });

		expect(reg.acquireLease(room.meta.roomId, "stream")).toBe(true);
		expect(reg.acquireLease("missing-room", "stream")).toBe(false);
		reg.detach("a");

		// 有活跃租约：即使超过宽限期也不回收
		vi.advanceTimersByTime(10_000);
		expect(reg.getRoom(room.meta.roomId)).toBeDefined();
		expect(onEvict).not.toHaveBeenCalled();

		// 释放租约后进入宽限期：未到期不回收
		expect(reg.releaseLease(room.meta.roomId, "stream")).toBe(true);
		expect(reg.releaseLease(room.meta.roomId, "stream")).toBe(false);
		vi.advanceTimersByTime(999);
		expect(reg.getRoom(room.meta.roomId)).toBeDefined();
		vi.advanceTimersByTime(1);
		expect(reg.getRoom(room.meta.roomId)).toBeUndefined();
		expect(onEvict).toHaveBeenCalledTimes(1);
		expect(onEvict.mock.calls[0][0].meta.roomId).toBe(room.meta.roomId);
	});

	it("断线重连在宽限期内取消回收（取消定时器），再次离线后重新计时", () => {
		vi.useFakeTimers();
		vi.setSystemTime(2_000_000);
		const reg = new ConversationRegistry({ gracePeriodMs: 1_000 });
		const room = reg.createRoom(roomInput());
		reg.attach(room.meta.roomId, { clientId: "a", mode: "rw", viewSeq: 1, send: vi.fn() });
		reg.detach("a");

		vi.advanceTimersByTime(600);
		expect(reg.getRoom(room.meta.roomId)).toBeDefined();
		// 重连：取消原回收定时器
		reg.attach(room.meta.roomId, { clientId: "a", mode: "rw", viewSeq: 2, send: vi.fn() });
		expect(room.idleTimer).toBeUndefined();
		vi.advanceTimersByTime(5_000);
		expect(reg.getRoom(room.meta.roomId)).toBeDefined();

		// 再次离线：重新走完整宽限期
		reg.detach("a");
		vi.advanceTimersByTime(999);
		expect(reg.getRoom(room.meta.roomId)).toBeDefined();
		vi.advanceTimersByTime(1);
		expect(reg.getRoom(room.meta.roomId)).toBeUndefined();
	});

	it("超过 maxIdleRooms 时仅驱逐空闲且无租约的最久未使用 Room", () => {
		vi.useFakeTimers();
		vi.setSystemTime(3_000_000);
		const reg = new ConversationRegistry({ gracePeriodMs: 60_000, maxIdleRooms: 2 });
		const mkAttached = (clientId: string) => {
			const room = reg.createRoom(roomInput());
			reg.attach(room.meta.roomId, { clientId, mode: "rw", viewSeq: 1, send: vi.fn() });
			return room;
		};
		const r1 = mkAttached("c1");
		vi.advanceTimersByTime(10);
		const r2 = mkAttached("c2");
		vi.advanceTimersByTime(10);
		const r3 = mkAttached("c3");
		expect(reg.listRooms()).toHaveLength(3);

		// r1 空闲但持有租约：不可驱逐
		expect(reg.acquireLease(r1.meta.roomId, "delegate")).toBe(true);
		reg.detach("c1");
		expect(reg.getRoom(r1.meta.roomId)).toBeDefined();
		expect(reg.listRooms()).toHaveLength(3);

		// r2 空闲且无租约：超上限时按 LRU 驱逐 r2，持租约的 r1 与仍被附着的 r3 保留
		reg.detach("c2");
		expect(reg.getRoom(r2.meta.roomId)).toBeUndefined();
		expect(reg.getRoom(r1.meta.roomId)).toBeDefined();
		expect(reg.getRoom(r3.meta.roomId)).toBeDefined();
		expect(reg.listRooms()).toHaveLength(2);
	});

	it("evictRoom / dispose 清理定时器与索引并触发 onEvict", () => {
		vi.useFakeTimers();
		const onEvict = vi.fn();
		const reg = new ConversationRegistry({ gracePeriodMs: 1_000, onEvict });
		const a = reg.createRoom(roomInput({ sessionFile: "/tmp/a.jsonl", driverSessionId: "agy-a" }));
		const b = reg.createRoom(roomInput({ sessionFile: "/tmp/b.jsonl", driverSessionId: "agy-b" }));
		reg.attach(a.meta.roomId, { clientId: "c1", mode: "rw", viewSeq: 1, send: vi.fn() });
		reg.detach("c1");
		expect(a.idleTimer).toBeDefined();

		expect(reg.evictRoom(a.meta.roomId)).toBe(true);
		expect(reg.evictRoom(a.meta.roomId)).toBe(false);
		expect(reg.findBySessionFile("/tmp/a.jsonl")).toBeUndefined();
		expect(reg.findByDriverSessionId("agy-a")).toBeUndefined();
		expect(onEvict).toHaveBeenCalledTimes(1);

		reg.dispose();
		expect(reg.listRooms()).toHaveLength(0);
		expect(reg.getRoom(b.meta.roomId)).toBeUndefined();
		expect(reg.findBySessionFile("/tmp/b.jsonl")).toBeUndefined();
		expect(onEvict).toHaveBeenCalledTimes(2);
		// dispose 后定时器已清理：推进时间不会再触发回调
		vi.advanceTimersByTime(10_000);
		expect(onEvict).toHaveBeenCalledTimes(2);
	});
});
