import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ENGINE_CATALOG, ENGINE_IDS } from "../../shared/engine-catalog-meta.js";
import {
	ENGINE_DEFINITIONS,
	ENGINE_DEFINITION_LIST,
	getEngineBgSiblings,
	getEngineDefaultCapabilities,
	getEngineDefinition,
} from "../../server/engine-definition.js";
import { DEFAULT_PI_CAPABILITIES } from "../../server/engine-capabilities.js";
import { buildUnsupportedCapabilityNotice, invokeSessionCapability } from "../../server/domains/session-capability.js";
import { handleInteractiveResponseMessage } from "../../server/routes/dispatch/dispatch-interactive.js";
import { handleSandboxMessage } from "../../server/routes/dispatch/dispatch-sandbox.js";
import { handlePlanAndGoalMessage } from "../../server/routes/dispatch/dispatch-plan-schedule.js";
import type { AgentEngineCapabilities, ServerMessage } from "../../server/protocol.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function walkTsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkTsFiles(full));
		else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) out.push(full);
	}
	return out;
}

describe("DF-09: multi-engine capability single source & truth guard", () => {
	it("ENGINE_DEFINITIONS 覆盖全部 ENGINE_IDS 且与 ENGINE_CATALOG 严格同构", () => {
		expect(Object.keys(ENGINE_DEFINITIONS)).toEqual([...ENGINE_IDS]);
		expect(ENGINE_DEFINITION_LIST.map((d) => d.id)).toEqual([...ENGINE_IDS]);
		for (const id of ENGINE_IDS) {
			const def = getEngineDefinition(id);
			expect(def.id).toBe(id);
			expect(def.meta).toBe(ENGINE_CATALOG[id]);
			expect(getEngineDefaultCapabilities(id)).toBe(def.defaultCapabilities);
		}
		expect(getEngineBgSiblings("agy")).toEqual(["agy-acp", "agy-quick", "agy-q"]);
		expect(getEngineBgSiblings("pi")).toEqual([]);
	});

	it("invokeSessionCapability 在方法缺失时下发结构化双语 notice，存在时正常调用不发 notice", () => {
		const sent: ServerMessage[] = [];
		const emit = (m: ServerMessage) => sent.push(m);
		const emptySession: { foo?: (n: number) => number } = {};
		const missing = invokeSessionCapability(
			emptySession,
			"foo",
			{ code: "test_cap", labelZh: "测试能力", labelEn: "test capability" },
			emit,
			(fn) => fn(1),
		);
		expect(missing.supported).toBe(false);
		expect(sent).toEqual([
			buildUnsupportedCapabilityNotice({ code: "test_cap", labelZh: "测试能力", labelEn: "test capability" }),
		]);

		sent.length = 0;
		const okSession = { foo: (n: number) => n * 2 };
		const ok = invokeSessionCapability(
			okSession,
			"foo",
			{ code: "test_cap", labelZh: "测试能力", labelEn: "test capability" },
			emit,
			(fn) => fn(21),
		);
		expect(ok).toEqual({ supported: true, result: 42 });
		expect(sent).toEqual([]);
	});

	it("关键路由遇到缺失可选能力方法时不再静默吞掉交互（审批 / 沙盒 / 计划模式）", () => {
		const sent: ServerMessage[] = [];
		const send = (m: ServerMessage) => sent.push(m);
		const emptyCs = {} as any;

		// 1. tool_approval_response 缺失 resolveToolApproval
		expect(
			handleInteractiveResponseMessage(
				{ type: "tool_approval_response", id: "a1", decision: "allow" } as any,
				emptyCs,
				{},
				"c1",
				send,
			),
		).toBe(true);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ type: "notice", level: "warning" });
		expect((sent[0] as { text: string }).text).toContain("[unsupported:tool_approval]");

		// 2. create_sandbox 缺失 createSandbox
		const notices: Array<{ level: string; text: string; textEn?: string }> = [];
		const enqueueWorkspaceCommand = vi.fn();
		expect(
			handleSandboxMessage(
				{ type: "create_sandbox", name: "sb1" } as any,
				{
					session: emptyCs,
					enqueueWorkspaceCommand,
					emitNotice: (level: string, text: string, textEn?: string) => notices.push({ level, text, textEn }),
				} as any,
			),
		).toBe(true);
		expect(enqueueWorkspaceCommand).not.toHaveBeenCalled();
		expect(notices).toHaveLength(1);
		expect(notices[0].text).toContain("[unsupported:sandboxes]");

		// 3. set_plan_mode 缺失 setPlanMode
		sent.length = 0;
		expect(handlePlanAndGoalMessage({ type: "set_plan_mode", enabled: true } as any, emptyCs, send)).toBe(true);
		expect(sent).toHaveLength(1);
		expect((sent[0] as { text: string }).text).toContain("[unsupported:plan_mode]");

		// 4. 已实现 resolveQuestion（如 UniversalSession）但未命中迟到应答时，不得误报 unsupported
		sent.length = 0;
		const universalLikeCs = { interaction: { resolveQuestion: () => false } } as any;
		expect(
			handleInteractiveResponseMessage(
				{ type: "question_answer", id: "q-stale", answers: [] } as any,
				universalLikeCs,
				{},
				"c1",
				send,
			),
		).toBe(true);
		expect(sent).toEqual([]);
	});

	it("前端消费 useEngineCapabilities() 只读取 AgentEngineCapabilities 已声明的合法字段", () => {
		const validKeys = new Set<string>(Object.keys(DEFAULT_PI_CAPABILITIES as AgentEngineCapabilities));
		const webDir = join(REPO_ROOT, "web", "src");
		const invalidReads: string[] = [];

		for (const file of walkTsFiles(webDir)) {
			const src = readFileSync(file, "utf8");
			const varMatches = [...src.matchAll(/const\s+(\w+)\s*=\s*useEngineCapabilities\(\)/g)];
			for (const m of varMatches) {
				const varName = m[1];
				const propRe = new RegExp(`\\b${varName}\\.([A-Za-z0-9_]+)\\b`, "g");
				for (const pm of src.matchAll(propRe)) {
					const prop = pm[1];
					if (!validKeys.has(prop)) {
						invalidReads.push(`${relative(REPO_ROOT, file)}: ${varName}.${prop}`);
					}
				}
			}
		}

		expect(invalidReads).toEqual([]);
	});
});
