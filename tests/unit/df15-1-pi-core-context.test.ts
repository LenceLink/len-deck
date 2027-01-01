import { describe, expect, it } from "vitest";
import { getOrCreatePiDeps, hasCachedPiDeps, invalidatePiDepsCache } from "../../server/pi/pi-core-context.js";
import { fakeClientSession } from "../helpers/fake-session.js";

describe("DF-15.1 PiCoreContext 实例级依赖缓存", () => {
	it("同一宿主实例重复获取返回严格同一对象引用，且 getter 实时反映宿主最新字段", () => {
		const host = {
			cwd: "/workspace/a",
			activeId: "c1",
			convs: new Map<string, string>([["c1", "init"]]),
		};
		let factoryCalls = 0;
		const getDeps = () =>
			getOrCreatePiDeps(host, "sample", () => {
				factoryCalls++;
				return {
					get convs() {
						return host.convs;
					},
					getCwd: () => host.cwd,
					getActiveId: () => host.activeId,
				};
			});

		const first = getDeps();
		const second = getDeps();
		expect(first).toBe(second);
		expect(factoryCalls).toBe(1);
		expect(hasCachedPiDeps(host, "sample")).toBe(true);

		// 动态修改宿主字段后，缓存对象通过 getter / 回调实时读到新值
		host.cwd = "/workspace/b";
		host.activeId = "c2";
		host.convs = new Map<string, string>([["c2", "updated"]]);
		expect(second.getCwd()).toBe("/workspace/b");
		expect(second.getActiveId()).toBe("c2");
		expect(second.convs.get("c2")).toBe("updated");
	});

	it("invalidatePiDepsCache 清空缓存后下次访问会重新构建，且兼容 Object.create 假体", () => {
		class DummySession {
			flag = 1;
			getDeps() {
				const self = this;
				return getOrCreatePiDeps(this, "dummy", () => ({
					get flag() {
						return self.flag;
					},
					readFlag: () => self.flag,
				}));
			}
		}
		const fake = Object.create(DummySession.prototype) as DummySession;
		fake.flag = 42;
		const a = fake.getDeps();
		expect(a.readFlag()).toBe(42);
		invalidatePiDepsCache(fake);
		expect(hasCachedPiDeps(fake, "dummy")).toBe(false);
		const b = fake.getDeps();
		expect(b).not.toBe(a);
		expect(b.readFlag()).toBe(42);
	});

	it("ClientSession.buildPiEventDeps / buildPiGoalPlanDeps 按实例缓存同一引用，且宿主 convs 变更实时透传", () => {
		const fake = fakeClientSession() as any;
		const initial = new Map();
		fake.convs = initial;
		expect(fake.buildPiEventDeps()).toBe(fake.buildPiEventDeps());
		const first = fake.buildPiGoalPlanDeps();
		const second = fake.buildPiGoalPlanDeps();
		expect(first).toBe(second);
		expect(first.convs).toBe(initial);

		// 动态替换宿主字段后，缓存对象上的 getter 必须实时同步
		const replaced = new Map();
		fake.convs = replaced;
		expect(second.convs).toBe(replaced);
	});
});
