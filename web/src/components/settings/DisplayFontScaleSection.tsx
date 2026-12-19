import { useState } from "react";

/**
 * 聊天正文字号与全局界面缩放（纯展示子组件）。
 * 状态与 localStorage 读写都收敛在组件内部，改动后广播 `pi-chat-font-change` 供全局样式刷新。
 */
export function DisplayFontScaleSection() {
	const [chatFontSize, setChatFontSize] = useState<number>(() => {
		try {
			return Number(localStorage.getItem("pi-web-ui:chat-font-size")) || 16;
		} catch {
			return 16;
		}
	});
	const [uiFontScalePct, setUiFontScalePct] = useState<number>(() => {
		try {
			return Math.round((Number(localStorage.getItem("pi-web-ui:ui-font-scale")) || 1.15) * 100);
		} catch {
			return 115;
		}
	});

	return (
		<>
			<div className="set-field" style={{ marginTop: 8, marginBottom: 8 }}>
				<label className="set-field-label" htmlFor="chat-font-size-range">
					聊天正文字号 / Chat Font Size
				</label>
				<div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6 }}>
					<input
						id="chat-font-size-range"
						type="range"
						min={10}
						max={28}
						step={0.5}
						value={chatFontSize}
						style={{ flex: 1, accentColor: "var(--accent)" }}
						onChange={(e) => {
							const sz = Number(e.target.value);
							try {
								localStorage.setItem("pi-web-ui:chat-font-size", String(sz));
								document.documentElement.style.setProperty("--chat-font-size", `${sz}px`);
								setChatFontSize(sz);
								window.dispatchEvent(new Event("pi-chat-font-change"));
							} catch {}
						}}
					/>
					<output
						style={{
							width: 56,
							flexShrink: 0,
							textAlign: "right",
							fontSize: 13,
							fontVariantNumeric: "tabular-nums",
							whiteSpace: "nowrap",
						}}
					>
						{chatFontSize}px
					</output>
					<button
						type="button"
						className="token-chip"
						style={{ flexShrink: 0, fontSize: 12 }}
						onClick={() => {
							try {
								localStorage.removeItem("pi-web-ui:chat-font-size");
								document.documentElement.style.removeProperty("--chat-font-size");
								setChatFontSize(16);
								window.dispatchEvent(new Event("pi-chat-font-change"));
							} catch {}
						}}
					>
						重置
					</button>
				</div>
			</div>
			<div className="set-field" style={{ marginTop: 8, marginBottom: 8 }}>
				<label className="set-field-label" htmlFor="ui-font-scale-range">
					全局界面缩放 / UI Scale
				</label>
				<div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6 }}>
					<input
						id="ui-font-scale-range"
						type="range"
						min={75}
						max={200}
						step={5}
						value={uiFontScalePct}
						style={{ flex: 1, minWidth: 0, accentColor: "var(--accent)" }}
						onChange={(e) => {
							const pct = Number(e.target.value);
							try {
								localStorage.setItem("pi-web-ui:ui-font-scale", String(pct / 100));
								document.documentElement.style.setProperty("--ui-font-scale", String(pct / 100));
								setUiFontScalePct(pct);
								window.dispatchEvent(new Event("pi-chat-font-change"));
							} catch {}
						}}
					/>
					<output
						style={{
							width: 56,
							flexShrink: 0,
							textAlign: "right",
							fontSize: 13,
							fontVariantNumeric: "tabular-nums",
							whiteSpace: "nowrap",
						}}
					>
						{uiFontScalePct}%
					</output>
					<button
						type="button"
						className="token-chip"
						style={{ flexShrink: 0, fontSize: 12 }}
						onClick={() => {
							try {
								localStorage.removeItem("pi-web-ui:ui-font-scale");
								document.documentElement.style.removeProperty("--ui-font-scale");
								setUiFontScalePct(115);
								window.dispatchEvent(new Event("pi-chat-font-change"));
							} catch {}
						}}
					>
						重置
					</button>
				</div>
			</div>
		</>
	);
}
