import type { DesktopCursor, DesktopCursorMode } from "./desktop-cursor.js";
import { parseDesktopProfile, type DesktopProfile } from "./desktop-quality.js";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { runProcess } from "../run-process.js";
import type { NativeDesktopInput } from "./desktop-native.js";

const MAX_FRAME = 4 * 1024 * 1024;
const MAX_QUEUE = 128;
const MAX_PIPE_BACKPRESSURE = 64 * 1024;
const PROBE_TIMEOUT_MS = 2000;
const PROBE_MAX_BYTES = 256 * 1024;
const X11_BUTTONS: Record<number, string> = { 0: "1", 1: "2", 2: "3", 3: "8", 4: "9" };
const SAFE_PIPE_TOKEN = /^[A-Za-z0-9_-]+$/;

type LinuxInputItem =
	{ kind: "move"; x: number; y: number } | { kind: "pipe"; args: string[] } | { kind: "text"; args: string[] };

/** 探测类命令统一走单源（2s 超时、256KB 输出上限，不 shell）。 */
const probe = (cmd: string, args: string[]) =>
	runProcess({ cmd, args, timeoutMs: PROBE_TIMEOUT_MS, maxBytes: PROBE_MAX_BYTES });

function executable(name: string): string | undefined {
	for (const directory of (process.env.PATH ?? "").split(delimiter)) {
		if (!directory) continue;
		const candidate = join(directory, name);
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) return candidate;
		} catch {}
	}
	return undefined;
}

export function linuxDesktopStatus(): { supported: boolean; backend: string; reason?: string } {
	const unsupported = (reason: string) => ({ supported: false, backend: "x11", reason });
	if (process.platform !== "linux") return unsupported("Linux X11 desktop capture requires Linux.");
	if (process.env.XDG_SESSION_TYPE?.toLowerCase() === "wayland" || process.env.WAYLAND_DISPLAY)
		return unsupported("Wayland desktop capture requires Portal/PipeWire and is not supported yet.");
	if (!process.env.DISPLAY) return unsupported("No X11 DISPLAY is available; Wayland requires Portal/PipeWire.");
	if (!executable("ffmpeg")) return unsupported("X11 desktop capture requires ffmpeg (x11grab).");
	return {
		supported: true,
		backend: "x11",
		...(!executable("xdotool") ? { reason: "View only: install xdotool to enable desktop control." } : {}),
	};
}

async function screenSize(): Promise<[number, number]> {
	const display = process.env.DISPLAY!;
	const info = executable("xdpyinfo");
	if (info) {
		try {
			const output = (await probe(info, ["-display", display])).stdout;
			const defaultScreen = output.match(/default screen number:\s*(\d+)/)?.[1];
			const section = defaultScreen
				? output.split(new RegExp(`screen #${defaultScreen}:`))[1]?.split(/screen #\d+:/)[0]
				: output;
			const match = section?.match(/dimensions:\s*(\d+)x(\d+)\s+pixels/);
			if (match && +match[1] > 0 && +match[2] > 0) return [+match[1], +match[2]];
		} catch {}
	}
	const randr = executable("xrandr");
	if (randr) {
		try {
			const output = (await probe(randr, ["--display", display, "--current"])).stdout;
			const match = output.match(/current\s+(\d+)\s+x\s+(\d+)/);
			if (match && +match[1] > 0 && +match[2] > 0) return [+match[1], +match[2]];
		} catch {}
	}
	throw new Error("Cannot determine X11 screen dimensions; install xdpyinfo or xrandr and check DISPLAY/XAUTHORITY.");
}

function keySymbol(code: string): string | undefined {
	if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
	if (/^Digit[0-9]$/.test(code)) return code.slice(5);
	if (/^Numpad[0-9]$/.test(code)) return "KP_" + code.slice(6);
	if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
	return (
		{
			Enter: "Return",
			NumpadEnter: "KP_Enter",
			NumpadAdd: "KP_Add",
			NumpadSubtract: "KP_Subtract",
			NumpadMultiply: "KP_Multiply",
			NumpadDivide: "KP_Divide",
			NumpadDecimal: "KP_Decimal",
			NumpadComma: "KP_Separator",
			NumpadEqual: "KP_Equal",
			NumpadClear: "Clear",
			NumLock: "Num_Lock",
			Escape: "Escape",
			Backspace: "BackSpace",
			Tab: "Tab",
			Space: "space",
			ShiftLeft: "Shift_L",
			ShiftRight: "Shift_R",
			ControlLeft: "Control_L",
			ControlRight: "Control_R",
			AltLeft: "Alt_L",
			AltRight: "Alt_R",
			MetaLeft: "Super_L",
			MetaRight: "Super_R",
			ArrowLeft: "Left",
			ArrowRight: "Right",
			ArrowUp: "Up",
			ArrowDown: "Down",
			Home: "Home",
			End: "End",
			PageUp: "Prior",
			PageDown: "Next",
			Delete: "Delete",
			Insert: "Insert",
			CapsLock: "Caps_Lock",
			Minus: "minus",
			Equal: "equal",
			BracketLeft: "bracketleft",
			BracketRight: "bracketright",
			Backslash: "backslash",
			Semicolon: "semicolon",
			Quote: "apostrophe",
			Backquote: "grave",
			Comma: "comma",
			Period: "period",
			Slash: "slash",
		} as Record<string, string>
	)[code];
}

export function startLinuxDesktop(options: {
	onCursor?: (cursor: DesktopCursor) => void;
	onFrame: (jpeg: Buffer) => void;
	onError: (message: string) => void;
	onClose: () => void;
	readOnly?: boolean;
	preview?: boolean;
}): {
	readonly extendedInput?: boolean;
	setCursorMode?(mode: DesktopCursorMode): void;
	input(event: NativeDesktopInput): void;
	configure?: (profile: DesktopProfile) => void;
	close(): void;
} {
	let closed = false;
	let capture: ChildProcess | undefined;
	let cursorMode: DesktopCursorMode | undefined;
	let profile: DesktopProfile = { maxEdge: 1600, quality: 65, fps: 15 };
	let reconfigure: ReturnType<typeof setTimeout> | undefined;
	let command: ChildProcess | undefined;
	let pipeProc: ChildProcess | undefined;
	let closingPipe: ChildProcess | undefined;
	let pipeKillTimer: ReturnType<typeof setTimeout> | undefined;
	let pipeStderr = "";
	let pipeFallback = false;
	let pipeConfirmed = false;
	let pipeFirstItem: LinuxInputItem | undefined;
	let pipeConfirmTimer: ReturnType<typeof setTimeout> | undefined;
	let waitingDrain = false;
	let flushTimedOut = false;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let pending = Buffer.alloc(0);
	let stderr = "";
	let queue: LinuxInputItem[] = [];
	const keys = new Set<string>();
	const buttons = new Set<string>();
	let control: string | undefined;
	let missingControlReported = false;
	let width = 0,
		height = 0;
	const report = (message: string) => {
		options.onError(message);
	};
	const releaseArgs = () => {
		const args: string[] = [];
		for (const key of keys) args.push("keyup", key);
		for (const button of buttons) args.push("mouseup", button);
		return args;
	};
	const releaseAfterStop = () => {
		const args = releaseArgs();
		keys.clear();
		buttons.clear();
		if (!control || !args.length) return;
		execFile(control, args, { timeout: 2000, killSignal: "SIGKILL", maxBuffer: 16384, shell: false }, () => {});
	};
	const toExecArgs = (item: LinuxInputItem): string[] =>
		item.kind === "move" ? ["mousemove", "--sync", String(item.x), String(item.y)] : item.args;
	const toPipeLine = (item: LinuxInputItem): string | undefined => {
		const tokens = item.kind === "move" ? ["mousemove", String(item.x), String(item.y)] : item.args;
		if (!tokens.length || !tokens.every((token) => SAFE_PIPE_TOKEN.test(token))) return undefined;
		const line = tokens.join(" ");
		if (/[\r\n\0]/.test(line)) return undefined;
		return line;
	};
	const trackDown = (args: string[]) => {
		for (let i = 0; i < args.length - 1; i++) {
			if (args[i] === "keydown") keys.add(args[i + 1]);
			if (args[i] === "mousedown") buttons.add(args[i + 1]);
		}
	};
	const trackUp = (args: string[]) => {
		for (let i = 0; i < args.length - 1; i++) {
			if (args[i] === "keyup") keys.delete(args[i + 1]);
			if (args[i] === "mouseup") buttons.delete(args[i + 1]);
		}
	};
	const stopPipeForFlush = (timeoutMs: number, sendTerm: boolean) => {
		const target = pipeProc ?? closingPipe;
		if (!target) return false;
		clearTimeout(pipeConfirmTimer);
		pipeConfirmTimer = undefined;
		if (pipeProc === target) {
			pipeProc = undefined;
			closingPipe = target;
			waitingDrain = false;
			pipeFirstItem = undefined;
			try {
				if (target.stdin && !target.stdin.destroyed) target.stdin.end();
			} catch {}
		}
		if (sendTerm && target.exitCode === null && target.signalCode === null) {
			try {
				target.kill("SIGTERM");
			} catch {}
		}
		clearTimeout(pipeKillTimer);
		pipeKillTimer = setTimeout(() => {
			if (closingPipe === target && target.exitCode === null && target.signalCode === null) {
				flushTimedOut = true;
				try {
					target.kill("SIGKILL");
				} catch {}
			}
		}, timeoutMs);
		pipeKillTimer.unref();
		return true;
	};
	const fallbackFromPipeStartup = (proc: ChildProcess) => {
		clearTimeout(pipeConfirmTimer);
		pipeConfirmTimer = undefined;
		pipeFallback = true;
		waitingDrain = false;
		const replay = pipeFirstItem;
		pipeFirstItem = undefined;
		if (pipeProc === proc) pipeProc = undefined;
		if (proc.exitCode === null && proc.signalCode === null) {
			try {
				proc.kill("SIGKILL");
			} catch {}
		}
		if (replay) {
			// 首条尚未确认送达的命令原样归队，交给 execFile 兜底执行，同时回滚其预记按下状态。
			if (replay.kind === "pipe") trackUp(replay.args);
			queue.unshift(replay);
		}
		drain();
	};
	const failPipeError = (proc: ChildProcess, message: string) => {
		clearTimeout(pipeConfirmTimer);
		pipeConfirmTimer = undefined;
		pipeFirstItem = undefined;
		if (pipeProc === proc) {
			pipeProc = undefined;
			closingPipe = proc;
			waitingDrain = false;
		}
		if (proc.exitCode === null && proc.signalCode === null) {
			try {
				proc.kill("SIGKILL");
			} catch {}
		}
		fail(message);
	};
	const ensurePipe = (): ChildProcess | undefined => {
		if (pipeFallback || !control) return undefined;
		if (pipeProc) return pipeProc;
		try {
			const proc = spawn(control, ["-"], {
				shell: false,
				stdio: ["pipe", "ignore", "pipe"],
				env: process.env,
			});
			if (!proc || !proc.stdin) {
				pipeFallback = true;
				return undefined;
			}
			pipeProc = proc;
			pipeStderr = "";
			pipeConfirmed = false;
			pipeFirstItem = undefined;
			waitingDrain = false;
			flushTimedOut = false;
			proc.stderr?.on("data", (chunk: Buffer) => {
				if (pipeProc === proc || closingPipe === proc) pipeStderr = (pipeStderr + chunk.toString()).slice(-4096);
			});
			proc.stdin.on("error", (error) => {
				if (pipeProc !== proc && closingPipe !== proc) return;
				if (closingPipe === proc || closed) return;
				if (!pipeConfirmed) {
					fallbackFromPipeStartup(proc);
					return;
				}
				failPipeError(proc, `xdotool input failed: ${error.message}`);
			});
			proc.on("error", (error) => {
				if (pipeProc !== proc && closingPipe !== proc) return;
				if (closingPipe === proc) {
					closingPipe = undefined;
					clearTimeout(pipeKillTimer);
					pipeKillTimer = undefined;
					if (closed && !command) releaseAfterStop();
					return;
				}
				if (closed) return;
				if (!pipeConfirmed) {
					fallbackFromPipeStartup(proc);
					return;
				}
				failPipeError(proc, `xdotool input failed: ${error.message}`);
			});
			proc.on("close", (code, signal) => {
				if (closingPipe === proc) {
					closingPipe = undefined;
					clearTimeout(pipeKillTimer);
					pipeKillTimer = undefined;
					const timedOut = flushTimedOut;
					flushTimedOut = false;
					if (closed) {
						if (!command) releaseAfterStop();
						return;
					}
					if (timedOut && (keys.size || buttons.size)) {
						// text 冲刷超时强杀管道后，若仍有未释放键/按钮，优先插队释放防滞留。
						const rel = releaseArgs();
						if (rel.length) queue.unshift({ kind: "pipe", args: rel });
					}
					drain();
					return;
				}
				if (pipeProc !== proc) return;
				clearTimeout(pipeConfirmTimer);
				pipeConfirmTimer = undefined;
				pipeProc = undefined;
				waitingDrain = false;
				if (closed) {
					if (!command) releaseAfterStop();
					return;
				}
				if (!pipeConfirmed && (code !== 0 || signal)) {
					fallbackFromPipeStartup(proc);
					return;
				}
				pipeFirstItem = undefined;
				if (code !== 0 || signal) {
					fail(`xdotool input failed (${signal ?? code}): ${pipeStderr.trim() || "pipe exited"}`);
					return;
				}
				// 管道正常 EOF 退出时按需重建并继续排空剩余事件。
				drain();
			});
			return proc;
		} catch {
			pipeFallback = true;
			return undefined;
		}
	};
	const close = () => {
		if (closed) return;
		closed = true;
		clearTimeout(reconfigure);
		pending = Buffer.alloc(0);
		queue = [];
		if (capture && capture.exitCode === null && capture.signalCode === null) {
			capture.kill("SIGTERM");
			killTimer = setTimeout(() => capture?.kill("SIGKILL"), 1000);
			killTimer.unref();
		}
		const stoppingPipe = stopPipeForFlush(1000, true);
		if (command) command.kill("SIGKILL");
		else if (!stoppingPipe) releaseAfterStop();
		options.onClose();
	};
	const fail = (message: string) => {
		if (closed) return;
		try {
			report(message);
		} finally {
			close();
		}
	};
	const runExecFile = (item: LinuxInputItem) => {
		if (closed || !control) return;
		const args = toExecArgs(item);
		trackDown(args);
		try {
			command = execFile(
				control,
				args,
				{ timeout: 2000, killSignal: "SIGKILL", maxBuffer: 16384, shell: false },
				(error) => {
					command = undefined;
					if (closed) {
						if (!closingPipe) releaseAfterStop();
						return;
					}
					if (error) {
						fail(`xdotool input failed: ${error.message}`);
						return;
					}
					trackUp(args);
					drain();
				},
			);
		} catch (error) {
			command = undefined;
			fail(`xdotool input failed: ${String(error)}`);
		}
	};
	const drain = () => {
		if (closed || command || closingPipe || !queue.length || !control) return;
		while (!closed && !command && !closingPipe && queue.length) {
			const head = queue[0];
			if (head.kind === "text" || pipeFallback) {
				// 执行 text 前先排空并关闭当前 xdotool - 管道，确保先前聚焦点击与按键已提交到 X11，杜绝双进程乱序。
				if (pipeProc) {
					stopPipeForFlush(2000, false);
					return;
				}
				queue.shift();
				runExecFile(head);
				return;
			}
			const proc = ensurePipe();
			if (!proc || !proc.stdin) {
				// 无法启动常驻管道时已切回 execFile 兜底，继续在下一轮走 runExecFile。
				continue;
			}
			const line = toPipeLine(head);
			if (!line) {
				queue.shift();
				continue;
			}
			const payload = line + "\n";
			if (proc.stdin.writableLength + Buffer.byteLength(payload) > MAX_PIPE_BACKPRESSURE) {
				if (!waitingDrain) {
					waitingDrain = true;
					proc.stdin.once("drain", () => {
						if (pipeProc !== proc) return;
						waitingDrain = false;
						drain();
					});
				}
				return;
			}
			queue.shift();
			if (head.kind === "pipe") {
				trackDown(head.args);
				trackUp(head.args);
			}
			if (!pipeConfirmed) {
				if (!pipeFirstItem) {
					// 首次写入启动观察窗：若启动阶段立即 ENOENT / 不支持 '-' / EPIPE 则回退 execFile 并重放首条。
					pipeFirstItem = head;
					clearTimeout(pipeConfirmTimer);
					pipeConfirmTimer = setTimeout(() => {
						if (pipeProc === proc) {
							pipeConfirmed = true;
							pipeFirstItem = undefined;
						}
					}, 50);
					pipeConfirmTimer.unref();
				} else {
					pipeConfirmed = true;
					pipeFirstItem = undefined;
					clearTimeout(pipeConfirmTimer);
					pipeConfirmTimer = undefined;
				}
			}
			const ok = proc.stdin.write(payload);
			if (!ok && proc.stdin.writableLength >= MAX_PIPE_BACKPRESSURE && !waitingDrain) {
				waitingDrain = true;
				proc.stdin.once("drain", () => {
					if (pipeProc !== proc) return;
					waitingDrain = false;
					drain();
				});
				return;
			}
		}
	};
	const input = (event: NativeDesktopInput) => {
		if (closed || options.preview || options.readOnly !== false) return;
		if (!control) {
			if (!missingControlReported) {
				missingControlReported = true;
				report("Desktop control requires xdotool; viewing remains available.");
			}
			return;
		}
		let item: LinuxInputItem | undefined;
		switch (event.type) {
			case "pointer": {
				if (!Number.isFinite(event.x) || !Number.isFinite(event.y) || width <= 0 || height <= 0) return;
				const px = Math.round(Math.max(0, Math.min(1, event.x)) * (width - 1));
				const py = Math.round(Math.max(0, Math.min(1, event.y)) * (height - 1));
				if (event.action === "move") {
					// 连续纯 move 原地覆盖队尾，避免高刷鼠标/触控板打满队列断连。
					const tail = queue[queue.length - 1];
					if (tail?.kind === "move") {
						tail.x = px;
						tail.y = py;
						drain();
						return;
					}
					item = { kind: "move", x: px, y: py };
				} else if (event.action === "down" || event.action === "up") {
					const button = event.button !== undefined ? X11_BUTTONS[event.button] : undefined;
					if (!button) return;
					item = {
						kind: "pipe",
						args: ["mousemove", String(px), String(py), event.action === "down" ? "mousedown" : "mouseup", button],
					};
				} else return;
				break;
			}
			case "wheel": {
				if (!Number.isFinite(event.deltaY)) return;
				if (event.deltaX !== undefined && !Number.isFinite(event.deltaX)) return;
				const dy = event.deltaY;
				const dx = event.deltaX ?? 0;
				if (dy === 0 && dx === 0) return;
				const args: string[] = [];
				if (dy !== 0) {
					args.push(
						"click",
						"--repeat",
						String(Math.min(10, Math.max(1, Math.ceil(Math.abs(dy) / 100)))),
						"--delay",
						"0",
						dy > 0 ? "5" : "4",
					);
				}
				if (dx !== 0) {
					args.push(
						"click",
						"--repeat",
						String(Math.min(10, Math.max(1, Math.ceil(Math.abs(dx) / 100)))),
						"--delay",
						"0",
						dx > 0 ? "7" : "6",
					);
				}
				item = { kind: "pipe", args };
				break;
			}
			case "key": {
				const key = keySymbol(event.code);
				if (!key || (event.action !== "down" && event.action !== "up")) return;
				item = { kind: "pipe", args: [event.action === "down" ? "keydown" : "keyup", key] };
				break;
			}
			case "text":
				if (
					typeof event.text !== "string" ||
					!event.text ||
					Buffer.byteLength(event.text) > 4096 ||
					event.text.includes("\0")
				)
					return;
				item = { kind: "text", args: ["type", "--clearmodifiers", "--delay", "0", "--", event.text] };
				break;
			case "release": {
				queue = [];
				const args = releaseArgs();
				if (!args.length) return;
				item = { kind: "pipe", args };
				break;
			}
			default:
				return;
		}
		if (!item) return;
		if (queue.length >= MAX_QUEUE) {
			fail("Desktop input queue exceeded its limit.");
			return;
		}
		queue.push(item);
		drain();
	};
	const startCapture = async () => {
		if (closed) return;
		const previous = capture;
		capture = undefined;
		if (previous && previous.exitCode === null && previous.signalCode === null) {
			previous.kill("SIGTERM");
			const timer = setTimeout(() => previous.kill("SIGKILL"), 1000);
			timer.unref();
			previous.once("close", () => clearTimeout(timer));
		}
		pending = Buffer.alloc(0);
		stderr = "";
		try {
			if (!width || !height) [width, height] = await screenSize();
			if (closed) return;
			capture = spawn(
				executable("ffmpeg")!,
				[
					"-nostdin",
					"-hide_banner",
					"-loglevel",
					"error",
					"-f",
					"x11grab",
					"-draw_mouse",
					cursorMode === "local" ? "0" : "1",
					"-framerate",
					options.preview ? "1/3" : String(profile.fps),
					"-video_size",
					`${width}x${height}`,
					"-i",
					process.env.DISPLAY!,
					"-an",
					"-vf",
					options.preview
						? "scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease"
						: `scale=w='min(${profile.maxEdge},iw)':h='min(${profile.maxEdge},ih)':force_original_aspect_ratio=decrease`,
					"-c:v",
					"mjpeg",
					"-q:v",
					String(Math.round(2 + (85 - profile.quality) / 5)),
					"-f",
					"image2pipe",
					"pipe:1",
				],
				{ shell: false, stdio: ["ignore", "pipe", "pipe"], env: process.env },
			);
			const current = capture;
			let announceCursor = cursorMode;
			const active = () => !closed && capture === current;
			capture.stdout!.on("data", (chunk: Buffer) => {
				if (!active()) return;
				for (let offset = 0; offset < chunk.length && !closed; offset += 65536) {
					pending = Buffer.concat([pending, chunk.subarray(offset, offset + 65536)]);
					while (pending.length && !closed) {
						const start = pending.indexOf(Buffer.from([0xff, 0xd8]));
						if (start < 0) {
							pending = Buffer.from(pending.subarray(-1));
							break;
						}
						if (start) pending = pending.subarray(start);
						const end = pending.indexOf(Buffer.from([0xff, 0xd9]), 2);
						if (end < 0) {
							if (pending.length > MAX_FRAME) fail("ffmpeg JPEG frame exceeded 4 MiB.");
							break;
						}
						if (end + 2 > MAX_FRAME) {
							fail("ffmpeg JPEG frame exceeded 4 MiB.");
							break;
						}
						const frame = Buffer.from(pending.subarray(0, end + 2));
						pending = pending.subarray(end + 2);
						try {
							if (announceCursor) {
								options.onCursor?.({ type: "cursor", kind: announceCursor === "remote" ? "embedded" : "local" });
								announceCursor = undefined;
							}
							options.onFrame(frame);
						} catch (error) {
							fail(`Desktop frame callback failed: ${String(error)}`);
						}
					}
				}
			});
			capture.stderr!.on("data", (chunk: Buffer) => {
				if (active()) stderr = (stderr + chunk.toString()).slice(-4096);
			});
			capture.on("error", (error) => active() && fail(`ffmpeg capture failed: ${error.message}`));
			capture.stdout!.on("error", (error) => active() && fail(`ffmpeg output failed: ${error.message}`));
			capture.stderr!.on("error", (error) => active() && fail(`ffmpeg stderr failed: ${error.message}`));
			capture.on("close", (code, signal) => {
				if (capture !== current) return;
				if (killTimer) clearTimeout(killTimer);
				if (!closed)
					fail(
						`ffmpeg capture stopped (${signal ?? code}): ${stderr || "check X11 permissions and ffmpeg x11grab support"}`,
					);
			});
		} catch (error) {
			queueMicrotask(() => fail(String(error)));
		}
	};
	const scheduleCapture = (delay: number) => {
		// The first capture reads the latest preferences after its asynchronous size probe.
		if (!capture) return;
		clearTimeout(reconfigure);
		reconfigure = setTimeout(() => void startCapture(), delay);
		reconfigure.unref();
	};
	try {
		const status = linuxDesktopStatus();
		if (!status.supported) throw new Error(status.reason);
		control = executable("xdotool");
		// 屏幕尺寸探测走异步（同步子进程会卡住整个事件循环）；首帧前 await 出尺寸再起 ffmpeg。
		void startCapture();
	} catch (error) {
		queueMicrotask(() => fail(String(error)));
	}
	return {
		...(!options.preview ? { extendedInput: true } : {}),
		input,
		close,
		...(!options.preview
			? {
					setCursorMode(mode: DesktopCursorMode) {
						if (closed || mode === cursorMode) return;
						cursorMode = mode;
						scheduleCapture(50);
					},
					configure(next: DesktopProfile) {
						const parsed = parseDesktopProfile(next);
						if (!parsed || closed) return;
						if (JSON.stringify(parsed) === JSON.stringify(profile)) return;
						profile = parsed;
						scheduleCapture(250);
					},
				}
			: {}),
	};
}
