/**
 * 服务端引擎目录兼容出口：纯静态元数据与推导函数已下沉至 `shared/engine-catalog-meta.ts`（DF-09）。
 * 保留全部既有导出，并在编译期断言 `CatalogEngineId` 与协议层 `EngineId` 双向等价。
 */
import type { EngineId } from "./protocol.js";
import type { CatalogEngineId } from "../shared/engine-catalog-meta.js";

// 编译期双向断言：防止协议层 EngineId 与共享静态目录发生漂移
type _AssertCatalogMatchesProtocol = [EngineId] extends [CatalogEngineId]
	? [CatalogEngineId] extends [EngineId]
		? true
		: never
	: never;
const _assertCatalogMatchesProtocol: _AssertCatalogMatchesProtocol = true;
void _assertCatalogMatchesProtocol;

export {
	ENGINE_CATALOG,
	ENGINE_IDS,
	normalizeNativeCliInheritModel,
	isNativeCliEngineId,
	isEngineId,
	isBuiltinEngineId,
	getEngineMeta,
	getNativeCliHostEngine,
	getTakeoverHostEngine,
	getFallbackAttachEngine,
	engineRequiresProbe,
	engineSupportsElsewhere,
	selectBackgroundMountEngines,
	resolveStorageGroupDelegate,
} from "../shared/engine-catalog-meta.js";
export type {
	CatalogEngineId,
	NativeCliEngineId,
	BuiltinEngineId,
	NativeCliInheritModel,
	EngineMeta,
} from "../shared/engine-catalog-meta.js";
