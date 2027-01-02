import { desktopFilesPortalScript } from "./desktop-files-bridge.js";
import { browserPeerParentScript, browserPeerChildScript } from "./browser-peer-client.js";
import { desktopDisplayPortalScript } from "./desktop-display-portal.js";
import { clipboardDialogCss } from "./desktop-clipboard-dialog.js";
import { manualClipboardCss } from "./desktop-clipboard-manual.js";
import { desktopPreferencesPortalScript } from "./desktop-preferences.js";
import { desktopClipboardPortalScript } from "./desktop-clipboard-portal.js";
import { desktopPopupBridge } from "./desktop-popup-bridge.js";
import { createHash, randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { nativeOrigin as isNativeOrigin, type NativeOrigin } from "./hub-auth.js";

export const PATH_HTML_LIMIT = 2 * 1024 * 1024;
export function parseDevicePath(value: string | undefined) {
	const match = /^\/device\/([a-z0-9][a-z0-9-]{0,62})(\/[^?#]*)?(\?[^#]*)?$/.exec(value || "");
	if (!match) return null;
	const tail = match[2] || "/";
	const capability = /^\/__relay\/([a-f0-9]{64})(\/.*)$/.exec(tail);
	return {
		id: match[1],
		tail,
		query: match[3] || "",
		token: capability?.[1],
		path: capability ? capability[2] + (match[3] || "") : undefined,
	};
}
export function capabilityBase(id: string, token: string) {
	return `/device/${id}/__relay/${token}/`;
}
export function nativeResourceContentType(path: string, method: string): "text/css" | "image/png" | undefined {
	if (!["GET", "HEAD"].includes(method)) return undefined;
	const pathname = path.split("?")[0];
	if (/^\/themes\/(?:bases\/)?[A-Za-z0-9_-]+\.css$/.test(pathname)) return "text/css";
	if (pathname === "/icons/icon-192.png") return "image/png";
	return undefined;
}
export function portalHeaders(hub: URL, base: string, nativeOrigin?: NativeOrigin): Record<string, string> {
	if (nativeOrigin !== undefined && !isNativeOrigin(nativeOrigin)) throw new Error("Invalid native origin");
	const http = hub.origin + base;
	const ws = http.replace(/^http/, "ws");
	return {
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
		"access-control-allow-origin": nativeOrigin ?? "null",
		...(nativeOrigin ? { vary: "Origin" } : {}),
		"access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
		"access-control-allow-headers":
			"content-type, authorization, x-requested-with, x-pi-desktop-file-session, range, if-none-match, if-modified-since",
		"access-control-expose-headers": "content-type, content-length, content-range, accept-ranges, etag",
		"content-security-policy": `sandbox allow-scripts allow-forms allow-pointer-lock allow-downloads; default-src 'none'; script-src ${http} 'unsafe-inline'; style-src ${http} 'unsafe-inline'; img-src ${http} data: blob:; font-src ${http} data:; media-src ${http} blob:; connect-src ${http} ${ws}; frame-src ${http}; form-action ${http}; base-uri ${http}; worker-src 'none'; object-src 'none'`,
		"x-content-type-options": "nosniff",
	};
}
function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (char) => {
		return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>)[char];
	});
}

export interface WrapperHtmlOptions {
	/** 穿透访客模式：不提供返回 Hub 首页入口，提示文案中性化 */
	tunnelVisitor?: boolean;
	/** 可选线路上报端点（加入 CSP connect-src 并透传给 browserPeerParentScript） */
	routeReportPath?: string;
	/** 隧道链接权限档位（只读旁观时在包装页顶部展示只读标识；写操作由中继与 P2P 网关双层拦截并回推提示） */
	accessMode?: "full" | "readonly";
}

export function wrapperHtml(
	base: string,
	initialPath = "",
	desktopHub?: URL,
	deviceLabel = "Device",
	themeScope?: string,
	fallbackPath?: string,
	transport: "lan" | "p2p" | "hub" | "turn" = "hub",
	closePath?: string,
	desktopOpenPath?: string,
	clipboardLocalPath?: string,
	desktopHubOrigin?: string,
	browserPeerPath?: string,
	options: WrapperHtmlOptions = {},
) {
	const title = escapeHtml(`${deviceLabel} · LenDeck`);
	const nonce = randomBytes(16).toString("hex");
	const tunnelVisitor = options.tunnelVisitor === true;
	const routeReportPath = options.routeReportPath;
	const accessMode = options.accessMode === "readonly" ? "readonly" : "full";
	const readonlyBanner =
		accessMode === "readonly" && !browserPeerPath
			? `<div id="browser-route" role="status">只读旁观 / Read-only</div>`
			: "";
	// Desktop tickets may be embedded by a paired device UI on another origin.
	const frameBase = desktopHub ? new URL(base, desktopHub).href : base;
	const frameSource = desktopHub ? `${desktopHub.origin}${base}` : "'self'";
	const nestedHubTicket = !!desktopHub && initialPath.startsWith("__open?");
	// The browser peer and a delegated Hub wrapper report their own live route on ready.
	const readyTransport =
		browserPeerPath || nestedHubTicket
			? ""
			: `parent.postMessage({type:'device-access-transport',transport:${JSON.stringify(transport === "turn" ? "p2p" : transport)},relayed:${transport === "turn"}},'*');`;
	const forwardTransport = nestedHubTicket
		? "if(data?.type==='device-access-transport'&&['lan','p2p','hub'].includes(data.transport)){parent.postMessage({type:'device-access-transport',transport:data.transport,route:data.route==='peer'?'peer':undefined,relayed:data.relayed===true},'*');return}"
		: "";
	// Desktop capabilities can sit below opaque remote-app frames, whose origin cannot match an ancestor allowlist.
	const ancestors = desktopHub ? "" : "; frame-ancestors 'self'";
	// Use stable account/device identity, never the short-lived relay capability.
	const themeKey = themeScope
		? `pi-web-ui:device-theme:${createHash("sha256").update(themeScope).digest("hex")}`
		: null;
	const hubBackLink = tunnelVisitor ? "" : ` <a href="/">返回设备中心 / Hub</a>`;
	const timeoutHint = tunnelVisitor
		? "请点击重试；若设备离线或访问链接已失效，请联系设备端重新开启。 / Retry, or check if the host device is still online."
		: "请重试；若设备离线或入口已过期，请返回设备中心重新打开。 / Retry, or reopen the device from the Hub.";
	const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${title}</title><link rel="icon" type="image/svg+xml" href="${frameBase}favicon.svg"><style nonce="${nonce}">html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}body{background:#17181c;color:#eee;font:14px system-ui}#loading{position:fixed;inset:0;display:grid;place-content:center;text-align:center;gap:14px;background:#17181c}#loading[hidden]{display:none}button,a{padding:10px 16px;color:inherit;background:#303137;border:1px solid #555;border-radius:8px;text-decoration:none;cursor:pointer}p{color:#aaa;max-width:420px;line-height:1.7}body{display:flex;flex-direction:column}body>iframe{flex:1;min-height:0;height:0}#clipboard-bar{flex:none;padding:6px 10px;display:flex;align-items:center;gap:10px;font-size:12px;background:var(--bg-elev,#17181c);color:var(--text,#eee)}#clipboard-bar[hidden]{display:none}#clipboard-bar select{background:var(--bg,#303137);color:inherit;border:1px solid var(--border,#555);border-radius:6px;padding:4px}#browser-route{flex:none;padding:5px 10px;font-size:12px;color:var(--text,#eee)}${manualClipboardCss}${clipboardDialogCss}#clipboard-launcher{flex:none;align-self:flex-start;padding:5px 10px;margin:4px 8px;font:12px system-ui}#clipboard-launcher[hidden]{display:none}</style></head><body>${readonlyBanner}<iframe sandbox="allow-scripts allow-forms allow-pointer-lock allow-downloads" allow="clipboard-write; clipboard-read; local-network-access *; local-network *; loopback-network *" allowfullscreen referrerpolicy="no-referrer"></iframe><div id="loading"><strong id="title">正在连接设备… / Connecting…</strong><p id="hint">正在加载远程页面，请稍候。 / Loading the remote page.</p><div><button id="retry" type="button">重新连接 / Retry</button>${hubBackLink}</div></div><script nonce="${nonce}">const frame=document.querySelector('iframe'),loading=document.getElementById('loading');${browserPeerPath ? browserPeerParentScript(frameBase, browserPeerPath, routeReportPath, accessMode) : ""}${desktopOpenPath ? desktopPopupBridge(desktopOpenPath, desktopHubOrigin) : ""}${desktopClipboardPortalScript(clipboardLocalPath, themeScope)}${desktopFilesPortalScript(clipboardLocalPath)}${desktopPreferencesPortalScript(themeScope)}${desktopDisplayPortalScript(themeScope)}let timer,switching=false,previewActive=false,previewDisplay='';addEventListener('pagehide',event=>{const path=${JSON.stringify(closePath ?? null)};if(path&&!event.persisted)void fetch(path,{method:'POST',credentials:'omit',keepalive:true}).catch(()=>{})});const fallback=async()=>{const path=${JSON.stringify(fallbackPath ?? null)};if(!path||switching)return;switching=true;try{const response=await fetch(path,{method:'POST',credentials:'omit',cache:'no-store'});if(!response.ok)throw new Error('Fallback unavailable');const data=await response.json(),url=new URL(data.url);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error('Invalid fallback');parent.postMessage({type:'device-access-transport',relayed:data.relayed===true,transport:['lan','p2p','hub'].includes(data.transport)?data.transport:(url.origin===new URL(path).origin?'lan':'hub')},'*');location.replace(url.href+location.hash)}catch{switching=false}};const connect=async()=>{loading.hidden=false;document.getElementById('title').textContent='正在连接设备… / Connecting…';frame.src=${JSON.stringify(frameBase + initialPath)}+location.hash;clearTimeout(timer);timer=setTimeout(()=>{document.getElementById('title').textContent='设备页面加载超时 / Connection timed out';document.getElementById('hint').textContent=${JSON.stringify(timeoutHint)};void fallback();},20000)};document.getElementById('retry').onclick=connect;connect();addEventListener('message',event=>{if(event.source===parent&&event.source!==frame.contentWindow&&['desktop-theme','desktop-select-display'].includes(event.data?.type)){frame.contentWindow.postMessage(event.data,'*');return}if(event.source===parent&&event.source!==frame.contentWindow&&event.data?.type==='desktop-preview-active'&&typeof event.data.active==='boolean'){previewActive=event.data.active;previewDisplay=typeof event.data.display==='string'&&event.data.display.length<=128?event.data.display:'';frame.contentWindow.postMessage({type:'desktop-preview-active',active:previewActive,display:previewDisplay},'*');return}if(event.source!==frame.contentWindow||event.origin!=='null')return;const data=event.data;${forwardTransport}if(data?.type==='desktop-theme-request'){parent.postMessage(data,'*');return}if(data?.type==='desktop-preview-state'||data?.type==='desktop-stats'||data?.type==='desktop-displays'){parent.postMessage(data,'*');return}if(data?.type==='device-portal-disconnected'){void fallback();return}const themeKey=${JSON.stringify(themeKey)};if(data?.type==='device-portal-theme-read'){let value=null;try{if(themeKey)value=localStorage.getItem(themeKey)}catch{}frame.contentWindow.postMessage({type:'device-portal-theme',value},'*');return}if(data?.type==='device-portal-theme-write'){if(!themeKey||(data.value!==null&&(typeof data.value!=='string'||!/^[A-Za-z0-9_-]{1,256}$/.test(data.value))))return;try{if(data.value===null)localStorage.removeItem(themeKey);else localStorage.setItem(themeKey,data.value)}catch{}return}if(data?.type==='device-portal-ready'){parent.postMessage(data,'*');${readyTransport}clearTimeout(timer);loading.hidden=true;frame.contentWindow.postMessage({type:'desktop-preview-active',active:previewActive,display:previewDisplay},'*');return}if(!data||data.type!=='device-session-hash'||typeof data.hash!=='string'||!/^#s=[a-zA-Z0-9_-]{1,256}$/.test(data.hash))return;history.replaceState(null,'',location.pathname+data.hash)});</script></body></html>`;
	return {
		html,
		csp: `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src ${frameSource}; frame-src ${frameSource}; connect-src ${[browserPeerPath, routeReportPath, fallbackPath, closePath, desktopOpenPath, clipboardLocalPath?.replace(/\/clipboard-ws(?:\?.*)?$/, "/files/"), clipboardLocalPath?.replace(/^http/, "ws")].filter(Boolean).join(" ") || "'none'"}; base-uri 'none'; form-action 'none'${ancestors}`,
	};
}

const TUNNEL_PAGE_STYLE = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#111318;color:#eef1f6;font:14px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{width:100%;max-width:400px;background:#1a1d24;border:1px solid #2c313d;border-radius:14px;padding:24px;box-shadow:0 16px 40px #0006}
h1{margin:0 0 8px;font-size:18px;font-weight:600}
p{margin:0 0 16px;color:#a5adbd;font-size:13px}
.err{margin:0 0 14px;padding:10px 12px;border-radius:8px;background:#3a1d24;border:1px solid #7f2d3c;color:#ffd7de;font-size:13px}
label{display:block;margin-bottom:6px;font-size:12px;color:#c7cedb}
input{width:100%;padding:10px 12px;margin-bottom:14px;border-radius:8px;border:1px solid #394050;background:#111318;color:#eef1f6;font-size:15px;letter-spacing:.08em}
input:focus{outline:2px solid #4c8dff;border-color:#4c8dff}
button{width:100%;padding:11px 16px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font-size:14px;font-weight:600;cursor:pointer}
button:hover{background:#2563eb}
.hint{margin-top:14px;margin-bottom:0;font-size:12px;color:#7f889a}
`;

/**
 * 渲染 GET /t/<token> 极简无状态落地页（防预览爬虫误耗会话；口令表单严格走原生 POST，禁 JS 拼 query）。
 */
export function renderTunnelLandingPage(input: {
	actionPath: string;
	requiresPasscode: boolean;
	errorMessage?: string;
	accessMode?: "full" | "readonly";
}): { html: string; csp: string } {
	const nonce = randomBytes(16).toString("hex");
	const action = escapeHtml(input.actionPath);
	const isReadonly = input.accessMode === "readonly";
	const errorBlock = input.errorMessage ? `<div class="err" role="alert">${escapeHtml(input.errorMessage)}</div>` : "";
	const modeBadge = isReadonly
		? `<p class="hint" style="margin-top:0;margin-bottom:12px;color:#93c5fd">当前链接权限：只读旁观（仅查看对话与文件，不可发送或修改）</p>`
		: "";
	const bodyForm = input.requiresPasscode
		? `<form method="POST" action="${action}" autocomplete="off">
				<label for="passcode">访问口令 / Access passcode</label>
				<input id="passcode" name="passcode" type="password" inputmode="text" maxlength="64" required autofocus placeholder="请输入访问口令">
				<button type="submit">进入设备 / Enter device</button>
			</form>`
		: `<form method="POST" action="${action}">
				<button type="submit">进入远程设备 / Connect to device</button>
			</form>`;
	const desc = input.requiresPasscode
		? "该远程访问链接已启用访问口令保护。验证后将优先通过公网秒开，并在后台自动尝试局域网或 P2P 直连。"
		: "点击下方按钮进入远程 LenDeck。首屏通过公网安全中转加载，后台自动尝试局域网或 P2P 直连。";
	const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LenDeck 远程访问</title><style nonce="${nonce}">${TUNNEL_PAGE_STYLE}</style></head><body><main><h1>LenDeck 远程访问</h1><p>${desc}</p>${modeBadge}${errorBlock}${bodyForm}<p class="hint">连接受沙箱隔离保护 · 请勿向陌生人泄露访问链接</p></main></body></html>`;
	return {
		html,
		csp: `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
	};
}

/** 渲染链接失效 / 权益到期冻结 / 设备离线等独立提示页（不泄露设备元数据）。 */
export function renderTunnelUnavailablePage(input: { title: string; message: string; hint?: string }): {
	html: string;
	csp: string;
} {
	const nonce = randomBytes(16).toString("hex");
	const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(input.title)} · LenDeck</title><style nonce="${nonce}">${TUNNEL_PAGE_STYLE}</style></head><body><main><h1>${escapeHtml(input.title)}</h1><p>${escapeHtml(input.message)}</p>${input.hint ? `<p class="hint">${escapeHtml(input.hint)}</p>` : ""}</main></body></html>`;
	return {
		html,
		csp: `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
	};
}
// Serialized into the remote page, including pages served by older devices.
function observePortalConnection() {
	const win = Reflect.get(globalThis, "window") as any,
		doc = win.document;
	let ready = false,
		connectedOnce = false,
		disconnectedSince: number | undefined,
		lastFallback = 0;
	let banner: any;
	const update = () => {
		const root = doc.getElementById("root");
		if (!ready && (root ? root.childElementCount : doc.readyState === "complete")) {
			ready = true;
			win.parent.postMessage({ type: "device-portal-ready" }, "*");
		}
		if (!ready) return;
		const status = doc.querySelector(".status-conn");
		if (!status || status.classList.contains("ok")) {
			if (status) connectedOnce = true;
			disconnectedSince = undefined;
			lastFallback = 0;
			if (banner) banner.hidden = true;
			return;
		}
		const now = Date.now();
		// 中转 ↔ P2P 静默热切窗口内抑制断线横幅与误回退；窗口到期后重新开始计时
		const switchingUntil = win.__piTransportSwitchingUntil;
		if (typeof switchingUntil === "number" && Number.isFinite(switchingUntil) && now < switchingUntil) {
			disconnectedSince = undefined;
			if (banner) banner.hidden = true;
			return;
		}
		// The app renders "busy" before the first hello/ready exchange has completed.
		if (!connectedOnce && disconnectedSince === undefined && !status.classList.contains("error")) return;
		disconnectedSince ??= now;
		if (now - disconnectedSince < 1200) return;
		if (!banner) {
			banner = doc.createElement("div");
			banner.setAttribute("role", "status");
			banner.style.cssText =
				"position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:90vw;padding:8px 12px;border-radius:8px;background:#303137;color:#eee;font:13px system-ui;box-shadow:0 2px 12px #0006";
			banner.textContent = "连接已断开，正在自动重试，请稍候… / Disconnected. Retrying automatically, please wait…";
			doc.body.append(banner);
		}
		banner.hidden = false;
		if (now - disconnectedSince >= 20000 && (!lastFallback || now - lastFallback >= 30000)) {
			lastFallback = now;
			win.parent.postMessage({ type: "device-portal-disconnected" }, "*");
		}
	};
	win.setInterval(update, 200);
	update();
}

export function transformPortalHtml(html: string, base: string, browserPeer = false) {
	// Remove upstream base tags so the first base always belongs to this capability.
	const content = html
		.replace(/<base\b[^>]*>/gi, "")
		.replace(
			/\b(src|href|action|poster)\s*=\s*(["'])\/(?!\/)([^"']*)\2/gi,
			(_all, name, quote, path) => `${name}=${quote}${base}${path}${quote}`,
		);
	const ready = `<script>{const __name=(value)=>value;(${observePortalConnection.toString()})()}</script>`;
	return (
		`<!doctype html><base href="${base}">` +
		(browserPeer ? `<script>${browserPeerChildScript(base)}</script>` : "") +
		content.replace(/<!doctype[^>]*>/i, "") +
		ready
	);
}
export function createPortalResponse(
	res: ServerResponse,
	hub: URL,
	base: string,
	root: boolean,
	nativeOrigin?: NativeOrigin,
	nativeContentType?: "text/css" | "image/png",
	browserPeer = false,
) {
	let buffered = false;
	let discarded = false;
	let status = 200;
	let headers: Record<string, string> = {};
	let chunks: Buffer[] = [];
	let bytes = 0;
	let started = false;
	return {
		start(code: number, upstream: Record<string, string>) {
			if (started) throw new Error("Duplicate portal response");
			started = true;
			status = code;
			headers = Object.fromEntries(
				Object.entries(upstream).filter(
					([key]) =>
						!/^(access-control-|content-security-policy|clear-site-data|service-worker-allowed|x-frame-options|refresh|content-location|link|reporting-endpoints|report-to|nel)/i.test(
							key,
						),
				),
			);
			if (headers.location) {
				const location = headers.location;
				if (!location.startsWith("/") || location.startsWith("//") || /[\\\r\n]/.test(location))
					throw new Error("Unsafe portal redirect");
				let decoded = location.split(/[?#]/)[0];
				for (let i = 0; i < 8; i++) {
					const next = decodeURIComponent(decoded);
					if (next === decoded) break;
					decoded = next;
				}
				if (/%|[\\\x00-\x20]/.test(decoded) || decoded.split("/").some((part) => part === "." || part === ".."))
					throw new Error("Unsafe portal redirect");
				headers.location = base + location.slice(1);
			}
			const upstreamCacheControl = headers["cache-control"];
			Object.assign(headers, portalHeaders(hub, base, nativeOrigin));
			const contentType = (headers["content-type"] || "").split(";")[0].trim().toLowerCase();
			// 对非 HTML 且上游已显式声明长期不可变缓存的静态资源（如带 hash 的 /assets/*.js|css），
			// 保留上游 cache-control（private 隔离共享代理），避免每次重进远程门户重复下载全量前端包
			if (
				!root &&
				status === 200 &&
				upstreamCacheControl &&
				/\bimmutable\b/i.test(upstreamCacheControl) &&
				!/\bno-store\b/i.test(upstreamCacheControl) &&
				!["text/html", "application/xhtml+xml"].includes(contentType)
			) {
				headers["cache-control"] = upstreamCacheControl.replace(/\bpublic\b/gi, "private");
			}
			if (
				nativeOrigin &&
				(["text/html", "application/xhtml+xml"].includes(contentType) ||
					/^(?:text|application)\/(?:x-)?(?:javascript|ecmascript|jscript|livescript)$/.test(contentType) ||
					(nativeContentType !== undefined && contentType !== nativeContentType))
			) {
				discarded = true;
				res.writeHead(415, { ...portalHeaders(hub, base, nativeOrigin), "content-type": "application/json" });
				res.end(JSON.stringify({ error: "Native relay refuses this content type" }));
				return;
			}
			buffered = root && /^(text\/html|application\/xhtml\+xml)\b/i.test(headers["content-type"] || "");
			if (buffered) {
				if (headers["content-encoding"] && headers["content-encoding"] !== "identity")
					throw new Error("Encoded portal HTML");
				delete headers["content-length"];
				delete headers["content-encoding"];
				delete headers.etag;
				headers["content-type"] = "text/html; charset=utf-8";
			} else {
				res.writeHead(status, headers);
				res.flushHeaders();
			}
		},
		write(data: Buffer) {
			if (discarded) return;
			if (!started) throw new Error("Missing portal headers");
			if (!buffered) {
				res.write(data);
				return;
			}
			bytes += data.length;
			if (bytes > PATH_HTML_LIMIT) throw new Error("Portal HTML exceeds 2 MiB");
			chunks.push(data);
		},
		end() {
			if (discarded) return;
			if (!started) throw new Error("Missing portal headers");
			if (buffered) {
				res.writeHead(status, headers);
				res.end(transformPortalHtml(Buffer.concat(chunks, bytes).toString("utf8"), base, browserPeer));
				chunks = [];
			} else res.end();
		},
	};
}
