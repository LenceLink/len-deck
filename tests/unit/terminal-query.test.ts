import { describe, expect, it, vi } from "vitest";
import { CONPTY_DA1_REPLY, splitConptyDa1, stripTerminalQueryRequests } from "../../server/terminal-query.js";
import { formatRunCommandBanner, hasVisiblePromptChunk, TerminalManager } from "../../server/terminals.js";
import type { ServerMessage } from "../../server/protocol.js";

describe("stripTerminalQueryRequests（回放不含查询请求）", () => {
	it("摘掉 DA1/DA2/DA3", () => {
		expect(stripTerminalQueryRequests("a\x1b[cb")).toBe("ab");
		expect(stripTerminalQueryRequests("\x1b[0c")).toBe("");
		expect(stripTerminalQueryRequests("\x1b[>c")).toBe("");
		expect(stripTerminalQueryRequests("\x1b[>0c")).toBe("");
		expect(stripTerminalQueryRequests("\x1b[=c")).toBe("");
	});

	it("摘掉 DSR / DECRQM / 尺寸报告 / XTVERSION / OSC 颜色查询", () => {
		expect(stripTerminalQueryRequests("x\x1b[6ny")).toBe("xy");
		expect(stripTerminalQueryRequests("\x1b[?6n")).toBe("");
		expect(stripTerminalQueryRequests("\x1b[5n")).toBe("");
		expect(stripTerminalQueryRequests("\x1b[?2026$p")).toBe("");
		expect(stripTerminalQueryRequests("\x1b[18t")).toBe("");
		expect(stripTerminalQueryRequests("\x1b[>q")).toBe("");
		expect(stripTerminalQueryRequests("\x1b]11;?\x07")).toBe("");
		expect(stripTerminalQueryRequests("\x1b]4;1;?\x1b\\")).toBe("");
	});

	it("普通输出、SGR、终端回话都不动", () => {
		const plain = "MINGW64 /e/pi-web-ui (main)\r\n$ ls\r\n";
		expect(stripTerminalQueryRequests(plain)).toBe(plain);
		const sgr = "\x1b[1;31mred\x1b[0m";
		expect(stripTerminalQueryRequests(sgr)).toBe(sgr);
		for (const response of ["\x1b[?1;2c", "\x1b[12;40R", "\x1b[>0;276;0c"]) {
			expect(stripTerminalQueryRequests(response)).toBe(response);
		}
	});

	it("ConPTY 启动序列只剩渲染/模式部分", () => {
		expect(stripTerminalQueryRequests("\x1b[1t\x1b[c\x1b[?1004h\x1b[?9001h")).toBe("\x1b[1t\x1b[?1004h\x1b[?9001h");
	});
});

describe("splitConptyDa1（服务端只回一次）", () => {
	it("同一个 chunk 里见到 DA1：回话一次，其余原样放过", () => {
		const step = splitConptyDa1("", "\x1b[1t\x1b[c\x1b[?1004h");
		expect(step).toEqual({ reply: CONPTY_DA1_REPLY, pass: "\x1b[1t\x1b[?1004h", pending: "" });
	});

	it("查询被切在两个 chunk 中间：先扣住前缀，下一段再回", () => {
		const first = splitConptyDa1("", "\x1b[1t\x1b[");
		expect(first).toEqual({ reply: null, pass: "\x1b[1t", pending: "\x1b[" });
		const second = splitConptyDa1(first.pending, "c\x1b[?1004h");
		expect(second).toEqual({ reply: CONPTY_DA1_REPLY, pass: "\x1b[?1004h", pending: "" });
	});

	it("没有 DA1 时不回话", () => {
		expect(splitConptyDa1("", "\x1b[?2004h$ ")).toEqual({ reply: null, pass: "\x1b[?2004h$ ", pending: "" });
	});
});

function makeManager(): { mgr: TerminalManager; sent: ServerMessage[] } {
	const sent: ServerMessage[] = [];
	const mgr = new TerminalManager((msg) => sent.push(msg), "/tmp");
	return { mgr, sent };
}

function putTerminal(mgr: TerminalManager, id: string, output: string): void {
	const entry = {
		id,
		pty: { resize() {}, write() {} },
		title: id,
		cwd: "/tmp",
		cols: 80,
		rows: 24,
		exited: false,
		exitCode: null,
		output,
		outputOffset: 0,
		waiters: new Set<() => void>(),
		pendingOut: "",
		flushTimer: null,
		agentTouched: false,
		lastActivityAt: 0,
		idleTimer: null,
		watches: [],
		agentBash: false,
		used: true,
		agentPendingLine: "",
	};
	(mgr as unknown as { terms: Map<string, unknown> }).terms.set(id, entry);
}

describe("ConPTY DA1 握手（registerPty）", () => {
	function fakePty() {
		let onData: ((data: string) => void) | undefined;
		const writes: string[] = [];
		const pty = {
			write: vi.fn((data: string) => {
				writes.push(data);
			}),
			onData: vi.fn((cb: (data: string) => void) => {
				onData = cb;
				return { dispose() {} };
			}),
			onExit: vi.fn(() => ({ dispose() {} })),
		};
		return { pty, writes, emit: (data: string) => onData?.(data) };
	}
	function register(mgr: TerminalManager, id: string, pty: unknown, conptyHandshake: boolean): any {
		(mgr as any).registerPty(
			id,
			pty,
			"/tmp",
			80,
			24,
			id,
			undefined,
			false,
			undefined,
			undefined,
			undefined,
			conptyHandshake,
		);
		return (mgr as any).terms.get(id);
	}

	it("conptyHandshake=true：拦截 DA1 并只应答一次", () => {
		vi.useFakeTimers();
		try {
			const { mgr } = makeManager();
			const pty = fakePty();
			const entry = register(mgr, "c1", pty.pty, true);
			expect(entry.conptyHandshake).toBe(false);
			pty.emit("\x1b[1t\x1b[c\x1b[?1004h");
			expect(pty.writes).toEqual([CONPTY_DA1_REPLY]);
			expect(entry.conptyHandshake).toBe(true);
			expect(entry.output).toBe("\x1b[1t\x1b[?1004h");
			pty.emit("hello\x1b[c");
			expect(pty.writes).toEqual([CONPTY_DA1_REPLY]);
			expect(entry.output).toBe("\x1b[1t\x1b[?1004hhello\x1b[c");
		} finally {
			vi.useRealTimers();
		}
	});

	it("conptyHandshake=true：3s 未收到 DA1 时兜底放行被扣住的前缀", () => {
		vi.useFakeTimers();
		try {
			const { mgr, sent } = makeManager();
			const pty = fakePty();
			const entry = register(mgr, "c2", pty.pty, true);
			pty.emit("\x1b[1t\x1b[");
			expect(entry.output).toBe("\x1b[1t");
			expect(entry.conptyHandshake).toBe(false);
			vi.advanceTimersByTime(2_999);
			expect(entry.output).toBe("\x1b[1t");
			vi.advanceTimersByTime(1);
			expect(entry.conptyHandshake).toBe(true);
			expect(entry.output).toBe("\x1b[1t\x1b[");
			expect(pty.writes).toEqual([]);
			vi.advanceTimersByTime(16);
			const streamed = sent
				.filter((m) => m.type === "terminal_output")
				.map((m) => (m as { data: string }).data)
				.join("");
			expect(streamed).toContain("\x1b[1t\x1b[");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("历史回放不再让终端回话", () => {
	it("replay() 给出的是去掉查询请求的历史", () => {
		const { mgr } = makeManager();
		putTerminal(mgr, "t1", "\x1b[1t\x1b[cbanner\r\n\x1b[6n$ ");
		expect(mgr.replay()).toEqual([{ terminalId: "t1", data: "\x1b[1tbanner\r\n$ " }]);
	});

	it("attach() 的 reset 帧同样干净（否则 ConPTY 多收一条回话就落到提示符上）", () => {
		const { mgr, sent } = makeManager();
		putTerminal(mgr, "t1", "\x1b[cbanner\r\n");
		expect(mgr.attach("t1", 100, 30)).toBe(true);
		expect(sent).toContainEqual({
			type: "terminal_output",
			terminalId: "t1",
			data: "banner\r\n",
			reset: true,
			ownerKind: "conversation",
		});
	});
});

describe("runCommand ConPTY 坐标对齐与提示符就绪判定", () => {
	it("hasVisiblePromptChunk 过滤 ConPTY 启动期的纯控制序列与空白", () => {
		expect(hasVisiblePromptChunk("")).toBe(false);
		expect(hasVisiblePromptChunk("\x1b[1t")).toBe(false);
		expect(hasVisiblePromptChunk("\x1b[c\x1b[?1004h\x1b[?9001h")).toBe(false);
		expect(hasVisiblePromptChunk("\x1b]0;title\x07\r\n  \t")).toBe(false);
		expect(hasVisiblePromptChunk("E:/Project/ts/len-deck $ ")).toBe(true);
		expect(hasVisiblePromptChunk("\x1b[32m$\x1b[0m ")).toBe(true);
	});

	it("formatRunCommandBanner 在本地 ConPTY 下仅清屏不占行，POSIX/远程保留灰色 Banner", () => {
		expect(formatRunCommandBanner("git fetch", "E:/repo", true)).toBe("\x1b[2J\x1b[3J\x1b[H");
		const posix = formatRunCommandBanner("git fetch", "/repo", false);
		expect(posix).toContain("\x1b[2J\x1b[3J\x1b[H");
		expect(posix).toContain("> git fetch");
		expect(posix).toContain("(/repo)");
		expect(posix.endsWith("\r\n")).toBe(true);
	});
});
