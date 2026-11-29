import { describe, expect, it } from "vitest";
import { extractAnswers } from "../../web/src/components/QuestionnaireCard";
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

	it("保持对 agy/pi 标准 'q1: <answer>' 格式的兼容", () => {
		const output = "q1: 显示正常\nq2: 选项 A, 选项 B";
		const map = extractAnswers(undefined, output, questions);
		expect(map.get("q1")?.selected).toEqual(["显示正常"]);
		expect(map.get("q2")?.selected).toEqual(["选项 A", "选项 B"]);
	});
});
