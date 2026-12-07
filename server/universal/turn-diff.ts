export {
	type ExternalFileBackup,
	finalizeTurnDiff,
	isPotentialFileMutatingTool,
	recordToolPreEdit,
	revertTurnFiles,
	scheduleLiveTurnDiff,
	snapshotTurnDiff,
	startTurnDiffCapture,
	type TurnDiffCaptureState,
	type TurnDiffMeta,
} from "../domains/turn-diff.js";
export { loadTurnDiffs, saveTurnDiffs, upsertTurnDiff } from "../domains/turn-diff-store.js";
