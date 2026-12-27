import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createLogger } from "../../logger.js";
import { resolveAgyTranscriptPath } from "../../domains/agy-magpie-route.js";
import { parseCliPromptAttachments } from "../../domains/attachments.js";
import type { AcpConnection } from "../acp/index.js";
import type { AcpMcpServer } from "../acp/types.js";

const execFileAsync = promisify(execFile);
const agyAcpLog = createLogger("driver-agy-acp");

const forkSourceMap = new Map<string, { sourceSessionId: string; maxStepIndex: number }>();
const MAX_FORK_SOURCE_ENTRIES = 200;

/** 判断当前 agy ACP Server 版本是否支持按 _meta.jetbrains.air.fork.messageId 截断的 session/fork（1.6.0+）。 */
export function supportsMessageIdFork(agentVersion: string | null): boolean {
	if (!agentVersion) return true;
	const match = /^v?(\d+)\.(\d+)/.exec(agentVersion);
	if (!match) return true;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	return major > 1 || (major === 1 && minor >= 6);
}

/** 记录分叉新会话的来源会话与最大有效 step_index（LRU 上限 200）。 */
export function recordForkSource(newSessionId: string, sourceSessionId: string, maxStepIndex: number): void {
	if (!newSessionId || !sourceSessionId || newSessionId === sourceSessionId) return;
	forkSourceMap.delete(newSessionId);
	forkSourceMap.set(newSessionId, { sourceSessionId, maxStepIndex });
	while (forkSourceMap.size > MAX_FORK_SOURCE_ENTRIES) {
		const oldestKey = forkSourceMap.keys().next().value;
		if (oldestKey === undefined) break;
		forkSourceMap.delete(oldestKey);
	}
}

/** 清空 fork 来源映射（仅供测试隔离使用）。 */
export function clearForkSources(): void {
	forkSourceMap.clear();
}

/**
 * 沿 forkSourceMap 收集从最老祖先到当前会话的全部已落盘 transcript.jsonl（每层附带累积 maxStepIndex 上限）。
 * agy 底层 session/fork 生成的新会话只会把分叉后的新步骤写入自己的 transcript.jsonl，
 * 因此即使当前会话文件已存在，也必须与祖先链按 step_index 上限合并，才能回滚到分叉点之前的历史消息。
 */
export function resolveTranscriptSources(sessionId: string): Array<{ transcriptPath: string; maxStepIndex: number }> {
	const chainNewestFirst: Array<{ transcriptPath: string; maxStepIndex: number }> = [];
	let curSid = sessionId;
	let maxStepIndex = Number.POSITIVE_INFINITY;
	const visited = new Set<string>();
	for (let depth = 0; depth < 16 && curSid && !visited.has(curSid); depth++) {
		visited.add(curSid);
		const transcriptPath = resolveAgyTranscriptPath(curSid);
		if (transcriptPath && existsSync(transcriptPath)) {
			chainNewestFirst.push({ transcriptPath, maxStepIndex });
		}
		const source = forkSourceMap.get(curSid);
		if (!source) break;
		maxStepIndex = Math.min(maxStepIndex, source.maxStepIndex);
		curSid = source.sourceSessionId;
	}
	return chainNewestFirst.reverse();
}

/** 定位最新一层已落盘的 transcript.jsonl（保留既有单源接口兼容）。 */
export function resolveTranscriptSource(sessionId: string): { transcriptPath: string; maxStepIndex: number } | null {
	const sources = resolveTranscriptSources(sessionId);
	return sources.length > 0 ? sources[sources.length - 1]! : null;
}

export interface AgyRevertOptions {
	messageId: string;
	userTurnIndex: number;
	messageTimestamp?: number;
	messageText?: string;
	inclusive?: boolean;
}

/** 从当前会话及其 fork 祖先链的 transcript.jsonl 合并解析目标 USER_INPUT 的 step_index，并计算需回滚到的目标步骤索引。 */
export function resolveRevertStepIndex(sessionId: string, options: AgyRevertOptions): number | "noop" | null {
	const sources = resolveTranscriptSources(sessionId);
	if (sources.length === 0) return null;
	const extractUserRequestBody = (content: string): string => {
		const m = /<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/.exec(content);
		// 与展示层一致：剥离 LenDeck 追加的 [Attachments] 区块后再比对，避免历史消息正文纯净后匹配失败
		return parseCliPromptAttachments((m ? m[1] : content).trim()).text.trim();
	};
	const stepMap = new Map<number, { step_index: number; type?: string; createdAtMs?: number; userText?: string }>();
	for (const { transcriptPath, maxStepIndex } of sources) {
		let raw = "";
		try {
			raw = readFileSync(transcriptPath, "utf8");
		} catch (error) {
			agyAcpLog.warn("agy_acp.revert.transcript_read_failed", {
				sid: sessionId,
				file: transcriptPath,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed = JSON.parse(trimmed) as {
					step_index?: unknown;
					type?: unknown;
					created_at?: unknown;
					content?: unknown;
				};
				if (typeof parsed.step_index === "number" && Number.isFinite(parsed.step_index)) {
					if (parsed.step_index > maxStepIndex) continue;
					// 同一 step_index 再次出现说明之前发生过回滚并重跑，覆盖为最新分支并清理更大序号的旧分叉残留
					for (const k of stepMap.keys()) {
						if (k > parsed.step_index) stepMap.delete(k);
					}
					const createdAtMs = typeof parsed.created_at === "string" ? Date.parse(parsed.created_at) : Number.NaN;
					const userText = typeof parsed.content === "string" ? extractUserRequestBody(parsed.content) : undefined;
					stepMap.set(parsed.step_index, {
						step_index: parsed.step_index,
						type: typeof parsed.type === "string" ? parsed.type : undefined,
						createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : undefined,
						userText,
					});
				}
			} catch {
				// 忽略单行损坏的 JSON
			}
		}
	}
	const userInputs = Array.from(stepMap.values())
		.sort((a, b) => a.step_index - b.step_index)
		.filter((entry) => entry.type === "USER_INPUT");
	if (userInputs.length === 0) return null;

	let target: { step_index: number } | undefined;
	const idMatch = /^agy-u-(\d+)$/.exec(options.messageId || "");
	if (idMatch) {
		const targetStep = Number.parseInt(idMatch[1], 10);
		target = userInputs.find((entry) => entry.step_index === targetStep);
	}
	let targetTs =
		typeof options.messageTimestamp === "number" && Number.isFinite(options.messageTimestamp)
			? options.messageTimestamp
			: Number.NaN;
	if (!Number.isFinite(targetTs)) {
		const tsMatch = /^u-(\d{10,15})-/.exec(options.messageId || "");
		if (tsMatch) targetTs = Number.parseInt(tsMatch[1], 10);
	}
	const normText = options.messageText ? parseCliPromptAttachments(options.messageText).text.trim() : "";
	if (!target && normText) {
		const textMatches = userInputs.filter((entry) => entry.userText === normText);
		if (textMatches.length === 1) {
			target = textMatches[0];
		} else if (textMatches.length > 1) {
			if (Number.isFinite(targetTs)) {
				target = textMatches.reduce((best, cur) => {
					const bestDiff = best.createdAtMs !== undefined ? Math.abs(best.createdAtMs - targetTs) : Infinity;
					const curDiff = cur.createdAtMs !== undefined ? Math.abs(cur.createdAtMs - targetTs) : Infinity;
					return curDiff < bestDiff ? cur : best;
				});
			} else {
				target = textMatches[textMatches.length - 1];
			}
		}
	}
	if (!target && Number.isFinite(targetTs)) {
		let bestEntry: (typeof userInputs)[number] | undefined;
		let bestDiff = 30_000;
		for (const entry of userInputs) {
			if (entry.createdAtMs === undefined) continue;
			const diff = Math.abs(entry.createdAtMs - targetTs);
			if (diff <= bestDiff) {
				bestDiff = diff;
				bestEntry = entry;
			}
		}
		target = bestEntry;
	}
	if (!target && !options.inclusive && options.userTurnIndex >= userInputs.length) {
		const lastEntry = userInputs[userInputs.length - 1];
		if (!Number.isFinite(targetTs) || lastEntry.createdAtMs === undefined || lastEntry.createdAtMs <= targetTs + 1000) {
			return "noop";
		}
	}
	if (!target && options.userTurnIndex >= 0 && options.userTurnIndex < userInputs.length) {
		target = userInputs[options.userTurnIndex];
	}
	if (!target) return null;
	if (options.inclusive) return target.step_index;
	if (target.step_index <= 0) return null;
	return target.step_index - 1;
}

/** 异步枚举指定进程正在监听的本地 TCP 端口。 */
export async function listListeningPortsForPid(pid: number): Promise<number[]> {
	const ports = new Set<number>();
	if (process.platform === "linux") {
		try {
			const { stdout: out } = await execFileAsync("ss", ["-tlnp"], { encoding: "utf8", timeout: 2000 });
			for (const line of out.split("\n")) {
				if (!line.includes(`pid=${pid},`) && !line.includes(`pid=${pid})`)) continue;
				const m = /(?:127\.0\.0\.1|0\.0\.0\.0|\*|\[::1?\]):(\d+)\b/.exec(line);
				if (m) {
					const port = Number.parseInt(m[1], 10);
					if (port > 0 && port <= 65535) ports.add(port);
				}
			}
		} catch (error) {
			agyAcpLog.debug("agy_acp.ports.ss_failed", {
				pid,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		if (ports.size === 0) {
			try {
				const socketInodes = new Set<string>();
				const fdDir = `/proc/${pid}/fd`;
				for (const name of await readdir(fdDir)) {
					try {
						const target = await readlink(join(fdDir, name));
						const m = /^socket:\[(\d+)\]$/.exec(target);
						if (m) socketInodes.add(m[1]);
					} catch {}
				}
				if (socketInodes.size > 0) {
					const tcpRaw = await readFile(`/proc/${pid}/net/tcp`, "utf8");
					for (const line of tcpRaw.split("\n").slice(1)) {
						const cols = line.trim().split(/\s+/);
						if (cols.length < 10 || cols[3] !== "0A") continue;
						if (!socketInodes.has(cols[9])) continue;
						const [ipHex, portHex] = (cols[1] || "").split(":");
						if (ipHex !== "0100007F" && ipHex !== "00000000") continue;
						const port = Number.parseInt(portHex || "", 16);
						if (port > 0 && port <= 65535) ports.add(port);
					}
				}
			} catch (error) {
				agyAcpLog.debug("agy_acp.ports.proc_failed", {
					pid,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	} else if (process.platform === "win32") {
		try {
			const { stdout: out } = await execFileAsync("netstat", ["-ano", "-p", "tcp"], {
				encoding: "utf8",
				timeout: 3000,
				windowsHide: true,
			});
			for (const line of out.split(/\r?\n/)) {
				if (!/\bLISTENING\b/i.test(line)) continue;
				const cols = line.trim().split(/\s+/);
				if (cols.length < 5 || Number.parseInt(cols[cols.length - 1], 10) !== pid) continue;
				const m = /:(\d+)$/.exec(cols[1] || "");
				if (m) {
					const port = Number.parseInt(m[1], 10);
					if (port > 0 && port <= 65535) ports.add(port);
				}
			}
		} catch (error) {
			agyAcpLog.debug("agy_acp.ports.netstat_failed", {
				pid,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return Array.from(ports);
}

/** ConnectRPC 明文 HTTP 端口探测缓存（按 PID 缓存，含并发去重与 CSRF 拦截记录）。 */
export class AgyConnectRpcCache {
	private pid: number | null = null;
	private port: number | null = null;
	csrfBlockedPid: number | null = null;
	private discovering: { pid: number; promise: Promise<number | null> } | null = null;

	reset(): void {
		this.pid = null;
		this.port = null;
		this.csrfBlockedPid = null;
		this.discovering = null;
	}

	async discover(pid: number): Promise<number | null> {
		if (this.pid === pid && this.port !== null) return this.port;
		if (this.discovering?.pid === pid) return this.discovering.promise;
		const promise = this.probe(pid).finally(() => {
			if (this.discovering?.promise === promise) this.discovering = null;
		});
		this.discovering = { pid, promise };
		return promise;
	}

	listListeningPorts(pid: number): Promise<number[]> {
		return listListeningPortsForPid(pid);
	}

	async probe(pid: number): Promise<number | null> {
		this.csrfBlockedPid = null;
		const candidates = await this.listListeningPorts(pid);
		for (const port of candidates) {
			try {
				const res = await fetch(
					`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/RevertToCascadeStep`,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: "{}",
						signal: AbortSignal.timeout(2000),
					},
				);
				if (res.status === 400) {
					const body = await res.text().catch(() => "");
					if (body.includes("invalid_argument")) {
						this.pid = pid;
						this.port = port;
						return port;
					}
				} else if (res.status === 401) {
					const body = await res.text().catch(() => "");
					if (/csrf|unauthenticated/i.test(body)) {
						this.csrfBlockedPid = pid;
						agyAcpLog.warn("agy_acp.connect_rpc.csrf_blocked", { pid, port });
					}
				}
			} catch (error) {
				agyAcpLog.debug("agy_acp.connect_rpc.probe_failed", {
					pid,
					port,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return null;
	}
}

export interface AgyHistoryContext {
	readonly cwd: string;
	readonly loadedSessions: Map<string, { cwd: string; modelId: string; effort: string; mode?: string }>;
	readonly suppressReplaySessionIds: Set<string>;
	readonly connectRpc: AgyConnectRpcCache;
	getActiveSessionId(): string | null;
	setActiveSessionId(sessionId: string): void;
	getAgentVersion(): string | null;
	ensureConnection(): Promise<AcpConnection>;
	getMcpServers(): AcpMcpServer[];
	buildSystemPromptMeta(): Record<string, unknown> | undefined;
	markSessionLoaded(sessionId: string): void;
	resolveRevertStepIndex?: typeof resolveRevertStepIndex;
}

async function reloadSessionCursorSilently(
	ctx: AgyHistoryContext,
	connection: AcpConnection,
	sessionId: string,
): Promise<void> {
	ctx.suppressReplaySessionIds.add(sessionId);
	try {
		const sessionMeta = ctx.buildSystemPromptMeta();
		await connection.request(
			"session/load",
			{
				sessionId,
				cwd: ctx.cwd,
				mcpServers: ctx.getMcpServers(),
				...(sessionMeta ? { _meta: sessionMeta } : {}),
			},
			30_000,
		);
	} finally {
		ctx.suppressReplaySessionIds.delete(sessionId);
	}
	ctx.setActiveSessionId(sessionId);
	ctx.loadedSessions.set(sessionId, { cwd: ctx.cwd, modelId: "", effort: "" });
	ctx.markSessionLoaded(sessionId);
}

/** 执行 AGY 回滚：优先官方 session/fork 按 messageId 截断，旧版不支持时回退 ConnectRPC RevertToCascadeStep。 */
export async function executeAgyAcpRevert(
	ctx: AgyHistoryContext,
	sessionId: string,
	options: AgyRevertOptions,
): Promise<{ ok: boolean; reason?: string; mutated?: boolean; newSessionId?: string }> {
	if (!sessionId) return { ok: false, reason: "缺少 sessionId" };
	try {
		const revertStepIndex = (ctx.resolveRevertStepIndex ?? resolveRevertStepIndex)(sessionId, options);
		if (revertStepIndex === "noop") return { ok: true };
		if (revertStepIndex === null) {
			return {
				ok: false,
				reason: `无法从 transcript.jsonl 解析可回滚步骤（messageId=${options.messageId}, userTurnIndex=${options.userTurnIndex}）`,
			};
		}
		const connection = await ctx.ensureConnection();
		const mcpServers = ctx.getMcpServers();
		const sessionMeta = ctx.buildSystemPromptMeta();
		const ensureSessionResumed = async () => {
			ctx.suppressReplaySessionIds.add(sessionId);
			try {
				await connection.request(
					"session/resume",
					{
						sessionId,
						cwd: ctx.cwd,
						mcpServers,
						...(sessionMeta ? { _meta: sessionMeta } : {}),
					},
					30_000,
				);
				ctx.loadedSessions.set(sessionId, { cwd: ctx.cwd, modelId: "", effort: "" });
			} catch (resumeErr) {
				console.warn("[agy-acp] revertToTurn pre-resume failed:", resumeErr);
			} finally {
				ctx.suppressReplaySessionIds.delete(sessionId);
			}
		};
		if (!ctx.loadedSessions.has(sessionId)) await ensureSessionResumed();

		const canUseMessageIdFork = supportsMessageIdFork(ctx.getAgentVersion());
		const existingJetbrains =
			sessionMeta && typeof sessionMeta.jetbrains === "object" && sessionMeta.jetbrains !== null
				? (sessionMeta.jetbrains as Record<string, unknown>)
				: {};
		const existingAir =
			typeof existingJetbrains.air === "object" && existingJetbrains.air !== null
				? (existingJetbrains.air as Record<string, unknown>)
				: {};
		const forkMeta: Record<string, unknown> = {
			...(sessionMeta ?? {}),
			jetbrains: {
				...existingJetbrains,
				air: {
					...existingAir,
					fork: { messageId: `step-${revertStepIndex}` },
				},
			},
		};
		const callAcpFork = () =>
			connection.request<{ sessionId?: string }>(
				"session/fork",
				{ sessionId, cwd: ctx.cwd, mcpServers, _meta: forkMeta },
				30_000,
			);

		let fallbackToConnectRpc = !canUseMessageIdFork;
		let lastForkError: string | null = null;
		const retryDelaysMs = [300, 600];
		if (canUseMessageIdFork) {
			for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
				try {
					const forkRes = await callAcpFork();
					const newSid = typeof forkRes?.sessionId === "string" ? forkRes.sessionId.trim() : "";
					if (newSid) {
						ctx.loadedSessions.delete(sessionId);
						if (ctx.getActiveSessionId() === sessionId) ctx.setActiveSessionId(newSid);
						ctx.loadedSessions.set(newSid, { cwd: ctx.cwd, modelId: "", effort: "" });
						recordForkSource(newSid, sessionId, revertStepIndex);
						ctx.markSessionLoaded(newSid);
						return { ok: true, newSessionId: newSid };
					}
					fallbackToConnectRpc = true;
					break;
				} catch (forkErr) {
					const msg = forkErr instanceof Error ? forkErr.message : String(forkErr);
					lastForkError = msg;
					if (attempt < retryDelaysMs.length && /run state not found/i.test(msg)) {
						if (attempt === 0) await ensureSessionResumed();
						await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
						continue;
					}
					if (/-32601|method not found|session\/fork.*not supported|not implemented/i.test(msg)) {
						fallbackToConnectRpc = true;
						break;
					}
					console.warn(
						`[agy-acp] revertToTurn session/fork failed (sid=${sessionId}, step=${revertStepIndex}): ${msg}`,
					);
					return { ok: false, reason: `session/fork 失败：${msg}` };
				}
			}
		}
		if (!fallbackToConnectRpc) {
			return {
				ok: false,
				reason: lastForkError ? `session/fork 失败：${lastForkError}` : "session/fork 未返回新会话 ID",
			};
		}

		const pid = connection.pid;
		if (!pid) return { ok: false, reason: "未获取到 agy acp 进程 PID" };
		let port = await ctx.connectRpc.discover(pid);
		if (!port) {
			await ensureSessionResumed();
			port = await ctx.connectRpc.discover(pid);
		}
		if (!port) {
			if (ctx.connectRpc.csrfBlockedPid === pid) {
				return {
					ok: false,
					reason: `进程 PID=${pid} 的本地 ConnectRPC 已开启 CSRF 鉴权（agy 1.6.0+ 已禁止外部直连），且 session/fork 未返回新会话`,
				};
			}
			return { ok: false, reason: `未探测到进程 PID=${pid} 的明文 ConnectRPC 端口` };
		}
		const callRevert = () =>
			fetch(`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/RevertToCascadeStep`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ cascadeId: sessionId, stepIndex: revertStepIndex, conversationOnly: true }),
				signal: AbortSignal.timeout(5000),
			});
		let res = await callRevert();
		let errBody = res.status !== 200 ? await res.text().catch(() => "") : "";
		for (
			let attempt = 0;
			attempt < retryDelaysMs.length && res.status !== 200 && errBody.includes("run state not found");
			attempt++
		) {
			if (attempt === 0) await ensureSessionResumed();
			await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
			res = await callRevert();
			errBody = res.status !== 200 ? await res.text().catch(() => "") : "";
		}
		if (res.status !== 200) {
			if (errBody.includes("step_index out of bounds")) {
				console.warn(
					`[agy-acp] RevertToCascadeStep step_index=${revertStepIndex} out of bounds for ${sessionId}, syncing cursor via session/load`,
				);
				try {
					await reloadSessionCursorSilently(ctx, connection, sessionId);
				} catch (loadErr) {
					const msg = loadErr instanceof Error ? loadErr.message : String(loadErr);
					console.warn(`[agy-acp] revertToTurn session/load after out-of-bounds failed (sid=${sessionId}): ${msg}`);
					return { ok: false, reason: msg, mutated: true };
				}
				return { ok: true };
			}
			console.warn(
				`[agy-acp] RevertToCascadeStep returned HTTP ${res.status} (sid=${sessionId}, step=${revertStepIndex}, pid=${pid}, port=${port}): ${errBody}`,
			);
			return {
				ok: false,
				reason: `RevertToCascadeStep 返回 HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ""}`,
			};
		}
		try {
			await reloadSessionCursorSilently(ctx, connection, sessionId);
		} catch (loadErr) {
			const msg = loadErr instanceof Error ? loadErr.message : String(loadErr);
			console.warn(`[agy-acp] revertToTurn session/load failed (sid=${sessionId}): ${msg}`);
			return { ok: false, reason: msg, mutated: true };
		}
		return { ok: true };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.warn("[agy-acp] revertToTurn failed:", msg);
		return { ok: false, reason: msg };
	}
}

/** 通过 AGY ACP 原生 session/fork 从现有会话分叉出独立新会话，保留完整上下文与前缀缓存。 */
export async function executeAgyAcpFork(ctx: AgyHistoryContext, sessionId: string): Promise<string> {
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	if (!sid) return "";
	try {
		const connection = await ctx.ensureConnection();
		const mcpServers = ctx.getMcpServers();
		const sessionMeta = ctx.buildSystemPromptMeta();
		const metaField = sessionMeta ? { _meta: sessionMeta } : {};
		if (!ctx.loadedSessions.has(sid)) {
			try {
				await connection.request("session/resume", { sessionId: sid, cwd: ctx.cwd, mcpServers, ...metaField }, 30_000);
				ctx.loadedSessions.set(sid, { cwd: ctx.cwd, modelId: "", effort: "" });
			} catch (resumeErr) {
				console.warn("[agy-acp] forkSession pre-resume failed:", resumeErr);
			}
		}
		const res = await connection.request<{ sessionId?: string }>(
			"session/fork",
			{ sessionId: sid, cwd: ctx.cwd, mcpServers, ...metaField },
			30_000,
		);
		const newSid = typeof res?.sessionId === "string" ? res.sessionId.trim() : "";
		if (!newSid) return "";
		ctx.setActiveSessionId(newSid);
		ctx.loadedSessions.set(newSid, { cwd: ctx.cwd, modelId: "", effort: "" });
		recordForkSource(newSid, sid, Number.POSITIVE_INFINITY);
		ctx.markSessionLoaded(newSid);
		return newSid;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.warn("[agy-acp] forkSession failed:", msg);
		return "";
	}
}
