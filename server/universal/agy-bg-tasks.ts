import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isEngineId } from "../engine-catalog.js";
import type { BgServer } from "../protocol.js";
import { extractAgyWakeupSenderIds, isAgyOneShotTimerText } from "./agy-session-sync.js";
import type { UniversalConversation } from "./universal-types.js";

/**
 * transcript 尾部窗口缓存：轮询后台任务状态时只读文件末尾若干 KB，并按 (mtime, size, 窗口大小) 命中缓存。
 * 背景：此前每次轮询都对每个会话整份 readFileSync（单份可达 1MB），多个会话叠加直接把主线程 CPU 打满，
 * 事件循环被阻塞导致切会话要等数秒。文件未变更时这里只做一次 stat，零读盘。
 */
const TRANSCRIPT_TAIL_CACHE_MAX = 8;
const transcriptTailCache = new Map<string, { mtimeMs: number; size: number; maxBytes: number; tail: string }>();

export function readTranscriptTailCached(path: string, maxBytes: number): string {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(path);
	} catch {
		transcriptTailCache.delete(path);
		return "";
	}
	const hit = transcriptTailCache.get(path);
	if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.maxBytes === maxBytes) {
		transcriptTailCache.delete(path);
		transcriptTailCache.set(path, hit);
		return hit.tail;
	}
	const readLen = Math.min(st.size, maxBytes);
	const start = st.size - readLen;
	// 多读 1 字节：用于判断窗口起点是否正好落在行首（是则保留首行，否则丢弃残缺行）
	const readStart = start > 0 ? start - 1 : 0;
	const toRead = st.size - readStart;
	let text = "";
	if (toRead > 0) {
		let fd: number | null = null;
		try {
			fd = openSync(path, "r");
			const buf = Buffer.allocUnsafe(toRead);
			let filled = 0;
			while (filled < toRead) {
				const n = readSync(fd, buf, filled, toRead - filled, readStart + filled);
				if (n <= 0) break;
				filled += n;
			}
			text = buf.subarray(0, filled).toString("utf8");
		} catch {
			text = "";
		} finally {
			if (fd !== null) {
				try {
					closeSync(fd);
				} catch {}
			}
		}
		// 起点在行中：丢弃残缺首行；起点正好在行首：只丢弃用于判定的那个换行符
		if (start > 0) {
			const nl = text.indexOf("\n");
			text = nl >= 0 ? text.slice(nl + 1) : "";
		}
	}
	if (transcriptTailCache.size >= TRANSCRIPT_TAIL_CACHE_MAX) {
		const oldest = transcriptTailCache.keys().next().value;
		if (oldest !== undefined) transcriptTailCache.delete(oldest);
	}
	transcriptTailCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, maxBytes, tail: text });
	return text;
}

/** agy 后台任务采集与轮询所需的会话宿主视图 */
export interface AgyBgTasksHost {
	cwd: string;
	engine: string;
	disposed: boolean;
	activeConvId: string;
	conversations: Map<string, UniversalConversation>;
	turn?: { driverSessionId: string | null } | null;
	bg: { push(): void };
	onBgTasksChanged?: () => void;
	isConvStreamingLocal(convId: string): boolean;
	findStreamingPeer?: (cwd: string, convId: string) => unknown;
	listPeerBgTasks?: () => BgServer[];
	listSiblingEngineBgTasks?: () => BgServer[];
	/** 判断指定 driverSessionId 是否已由原生 agy 单会话长驻流实时接管（接管时以 ConnectRPC backgroundTasksUpdate 为唯一真值，跳过 transcript 读盘与反向删除） */
	hasActiveNativeSessionStream?: (sessionId: string) => boolean;
}

/** 每个 UniversalSession 独立的 agy 后台任务内存态与轮询器状态（由模块 WeakMap 持有） */
export interface AgyBgTaskState {
	tasks: Map<string, BgServer>;
	oneShotTimers: Set<string>;
	pollTimer: NodeJS.Timeout | null;
	pollTicks: number;
	pollLastCount: number;
	pollSeenActive: boolean;
}

const agyBgTaskStates = new WeakMap<object, AgyBgTaskState>();

/** 获取（惰性创建）指定会话的 agy 后台任务状态 */
export function agyBgTaskState(host: object): AgyBgTaskState {
	let state = agyBgTaskStates.get(host);
	if (!state) {
		state = {
			tasks: new Map<string, BgServer>(),
			oneShotTimers: new Set<string>(),
			pollTimer: null,
			pollTicks: 0,
			pollLastCount: 0,
			pollSeenActive: false,
		};
		agyBgTaskStates.set(host, state);
	}
	return state;
}

/** 仅向本客户端推送最新后台任务列表并通知兄弟引擎 */
export function pushLocalBgTasksChanged(host: AgyBgTasksHost): void {
	host.bg.push();
	host.onBgTasksChanged?.();
}

/**
 * 保证每个会话只有一个 agy 后台任务轮询器（2.5s）。
 * 以前每次 run_command 都新起一个 setInterval，长会话里几十个轮询并行、各自全量读 transcript，
 * 会把主线程 CPU 吃满并阻塞事件循环；现在重复调用只续期已有轮询。
 */
export function ensureAgyBgPoll(host: AgyBgTasksHost): void {
	if (host.disposed) return;
	const state = agyBgTaskState(host);
	if (state.pollTimer) {
		// 已有轮询：重置计数，避免新一轮任务被上一轮「无后台任务」判定提前停掉
		state.pollTicks = 0;
		return;
	}
	// 轮询仅统计本客户端本地任务，避免跨引擎/跨客户端的既有后台任务导致同步命令空转 5 分钟
	const initialCount = collectLocalAgyBgTasks(host).length;
	state.pollLastCount = initialCount;
	state.pollSeenActive = initialCount > 0;
	state.pollTicks = 0;
	const timer = setInterval(() => {
		state.pollTicks++;
		if (host.disposed || state.pollTicks > 120) {
			stopAgyBgPoll(host);
			return;
		}
		const curCount = collectLocalAgyBgTasks(host).length;
		if (curCount > 0) state.pollSeenActive = true;
		if (curCount !== state.pollLastCount) {
			state.pollLastCount = curCount;
			pushLocalBgTasksChanged(host);
		}
		// 任务曾经出现且现已全部结束，或已不再流式且连续 15s 无后台任务时，停止轮询
		const anyStreaming =
			(host.activeConvId && host.isConvStreamingLocal(host.activeConvId)) ||
			[...host.conversations.keys()].some((cid) => host.isConvStreamingLocal(cid));
		if (
			(state.pollSeenActive && curCount === 0 && !anyStreaming) ||
			(!state.pollSeenActive && state.pollTicks >= 6 && !anyStreaming)
		) {
			stopAgyBgPoll(host);
		}
	}, 2500);
	timer.unref?.();
	state.pollTimer = timer;
}

export function stopAgyBgPoll(host: AgyBgTasksHost): void {
	const state = agyBgTaskState(host);
	if (state.pollTimer) clearInterval(state.pollTimer);
	state.pollTimer = null;
	state.pollTicks = 0;
	state.pollSeenActive = false;
	state.pollLastCount = 0;
}

/**
 * 汇总本 UniversalSession 内的 agy 后台任务（内存实时态 + 活跃/当前会话 transcript 兜底）
 */
export function collectLocalAgyBgTasks(host: AgyBgTasksHost): BgServer[] {
	const state = agyBgTaskState(host);
	const merged = new Map<string, BgServer>(state.tasks);
	const conv = host.activeConvId ? host.conversations.get(host.activeConvId) : undefined;
	const sid = conv?.driverSessionId || host.turn?.driverSessionId;
	const now = Date.now();
	// 无日志更新的静默兜底清理阈值（10 分钟），避免远程同步/编译等长静默任务被 60 秒误删
	const AGY_BG_STALE_MS = 10 * 60_000;
	const doneRe =
		/Task id \\?"([^"\\]+)\\?"\s+(?:finished|was cancel(?:l)?ed|cancel(?:l)?ed|failed|timed out|terminated|stopped|exited)|Task \\?"([^"\\]+)\\?"\s+(?:cancel(?:l)?ed|killed|stopped|terminated|finished)/gi;
	const transcriptBase = join(homedir(), ".gemini", "antigravity-cli", "brain");

	// 核验并清理跨会话的 agyBgTasks 残留（防止切走后原会话任务静默结束但内存未移除）
	const otherTailCache = new Map<string, string>();
	for (const [tid, item] of state.tasks.entries()) {
		const slashIdx = tid.indexOf("/task-");
		const taskSid = slashIdx > 0 ? tid.slice(0, slashIdx) : "";
		if (!taskSid || taskSid === sid) continue;
		// 原生 agy 单流在线时以 ConnectRPC backgroundTasksUpdate 为唯一真值，跳过 transcript 反向核验
		if (host.hasActiveNativeSessionStream?.(taskSid)) continue;
		const otherTranscript = join(transcriptBase, taskSid, ".system_generated", "logs", "transcript.jsonl");
		let tail = otherTailCache.get(taskSid);
		if (tail === undefined) {
			// 只读尾部窗口 + 指纹缓存，避免每个轮询 tick 把其他会话的整份 transcript 重读一遍。
			// 窗口按字节给到 512KB：旧实现是 128K 字符，中文/emoji 密集时字节数可达 4 倍，
			// 保持同等级覆盖，避免把较早的后台任务起始行挤出窗口导致底栏漏报。
			tail = readTranscriptTailCached(otherTranscript, 512 * 1024);
			otherTailCache.set(taskSid, tail);
		}
		let isDone = false;
		if (tail) {
			let isOneShotTimer = state.oneShotTimers.has(tid);
			for (const line of tail.split("\n")) {
				if (!line || line.includes('"type":"PLANNER_RESPONSE"') || line.includes('"type":"USER_INPUT"')) continue;
				if (line.includes(tid) && isAgyOneShotTimerText(line)) {
					isOneShotTimer = true;
					state.oneShotTimers.add(tid);
				}
				if (line.includes("stopped due to server restart") || line.includes("stopped due to user force cancellation")) {
					const cm = /"created_at"\s*:\s*"([^"]+)"/.exec(line);
					const stoppedAt = cm?.[1] ? Date.parse(cm[1]) || 0 : 0;
					// server restart 保留原有的 2s 容差；force cancellation 用严格比较，避免误清通知之后新建的任务
					const threshold = line.includes("stopped due to user force cancellation") ? item.since : item.since - 2000;
					if (stoppedAt >= threshold) {
						isDone = true;
						break;
					}
				}
				if (isOneShotTimer && line.includes("sender=") && extractAgyWakeupSenderIds(line).includes(tid)) {
					isDone = true;
					break;
				}
				doneRe.lastIndex = 0;
				let fm: RegExpExecArray | null;
				while ((fm = doneRe.exec(line)) !== null) {
					if ((fm[1] || fm[2]) === tid) {
						isDone = true;
						break;
					}
				}
				if (isDone) break;
			}
		}
		if (!isDone) {
			const originStreaming = Boolean(
				item.origin &&
				(host.isConvStreamingLocal(item.origin) || Boolean(host.findStreamingPeer?.(host.cwd, item.origin))),
			);
			if (!originStreaming) {
				let probePath = otherTranscript;
				if (item.logPath) {
					try {
						if (statSync(item.logPath).isFile()) probePath = item.logPath;
					} catch {}
				}
				try {
					if (now - statSync(probePath).mtimeMs > AGY_BG_STALE_MS) isDone = true;
				} catch {
					isDone = true;
				}
			}
		}
		if (isDone) {
			state.tasks.delete(tid);
			state.oneShotTimers.delete(tid);
			merged.delete(tid);
		}
	}

	// 扫描当前会话及本客户端内仍在流式运行的所有会话 transcript，防止切走后漏报
	const targetConvs = new Map<string, UniversalConversation>();
	if (conv && sid) targetConvs.set(sid, conv);
	for (const c of host.conversations.values()) {
		if (!c.driverSessionId) continue;
		if (c.id === host.activeConvId || host.isConvStreamingLocal(c.id)) {
			targetConvs.set(c.driverSessionId, c);
		}
	}

	for (const [targetSid, targetConv] of targetConvs.entries()) {
		// 原生 agy 单会话长驻流在线时直接信任实时流维护的 state.tasks，不再同步读 transcript.jsonl 或反向删除
		if (host.hasActiveNativeSessionStream?.(targetSid)) continue;
		const isConvStreaming = Boolean(
			host.isConvStreamingLocal(targetConv.id) || Boolean(host.findStreamingPeer?.(host.cwd, targetConv.id)),
		);
		const transcriptPath = join(transcriptBase, targetSid, ".system_generated", "logs", "transcript.jsonl");
		if (!existsSync(transcriptPath)) continue;
		try {
			// 窗口按字节给到 1MB（旧实现 256K 字符，UTF-8 下最大约 4 倍字节）
			const tail = readTranscriptTailCached(transcriptPath, 1024 * 1024);
			const started = new Map<string, BgServer>();
			const finished = new Set<string>();
			const oneShotTimers = new Set<string>(state.oneShotTimers);
			let lastRunCmd: { command?: string; summary?: string } | null = null;
			for (const line of tail.split("\n")) {
				if (!line) continue;
				// 从模型工具调用行提取最近一次 run_command 参数，供后续转后台任务行回填 command
				if (line.includes('"CommandLine"') && line.includes('"run_command"')) {
					const cmdM = /"CommandLine"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line);
					const sumM = /"toolSummary"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line);
					try {
						lastRunCmd = {
							command: cmdM?.[1] ? JSON.parse(`"${cmdM[1]}"`) : undefined,
							summary: sumM?.[1] ? JSON.parse(`"${sumM[1]}"`) : undefined,
						};
					} catch {
						lastRunCmd = null;
					}
				}
				// 跳过模型回复，避免把对话中提到的日志片段/示例文案误识别为后台任务
				if (line.includes('"type":"PLANNER_RESPONSE"')) continue;
				// 服务重启或用户强制中断会一次性终止所有后台任务（系统通知写入 transcript），需在跳过 USER_INPUT 前清理历史任务
				if (
					line.includes("All your subagents and background tasks have been stopped due to server restart") ||
					line.includes("All your subagents and background tasks have been stopped due to user force cancellation")
				) {
					for (const tid of started.keys()) finished.add(tid);
					started.clear();
					const cm = /"created_at"\s*:\s*"([^"]+)"/.exec(line);
					const stoppedAt = cm?.[1] ? Date.parse(cm[1]) || 0 : 0;
					for (const [tid, item] of merged.entries()) {
						if (
							(tid.startsWith(`${targetSid}/task-`) || item.origin === targetConv.id) &&
							(!stoppedAt || item.since <= stoppedAt)
						) {
							finished.add(tid);
						}
					}
					continue;
				}
				if (line.includes('"type":"USER_INPUT"')) continue;
				// 匹配所有终态：finished / was canceled / cancelled / failed / killed / terminated 等
				doneRe.lastIndex = 0;
				let fm: RegExpExecArray | null;
				while ((fm = doneRe.exec(line)) !== null) {
					const fid = fm[1] || fm[2];
					if (fid && fid.startsWith(`${targetSid}/task-`)) finished.add(fid);
				}
				if (line.includes("sender=")) {
					for (const senderTid of extractAgyWakeupSenderIds(line)) {
						if (senderTid.startsWith(`${targetSid}/task-`) && oneShotTimers.has(senderTid)) {
							finished.add(senderTid);
						}
					}
				}
				if (line.includes("Tool is running as a background task with task id:")) {
					// transcript.jsonl 单行是 JSON 序列化文本（换行写成 \n），优先 JSON.parse 还原真实 content 再匹配，
					// 避免在字符类里误排字母 r/n 导致把 /root/.../task.log 截断成 "/" 进而按根目录 mtime 误删任务。
					let contentText = line;
					let createdAtRaw: string | undefined;
					try {
						const parsed = JSON.parse(line) as { content?: unknown; created_at?: unknown };
						if (typeof parsed.content === "string") contentText = parsed.content;
						if (typeof parsed.created_at === "string") createdAtRaw = parsed.created_at;
					} catch {
						// 残缺 JSON 行回退为将字面 \r/\n 还原成真实换行后再提取
						contentText = line.replace(/\\r\\n|\\n|\\r/g, "\n");
					}
					const sm = /Tool is running as a background task with task id:\s*([^\s\r\n"]+)/i.exec(contentText);
					const tid = sm?.[1]?.replace(/[.,;\\]+$/, "");
					if (tid && tid.startsWith(`${targetSid}/task-`)) {
						if (isAgyOneShotTimerText(contentText)) {
							oneShotTimers.add(tid);
							state.oneShotTimers.add(tid);
						}
						const descM = /Task Description:\s*([^\r\n"]+)/i.exec(contentText);
						const logM = /Task logs are available at:\s*(?:file:\/\/)?([^\s\r\n"]+)/i.exec(contentText);
						const createdM = createdAtRaw ? [createdAtRaw, createdAtRaw] : /"created_at"\s*:\s*"([^"]+)"/.exec(line);
						const since = createdM?.[1] ? Date.parse(createdM[1]) || Date.now() : Date.now();
						const descText = descM?.[1]?.trim() || "";
						const preferSummary =
							Boolean(lastRunCmd?.summary) && !isAgyOneShotTimerText(contentText) && !/^Timer:/i.test(descText);
						started.set(tid, {
							taskId: tid,
							kind: "job",
							name:
								(preferSummary ? lastRunCmd?.summary : undefined) ||
								descText ||
								lastRunCmd?.summary ||
								tid.split("/").pop() ||
								tid,
							command: lastRunCmd?.command,
							since,
							status: "agy-readonly",
							origin: targetConv.id,
							originTitle: targetConv.title || undefined,
							originCwd: host.cwd,
							logPath: logM?.[1]?.replace(/[\\]+$/, ""),
						});
					}
				}
			}
			for (const fid of finished) {
				started.delete(fid);
				merged.delete(fid);
				state.tasks.delete(fid);
				state.oneShotTimers.delete(fid);
			}
			for (const [tid, item] of started) {
				// 非流式运行中的历史会话：若任务日志不存在或超过 10 分钟无更新，视为已结束，同步清理内存态与返回列表
				if (!isConvStreaming) {
					let probePath = transcriptPath;
					if (item.logPath) {
						try {
							if (statSync(item.logPath).isFile()) probePath = item.logPath;
						} catch {}
					}
					try {
						const mtime = statSync(probePath).mtimeMs;
						if (now - mtime > AGY_BG_STALE_MS) {
							merged.delete(tid);
							state.tasks.delete(tid);
							state.oneShotTimers.delete(tid);
							continue;
						}
					} catch {
						merged.delete(tid);
						state.tasks.delete(tid);
						state.oneShotTimers.delete(tid);
						continue;
					}
				}
				if (!merged.has(tid)) merged.set(tid, item);
			}
		} catch {
			// 读取失败时忽略，回退内存态
		}
	}
	const originEngine = isEngineId(host.engine) ? host.engine : undefined;
	for (const [tid, item] of merged.entries()) {
		const originConv = item.origin ? host.conversations.get(item.origin) : undefined;
		merged.set(tid, {
			...item,
			originTitle: item.originTitle || originConv?.title || undefined,
			originCwd: item.originCwd || host.cwd,
			...(originEngine ? { originEngine: item.originEngine || originEngine } : {}),
		});
	}
	return [...merged.values()];
}

/** 聚合本会话、同引擎其他客户端及同底层 CLI 引擎实例的 agy 后台任务 */
export function collectAgyBgTasks(host: AgyBgTasksHost): BgServer[] {
	const combined = new Map<string, BgServer>();
	for (const item of collectLocalAgyBgTasks(host)) {
		const key = item.taskId || `${item.origin ?? ""}:${item.name ?? ""}:${item.since}`;
		combined.set(key, item);
	}
	for (const item of host.listPeerBgTasks?.() ?? []) {
		const key = item.taskId || `${item.origin ?? ""}:${item.name ?? ""}:${item.since}`;
		if (!combined.has(key)) combined.set(key, item);
	}
	for (const item of host.listSiblingEngineBgTasks?.() ?? []) {
		const key = item.taskId || `${item.origin ?? ""}:${item.name ?? ""}:${item.since}`;
		if (!combined.has(key)) combined.set(key, item);
	}
	return [...combined.values()];
}
