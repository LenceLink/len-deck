import { describe, expect, it } from "vitest";
import { findRevealEntryPath, resolveRevealTarget } from "../../web/src/components/right-panel/file-reveal";

describe("resolveRevealTarget", () => {
	it("resolves workspace-relative file paths", () => {
		expect(resolveRevealTarget("web/src/App.tsx", "/projects/len-deck-dev")).toEqual({
			dirPath: "web/src",
			entryPath: "web/src/App.tsx",
			baseName: "App.tsx",
			isHidden: false,
		});
		expect(resolveRevealTarget("./README.md", "/projects/len-deck-dev")).toEqual({
			dirPath: "",
			entryPath: "README.md",
			baseName: "README.md",
			isHidden: false,
		});
	});

	it("converts absolute paths inside cwd to workspace-relative paths", () => {
		expect(resolveRevealTarget("/projects/len-deck-dev/web/src/App.tsx", "/projects/len-deck-dev")).toEqual({
			dirPath: "web/src",
			entryPath: "web/src/App.tsx",
			baseName: "App.tsx",
			isHidden: false,
		});
		expect(resolveRevealTarget("C:\\repo\\src\\index.ts", "c:/repo")).toEqual({
			dirPath: "src",
			entryPath: "src/index.ts",
			baseName: "index.ts",
			isHidden: false,
		});
	});

	it("keeps absolute wire paths outside cwd", () => {
		expect(resolveRevealTarget("/root/lbrain/cus-tools/acc-switch/agy-switch", "/projects/len-deck-dev")).toEqual({
			dirPath: "/root/lbrain/cus-tools/acc-switch",
			entryPath: "/root/lbrain/cus-tools/acc-switch/agy-switch",
			baseName: "agy-switch",
			isHidden: false,
		});
		expect(resolveRevealTarget("/etc/hosts", "/projects/len-deck-dev")).toEqual({
			dirPath: "/etc",
			entryPath: "/etc/hosts",
			baseName: "hosts",
			isHidden: false,
		});
		expect(resolveRevealTarget("/hosts", "/projects/len-deck-dev")).toEqual({
			dirPath: "/",
			entryPath: "/hosts",
			baseName: "hosts",
			isHidden: false,
		});
	});

	it("detects hidden dotfiles", () => {
		expect(resolveRevealTarget("/root/.bashrc", "/projects/len-deck-dev")).toEqual({
			dirPath: "/root",
			entryPath: "/root/.bashrc",
			baseName: ".bashrc",
			isHidden: true,
		});
	});

	it("handles remote ssh workspace uris", () => {
		expect(resolveRevealTarget("/srv/app/src/main.ts", "ssh://root@example.com:22/srv/app")).toEqual({
			dirPath: "src",
			entryPath: "src/main.ts",
			baseName: "main.ts",
			isHidden: false,
		});
		expect(resolveRevealTarget("/etc/nginx/nginx.conf", "ssh://root@example.com:22/srv/app")).toEqual({
			dirPath: "/etc/nginx",
			entryPath: "/etc/nginx/nginx.conf",
			baseName: "nginx.conf",
			isHidden: false,
		});
	});

	it("returns null for empty or root-only paths", () => {
		expect(resolveRevealTarget("", "/projects/len-deck-dev")).toBeNull();
		expect(resolveRevealTarget("/", "/projects/len-deck-dev")).toBeNull();
		expect(resolveRevealTarget("C:/", "C:/repo")).toBeNull();
	});
});

describe("findRevealEntryPath", () => {
	const entries = [
		{ path: "web/src/App.tsx", name: "App.tsx" },
		{ path: "/root/lbrain/cus-tools/acc-switch/agy-switch", name: "agy-switch" },
	];

	it("matches by normalized path first and falls back to filename", () => {
		expect(findRevealEntryPath(entries, { entryPath: "web\\src\\App.tsx", baseName: "App.tsx" })).toBe(
			"web/src/App.tsx",
		);
		expect(findRevealEntryPath(entries, { entryPath: "/symlink/agy-switch", baseName: "agy-switch" })).toBe(
			"/root/lbrain/cus-tools/acc-switch/agy-switch",
		);
		expect(findRevealEntryPath(entries, { entryPath: "/missing/foo", baseName: "foo" })).toBeNull();
	});
});
