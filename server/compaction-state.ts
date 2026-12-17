import { rmSync } from "node:fs";
import { openVersionedDoc, StorageBlockedError, type VersionedDoc } from "./versioned-doc.js";

export interface CompactionState {
	reason: string;
	startedAt: number;
}

type SessionFile = string | null | undefined;

function sidecar(file: SessionFile): string | undefined {
	return file ? `${file}.compaction-state.json` : undefined;
}

function isState(value: unknown): value is CompactionState {
	if (typeof value !== "object" || value === null) return false;
	const state = value as Partial<CompactionState>;
	return (
		typeof state.reason === "string" &&
		state.reason.length > 0 &&
		typeof state.startedAt === "number" &&
		Number.isFinite(state.startedAt) &&
		state.startedAt >= 0
	);
}

function stateDoc(path: string): VersionedDoc<CompactionState> {
	return openVersionedDoc<CompactionState>({
		file: path,
		label: "compaction-state",
		versions: [1],
		// sidecar 认不出时原地保留并报错（调用方据此不消费、不覆盖）；不自动改名放生。
		quarantineDamaged: false,
		parse: (document) => (isState(document) ? { reason: document.reason, startedAt: document.startedAt } : null),
		serialize: (state) => ({ reason: state.reason, startedAt: state.startedAt }),
		empty: () => ({ reason: "", startedAt: 0 }),
	});
}

export async function mark(file: SessionFile, state: CompactionState): Promise<boolean> {
	const path = sidecar(file);
	if (!path) return false;
	if (!isState(state)) throw new Error("Invalid compaction state");
	await stateDoc(path).write({ reason: state.reason, startedAt: state.startedAt });
	return true;
}

export function finish(file: SessionFile): boolean {
	const path = sidecar(file);
	if (!path) return false;
	try {
		rmSync(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export function consumeInterrupted(file: SessionFile): CompactionState | undefined {
	const path = sidecar(file);
	if (!path) return undefined;
	const doc = stateDoc(path);
	const state = doc.read();
	if (doc.state === "foreign" || doc.state === "damaged") {
		throw new StorageBlockedError(path, doc.state, doc.blockedReason);
	}
	if (doc.state === "absent") return undefined;
	if (!finish(file)) return undefined;
	return { reason: state.reason, startedAt: state.startedAt };
}
