import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scmFileDiff, scmStatus } from "../../server/scm.js";

/**
 * 未跟踪文件按「新增文件」显示的守卫：status 展开未跟踪目录，
 * filediff 对未跟踪文件给出整文件新增内容，且不碰真实索引。
 */

const dirs: string[] = [];

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

function tempRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "scm-untracked-"));
	dirs.push(dir);
	git(dir, ["init", "-q", "-b", "main", "."]);
	git(dir, ["config", "user.email", "t@example.com"]);
	git(dir, ["config", "user.name", "t"]);
	writeFileSync(join(dir, "tracked.txt"), "a\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-qm", "init"]);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hasGit = (() => {
	try {
		execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
		return true;
	} catch {
		return false;
	}
})();

describe.skipIf(!hasGit)("scmStatus：未跟踪目录展开", () => {
	it("-uall 把未跟踪目录展开成逐个文件", async () => {
		const repo = tempRepo();
		mkdirSync(join(repo, "sub"));
		writeFileSync(join(repo, "sub", "inner.ts"), "x\n");
		const status = await scmStatus(repo);
		const untracked = status.files.filter((f) => f.x === "?" && f.y === "?");
		expect(untracked.map((f) => f.path)).toEqual(["sub/inner.ts"]);
	});

	it("未跟踪文件也计入 stats（整文件新增）", async () => {
		const repo = tempRepo();
		writeFileSync(join(repo, "new.txt"), "line1\nline2\n");
		const status = await scmStatus(repo);
		expect(status.stats["new.txt"]).toEqual([2, 0]);
	});

	it("子目录 cwd 的未跟踪文件也计入 stats", async () => {
		const repo = tempRepo();
		mkdirSync(join(repo, "sub"));
		writeFileSync(join(repo, "sub", "new.txt"), "line1\nline2\n");
		const status = await scmStatus(join(repo, "sub"));
		expect(status.stats["sub/new.txt"]).toEqual([2, 0]);
	});

	it("未跟踪文件的空文件、无尾换行、二进制文件 stats 语义与 git numstat 一致", async () => {
		const repo = tempRepo();
		writeFileSync(join(repo, "empty.txt"), "");
		writeFileSync(join(repo, "no-eof-nl.txt"), "a\nb");
		writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 0, 255]));
		const status = await scmStatus(repo);
		expect(status.stats["empty.txt"]).toEqual([0, 0]);
		expect(status.stats["no-eof-nl.txt"]).toEqual([2, 0]);
		expect(status.stats["bin.dat"]).toEqual([0, 0]);
	});
});

describe.skipIf(!hasGit)("scmFileDiff：未跟踪文件按新增显示", () => {
	it("未跟踪文件返回整文件新增内容，staged 为空", async () => {
		const repo = tempRepo();
		writeFileSync(join(repo, "new.txt"), "line1\nline2\n");
		const diff = await scmFileDiff(repo, "new.txt");
		expect(diff.untracked).toBe(false);
		expect(diff.missing).toBe(false);
		expect(diff.staged).toBe("");
		expect(diff.worktree).toContain("new file mode 100644");
		expect(diff.worktree).toContain("@@ -0,0 +1,2 @@");
		expect(diff.worktree).toContain("+line1");
		expect(diff.worktree).toContain("+line2");
	});

	it("空文件：只有元信息行，没有 hunk", async () => {
		const repo = tempRepo();
		writeFileSync(join(repo, "empty.txt"), "");
		const diff = await scmFileDiff(repo, "empty.txt");
		expect(diff.untracked).toBe(false);
		expect(diff.worktree).toContain("new file mode 100644");
		expect(diff.worktree).not.toContain("@@");
	});

	it("二进制文件：只给 Binary files 提示，不吐原始字节", async () => {
		const repo = tempRepo();
		writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 3, 0, 255]));
		const diff = await scmFileDiff(repo, "bin.dat");
		expect(diff.untracked).toBe(false);
		expect(diff.worktree).toContain("Binary files /dev/null and b/bin.dat differ");
		expect(diff.worktree).not.toContain("@@");
	});

	it.skipIf(process.platform === "win32")("符号链接：只显示链接目标路径", async () => {
		const repo = tempRepo();
		symlinkSync("/etc/hostname", join(repo, "link-out.txt"));
		const diff = await scmFileDiff(repo, "link-out.txt");
		expect(diff.untracked).toBe(false);
		expect(diff.worktree).toContain("new file mode 120000");
		expect(diff.worktree).toContain("+/etc/hostname");
	});

	it("空格 / 中文路径", async () => {
		const repo = tempRepo();
		writeFileSync(join(repo, "new file 中文.txt"), "c\n");
		const diff = await scmFileDiff(repo, "new file 中文.txt");
		expect(diff.untracked).toBe(false);
		expect(diff.worktree).toContain("+++ b/new file 中文.txt");
		expect(diff.worktree).toContain("+c");
	});

	it("文件名以 :(exclude) 开头不当成 pathspec 魔法", async () => {
		const repo = tempRepo();
		writeFileSync(join(repo, ":(exclude)keep.ts"), "k\n");
		const diff = await scmFileDiff(repo, ":(exclude)keep.ts");
		expect(diff.untracked).toBe(false);
		expect(diff.worktree).toContain("+k");
	});

	it("已跟踪文件行为不变：暂存与工作区 diff 分开", async () => {
		const repo = tempRepo();
		writeFileSync(join(repo, "tracked.txt"), "a\nb\n");
		git(repo, ["add", "tracked.txt"]);
		writeFileSync(join(repo, "tracked.txt"), "a\nb\nc\n");
		const diff = await scmFileDiff(repo, "tracked.txt");
		expect(diff.untracked).toBe(false);
		expect(diff.staged).toContain("+b");
		expect(diff.staged).not.toContain("+c");
		expect(diff.worktree).toContain("+c");
	});

	it("已跟踪但未改动：无差异", async () => {
		const repo = tempRepo();
		const diff = await scmFileDiff(repo, "tracked.txt");
		expect(diff).toEqual({ staged: "", worktree: "", untracked: false, missing: false });
	});

	it("嵌套仓库目录：标记为无法预览", async () => {
		const repo = tempRepo();
		const nested = join(repo, "nested");
		mkdirSync(nested);
		git(nested, ["init", "-q", "."]);
		writeFileSync(join(nested, "null"), "n\n");
		const diff = await scmFileDiff(repo, "nested");
		expect(diff).toEqual({ staged: "", worktree: "", untracked: true, missing: false });
	});

	it("普通未跟踪目录：标记为无法预览", async () => {
		const repo = tempRepo();
		mkdirSync(join(repo, "plain"));
		writeFileSync(join(repo, "plain", "p.txt"), "p\n");
		const diff = await scmFileDiff(repo, "plain");
		expect(diff).toEqual({ staged: "", worktree: "", untracked: true, missing: false });
	});

	it("不存在的路径：标记为文件已消失（missing），不是未跟踪目录", async () => {
		const repo = tempRepo();
		const diff = await scmFileDiff(repo, "nope.txt");
		expect(diff).toEqual({ staged: "", worktree: "", untracked: false, missing: true });
	});

	it("已暂存新增又被删除（AD）：走已跟踪分支，暂存新增与工作区删除分开", async () => {
		const repo = tempRepo();
		writeFileSync(join(repo, "gone.txt"), "g\n");
		git(repo, ["add", "gone.txt"]);
		rmSync(join(repo, "gone.txt"));
		const diff = await scmFileDiff(repo, "gone.txt");
		expect(diff.untracked).toBe(false);
		expect(diff.missing).toBe(false);
		expect(diff.staged).toContain("+g");
		expect(diff.worktree).toContain("-g");
	});

	it("不修改真实索引", async () => {
		const repo = tempRepo();
		writeFileSync(join(repo, "new.txt"), "n\n");
		const before = git(repo, ["ls-files", "--stage"]);
		await scmFileDiff(repo, "new.txt");
		expect(git(repo, ["ls-files", "--stage"])).toBe(before);
		expect(git(repo, ["status", "--porcelain=v1", "-uall"])).toContain("?? new.txt");
	});

	it("会话 cwd 在子目录：仓库根相对路径仍能取到 diff", async () => {
		const repo = tempRepo();
		mkdirSync(join(repo, "sub"));
		writeFileSync(join(repo, "sub", "a.txt"), "a\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "sub"]);
		writeFileSync(join(repo, "sub", "a.txt"), "a\nb\n");
		writeFileSync(join(repo, "sub", "new.txt"), "n\n");
		const sub = join(repo, "sub");
		const tracked = await scmFileDiff(sub, "sub/a.txt");
		expect(tracked.untracked).toBe(false);
		expect(tracked.worktree).toContain("+b");
		const untracked = await scmFileDiff(sub, "sub/new.txt");
		expect(untracked.untracked).toBe(false);
		expect(untracked.worktree).toContain("+n");
	});
});
