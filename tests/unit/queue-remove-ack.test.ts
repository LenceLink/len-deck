import { afterEach, describe, expect, it, vi } from "vitest";
import { clearQueueRemoveAcks, registerQueueRemoveAck, resolveQueueRemoveAck } from "../../web/src/queue-remove-ack";

describe("queue-remove-ack", () => {
	afterEach(() => {
		clearQueueRemoveAcks();
		vi.useRealTimers();
	});

	it("invokes callback once with server ok status", () => {
		const cb = vi.fn();
		registerQueueRemoveAck("req-1", cb);
		resolveQueueRemoveAck("req-1", true);
		resolveQueueRemoveAck("req-1", false);
		expect(cb).toHaveBeenCalledTimes(1);
		expect(cb).toHaveBeenCalledWith(true);
	});

	it("passes ok=false when server already dispatched the queued message", () => {
		const cb = vi.fn();
		registerQueueRemoveAck("req-2", cb);
		resolveQueueRemoveAck("req-2", false);
		expect(cb).toHaveBeenCalledTimes(1);
		expect(cb).toHaveBeenCalledWith(false);
	});

	it("expires stale pending callbacks after timeout", () => {
		vi.useFakeTimers();
		const cb = vi.fn();
		registerQueueRemoveAck("req-3", cb);
		vi.advanceTimersByTime(10_001);
		resolveQueueRemoveAck("req-3", true);
		expect(cb).not.toHaveBeenCalled();
	});
});
