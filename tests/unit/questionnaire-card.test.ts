import { describe, expect, it } from "vitest";
import { extractAnswers } from "../../web/src/components/QuestionnaireCard";
import { isQuestionnaireToolName, parseQuestionnaireArgs } from "../../web/src/tool-args";
import type { UiQuestion } from "../../web/src/types";

describe("QuestionnaireCard extractAnswers", () => {
	const questions: UiQuestion[] = [
		{
			id: "q1",
			header: "确认",
			question: "这是一张测试询问卡片，能正常显示并点击选项吗？",
			options: [{ label: "显示正常" }, { label: "显示异常" }],
		},
		{
			id: "q2",
			question: "再测一张多选卡片：",
			multiSelect: true,
			options: [{ label: "选项 A" }, { label: "选项 B" }, { label: "选项 C" }],
		},
	];

	it("解析 codebuddy-acp AskUserQuestion 的 ' · <question> → <answer>' 单选与多选格式", () => {
		const output = [
			" · 这是一张测试询问卡片，能正常显示并点击选项吗？ → 显示异常",
			" · 再测一张多选卡片： → 选项 A, 选项 C",
		].join("\n");

		const map = extractAnswers(undefined, output, questions);
		expect(map.get(questions[0].question)).toEqual({
			id: questions[0].question,
			selected: ["显示异常"],
			custom: undefined,
		});
		expect(map.get(questions[1].question)).toEqual({
			id: questions[1].question,
			selected: ["选项 A", "选项 C"],
			custom: undefined,
		});
	});

	it("codebuddy-acp 自由输入（未命中预设选项）时归入 custom 字段", () => {
		const output = " · 这是一张测试询问卡片，能正常显示并点击选项吗？ → 按钮被遮挡了";
		const map = extractAnswers(undefined, output, questions);
		expect(map.get(questions[0].question)).toEqual({
			id: questions[0].question,
			selected: [],
			custom: "按钮被遮挡了",
		});
	});

	it("保持对 agy/pi 标准 'q1: <answer>' 格式的兼容（含带冒号 header）", () => {
		const colonQuestions: UiQuestion[] = [
			{
				id: "q1",
				header: "配置: 端口",
				question: "选择端口",
				options: [{ label: "8787" }, { label: "8788" }],
			},
			questions[1],
		];
		const output = "配置: 端口: 8787\nq2: 选项 A, 选项 B";
		const map = extractAnswers(undefined, output, colonQuestions);
		expect(map.get("配置: 端口")?.selected).toEqual(["8787"]);
		expect(map.get("q2")?.selected).toEqual(["选项 A", "选项 B"]);
	});

	it("解析 Claude AskUserQuestion 单题与多选输出", () => {
		const claudeQs: UiQuestion[] = [
			{
				id: "q1",
				header: "演示重点",
				question: "你想看我重点演示 AskUserQuestion 的哪一面？（这是演示调用，可多选）",
				multiSelect: true,
				options: [
					{ label: "触发边界" },
					{ label: "参数结构" },
					{ label: "返回行为" },
					{ label: "实际用例" },
				],
			},
		];
		const output =
			'Your questions have been answered: "你想看我重点演示 AskUserQuestion 的哪一面？（这是演示调用，可多选）"="触发边界, 参数结构, 实际用例". You can now continue with these answers in mind.';
		const map = extractAnswers(undefined, output, claudeQs);
		expect(map.get(claudeQs[0].question)).toEqual({
			id: claudeQs[0].question,
			selected: ["触发边界", "参数结构", "实际用例"],
			custom: undefined,
		});
	});

	it("解析 Claude AskUserQuestion 多题、notes 附注、含逗号选项与自定义输入", () => {
		const claudeQs: UiQuestion[] = [
			{
				id: "q1",
				question: '选择 "缓存" 方案',
				multiSelect: true,
				options: [{ label: "Redis, not Memcached" }, { label: "SQLite" }],
			},
			{
				id: "q2",
				question: "目标环境",
				options: [{ label: "生产" }, { label: "测试" }],
			},
		];
		const output =
			'Your questions have been answered: "选择 \\"缓存\\" 方案"="\\"Redis, not Memcached\\", 补充自建", "目标环境"="测试" notes: 仅限内网. You can now continue with these answers in mind.';
		const map = extractAnswers(undefined, output, claudeQs);
		expect(map.get(claudeQs[0].question)).toEqual({
			id: claudeQs[0].question,
			selected: ["Redis, not Memcached"],
			custom: "补充自建",
		});
		expect(map.get(claudeQs[1].question)).toEqual({
			id: claudeQs[1].question,
			selected: ["测试"],
			custom: "仅限内网",
		});
	});

	it("兼容 Codex request_user_input 工具名与 title 题干解析", () => {
		expect(isQuestionnaireToolName("request_user_input")).toBe(true);
		expect(isQuestionnaireToolName("request_user_input_async")).toBe(true);
		const parsed = parseQuestionnaireArgs(
			JSON.stringify({
				questions: [
					{
						title: "确认执行方式？",
						options: ["直接执行 (Recommended)", "仅预览"],
					},
				],
			}),
		);
		expect(parsed).toEqual({
			questions: [
				{
					id: "q1",
					question: "确认执行方式？",
					options: [{ label: "直接执行", recommended: true }, { label: "仅预览" }],
				},
			],
		});
	});
});
