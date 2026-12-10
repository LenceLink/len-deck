import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	cleanupStaleTurnDiffIndexes,
	finalizeTurnDiff,
	isPotentialFileMutatingTool,
	recordToolPreEdit,
	revertTurnFiles,
	scheduleLiveTurnDiff,
	snapshotTurnDiff,
	startTurnDiffCapture,
} from "../../server/domains/turn-diff.js";
import { flushTurnDiffs, loadTurnDiffs, saveTurnDiffs, upsertTurnDiff } from "../../server/domains/turn-diff-store.js";
import type { UiTurnDiff } from "../../server/protocol.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("domains/turn-diff 跨引擎实时汇总与撤回", () => {
	it("能准确区分可能修改文件的工具与只读工具", () => {
		expect(isPotentialFileMutatingTool("edit")).toBe(true);
		expect(isPotentialFileMutatingTool("write_file")).toBe(true);
		expect(isPotentialFileMutatingTool("bash")).toBe(true);
		expect(isPotentialFileMutatingTool("run_command")).toBe(true);
		expect(isPotentialFileMutatingTool("read")).toBe(false);
		expect(isPotentialFileMutatingTool("grep")).toBe(false);
		expect(isPotentialFileMutatingTool("")).toBe(false);
	});

	it("Git 仓库内运行途中每改一个文件都能实时合并到同一 turnId，且轮末可撤回", async () => {
		const repo = makeTempDir("pi-turn-diff-git-");
		const backupRoot = makeTempDir("pi-turn-diff-bak-");
		execFileSync("git", ["-C", repo, "init"]);
		execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
		execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
		writeFileSync(join(repo, "a.txt"), "hello\n", "utf8");
		execFileSync("git", ["-C", repo, "add", "-A"]);
		execFileSync("git", ["-C", repo, "commit", "-m", "init"]);

		const state = startTurnDiffCapture(repo, "conv-1", "turn-1", backupRoot);
		await state.readyPromise;

		// 第 1 次改动：修改 a.txt
		writeFileSync(join(repo, "a.txt"), "hello\nworld\n", "utf8");
		const live1 = await snapshotTurnDiff(state, { userMessageId: "u-1", userPreview: "edit a and b" });
		expect(live1?.turnId).toBe("turn-1");
		expect(live1?.files.map((f) => f.displayPath)).toEqual(["a.txt"]);

		let list: UiTurnDiff[] = upsertTurnDiff([], live1, "turn-1");
		expect(list).toHaveLength(1);

		// 第 2 次改动：新增 b.txt，合并到同一 turnId
		writeFileSync(join(repo, "b.txt"), "new file\n", "utf8");
		const live2 = await snapshotTurnDiff(state, { userMessageId: "u-1", userPreview: "edit a and b" });
		expect(live2?.files.map((f) => f.displayPath).sort()).toEqual(["a.txt", "b.txt"]);

		list = upsertTurnDiff(list, live2, "turn-1");
		expect(list).toHaveLength(1);
		expect(list[0].files).toHaveLength(2);

		// 轮末结单 + 撤回本轮
		const finalDiff = await finalizeTurnDiff(state, { userMessageId: "u-1", userPreview: "edit a and b" });
		expect(finalDiff?.files).toHaveLength(2);
		const reverted = await revertTurnFiles(finalDiff!);
		expect(reverted.revertedCount).toBe(2);
		expect(reverted.errors).toEqual([]);
		expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("hello\n");
	});

	it("非 Git 目录通过 recordToolPreEdit 实时汇总且不提前清理备份", async () => {
		const dir = makeTempDir("pi-turn-diff-nogit-");
		const backupRoot = makeTempDir("pi-turn-diff-bak2-");
		const filePath = join(dir, "note.md");
		writeFileSync(filePath, "line1\n", "utf8");

		const state = startTurnDiffCapture(dir, "conv-2", "turn-2", backupRoot);
		await state.readyPromise;
		state.startedAt = Date.now() + 10;

		// 尚未改动时采样不清理备份目录
		expect(await snapshotTurnDiff(state, { userMessageId: "u-2" })).toBeNull();

		recordToolPreEdit(state, "edit", { path: "note.md" });
		writeFileSync(filePath, "line1\nline2\n", "utf8");

		const updates: Array<UiTurnDiff | null> = [];
		await new Promise<void>((resolve) => {
			scheduleLiveTurnDiff(
				state,
				() => ({ userMessageId: "u-2" }),
				(diff) => {
					updates.push(diff);
					resolve();
				},
			);
		});
		expect(updates).toHaveLength(1);
		expect(updates[0]?.files[0]?.displayPath).toBe("note.md");
		expect(updates[0]?.files[0]?.additions).toBe(1);

		const finalDiff = await finalizeTurnDiff(state, { userMessageId: "u-2" });
		expect(finalDiff?.files).toHaveLength(1);
		const reverted = await revertTurnFiles(finalDiff!);
		expect(reverted.revertedCount).toBe(1);
		expect(readFileSync(filePath, "utf8")).toBe("line1\n");
	});

	it("turn-diff-store 支持原子持久化与空列表清理", async () => {
		const dataDir = makeTempDir("pi-turn-diff-store-");
		const sample: UiTurnDiff = {
			turnId: "td-1",
			userMessageId: "u-1",
			createdAt: Date.now(),
			files: [
				{
					path: "/tmp/a.ts",
					displayPath: "a.ts",
					status: "modified",
					additions: 3,
					deletions: 1,
					patch: "",
					isGit: true,
				},
			],
		};
		saveTurnDiffs(dataDir, "pi:sess-1", [sample]);
		await flushTurnDiffs();
		expect(loadTurnDiffs(dataDir, "pi:sess-1")).toHaveLength(1);

		saveTurnDiffs(dataDir, "pi:sess-1", []);
		await flushTurnDiffs();
		expect(loadTurnDiffs(dataDir, "pi:sess-1")).toEqual([]);

		// 写入还在队列里（尚未落盘）时立刻清空：删除必须排在写入之后，旧快照不得把文件重建
		saveTurnDiffs(dataDir, "pi:sess-1", [sample]);
		saveTurnDiffs(dataDir, "pi:sess-1", []);
		await flushTurnDiffs();
		expect(readdirSync(join(dataDir, "turn-diffs"))).toEqual([]);
	});

	it("外部 CLI 在 tool_call 到达前已抢先落盘（非 Git 目录）时仍能正确识别新建与编辑并支持撤回", async () => {
		const dir = makeTempDir("pi-turn-diff-late-");
		const backupRoot = makeTempDir("pi-turn-diff-bak3-");
		const newFile = join(dir, "test");
		const editFile = join(dir, "existing.txt");
		writeFileSync(editFile, "alpha\nbeta\n", "utf8");

		// 模拟轮次开始（将 existing.txt 的修改时间拉回轮次开始之前）
		const state = startTurnDiffCapture(dir, "conv-3", "turn-3", backupRoot);
		await state.readyPromise;
		state.startedAt = Date.now() - 1;

		// 场景 1：外部 CLI 先把 /tmp/test 写到磁盘，随后才上报 write_file 事件
		writeFileSync(newFile, "test\n", "utf8");
		recordToolPreEdit(state, "write_file", { Path: newFile, Content: "test\n" });

		// 场景 2：外部 CLI 先把 existing.txt 改掉，随后才上报 edit_file 事件
		writeFileSync(editFile, "alpha\ngamma\n", "utf8");
		recordToolPreEdit(state, "edit_file", { Path: editFile, Target: "beta", Replacement: "gamma" });

		const live = await snapshotTurnDiff(state, { userMessageId: "u-3" });
		expect(live?.files).toHaveLength(2);
		const added = live?.files.find((f) => f.path === newFile);
		const edited = live?.files.find((f) => f.path === editFile);
		expect(added?.status).toBe("added");
		expect(added?.additions).toBe(2);
		expect(edited?.status).toBe("modified");
		expect(edited?.additions).toBe(1);
		expect(edited?.deletions).toBe(1);

		const finalDiff = await finalizeTurnDiff(state, { userMessageId: "u-3" });
		const reverted = await revertTurnFiles(finalDiff!);
		expect(reverted.revertedCount).toBe(2);
		expect(readFileSync(editFile, "utf8")).toBe("alpha\nbeta\n");
	});

	it("轮前已存在的文件被外部 CLI 用 write 抢先覆盖时，不误判为新建且撤回不误删原文件", async () => {
		const dir = makeTempDir("pi-turn-diff-existing-");
		const backupRoot = makeTempDir("pi-turn-diff-bak4-");
		const existingFile = join(dir, "keep.txt");
		writeFileSync(existingFile, "original\n", "utf8");
		// 等待 5ms 确保 birthtime 严格早于轮次开始时间
		await new Promise((r) => setTimeout(r, 5));

		const state = startTurnDiffCapture(dir, "conv-4", "turn-4", backupRoot);
		await state.readyPromise;
		await new Promise((r) => setTimeout(r, 5));

		// 外部 CLI 抢先覆写后才上报不带 Overwrite 标记的 write 工具
		writeFileSync(existingFile, "overwritten\n", "utf8");
		recordToolPreEdit(state, "write", { path: existingFile, content: "overwritten\n" });

		const finalDiff = await finalizeTurnDiff(state, { userMessageId: "u-4" });
		expect(finalDiff?.files).toHaveLength(1);
		expect(finalDiff?.files[0]?.status).toBe("modified");

		// 无法反推旧内容时撤回必须保守跳过，绝不能把原有文件当新建删掉
		await revertTurnFiles(finalDiff!);
		expect(readFileSync(existingFile, "utf8")).toBe("overwritten\n");
	});

	it("Git 仓库内通过编辑工具修改或新建被 .gitignore 忽略的文件时，能计入 diff 并支持撤回", async () => {
		const repo = makeTempDir("pi-turn-diff-gitignore-");
		const backupRoot = makeTempDir("pi-turn-diff-bak5-");
		execFileSync("git", ["-C", repo, "init"]);
		execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
		execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
		writeFileSync(join(repo, ".gitignore"), "*.md\n", "utf8");
		writeFileSync(join(repo, "a.txt"), "hello\n", "utf8");
		execFileSync("git", ["-C", repo, "add", "-A"]);
		execFileSync("git", ["-C", repo, "commit", "-m", "init"]);

		// 轮前已存在的被忽略文件
		const customMd = join(repo, "custom.md");
		writeFileSync(customMd, "# old\n", "utf8");
		await new Promise((r) => setTimeout(r, 5));

		// 第 1 轮：同时修改受跟踪文件 a.txt 与被忽略文件 custom.md，并新建另一个被忽略文件 notes.md
		const notesMd = join(repo, "notes.md");
		const state = startTurnDiffCapture(repo, "conv-5", "turn-5", backupRoot);
		await state.readyPromise;
		await new Promise((r) => setTimeout(r, 5));

		recordToolPreEdit(state, "edit", { path: "a.txt" });
		writeFileSync(join(repo, "a.txt"), "hello\nworld\n", "utf8");

		recordToolPreEdit(state, "edit", { path: "custom.md" });
		writeFileSync(customMd, "# old\n# updated\n", "utf8");

		recordToolPreEdit(state, "write", { path: "notes.md" });
		writeFileSync(notesMd, "new ignored doc\n", "utf8");

		const finalDiff = await finalizeTurnDiff(state, { userMessageId: "u-5" });
		expect(finalDiff?.files).toHaveLength(3);

		const aEntry = finalDiff?.files.find((f) => f.displayPath === "a.txt");
		const customEntry = finalDiff?.files.find((f) => f.displayPath === "custom.md");
		const notesEntry = finalDiff?.files.find((f) => f.displayPath === "notes.md");

		expect(aEntry?.isGit).toBe(true);
		expect(aEntry?.status).toBe("modified");
		expect(customEntry?.isGit).toBe(false);
		expect(customEntry?.status).toBe("modified");
		expect(customEntry?.additions).toBe(1);
		expect(notesEntry?.isGit).toBe(false);
		expect(notesEntry?.status).toBe("added");

		// 撤回本轮：a.txt 恢复、custom.md 还原旧内容、notes.md 被删除
		const reverted = await revertTurnFiles(finalDiff!);
		expect(reverted.revertedCount).toBe(3);
		expect(reverted.errors).toEqual([]);
		expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("hello\n");
		expect(readFileSync(customMd, "utf8")).toBe("# old\n");
		expect(existsSync(notesMd)).toBe(false);
	});

	it("cleanupStaleTurnDiffIndexes 仅清理已退出进程的临时 git index，保留本进程与无关文件", async () => {
		const dir = makeTempDir("pi-turn-idx-clean-");
		const deadFile = join(dir, "pi-web-turn-idx-999999999-1-abc");
		const selfFile = join(dir, `pi-web-turn-idx-${process.pid}-1-def`);
		const otherFile = join(dir, "other-temp-file");
		writeFileSync(deadFile, "dead", "utf8");
		writeFileSync(selfFile, "self", "utf8");
		writeFileSync(otherFile, "other", "utf8");

		const removed = await cleanupStaleTurnDiffIndexes(dir, 60 * 60 * 1000);
		expect(removed).toBe(1);
		expect(existsSync(deadFile)).toBe(false);
		expect(existsSync(selfFile)).toBe(true);
		expect(existsSync(otherFile)).toBe(true);
	});
});
