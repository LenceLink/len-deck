import type { useT } from "./i18n";

type TFunction = ReturnType<typeof useT>;

/**
 * 为 SettingsModal 每个页签提供具体的设置项标题索引，
 * 使设置页搜索框既能搜页签名称/同义词，也能直接搜到具体的设置项标题。
 */
export function getTabSearchItems(t: TFunction, isZh: boolean): Record<string, string[]> {
	return {
		models: [
			t("settingsEngineSection"),
			t("engineIdleTimeoutLabel"),
			t("engineKeepCountLabel"),
			t("settingsModelsAndProviders"),
			t("nativeCliModelSettings"),
		],
		prompt: [
			t("settingsSystemPrompt"),
			t("promptTemplateLibLabel"),
			t("promptAssemblyLabel"),
			t("dshPromptModeLabel"),
			t("dshCustomPromptLabel"),
		],
		"prompt-history": [
			t("settingsPromptHistory"),
			t("promptHistoryMax"),
			t("promptHistoryCharLimit"),
		],
		tools: [
			t("settingsTools"),
			t("readDirEnabled"),
			t("toolLazyLoading"),
			t("toolApprovalEnabled"),
			t("terminalBashTakeover"),
			t("toolWatchdogTimeout"),
			t("terminalBashIdleMs"),
			t("terminalBashMaxForegroundMs"),
			t("dshPermDefault"),
			t("toolApprovalPolicyTitle"),
			t("codemodeModeLabel"),
			t("codemodeInlineBudgetLabel"),
		],
		question: [t("settingsQuestionnaire"), t("questionnaireEnabled")],
		display: [
			t("questionQueueTitle"),
			t("questionPresentation"),
			t("toolApprovalPresentation"),
			t("questionTimeoutSeconds"),
			t("settingsMessageDisplay"),
			t("chatUploadMaxMb"),
			t("workspaceUploadMaxMb"),
			t("folderUploadMaxMb"),
			t("softCapTokens"),
			t("softCapByModel"),
			t("modelRetryAttempts"),
			t("steeringDeliverAll"),
			t("followUpDeliverAll"),
			t("thinkingWrap"),
			isZh ? "流式折叠工具" : "Streaming Tool Collapse",
			t("toolsWrap"),
			isZh ? "合并折叠工作过程" : "Work Process Folding",
			isZh ? "Antigravity 上下文压缩 (billion-context)" : "Antigravity Context Compression (billion-context)",
			isZh ? "审核模式自动通过" : "Auto-Approve in Review Mode",
			isZh ? "启用 agy 原生回滚（实验性）" : "Enable Native agy Rollback (Experimental)",
			isZh ? "生成中发送自动插队（agy Steer）" : "Steer on Send While Streaming (agy)",
			isZh ? "Steer 延迟发送时间（秒）" : "Steer Send Delay (seconds)",
			t("singleTildeStrikethrough"),
			isZh ? "聊天字号 / Font Size" : "Font Size",
			isZh ? "界面字号 / UI Font Size" : "UI Font Size",
			t("toolImages"),
			t("reversePagination"),
			t("showForkedParents"),
			t("retainFinishedConversations"),
			t("openRecentSessionOnProjectSwitch"),
			t("projectClickSwitch"),
			t("projectOrderManual"),
			t("minimalNewChat"),
			t("preserveDraftAcrossConversations"),
			t("presentAutoOpen"),
			t("parallelReminderEnabled"),
			t("devNoCache"),
			t("autoReload"),
			t("wideChat"),
			t("hideModelRow"),
			t("hideQuestionNav"),
			t("quietMode"),
			t("quietModeStyle"),
			t("projectTitle"),
			isZh ? "翻译模型" : "Translation Model",
			t("keepRecent"),
			t("sendKeyMode"),
		],
		quick: [
			t("quickPhrases"),
			t("quickPhrasesEnabled"),
			t("minimalNewChat"),
			t("preserveDraftAcrossConversations"),
		],
		skills: [
			t("settingsSkills"),
			t("skillsCatalogShowLocation"),
			t("skillsCatalogMaxDesc"),
			t("skillsMaxFileBytes"),
			t("skillsFullTextMaxBytes"),
		],
		layout: [t("uiLayoutTitle")],
		plugins: [t("pluginGrantsTitle"), t("pluginPermsTitle")],
		review: [t("settingsReview"), t("goalModeEnabled"), t("delegateMode"), t("settingsReviewSkills")],
		vision: [t("settingsVisionBridge"), t("visionBridgeEnabled"), t("visionBridgeModel")],
		"dsh-presets": [t("dshDefaultPreset"), t("dshPermDefault"), t("dshPreset")],
		presets: [t("settingsPresets")],
		"subagent-templates": [
			t("settingsSubagentTemplates"),
			t("subagentDefaultModelLabel"),
			t("subagentMaxDepth"),
			t("subagentAutoWakeMaxTurns"),
		],
		"approval-rules": [
			t("settingsApprovalRules"),
			t("approvalRuleLabel"),
			t("approvalRuleLabelEn"),
			t("approvalRuleTools"),
			t("approvalRuleField"),
			t("approvalRuleMatch"),
			t("approvalRuleActionLabel"),
			t("approvalRuleValue"),
			t("approvalRuleReason"),
			t("approvalRuleReasonEn"),
		],
	};
}

/**
 * 在设置项标题列表中查找与 query 匹配的第一项。
 * 支持连续子串匹配，以及空格分隔的多词全匹配（如 "Steer 延迟"）。
 */
export function findMatchingSettingItem(items: string[], rawQuery: string): string | undefined {
	const q = rawQuery.trim().toLowerCase();
	if (!q || items.length === 0) return undefined;
	const tokens = q.split(/\s+/).filter(Boolean);
	for (const item of items) {
		const low = item.toLowerCase();
		if (low.includes(q)) return item;
		if (tokens.length > 1 && tokens.every((tk) => low.includes(tk))) return item;
	}
	return undefined;
}
