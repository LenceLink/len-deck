import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 为 vitest 整轮运行隔离 PI_CODING_AGENT_DIR，避免单测在未显式指定 agentDir 时
 * 往宿主真实的 ~/.pi/agent/sessions 写入 --tmp-* 残留目录。
 * 若调用方已显式传入 PI_CODING_AGENT_DIR，则尊重外部配置。
 */
export default function globalSetup() {
	if (process.env.PI_CODING_AGENT_DIR) {
		return () => {};
	}
	const isolatedDir = mkdtempSync(join(tmpdir(), "pi-web-ui-test-agent-"));
	process.env.PI_CODING_AGENT_DIR = isolatedDir;
	return () => {
		try {
			rmSync(isolatedDir, { recursive: true, force: true });
		} catch {
			// 临时目录清理失败不阻断测试退出
		}
	};
}
