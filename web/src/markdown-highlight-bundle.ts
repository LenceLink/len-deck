// 具名静态导入 rehype-highlight 与 lowlight.common，避免动态 import("lowlight") 阻断 tree-shaking 拖入全量 192 种语言
import rehypeHighlight from "rehype-highlight";
import { common } from "lowlight";

export { rehypeHighlight, common };
