import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ClientSession } from "../../server/agent-service.js";
import { DshClientSession } from "../../server/dsh/dsh-agent-service.js";
import { UniversalSession } from "../../server/universal/universal-session.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** 三套引擎会话共同必须实现的最小核心 DispatchSession 方法矩阵（ARCH-01）。 */
const REQUIRED_CORE_METHODS = [
	"prompt",
	"removeQueued",
	"abort",
	"abortBash",
	"retryLast",
	"flushSnapshot",
	"pushSlashCommands",
	"setCwd",
	"setWorkspaceRoots",
	"emitNotice",
	"activeConversations",
	"pendingMessages",
	"newChat",
	"switchConversation",
	"deleteSession",
	"listModels",
	"setModel",
	"setThinking",
	"dispose",
] as const;

/** 三套引擎会话共同必须通过 getter 暴露的最小域端口集合（DF-A5 / DF-A7 / DF-A8）。 */
const REQUIRED_CORE_PORTS = ["terminals", "models", "settings", "interaction"] as const;

describe("ARCH-01 · 三套引擎会话 DispatchSession 契约与能力矩阵守卫", () => {
	it("ClientSession / UniversalSession / DshClientSession 均显式声明 implements DispatchSession", () => {
		const checks: Array<{ file: string; pattern: RegExp }> = [
			{ file: "server/agent-service.ts", pattern: /export class ClientSession implements DispatchSession\b/ },
			{
				file: "server/universal/universal-session.ts",
				pattern: /export class UniversalSession implements DispatchSession\b/,
			},
			{
				file: "server/dsh/dsh-agent-service.ts",
				pattern: /export class DshClientSession implements DispatchSession\b/,
			},
		];
		for (const { file, pattern } of checks) {
			const src = readFileSync(resolve(ROOT, file), "utf8");
			expect(src, `${file} 必须显式声明 implements DispatchSession`).toMatch(pattern);
		}
	});

	it("三套会话原型均提供最小必需 DispatchSession 方法集合", () => {
		const engines = [
			{ name: "ClientSession", proto: ClientSession.prototype as unknown as Record<string, unknown> },
			{ name: "UniversalSession", proto: UniversalSession.prototype as unknown as Record<string, unknown> },
			{ name: "DshClientSession", proto: DshClientSession.prototype as unknown as Record<string, unknown> },
		];
		for (const { name, proto } of engines) {
			const missing = REQUIRED_CORE_METHODS.filter((method) => typeof proto[method] !== "function");
			expect(missing, `${name} 缺失必需 DispatchSession 方法`).toEqual([]);
			const missingPorts = REQUIRED_CORE_PORTS.filter(
				(port) => typeof Object.getOwnPropertyDescriptor(proto, port)?.get !== "function",
			);
			expect(missingPorts, `${name} 缺失必需 DispatchSession 域端口 getter`).toEqual([]);
		}
	});
});
