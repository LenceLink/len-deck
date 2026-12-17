import type { Translate } from "../../i18n";
import { getLiveMessagesSnapshot } from "../../messages-store";
import { copyTextToClipboard } from "../../use-copy-feedback";

/** 复制最近一条助手文本回复（原 ChatInput 内联逻辑原样抽离）。 */
export async function copyLastAssistantMessage({
	onNotice,
	t,
}: {
	onNotice: (level: "info" | "warning" | "error", text: string) => void;
	t: Translate;
}): Promise<void> {
	const msgs = getLiveMessagesSnapshot().messages;
	const last = [...msgs]
		.reverse()
		.find((m) => m.role === "assistant" && m.content.some((b) => b.type === "text" && (b as { text?: string }).text));
	const textToCopy = last?.content
		.filter((b) => b.type === "text")
		.map((b) => (b as { text: string }).text)
		.join("\n");
	if (!textToCopy) {
		onNotice("warning", t("slashCopyEmpty"));
		return;
	}
	const ok = await copyTextToClipboard(textToCopy);
	if (ok) {
		onNotice("info", t("slashCopied"));
	} else {
		onNotice("error", t("slashCopyFailed"));
	}
}
