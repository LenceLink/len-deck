import { describe, expect, it } from "vitest";
import {
	buildAgyApprovalInteractionPayload,
	buildAgyQuestionInteractionPayload,
	type AgyPendingInteractionMeta,
} from "../../server/universal/agy/agy-interaction.js";

const baseMeta = (
	interactionType: string,
	extra: Partial<AgyPendingInteractionMeta> = {},
): AgyPendingInteractionMeta => ({
	cascadeId: "cas-1",
	stepKey: "step-1",
	stepIndex: 3,
	kind: "approval",
	interactionType,
	...extra,
});

describe("buildAgyApprovalInteractionPayload", () => {
	it("为各审批类型构造对应的 CascadeUserInteraction 精准应答体", () => {
		expect(
			buildAgyApprovalInteractionPayload(baseMeta("runCommand", { proposedCommandLine: "ls" }), "traj-1", "edit", {
				commandLine: "ls -la",
			}),
		).toEqual({
			trajectoryId: "traj-1",
			stepIndex: 3,
			runCommand: { confirm: true, proposedCommandLine: "ls", submittedCommandLine: "ls -la" },
		});
		expect(
			buildAgyApprovalInteractionPayload(
				baseMeta("filePermission", { absolutePathUri: "file:///tmp/a" }),
				"traj-1",
				"approve",
			),
		).toEqual({
			trajectoryId: "traj-1",
			stepIndex: 3,
			filePermission: { allow: true, absolutePathUri: "file:///tmp/a" },
		});
		expect(buildAgyApprovalInteractionPayload(baseMeta("mcp"), "traj-1", "deny")).toEqual({
			trajectoryId: "traj-1",
			stepIndex: 3,
			mcp: { confirm: false },
		});
		expect(buildAgyApprovalInteractionPayload(baseMeta("permission"), "traj-1", "approve")).toEqual({
			trajectoryId: "traj-1",
			stepIndex: 3,
			permission: { allow: true },
		});
		expect(buildAgyApprovalInteractionPayload(baseMeta("approvalInteraction"), "traj-1", "approve")).toEqual({
			trajectoryId: "traj-1",
			stepIndex: 3,
			approvalInteraction: { confirm: true },
		});
	});

	it("deploy 与浏览器/终端/扩展类审批使用各自精准字段而非通用 approvalInteraction", () => {
		expect(
			buildAgyApprovalInteractionPayload(
				baseMeta("deploy", {
					interactionPayload: { deployTarget: { provider: "firebase" }, subdomain: "demo" },
				}),
				"traj-1",
				"approve",
			),
		).toEqual({
			trajectoryId: "traj-1",
			stepIndex: 3,
			deploy: { cancel: false, deployTarget: { provider: "firebase" }, subdomain: "demo" },
		});
		expect(buildAgyApprovalInteractionPayload(baseMeta("deploy"), "traj-1", "deny")).toEqual({
			trajectoryId: "traj-1",
			stepIndex: 3,
			deploy: { cancel: true },
		});
		const simpleTypes = [
			"openBrowserUrl",
			"browserAction",
			"readUrlContent",
			"clickBrowserPixel",
			"captureBrowserScreenshot",
			"executeBrowserJavascript",
			"openBrowserSetup",
			"confirmBrowserSetup",
			"sendCommandInput",
			"runExtensionCode",
		];
		for (const type of simpleTypes) {
			const payload = buildAgyApprovalInteractionPayload(baseMeta(type), "traj-1", "approve");
			expect(payload).toEqual({
				trajectoryId: "traj-1",
				stepIndex: 3,
				[type]: { confirm: true },
			});
			expect(payload.approvalInteraction).toBeUndefined();
		}
	});
});

describe("buildAgyQuestionInteractionPayload", () => {
	it("elicitation 使用 elicitation 精准应答体，askQuestion 保持原结构", () => {
		const elicitation = buildAgyQuestionInteractionPayload(
			{
				cascadeId: "cas-1",
				stepKey: "step-2",
				stepIndex: 4,
				kind: "question",
				interactionType: "elicitation",
				questionIds: ["q1"],
				questionOptionIds: [[]],
			},
			"traj-1",
			[{ id: "q1", selected: [], custom: "token-123" }],
		);
		expect(elicitation).toEqual({
			trajectoryId: "traj-1",
			stepIndex: 4,
			elicitation: { action: "accept", contentJson: JSON.stringify({ q1: "token-123" }) },
		});
		const ask = buildAgyQuestionInteractionPayload(
			{
				cascadeId: "cas-1",
				stepKey: "step-3",
				stepIndex: 5,
				kind: "question",
				interactionType: "askQuestion",
				questionIds: ["q1"],
				questionOptionIds: [[{ id: "opt-a", label: "A" }]],
			},
			"traj-1",
			[{ id: "q1", selected: ["A"] }],
		);
		expect(ask).toEqual({
			trajectoryId: "traj-1",
			stepIndex: 5,
			askQuestion: {
				cancelled: false,
				responses: [{ selectedOptionIds: ["opt-a"], skipped: false }],
			},
		});
	});
});
