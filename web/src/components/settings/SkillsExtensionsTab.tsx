import type {
	DshMarketPlugin,
	DshPatchFileInfo,
	RemoteSkillSummary,
	SkillEngineId,
	UiSettingsState,
} from "../../types";
import { DshExtensionsPanel } from "./DshExtensionsPanel";
import type { SettingsPatch } from "./SettingsShared";
import { SkillsPanel } from "./SkillsPanel";

export interface SkillsExtensionsTabProps {
	tab: "skills" | "dsh-extensions";
	settings: UiSettingsState;
	engine: string;
	isDsh: boolean;
	isPi: boolean;
	piPresetFiltering: boolean;
	piPresetId: string | null | undefined;
	piPresetName: string;
	fullTextSkills: Set<string>;
	setPartial: (patch: SettingsPatch) => void;
	onToggleSkillFullText: (name: string) => void;
	onInspectSkill: (skillName: string, skillEngine?: SkillEngineId) => void;
	chat: {
		dshPatches: { patchDir: string; files: DshPatchFileInfo[] } | null;
		dshMarket: {
			count: number;
			updated?: string;
			categories: Record<string, { en: string; zh: string }>;
			plugins: DshMarketPlugin[];
		} | null;
		skillMarketResult?: {
			ok: boolean;
			skills: RemoteSkillSummary[];
			repo: string;
			error?: string;
		} | null;
	};
	appSend: (msg: any) => void;
}

export function SkillsExtensionsTab({
	tab,
	settings,
	engine,
	isDsh,
	piPresetFiltering,
	piPresetId,
	piPresetName,
	fullTextSkills,
	setPartial,
	onToggleSkillFullText,
	onInspectSkill,
	chat,
	appSend,
}: SkillsExtensionsTabProps) {
	if (tab === "skills") {
		return (
			<SkillsPanel
				settings={settings}
				engine={engine}
				isDsh={isDsh}
				piPresetFiltering={piPresetFiltering}
				piPresetId={piPresetId}
				piPresetName={piPresetName}
				fullTextSkills={fullTextSkills}
				setPartial={setPartial}
				onToggleSkillFullText={onToggleSkillFullText}
				onInspectSkill={onInspectSkill}
				appSend={appSend}
			/>
		);
	}
	return <DshExtensionsPanel dshPatches={chat.dshPatches} dshMarket={chat.dshMarket} appSend={appSend} />;
}
