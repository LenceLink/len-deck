import { isValidElement, type ReactElement } from "react";
import { describe, expect, it } from "vitest";
import {
	FiAnchor,
	FiArchive,
	FiBox,
	FiCheckSquare,
	FiCompass,
	FiEdit2,
	FiEdit3,
	FiFilePlus,
	FiFileText,
	FiHelpCircle,
	FiLayers,
	FiMessageSquare,
	FiSearch,
	FiTerminal,
	FiTool,
} from "react-icons/fi";
import { resolveToolSemanticKind } from "../../web/src/tool-args.js";
import { resolveToolVisual, toolIcon, toolIconClass } from "../../web/src/tool-visual.js";

function iconType(name: string) {
	const element = toolIcon(name);
	expect(isValidElement(element)).toBe(true);
	return (element as ReactElement).type;
}

describe("tool-visual — 跨引擎工具图标与色调", () => {
	it("agy 工具名映射到正确的语义图标", () => {
		expect(iconType("run_command")).toBe(FiTerminal);
		expect(iconType("read_file")).toBe(FiFileText);
		expect(iconType("view_file")).toBe(FiFileText);
		expect(iconType("write_file")).toBe(FiEdit3);
		expect(iconType("edit_file")).toBe(FiEdit2);
		expect(iconType("grep_search")).toBe(FiSearch);
		expect(iconType("find_by_name")).toBe(FiCompass);
		expect(iconType("invoke_subagent")).toBe(FiLayers);
		expect(iconType("define_subagent")).toBe(FiLayers);
		expect(iconType("manage_subagents")).toBe(FiLayers);
		expect(iconType("call_mcp_tool")).toBe(FiBox);
		expect(iconType("send_message")).toBe(FiMessageSquare);
		expect(iconType("compress")).toBe(FiArchive);
		expect(iconType("hook")).toBe(FiAnchor);
		expect(iconType("ask_question")).toBe(FiHelpCircle);
		expect(iconType("update_steps")).toBe(FiCheckSquare);
	});

	it("claude / codebuddy / codex / dsh 的常见别名不再落默认图标", () => {
		expect(iconType("Bash")).toBe(FiTerminal);
		expect(iconType("Read")).toBe(FiFileText);
		expect(iconType("Edit")).toBe(FiEdit2);
		expect(iconType("Write")).toBe(FiEdit3);
		expect(iconType("Glob")).toBe(FiCompass);
		expect(iconType("AskUserQuestion")).toBe(FiHelpCircle);
		expect(iconType("command_execution")).toBe(FiTerminal);
		expect(iconType("file_change")).toBe(FiEdit2);
		expect(iconType("tool-subagent-control")).toBe(FiLayers);
		expect(iconType("tool-bash")).toBe(FiTerminal);
		expect(iconType("tool-fs-search")).toBe(FiSearch);
	});

	it("色调与语义类别一致", () => {
		expect(toolIconClass("run_command")).toBe("toolcall-icon tc-tone-exec");
		expect(toolIconClass("read_file")).toBe("toolcall-icon tc-tone-read");
		expect(toolIconClass("write_file")).toBe("toolcall-icon tc-tone-edit");
		expect(toolIconClass("grep_search")).toBe("toolcall-icon tc-tone-search");
		expect(toolIconClass("invoke_subagent")).toBe("toolcall-icon tc-tone-agent");
		expect(toolIconClass("ask_question")).toBe("toolcall-icon tc-tone-ui");
	});

	it("未识别工具回退默认图标，不误伤 pi 原有工具", () => {
		expect(iconType("some_future_tool")).toBe(FiTool);
		expect(toolIconClass("some_future_tool")).toBe("toolcall-icon tc-tone-default");
		expect(iconType("bash")).toBe(FiTerminal);
		expect(iconType("read")).toBe(FiFileText);
		expect(iconType("patch")).toBe(FiFilePlus);
		expect(iconType("apply_patch")).toBe(FiFilePlus);
		expect(resolveToolVisual("bash").tone).toBe("exec");
	});

	it("语义归一化覆盖 pi / codex / dsh 的工具名", () => {
		expect(resolveToolSemanticKind("ls")).toBe("search");
		expect(resolveToolSemanticKind("find")).toBe("search");
		expect(resolveToolSemanticKind("command_execution")).toBe("shell");
		expect(resolveToolSemanticKind("file_change")).toBe("write");
		expect(resolveToolSemanticKind("web_search")).toBe("search");
		expect(resolveToolSemanticKind("tool-subagent-control")).toBe("delegate");
		expect(resolveToolSemanticKind("tool-bash")).toBe("shell");
		expect(resolveToolSemanticKind("tool-todo")).toBe("plan");
	});
});
