import type { GoalStatus } from "../types";
import type { Action, ChatState } from "./chat-types";
import { reduceDomainAction } from "./reducer-domains";
import { reduceSessionAction } from "./reducer-session";

export { writeLocalUiLayout } from "./reducer-domains";

export const DEFAULT_GOAL: GoalStatus = {
	conversationId: null,
	goal: null,
	reviewModel: null,
	maxRounds: 3,
	locked: true,
	reviewing: false,
	round: 0,
	status: "",
	verdict: "pending",
	wizard: {
		active: false,
		draft: "",
		model: null,
		step: 0,
		maxSteps: 6,
		status: "",
	},
};

export function reducer(state: ChatState, action: Action): ChatState {
	return reduceSessionAction(state, action) ?? reduceDomainAction(state, action) ?? state;
}
