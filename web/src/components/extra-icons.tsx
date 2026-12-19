/**
 * 本地图标组件：替代 react-icons/{pi,lu,go} 的桶装导入。
 * 桶装导入会把三个包的全部图标（数千个组件）打进 bundle，
 * 这里仅内联实际用到的 11 个图标的 SVG tree 数据（从 react-icons 源码提取），
 * 通过 react-icons/lib 的 GenIcon 生成同签名组件（支持 size/className/style 等 props）。
 */
import { GenIcon, type IconTree, type IconType } from "react-icons/lib";

const PiPushPinFillIcon: IconTree = {
	tag: "svg",
	attr: { viewBox: "0 0 256 256", fill: "currentColor" },
	child: [
		{
			tag: "path",
			attr: {
				d: "M235.33,104l-53.47,53.65c4.56,12.67,6.45,33.89-13.19,60A15.93,15.93,0,0,1,157,224c-.38,0-.75,0-1.13,0a16,16,0,0,1-11.32-4.69L96.29,171,53.66,213.66a8,8,0,0,1-11.32-11.32L85,159.71l-48.3-48.3A16,16,0,0,1,38,87.63c25.42-20.51,49.75-16.48,60.4-13.14L152,20.7a16,16,0,0,1,22.63,0l60.69,60.68A16,16,0,0,1,235.33,104Z",
			},
			child: [],
		},
	],
};

const PiPushPinSlashIcon: IconTree = {
	tag: "svg",
	attr: { viewBox: "0 0 256 256", fill: "currentColor" },
	child: [
		{
			tag: "path",
			attr: {
				d: "M53.92,34.62A8,8,0,1,0,42.08,45.38L67.37,73.2A69.82,69.82,0,0,0,38,87.63a16,16,0,0,0-1.29,23.78L85,159.71,42.34,202.34a8,8,0,0,0,11.32,11.32L96.29,171l48.29,48.29A16,16,0,0,0,155.9,224c.38,0,.75,0,1.13,0a15.93,15.93,0,0,0,11.64-6.33,89.75,89.75,0,0,0,11.58-20.27l21.84,24a8,8,0,1,0,11.84-10.76ZM155.9,208,48,100.08C58.23,91.83,69.2,87.72,80.66,87.81l87.16,95.88C165.59,193.56,160.24,202.23,155.9,208Zm79.42-104-44.64,44.79a8,8,0,1,1-11.33-11.3L224,92.7,163.32,32,122.1,73.35a8,8,0,0,1-11.33-11.29L152,20.7a16,16,0,0,1,22.63,0l60.69,60.68A16,16,0,0,1,235.32,104Z",
			},
			child: [],
		},
	],
};

const GoTriangleDownIcon: IconTree = {
	tag: "svg",
	attr: { viewBox: "0 0 24 24" },
	child: [
		{
			tag: "path",
			attr: {
				d: "M11.646 15.146 5.854 9.354a.5.5 0 0 1 .353-.854h11.586a.5.5 0 0 1 .353.854l-5.793 5.792a.5.5 0 0 1-.707 0Z",
			},
			child: [],
		},
	],
};

const LuCompassIcon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{
			tag: "path",
			attr: { d: "m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z" },
			child: [],
		},
		{ tag: "circle", attr: { cx: "12", cy: "12", r: "10" }, child: [] },
	],
};

const LuFlaskConicalIcon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{
			tag: "path",
			attr: {
				d: "M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2",
			},
			child: [],
		},
		{ tag: "path", attr: { d: "M8.5 2h7" }, child: [] },
		{ tag: "path", attr: { d: "M7 16h10" }, child: [] },
	],
};

const LuFolderTreeIcon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{
			tag: "path",
			attr: {
				d: "M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z",
			},
			child: [],
		},
		{
			tag: "path",
			attr: {
				d: "M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z",
			},
			child: [],
		},
		{ tag: "path", attr: { d: "M3 5a2 2 0 0 0 2 2h3" }, child: [] },
		{ tag: "path", attr: { d: "M3 3v13a2 2 0 0 0 2 2h3" }, child: [] },
	],
} as const;

const LuFoldersIcon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{
			tag: "path",
			attr: {
				d: "M20 17a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3.9a2 2 0 0 1-1.69-.9l-.81-1.2a2 2 0 0 0-1.67-.9H8a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2Z",
			},
			child: [],
		},
		{ tag: "path", attr: { d: "M2 8v11a2 2 0 0 0 2 2h14" }, child: [] },
	],
};

const LuLanguagesIcon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{ tag: "path", attr: { d: "m5 8 6 6" }, child: [] },
		{ tag: "path", attr: { d: "m4 14 6-6 2-3" }, child: [] },
		{ tag: "path", attr: { d: "M2 5h12" }, child: [] },
		{ tag: "path", attr: { d: "M7 2h1" }, child: [] },
		{ tag: "path", attr: { d: "m22 22-5-10-5 10" }, child: [] },
		{ tag: "path", attr: { d: "M14 18h6" }, child: [] },
	],
};

const LuMessageSquareDashedIcon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{ tag: "path", attr: { d: "M10 17H7l-4 4v-7" }, child: [] },
		{ tag: "path", attr: { d: "M14 17h1" }, child: [] },
		{ tag: "path", attr: { d: "M14 3h1" }, child: [] },
		{ tag: "path", attr: { d: "M19 3a2 2 0 0 1 2 2" }, child: [] },
		{ tag: "path", attr: { d: "M21 14v1a2 2 0 0 1-2 2" }, child: [] },
		{ tag: "path", attr: { d: "M21 9v1" }, child: [] },
		{ tag: "path", attr: { d: "M3 9v1" }, child: [] },
		{ tag: "path", attr: { d: "M5 3a2 2 0 0 0-2 2" }, child: [] },
		{ tag: "path", attr: { d: "M9 3h1" }, child: [] },
	],
};

const LuMessagesSquareIcon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{ tag: "path", attr: { d: "M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z" }, child: [] },
		{ tag: "path", attr: { d: "M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1" }, child: [] },
	],
};

const LuMonitorSmartphoneIcon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{ tag: "path", attr: { d: "M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8" }, child: [] },
		{ tag: "path", attr: { d: "M10 19v-3.96 3.15" }, child: [] },
		{ tag: "path", attr: { d: "M7 19h5" }, child: [] },
		{ tag: "rect", attr: { width: "6", height: "10", x: "16", y: "12", rx: "2" }, child: [] },
	],
};

const LuWorkflowIcon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{ tag: "rect", attr: { width: "8", height: "8", x: "3", y: "3", rx: "2" }, child: [] },
		{ tag: "path", attr: { d: "M7 11v4a2 2 0 0 0 2 2h4" }, child: [] },
		{ tag: "rect", attr: { width: "8", height: "8", x: "13", y: "13", rx: "2" }, child: [] },
	],
};

const LuFolderGit2Icon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{
			tag: "path",
			attr: {
				d: "M9 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v5",
			},
			child: [],
		},
		{ tag: "circle", attr: { cx: "13", cy: "12", r: "2" }, child: [] },
		{ tag: "path", attr: { d: "M18 19c-2.8 0-5-2.2-5-5v8" }, child: [] },
		{ tag: "circle", attr: { cx: "20", cy: "19", r: "2" }, child: [] },
	],
};

const LuSquareTerminalIcon: IconTree = {
	tag: "svg",
	attr: {
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: "2",
		strokeLinecap: "round",
		strokeLinejoin: "round",
	},
	child: [
		{ tag: "path", attr: { d: "m7 11 2-2-2-2" }, child: [] },
		{ tag: "path", attr: { d: "M11 13h4" }, child: [] },
		{ tag: "rect", attr: { width: "18", height: "18", x: "3", y: "3", rx: "2", ry: "2" }, child: [] },
	],
};

// 与 react-icons 原组件同签名的生成函数（GenIcon 返回接受 IconBaseProps 的组件）
function makeIcon(tree: IconTree): IconType {
	return GenIcon(tree) as unknown as IconType;
}

export const PiPushPinFill = makeIcon(PiPushPinFillIcon);
export const PiPushPinSlash = makeIcon(PiPushPinSlashIcon);
export const GoTriangleDown = makeIcon(GoTriangleDownIcon);
export const LuCompass = makeIcon(LuCompassIcon);
export const LuFlaskConical = makeIcon(LuFlaskConicalIcon);
export const LuFolderTree = makeIcon(LuFolderTreeIcon);
export const LuFolders = makeIcon(LuFoldersIcon);
export const LuLanguages = makeIcon(LuLanguagesIcon);
export const LuMessageSquareDashed = makeIcon(LuMessageSquareDashedIcon);
export const LuMessagesSquare = makeIcon(LuMessagesSquareIcon);
export const LuMonitorSmartphone = makeIcon(LuMonitorSmartphoneIcon);
export const LuFolderGit2 = makeIcon(LuFolderGit2Icon);
export const LuSquareTerminal = makeIcon(LuSquareTerminalIcon);
export const LuWorkflow = makeIcon(LuWorkflowIcon);
