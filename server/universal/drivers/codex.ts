import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { BaseAgentDriver, type AgentCapabilities, type AgentEventSink, type AgentTurnUsage } from "../driver-base.js";
import type { PromptAttachment } from "../../protocol.js";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import { spawnChildPiped, type SpawnedChild } from "../../spawn-child.js";
import { decodeInlineImage, describeCliAttachment } from "../../domains/attachments.js";
import { collectEnabledMcpServers, toCodexMcpOverrides } from "../engine-mcp.js";
import { isProtocolSupportedByEngine, listCustomModelsFromConfig } from "../../model-resolver.js";
import { createLogger } from "../../logger.js";

const codexLog = createLogger("driver-codex");

export interface CodexDriverOptions {
	executablePath?: string;
	agentDir?: string;
	dataDir?: string;
}

export async function probeCodex(
	executablePath?: string,
): Promise<{ available: boolean; version?: string; error?: string }> {
	const result = await probeEngineCliVersion("codex", executablePath);
	return result.available && result.version
		? { ...result, version: result.version.replace(/^codex(?:-cli)?\s+/i, "") }
		: result;
}

/** Text content of a completed `mcp_tool_call` item (`result.content[].text`), if any. */
function mcpResultText(item: any): string | undefined {
	if (item?.type !== "mcp_tool_call" || !Array.isArray(item.result?.content)) return undefined;
	const text = item.result.content
		.map((part: any) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
		.filter(Boolean)
		.join("\n");
	return text || undefined;
}

interface ActiveRun {
	child: ChildProcessWithoutNullStreams;
	stop: SpawnedChild["stop"];
	done: Promise<void>;
	cancelled: boolean;
	stopped?: Promise<void>;
}

export class CodexDriver extends BaseAgentDriver {
	readonly id = "codex";
	readonly name = "Codex";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: false,
		supportsHistoryEdit: false,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: false,
		supportsSubagents: true,
	};
	private sessionId = "";
	private model = "default";
	private effort = "medium";
	private active?: ActiveRun;
	private disposed = false;
	constructor(
		cwd: string,
		private readonly options: CodexDriverOptions = {},
	) {
		super(cwd);
	}

	async createSession(): Promise<string> {
		this.sessionId = "";
		return "";
	}
	async resumeSession(sessionId: string): Promise<void> {
		this.sessionId = sessionId;
	}
	getActiveSessionId(): string {
		return this.sessionId;
	}
	async setModel(modelId: string): Promise<void> {
		this.model = modelId.replace(/^codex\//, "");
	}
	setThinkingLevel(level: string): void {
		const valid = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
		this.effort = valid.includes(level) ? level : "medium";
	}
	getSupportedThinkingLevels(): string[] {
		return ["minimal", "low", "medium", "high", "xhigh"];
	}
	async listModels(): Promise<Array<{ id: string; name: string }>> {
		const rows = [{ id: "default", name: "Codex config default" }];
		const seen = new Set(rows.map((row) => row.id));
		// 新版 codex 写 models.json，旧版写 models_cache.json：两者字段同为 slug / display_name，挨个试。
		const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
		for (const file of ["models.json", "models_cache.json"]) {
			let models: unknown;
			try {
				models = JSON.parse(readFileSync(join(codexHome, file), "utf8")).models;
			} catch {
				continue;
			}
			if (!Array.isArray(models)) continue;
			for (const model of models) {
				const slug = typeof model?.slug === "string" ? model.slug : "";
				if (!slug || seen.has(slug)) continue;
				seen.add(slug);
				rows.push({ id: slug, name: model.display_name || slug });
			}
			break;
		}
		// webui 自定义 provider：CodexAcpDriver 只认 `provider/model` 形态并据此起改写代理注入网关，
		// 所以 id 必须保留 provider 前缀，且只收 Codex 说得通的 responses 协议。
		for (const custom of listCustomModelsFromConfig(this.options.agentDir, (entry) =>
			isProtocolSupportedByEngine("codex", entry.api, entry.providerId, entry.modelId),
		)) {
			// providerId 为 codex 时 CodexAcpDriver 会当成内置模型处理，选中后必然 set_model 失败，不列。
			if (custom.providerId === "codex") continue;
			const id = `${custom.providerId}/${custom.modelId}`;
			if (seen.has(id)) continue;
			seen.add(id);
			rows.push({ id, name: custom.name });
		}
		return rows;
	}

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) throw new Error("Codex driver disposed");
		if (this.active) throw new Error("Codex is already running");
		const cwd = this.cwd;
		let imageDir: string | undefined;
		const imageArgs: string[] = [];
		let input = prompt;
		try {
			for (const att of attachments ?? []) {
				if (att.imageData && !att.fileData && !att.uploadPath) {
					const image = decodeInlineImage(att);
					if (!image) throw new Error("Unsupported Codex image format");
					if (image.data.length > 28 * 1024 * 1024) throw new Error("Codex image exceeds size limit");
					imageDir ??= mkdtempSync(join(tmpdir(), "pi-codex-images-"));
					const path = join(imageDir, `${imageArgs.length}.${image.mimeType.split("/")[1]}`);
					writeFileSync(path, Buffer.from(image.data, "base64"), { mode: 0o600 });
					imageArgs.push("--image", path);
					continue;
				}
				const note = describeCliAttachment(att);
				if (note) input += `\n${note}`;
			}
			const mcp = toCodexMcpOverrides(
				collectEnabledMcpServers({ cwd, agentDir: this.options.agentDir, dataDir: this.options.dataDir }),
			);
			const launch = resolveEngineCliLaunch("codex", { executablePath: this.options.executablePath, cwd });
			const args = [
				...launch.args,
				"--ask-for-approval",
				"never",
				"exec",
				"--json",
				"--skip-git-repo-check",
				"--sandbox",
				"workspace-write",
				"--color",
				"never",
				"-c",
				`model_reasoning_effort=${JSON.stringify(this.effort)}`,
				...mcp.args,
			];
			if (this.model !== "default") args.push("--model", this.model);
			if (this.sessionId) args.push("resume", this.sessionId);
			args.push(...imageArgs, "-");
			const spawned = (() => {
				try {
					return spawnChildPiped({
						cmd: launch.file,
						args,
						cwd,
						env: mcp.env,
					});
				} catch (err) {
					codexLog.error("driver_spawn_failed", { err });
					throw err;
				}
			})();
			const child = spawned.child;
			let finish!: () => void;
			const run: ActiveRun = {
				child,
				stop: spawned.stop,
				cancelled: false,
				done: new Promise<void>((resolve) => {
					finish = resolve;
				}),
			};
			this.active = run;
			const decoder = new StringDecoder("utf8");
			let pending = "",
				stderr = "",
				error: Error | undefined,
				completed = false,
				settled = false;
			let usage: AgentTurnUsage | undefined;
			const texts = new Map<string, string>();
			const tools = new Set<string>();
			const parse = (line: string) => {
				if (!line.trim() || run.cancelled) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					throw new Error("Invalid Codex JSON event");
				}
				if (event.type === "thread.started" && typeof event.thread_id === "string") {
					this.sessionId = event.thread_id;
					sink.onSessionStarted?.(event.thread_id);
				} else if (event.type === "turn.completed") {
					completed = true;
					const u = event.usage ?? {};
					const cached = u.cached_input_tokens ?? 0;
					usage = {
						inputTokens: Math.max(0, (u.input_tokens ?? 0) - cached),
						cacheReadTokens: cached,
						outputTokens: u.output_tokens ?? 0,
					};
				} else if (event.type === "turn.failed") error = new Error(event.error?.message || "Codex turn failed");
				else if (event.type === "error") error = new Error(event.message || "Codex error");
				else if (event.type?.startsWith("item.") && event.item) {
					const item = event.item,
						id = String(item.id);
					if (item.type === "agent_message" || item.type === "reasoning") {
						const text = typeof item.text === "string" ? item.text : "";
						const previous = texts.get(id) ?? "";
						const delta = text.startsWith(previous) ? text.slice(previous.length) : text;
						texts.set(id, text);
						if (delta) {
							if (item.type === "reasoning") sink.onThinkingDelta(delta);
							else sink.onTextDelta(delta);
						}
					} else if (
						["command_execution", "file_change", "mcp_tool_call", "web_search", "todo_list"].includes(item.type)
					) {
						if (!tools.has(id)) {
							tools.add(id);
							sink.onToolStart(
								id,
								item.type,
								item.type === "command_execution" ? { command: item.command } : { ...item },
							);
						}
						if (event.type === "item.completed")
							sink.onToolEnd(id, {
								output: item.aggregated_output ?? mcpResultText(item) ?? JSON.stringify(item),
								...(item.status === "failed" ||
								item.error ||
								(typeof item.exit_code === "number" && item.exit_code !== 0)
									? { error: item.error?.message || `Codex ${item.type} failed (${item.exit_code ?? item.status})` }
									: {}),
							});
					}
				}
			};
			const fail = (err: unknown) => {
				error = err instanceof Error ? err : new Error(String(err));
				void this.stopRun(run);
			};
			child.stdout?.on("data", (chunk: Buffer) => {
				try {
					pending += decoder.write(chunk);
					if (pending.length > 8 * 1024 * 1024) throw new Error("Codex output event exceeds limit");
					let newline: number;
					while ((newline = pending.indexOf("\n")) >= 0) {
						const line = pending.slice(0, newline);
						pending = pending.slice(newline + 1);
						parse(line);
					}
				} catch (err) {
					fail(err);
				}
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr = (stderr + chunk.toString()).slice(-8000);
			});
			child.stdin?.on("error", (err) => {
				if (!run.cancelled) error = err;
			});
			const settle = (code: number | null) => {
				if (settled) return;
				settled = true;
				try {
					pending += decoder.end();
					if (pending.trim() && !run.cancelled) parse(pending);
					if (this.active === run) this.active = undefined;
					if (run.cancelled) {
						if (error) sink.onError(error);
					} else if (error || code !== 0 || !completed)
						sink.onError(error ?? new Error(stderr.trim() || `Codex exited before completion (${code})`));
					else sink.onTurnComplete({ usage });
				} catch (err) {
					sink.onError(err instanceof Error ? err : String(err));
				} finally {
					if (this.active === run) this.active = undefined;
					finish();
				}
			};
			child.on("error", (err) => {
				codexLog.warn("driver_process_error", { err });
				error = err;
				settle(null);
			});
			child.on("close", (code) => {
				if (code !== 0 && code !== null) codexLog.warn("driver_process_exit", { code, completed });
				else codexLog.info("driver_process_exit", { code, completed });
				settle(code);
			});
			child.stdin?.end(input);
			await run.done;
		} finally {
			if (imageDir) rmSync(imageDir, { recursive: true, force: true });
		}
	}

	private stopRun(run: ActiveRun): Promise<void> {
		if (run.stopped) return run.stopped;
		run.cancelled = true;
		run.stopped = (async () => {
			if (run.child.pid) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					// 整棵树收口到单源 stop()；仍保留 3s 上限（超时就往下走，不等确认）。
					await Promise.race([
						run.stop({ timeoutMs: 3000 }).then(() => undefined),
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, 3000);
						}),
					]);
				} finally {
					if (timer) clearTimeout(timer);
				}
			} else run.child.kill();
			await Promise.race([
				run.done,
				new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 3000);
					timer.unref();
					run.done.then(() => clearTimeout(timer));
				}),
			]);
		})();
		return run.stopped;
	}
	async abort(): Promise<void> {
		if (this.active) await this.stopRun(this.active);
	}
	async dispose(): Promise<void> {
		this.disposed = true;
		await this.abort();
	}
}
