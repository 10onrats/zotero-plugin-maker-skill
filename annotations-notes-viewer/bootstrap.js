/**
 * 注释与笔记查看器（Annotations & Notes Viewer）
 *
 * 在条目面板右侧添加「注释」与「笔记」两个自定义区块：
 *  - 注释：聚合文献子附件（或附件自身）的全部 PDF 注释（高亮/下划线/笔记/图片/墨迹）
 *    · 每条注释可复制（评论优先，无评论时复制引文）
 *    · 点击注释行跳转阅读器中该批注的位置
 *    · 依据 PDF 大纲分节显示，每节可展开/收起（无大纲或解析失败时平铺）
 *  - 笔记：显示文献（或附件）的子笔记全文
 *
 * 区块固定使用 Zotero 内置机制：双击左侧导航按钮 / 右键菜单「固定面板」。
 * 面板文案固定为中文，不随 Zotero 界面语言变化。
 *
 * 通过 Zotero.ItemPaneManager.registerSection 注册，pluginID 绑定后随插件卸载自动移除。
 */

"use strict";

var PLUGIN_ID = "annotations-notes-viewer@zotero-plugin-maker";
var ANNOTATIONS_PANE_ID = "annotations-viewer";
var NOTES_PANE_ID = "notes-viewer";

/**
 * 已挂载区块实例表：body 元素 → { refresh, itemID, seq }
 *
 * 每个窗口的每个区块元素都会调用一次 onInit，onInit 时捕获该实例的
 * refresh()（refresh 仅在 onInit 的 props 中提供），用 body 元素作键。
 * seq 用于丢弃渲染等待期间过期的异步渲染结果。
 */
var sectionInstances = new Map();

var notifierID = null;

/** 大纲解析 worker 单例（blob 模块 worker，内载 Zotero 内置 pdf.js） */
var _outlineWorker = null;
/** worker 请求流水号 */
var _outlineWorkerSeq = 0;
/** worker 在途请求：id → { resolve, reject } */
var _outlineWorkerPending = new Map();

/** PDF 大纲分节缓存：attachmentID → { sig: "size:lastModified", sections } */
var outlineCache = new Map();

/** 分节折叠态记忆：attachmentID → Set(sectionKey)，跨刷新保留 */
var collapsedSections = new Map();

/** 注释类型 → 中文标签 */
var ANNOTATION_TYPE_LABELS = {
	highlight: "高亮",
	underline: "下划线",
	note: "笔记",
	image: "图片",
	ink: "墨迹"
};

/** 净化笔记 HTML 时整体移除的标签 */
var REMOVED_TAGS_SELECTOR =
	"script, style, iframe, frame, frameset, object, embed, applet, link, meta, base, " +
	"form, input, button, textarea, select, option, video, audio, source, track, " +
	"dialog, template, slot, canvas, math, svg";

/******************************************************************************/
/******************************* 面板自由缩放 **********************************/
/******************************************************************************/

// 缩放持久化：extensions.zotero.annnotes.zoom（×100 整数 60–250 存 prefs——
// Zotero.Prefs.set 对新建 pref 的非整数值会直接抛错；步长 0.1，1 = 默认）。
// 内容行全部用 em 排版（基准字号 12px），改 body 根字号即可整体缩放；
// 缩放/渲染后顺带清掉平台 --open-height 残留 px，避免内容被裁剪看不到。
var ZOOM_PREF = "annnotes.zoom";
var ZOOM_MIN = 0.6;
var ZOOM_MAX = 2.5;
var ZOOM_STEP = 0.1;
var uiZoom = 1; // startup 里从 prefs 读回真实值
/** 已绑定 Ctrl+滚轮缩放的 body 元素（body 跨渲染复用，其子元素会被替换） */
var zoomWheelBound = new WeakSet();


/******************************************************************************/
/******************************* 生命周期钩子 **********************************/
/******************************************************************************/

async function startup(data, reason) {
	await Zotero.initializationPromise;

	// 面板缩放：读回持久化值（×100 整数，缺省/非法回退 1）
	try {
		uiZoom = Math.min(ZOOM_MAX,
			Math.max(ZOOM_MIN, (Number(Zotero.Prefs.get(ZOOM_PREF)) || 100) / 100));
	}
	catch (e) {
		uiZoom = 1;
	}

	// rootURI 以 "/" 结尾，来自 startup 参数；兜底用 resourceURI
	let rootURI = data.rootURI || data.resourceURI.spec;
	if (!rootURI.endsWith("/")) {
		rootURI += "/";
	}

	registerSections(rootURI);
	registerNotifier();
	setupSelfTest();

	// 主窗口就绪后注入条目面板防撑爆样式（其余文档由渲染回调按 doc 幂等补注）
	Zotero.uiReadyPromise.then(() => {
		try {
			let win = Zotero.getMainWindow();
			if (win) ensurePaneWrapCSS(win.document);
		}
		catch (e) { /* 忽略 */ }
	}).catch(() => {});

	Zotero.debug("annotations-notes-viewer: 插件已启动");
}

function shutdown(data, reason) {
	if (notifierID) {
		Zotero.Notifier.unregisterObserver(notifierID);
		notifierID = null;
	}
	for (let paneID of [ANNOTATIONS_PANE_ID, NOTES_PANE_ID]) {
		try {
			Zotero.ItemPaneManager.unregisterSection(paneID);
		}
		catch (e) {
			Zotero.logError(e);
		}
	}
	sectionInstances.clear();
	// 大纲 worker 清理：终止线程、拒绝所有在途请求
	if (_outlineWorker) {
		try { _outlineWorker.terminate(); } catch (e) { /* 忽略 */ }
		_outlineWorker = null;
	}
	for (let pending of _outlineWorkerPending.values()) {
		pending.reject(new Error("插件已卸载"));
	}
	_outlineWorkerPending.clear();
}

function install(data, reason) { }

function uninstall(data, reason) { }


/******************************************************************************/
/******************************* 区块注册 **************************************/
/******************************************************************************/

function registerSections(rootURI) {
	let icon = (name) => rootURI + "icons/" + name + ".svg";

	// 两个区块共用的生命周期钩子
	let sharedOnInit = ({ body, refresh }) => {
		sectionInstances.set(body, { refresh, itemID: null, seq: 0 });
	};
	let sharedOnDestroy = ({ body }) => {
		sectionInstances.delete(body);
	};
	let sharedOnItemChange = ({ body, item }) => {
		// 记录当前条目；渲染本身由 onRender / onAsyncRender 完成
		let inst = sectionInstances.get(body);
		if (inst) {
			inst.itemID = item ? item.id : null;
		}
	};

	Zotero.ItemPaneManager.registerSection({
		paneID: ANNOTATIONS_PANE_ID,
		pluginID: PLUGIN_ID,
		header: {
			l10nID: "annnotes-header-annotations",
			icon: icon("annotations-light"),
			darkIcon: icon("annotations-dark")
		},
		sidenav: {
			l10nID: "annnotes-sidenav-annotations",
			icon: icon("annotations-sidenav-light"),
			darkIcon: icon("annotations-sidenav-dark")
		},
		onInit: sharedOnInit,
		onDestroy: sharedOnDestroy,
		onItemChange: sharedOnItemChange,
		onRender: renderAnnotationsSync,
		onAsyncRender: renderAnnotationsAsync
	});

	Zotero.ItemPaneManager.registerSection({
		paneID: NOTES_PANE_ID,
		pluginID: PLUGIN_ID,
		header: {
			l10nID: "annnotes-header-notes",
			icon: icon("notes-light"),
			darkIcon: icon("notes-dark")
		},
		sidenav: {
			l10nID: "annnotes-sidenav-notes",
			icon: icon("notes-sidenav-light"),
			darkIcon: icon("notes-sidenav-dark")
		},
		onInit: sharedOnInit,
		onDestroy: sharedOnDestroy,
		onItemChange: sharedOnItemChange,
		onRender: renderNotesSync,
		onAsyncRender: renderNotesAsync
	});
}


/******************************************************************************/
/******************************* 注释区块 **************************************/
/******************************************************************************/

/** 注释区块适用于：常规文献（聚合子附件注释）与文件附件（自身注释） */
function isAnnotationApplicable(item) {
	return !!item && (item.isRegularItem() || item.isFileAttachment());
}

function renderAnnotationsSync({ doc, body, item, setEnabled }) {
	let inst = beginRender(body, item);
	body.replaceChildren();

	if (!isAnnotationApplicable(item)) {
		setEnabled(false);
		return;
	}
	setEnabled(true);
	mountZoomToolbar(doc, body);
	body.appendChild(buildTextBlock(doc, "加载中…"));
}

async function renderAnnotationsAsync({ doc, body, item, setEnabled, setSectionSummary }) {
	let inst = beginRender(body, item);
	let seq = inst.seq;
	body.replaceChildren();

	if (!isAnnotationApplicable(item)) {
		setEnabled(false);
		return;
	}
	setEnabled(true);
	mountZoomToolbar(doc, body);
	body.appendChild(buildTextBlock(doc, "加载中…"));

	// 收集注释：常规文献 → 子附件注释；附件 → 自身注释
	let groups = collectAnnotationGroups(item);
	let total = groups.reduce((n, g) => n + g.annotations.length, 0);
	setSectionSummary(total + " 条");

	if (total === 0) {
		body.replaceChildren();
		mountZoomToolbar(doc, body);
		body.appendChild(buildTextBlock(doc, "该文献没有注释"));
		return;
	}

	// 图片/墨迹类注释需要缓存图，按附件批量渲染一次
	await ensureAnnotationCacheImages(groups);
	if (!isCurrentRender(inst, seq, item)) return; // 等待期间已切换条目或触发刷新

	// 逐附件解析 PDF 大纲分节（非 PDF / 无大纲 / 解析失败 → 该附件平铺显示）
	for (let group of groups) {
		group.sections = null;
		if (group.attachment.attachmentContentType !== "application/pdf") continue;
		try {
			let filePath = await group.attachment.getFilePathAsync();
			if (filePath) {
				group.sections = await getOutlineSections(group.attachment.id, filePath);
			}
		}
		catch (e) {
			Zotero.logError(e);
		}
	}
	if (!isCurrentRender(inst, seq, item)) return;

	body.replaceChildren();
	mountZoomToolbar(doc, body);
	let root = doc.createElement("div");
	for (let group of groups) {
		if (!group.annotations.length) continue;
		// 多个附件时按附件分组显示
		if (groups.length > 1) {
			root.appendChild(buildGroupHeader(doc, group.attachment.getDisplayTitle()));
		}
		root.appendChild(buildAnnotationList(doc, group));
	}
	body.appendChild(root);
}

function collectAnnotationGroups(item) {
	let attachments = [];
	if (item.isRegularItem()) {
		attachments = item.getAttachments()
			.map(id => Zotero.Items.get(id))
			.filter(att => att && att.isFileAttachment());
	}
	else if (item.isFileAttachment()) {
		attachments = [item];
	}

	let groups = [];
	for (let att of attachments) {
		let annotations = [];
		try {
			annotations = att.getAnnotations();
		}
		catch (e) {
			Zotero.logError(e);
		}
		// 按 annotationSortIndex 排序，与阅读器内顺序一致
		annotations.sort((a, b) =>
			String(a.annotationSortIndex || "").localeCompare(String(b.annotationSortIndex || "")));
		groups.push({ attachment: att, annotations });
	}
	return groups;
}

/** 图片/墨迹注释缺少缓存图时，调用 PDFWorker 为整个附件批量渲染一次 */
async function ensureAnnotationCacheImages(groups) {
	for (let group of groups) {
		let needRender = false;
		for (let ann of group.annotations) {
			if (ann.annotationType === "image" || ann.annotationType === "ink") {
				try {
					if (!(await Zotero.Annotations.hasCacheImage(ann))) {
						needRender = true;
						break;
					}
				}
				catch (e) {
					// 忽略单个注释的缓存检查失败
				}
			}
		}
		if (!needRender) continue;
		try {
			await Zotero.PDFWorker.renderAttachmentAnnotations(group.attachment.id);
		}
		catch (e) {
			Zotero.logError(e);
		}
	}
}


/******************************************************************************/
/******************************* PDF 大纲分节 **********************************/
/******************************************************************************/

/**
 * 大纲解析 worker 源码（blob 模块 worker）。
 *
 * 为什么放 worker 里：chrome realm（bootstrap 沙箱）的内建原型被系统主体锁死，
 * Map.prototype 不可扩展，pdf.mjs 顶层 polyfill 在主线程求值必炸（T1 曾因此 FAIL）。
 * worker realm 无此限制——Zotero 自带 document-worker（跑在 Worker 里）就带同款
 * polyfill 且正常工作。因此把 pdf.js 主 API（pdf.mjs）完整搬进本 worker；
 * 解析端 pdf.worker.mjs 经 globalThis.pdfjsWorker 注入，令 pdf.js 走 fake-worker
 * （同线程回环）模式——既不创建嵌套 Worker，也避开其内部对 window.location 的
 * 引用（worker realm 无 window）。
 */
const OUTLINE_WORKER_SOURCE = `
"use strict";
var libPromise = null;
function ensureLib() {
	if (!libPromise) {
		libPromise = import("resource://zotero/reader/pdf/build/pdf.mjs").then(lib => {
			lib.GlobalWorkerOptions.workerSrc = "resource://zotero/reader/pdf/build/pdf.worker.mjs";
			// 注入解析端消息处理器 → pdf.js 自动走 fake-worker（同线程）模式
			return import("resource://zotero/reader/pdf/build/pdf.worker.mjs").then(w => {
				globalThis.pdfjsWorker = w;
				return lib;
			});
		});
		libPromise.catch(() => { libPromise = null; });
	}
	return libPromise;
}

self.onmessage = async (e) => {
	var msg = e.data;
	if (!msg || typeof msg.id !== "number") return;
	try {
		if (msg.cmd === "ping") {
			var lib = await ensureLib();
			self.postMessage({ id: msg.id, result: { version: lib.version } });
			return;
		}
		if (msg.cmd === "outline") {
			var lib2 = await ensureLib();
			var doc = await lib2.getDocument({ data: msg.data }).promise;
			var sections = null;
			try {
				var outline = await doc.getOutline();
				if (Array.isArray(outline) && outline.length) {
					sections = await resolveSections(doc, outline);
				}
				if (!sections) {
					// 无内嵌书签（Zotero 阅读器同款兜底）：从正文文本提取大纲
					sections = await extractOutlineFromText(doc);
				}
			}
			finally {
				try { await doc.destroy(); } catch (err) { /* 销毁失败忽略 */ }
			}
			self.postMessage({ id: msg.id, result: sections });
			return;
		}
		if (msg.cmd === "probe") {
			var lib3 = await ensureLib();
			var doc2 = await lib3.getDocument({ data: msg.data }).promise;
			var probe = null;
			try {
				var outline2 = await doc2.getOutline();
				probe = {
					ok: true,
					hasOutline: !!(Array.isArray(outline2) && outline2.length),
					raw: (Array.isArray(outline2) && outline2.length) ? await probeOutline(doc2, outline2) : null
				};
				var extracted = await extractOutlineFromText(doc2);
				probe.extracted = {
					ok: extracted != null,
					count: extracted ? extracted.length : 0,
					preview: extracted ? extracted.slice(0, 15).map(x => "d" + x.depth + " p" + (x.pageIndex + 1) + " " + x.title) : []
				};
			}
			finally {
				try { await doc2.destroy(); } catch (err2) { /* 销毁失败忽略 */ }
			}
			self.postMessage({ id: msg.id, result: probe });
			return;
		}
		self.postMessage({ id: msg.id, error: "未知命令: " + msg.cmd });
	}
	catch (err) {
		self.postMessage({ id: msg.id, error: (err && err.message) || String(err) });
	}
};

/** 扁平化大纲树并解析各项目标页码；最多解析 500 项，防止超大书签拖慢渲染 */
async function resolveSections(doc, outline) {
	var flat = [];
	var walk = (items, depth) => {
		if (!Array.isArray(items) || flat.length >= 500) return;
		for (var entry of items) {
			if (!entry || typeof entry !== "object" || flat.length >= 500) continue;
			flat.push({
				title: String(entry.title || "").trim(),
				dest: entry.dest,
				url: entry.url || null,
				depth: depth
			});
			walk(entry.items, depth + 1);
		}
	};
	walk(outline, 0);

	var sections = [];
	for (var entry of flat) {
		if (entry.url) continue; // 外链书签不作为分节
		var pageIndex = null;
		try {
			if (Array.isArray(entry.dest)) {
				pageIndex = await doc.getPageIndex(entry.dest[0]);
			}
			else if (typeof entry.dest === "string") {
				var explicit = await doc.getDestination(entry.dest);
				if (Array.isArray(explicit) && explicit.length) {
					pageIndex = await doc.getPageIndex(explicit[0]);
				}
			}
		}
		catch (e) { /* 单项解析失败只跳过该项 */ }
		if (pageIndex === null || pageIndex < 0) continue;
		sections.push({
			key: pageIndex + "\\n" + entry.depth + "\\n" + entry.title,
			title: entry.title || "（无标题）",
			depth: entry.depth,
			pageIndex: pageIndex
		});
	}
	if (!sections.length) return null;
	// 大纲顺序一般与页序一致，保险起见按页码稳定排序
	sections.sort((a, b) => a.pageIndex - b.pageIndex);
	return sections;
}

/** 诊断：扁平化原始大纲，统计 dest 类型并采样前 12 项的目标页 */
async function probeOutline(doc, outline) {
	var flat = [];
	var walk = (items, depth) => {
		if (!Array.isArray(items)) return;
		for (var entry of items) {
			if (!entry || typeof entry !== "object") continue;
			flat.push({ title: String(entry.title || ""), dest: entry.dest, url: entry.url || null, depth: depth });
			walk(entry.items, depth + 1);
		}
	};
	walk(outline, 0);
	var dest = { array: 0, string: 0, none: 0, other: 0 };
	var url = 0;
	var samples = [];
	for (var entry of flat) {
		if (entry.url) url++;
		if (Array.isArray(entry.dest)) dest.array++;
		else if (typeof entry.dest === "string") dest.string++;
		else if (entry.dest === null || entry.dest === undefined) dest.none++;
		else dest.other++;
		if (samples.length < 12) {
			var pi = null;
			var dt = Array.isArray(entry.dest) ? "array" : (typeof entry.dest === "string" ? "string" : String(entry.dest));
			try {
				if (Array.isArray(entry.dest)) {
					pi = await doc.getPageIndex(entry.dest[0]);
				}
				else if (typeof entry.dest === "string") {
					var ex = await doc.getDestination(entry.dest);
					if (Array.isArray(ex) && ex.length) pi = await doc.getPageIndex(ex[0]);
				}
			}
			catch (err) { pi = "ERR:" + err.message; }
			samples.push({ t: entry.title.slice(0, 40), d: entry.depth, dt: dt, pi: pi, u: entry.url ? 1 : 0 });
		}
	}
	return { top: outline.length, flat: flat.length, url: url, dest: dest, samples: samples };
}

/** 全大写判定（忽略非字母；Zotero extractOutline 同款语义） */
function isAllUpperText(text) {
	for (var i = 0; i < text.length; i++) {
		var ch = text.charAt(i);
		if (ch !== ch.toUpperCase()) return false;
	}
	return true;
}

/** 小写字母开头判定（Zotero startsWithLowerCase 同款语义） */
function startsWithLower(text) {
	for (var i = 0; i < text.length; i++) {
		var ch = text.charAt(i);
		if (ch.toLowerCase() !== ch.toUpperCase()) return ch === ch.toLowerCase();
	}
	return false;
}

/** 解析行首编号 "1.2.3" → [1,2,3]（Zotero parseNumberParts 同款：只认 1-9 和点） */
function parseNumberParts(text) {
	var i = 0;
	while (i < text.length
		&& ((text.charCodeAt(i) >= 49 && text.charCodeAt(i) <= 57) || text.charAt(i) === ".")) {
		i++;
	}
	if (!i) return [];
	return text.slice(0, i).split(".")
		.map(x => parseInt(x, 10))
		.filter(x => !isNaN(x));
}

function findLastIndexBy(arr, fn) {
	for (var i = arr.length - 1; i >= 0; i--) {
		if (fn(arr[i])) return i;
	}
	return -1;
}

/**
 * 无内嵌书签时从正文文本提取大纲——规则对齐 Zotero 10 reader 内置的
 * extractOutline（字号聚类分组 → References/Bibliography 定顶层 → 编号分层），
 * 使插件分节与阅读器左侧「目录」面板显示的大纲一致。
 * 输入用官方 getTextContent（行级近似 Zotero 的字符流），输出 [{ key, title, depth, pageIndex }]。
 */
async function extractOutlineFromText(doc) {
	var pagesNum = doc.numPages || 1;
	var last = Math.min(pagesNum - 1, 99); // Zotero 只分析前 100 页

	// 1. 逐页取文本行
	var lines = [];
	var fontWeight = new Map(); // fontName -> 字符量（求主字体）
	var order = 0;
	for (var p = 0; p <= last; p++) {
		var page;
		try { page = await doc.getPage(p); }
		catch (pe) { continue; }
		var tc = await page.getTextContent();
		var cur = null;
		var flush = function () {
			if (!cur) return;
			var text = cur.parts.join(" ").replace(/\\s+/g, " ").trim();
			if (text) {
				lines.push({
					pageIndex: p,
					order: order++,
					text: text,
					fontName: cur.fontName,
					fontSize: Math.round(cur.fontSize * 10) / 10,
					upper: isAllUpperText(text)
				});
			}
			cur = null;
		};
		for (var item of tc.items) {
			var str = item.str || "";
			if (str) {
				var y = item.transform[5];
				if (cur && Math.abs(y - cur.y) > 2) flush();
				if (!cur) {
					cur = { y: y, parts: [], fontName: item.fontName, fontSize: Math.hypot(item.transform[2], item.transform[3]) };
				}
				cur.parts.push(str);
				fontWeight.set(item.fontName, (fontWeight.get(item.fontName) || 0) + str.length);
			}
			if (item.hasEOL) flush();
		}
		flush();
	}
	if (!lines.length) return null;
	var mainFont = "";
	var bestW = -1;
	for (var kv of fontWeight) {
		if (kv[1] > bestW) { bestW = kv[1]; mainFont = kv[0]; }
	}

	// 2. 候选标题行：行首字体非主字体、非句点结尾、非小写开头、长度 < 100
	var cand = [];
	for (var line of lines) {
		if (line.fontName === mainFont) continue;
		var text = line.text;
		if (!text || text.length >= 100) continue;
		if (text.charAt(text.length - 1) === ".") continue;
		if (startsWithLower(text)) continue;
		// 纯数字/符号行（图表轴刻度如 "1.5 2 2.5 3 0 2"）不算标题候选
		if (text.replace(/[0-9.\\s]/g, "").length < 2) continue;
		line.fontID = line.fontName + "-" + line.fontSize + (line.upper ? "-U" : "");
		line.numberParts = parseNumberParts(text);
		cand.push(line);
	}

	// 3. 相邻同 fontID 行合并（跨行标题；大写属性规则同 Zotero）
	var ranges = [];
	for (var c of cand) {
		var prev = ranges.length ? ranges[ranges.length - 1] : null;
		if (prev && c.order === prev.lastOrder + 1
			&& c.fontID === prev.fontID
			&& (!prev.upper || prev.upper === c.upper)) {
			prev.text += " " + c.text;
			prev.lastOrder = c.order;
		}
		else {
			ranges.push({
				text: c.text,
				fontID: c.fontID,
				fontSize: c.fontSize,
				pageIndex: c.pageIndex,
				order: c.order,
				lastOrder: c.order,
				upper: c.upper,
				numberParts: c.numberParts
			});
		}
	}

	// 4. 按 fontID 分组（字号降序）、组 ≥ 3、prevalent、去重
	var groups = new Map();
	for (var r of ranges) {
		if (!groups.has(r.fontID)) groups.set(r.fontID, []);
		groups.get(r.fontID).push(r);
	}
	var fontRanges = Array.from(groups.values());
	fontRanges.sort((a, b) => b[0].fontSize - a[0].fontSize);
	fontRanges = fontRanges.filter(g => g.length >= 3);
	var spanLimit = pagesNum / 2; // Zotero 同款：跨度 ≥ 全文档页数一半才算 prevalent
	var prevalent = new Set();
	for (var g of fontRanges) {
		var min = Infinity, max = -Infinity;
		for (var r2 of g) {
			min = Math.min(min, r2.pageIndex);
			max = Math.max(max, r2.pageIndex);
		}
		if (max - min >= spanLimit) prevalent.add(g);
	}
	var hasDup = (g) => {
		var s = new Set();
		for (var r3 of g) {
			if (s.has(r3.text)) return true;
			s.add(r3.text);
		}
		return false;
	};

	// 5. 顶层 h1：References/Bibliography/参考文献 等关键词所在组（比它字号更大的组丢弃）
	var keywords = ["references", "bibliography", "acknowledgments", "bibliographie", "参考文献", "致谢"];
	var h1 = [];
	for (var i = 0; i < fontRanges.length; i++) {
		var g2 = fontRanges[i];
		if (!prevalent.has(g2) || hasDup(g2)) continue;
		for (var r4 of g2) {
			if (keywords.indexOf(r4.text.toLowerCase()) >= 0) {
				h1 = g2;
				fontRanges.splice(0, i + 1);
				break;
			}
		}
		if (h1.length) break;
	}
	if (!h1.length) {
		// 增强：无关键词时取字号最大的 prevalent 组当顶层（Zotero 无此兜底，书/无 References 文献需要）
		for (var g3 of fontRanges) {
			if (prevalent.has(g3) && !hasDup(g3) && g3.length >= 4) {
				h1 = g3;
				fontRanges.splice(0, fontRanges.indexOf(g3) + 1);
				break;
			}
		}
	}

	// 6. 编号分层（1.1 → 二级，1.1.1 → 三级；校验编号连续性同 Zotero getItemsWithDepth）
	var getItemsWithDepth = (parentItems, rangeGroups, depth) => {
		var depthGroups = [];
		for (var gs of rangeGroups) {
			var items = gs.filter(x => x.numberParts.length === depth + 1);
			var unique = new Set(items.map(x => x.numberParts.join(".")));
			if (items.length && items.length === unique.size) {
				var failed = false;
				for (var i2 = 1; i2 < items.length; i2++) {
					var prevD = items[i2 - 1];
					var it = items[i2];
					var a = prevD.numberParts[depth - 1];
					var b = it.numberParts[depth - 1];
					if (a !== b) {
						var aa = findLastIndexBy(parentItems, x => x.order < prevD.order);
						var bb = findLastIndexBy(parentItems, x => x.order < it.order);
						if (b - a !== bb - aa) { failed = true; break; }
					}
				}
				if (!failed) depthGroups.push(items);
			}
		}
		if (!depthGroups.length) return [];
		return depthGroups.sort((x, y) => y.length - x.length)[0];
	};
	for (var h of h1) h.depth = 0;
	var h2 = [], h3 = [];
	var d1 = getItemsWithDepth(h1, fontRanges, 1);
	if (d1.length >= 2) {
		h2 = d1;
		for (var h2r of h2) h2r.depth = 1;
		var d2 = getItemsWithDepth(h2, fontRanges, 2);
		if (d2.length >= 2) {
			h3 = d2;
			for (var h3r of h3) h3r.depth = 2;
		}
	}
	else if (fontRanges.length && !hasDup(fontRanges[0])) {
		h2 = fontRanges[0];
		for (var h2r2 of h2) h2r2.depth = 1;
	}
	if (h1.length < 4) return null; // Zotero 同款阈值

	// 7. 按 order 输出平铺节
	var items2 = h1.concat(h2, h3);
	items2.sort((a, b) => a.order - b.order);
	var out = [];
	for (var it2 of items2) {
		out.push({
			key: it2.pageIndex + "\\n" + it2.depth + "\\n" + it2.text,
			title: it2.text,
			depth: it2.depth,
			pageIndex: it2.pageIndex
		});
	}
	return out.length ? out : null;
}
`;

/** 惰性创建大纲解析 worker（bootstrap 沙箱已注入 Worker 全局，system principal） */
function getOutlineWorker() {
	if (_outlineWorker) return _outlineWorker;
	let url = URL.createObjectURL(new Blob([OUTLINE_WORKER_SOURCE], { type: "text/javascript" }));
	let worker;
	try {
		worker = new Worker(url, { type: "module" });
	}
	catch (e) {
		URL.revokeObjectURL(url);
		throw e;
	}
	worker.onmessage = (event) => {
		let msg = event.data;
		if (!msg || typeof msg.id !== "number") return;
		let pending = _outlineWorkerPending.get(msg.id);
		if (!pending) return;
		_outlineWorkerPending.delete(msg.id);
		if ("error" in msg) pending.reject(new Error(msg.error));
		else pending.resolve(msg.result);
	};
	worker.onerror = (event) => {
		let detail = (event && event.message) || "未知异常";
		Zotero.debug("annotations-notes-viewer: 大纲 worker 崩溃: " + detail);
		for (let pending of _outlineWorkerPending.values()) {
			pending.reject(new Error("大纲 worker 崩溃: " + detail));
		}
		_outlineWorkerPending.clear();
		_outlineWorker = null; // 置空单例，下次调用重建
	};
	_outlineWorker = worker;
	return worker;
}

/** 向大纲 worker 发一个请求并等待结果；data（Uint8Array）以 transfer 方式发送。
 * timeoutMs 超时后 reject 并终止重建 worker（正文提取兜底最多扫 100 页，可能较慢） */
function outlineWorkerCall(cmd, data, timeoutMs) {
	let worker = getOutlineWorker();
	let id = ++_outlineWorkerSeq;
	return new Promise((resolve, reject) => {
		let settled = false;
		let finish = (fn, val) => {
			if (settled) return;
			settled = true;
			_outlineWorkerPending.delete(id);
			fn(val);
		};
		_outlineWorkerPending.set(id, {
			resolve: v => finish(resolve, v),
			reject: e => finish(reject, e)
		});
		if (timeoutMs > 0) {
			Zotero.Promise.delay(timeoutMs).then(() => {
				finish(reject, new Error("大纲 worker 超时（" + timeoutMs + "ms）: " + cmd));
				// worker 可能仍在执行长任务：终止并重建，避免卡住后续请求
				try { worker.terminate(); } catch (e) { /* 忽略 */ }
				_outlineWorkerPending.clear();
				_outlineWorker = null;
			});
		}
		try {
			if (data) worker.postMessage({ id, cmd, data }, [data.buffer]);
			else worker.postMessage({ id, cmd });
		}
		catch (e) {
			finish(reject, e);
		}
	});
}

/**
 * 解析附件 PDF 的书签大纲为分节列表。
 * 返回 [{ key, title, depth, pageIndex }]（按页码升序）；无大纲 / 解析失败返回 null（平铺）。
 * 结果按文件 size:lastModified 签名缓存，文件未变时不重复解析。
 */
async function getOutlineSections(attachmentID, filePath) {
	let sig = null;
	try {
		let st = await IOUtils.stat(filePath);
		sig = st.size + ":" + st.lastModified;
	}
	catch (e) {
		return null;
	}
	let cached = outlineCache.get(attachmentID);
	if (cached && cached.sig === sig) return cached.sections;

	let sections = null;
	try {
		let data = await IOUtils.read(filePath);
		// 正文提取兜底最多扫 100 页，30s 超时按平铺处理
		sections = await outlineWorkerCall("outline", data, 30000);
	}
	catch (e) {
		Zotero.debug("annotations-notes-viewer: PDF 大纲解析失败，改用平铺显示: " + e);
		sections = null;
	}
	outlineCache.set(attachmentID, { sig, sections });
	return sections;
}

/** 从批注的 annotationPosition 取 pageIndex；解析失败返回 null */
function getAnnotationPageIndex(ann) {
	try {
		let position = JSON.parse(ann.annotationPosition || "{}");
		if (typeof position.pageIndex === "number") return position.pageIndex;
	}
	catch (e) { /* 忽略无法解析的位置 */ }
	return null;
}

/**
 * 把注释行按大纲分节分配：
 *  - sections 按页码升序，顺移指针完成归属；第一个节之前的行进「开头」桶
 *  - 只返回有内容的节；无 sections 或没有行落入任何桶时返回 null（平铺）
 */
function assignOutlineBuckets(rows, sections) {
	if (!sections || !sections.length) return null;

	let intro = { key: "__intro__", title: "开头", depth: 0, rows: [] };
	let named = [];
	let ptr = -1; // -1 = 开头桶
	for (let r of rows) {
		while (ptr + 1 < sections.length
			&& r.pageIndex !== null && sections[ptr + 1].pageIndex <= r.pageIndex) {
			ptr++;
		}
		let bucket;
		if (ptr < 0) {
			bucket = intro;
		}
		else {
			let sec = sections[ptr];
			bucket = named.find(b => b.key === sec.key);
			if (!bucket) {
				bucket = { key: sec.key, title: sec.title, depth: sec.depth, rows: [] };
				named.push(bucket);
			}
		}
		bucket.rows.push(r);
	}

	let result = [];
	if (intro.rows.length) result.push(intro);
	result.push(...named);
	return result.length ? result : null;
}

/******************************************************************************/
/*************************** 分节渲染与行交互 ***********************************/
/******************************************************************************/

/**
 * 渲染一个附件的注释列表：有大纲分节时按节渲染（节头可展开/收起），否则平铺。
 * group: { attachment, annotations, sections }
 */
function buildAnnotationList(doc, group) {
	let attachmentID = group.attachment.id;
	let collapsedSet = collapsedSections.get(attachmentID) || new Set();
	let rows = group.annotations.map(ann => ({ ann, pageIndex: getAnnotationPageIndex(ann) }));
	let buckets = assignOutlineBuckets(rows, group.sections);

	let root = doc.createElement("div");
	if (!buckets) {
		for (let r of rows) {
			root.appendChild(buildAnnotationRow(doc, r.ann, attachmentID));
		}
		return root;
	}

	for (let bucket of buckets) {
		let header = buildSectionHeader(doc, bucket, bucket.rows.length, collapsedSet.has(bucket.key));
		let bodyDiv = doc.createElement("div");
		bodyDiv.dataset.annvSectionBody = bucket.key;
		header.addEventListener("click", () => {
			let collapsed = !collapsedSet.has(bucket.key);
			if (collapsed) collapsedSet.add(bucket.key);
			else collapsedSet.delete(bucket.key);
			collapsedSections.set(attachmentID, collapsedSet);
			bodyDiv.style.display = collapsed ? "none" : "";
			setChevronCollapsed(header.querySelector("svg"), collapsed);
		});
		root.appendChild(header);
		if (collapsedSet.has(bucket.key)) bodyDiv.style.display = "none";
		for (let r of bucket.rows) {
			bodyDiv.appendChild(buildAnnotationRow(doc, r.ann, attachmentID));
		}
		root.appendChild(bodyDiv);
	}
	return root;
}

/** 节头：折叠箭头 + 大纲标题（按层级缩进）+ 本节批注数 */
function buildSectionHeader(doc, bucket, count, collapsed) {
	let header = doc.createElement("div");
	header.dataset.annvSectionHeader = bucket.key;
	header.style =
		"display: flex; align-items: center; gap: 0.42em; padding: 0.33em; margin-top: 0.17em;"
		+ " background: var(--fill-quinary, rgba(127,127,127,0.12)); border-radius: 0.33em;"
		+ " cursor: pointer; user-select: none;";
	header.setAttribute("title", "点击展开或收起本节");

	header.appendChild(buildChevronSVG(doc, collapsed));

	let titleEl = doc.createElement("span");
	titleEl.textContent = bucket.title;
	titleEl.style =
		"flex: 1 1 auto; min-width: 0; overflow-wrap: break-word; white-space: normal;"
		+ " font-weight: 600;"
		+ (bucket.depth > 0 ? " padding-left: " + (bucket.depth * 0.83) + "em;" : "");
	header.appendChild(titleEl);

	let countEl = doc.createElement("span");
	countEl.textContent = count + " 条";
	countEl.style = "flex: none; color: var(--fill-secondary, GrayText); font-size: 0.92em;";
	header.appendChild(countEl);

	return header;
}

/** 折叠箭头（展开朝下、收起朝右），NS 创建的 SVG 元素 */
function buildChevronSVG(doc, collapsed) {
	let NS = "http://www.w3.org/2000/svg";
	let svg = doc.createElementNS(NS, "svg");
	svg.setAttribute("width", "12");
	svg.setAttribute("height", "12");
	svg.setAttribute("viewBox", "0 0 12 12");
	svg.setAttribute("style", "flex: none; width: 1em; height: 1em; transition: transform 0.15s;");
	let path = doc.createElementNS(NS, "path");
	path.setAttribute("d", "M2.5 4.5 L6 8 L9.5 4.5");
	path.setAttribute("fill", "none");
	path.setAttribute("stroke", "currentColor");
	path.setAttribute("stroke-width", "1.5");
	path.setAttribute("stroke-linecap", "round");
	path.setAttribute("stroke-linejoin", "round");
	svg.appendChild(path);
	setChevronCollapsed(svg, collapsed);
	return svg;
}

function setChevronCollapsed(svg, collapsed) {
	if (svg) {
		svg.style.transform = collapsed ? "rotate(-90deg)" : "";
	}
}

/** 点击注释行 → 在阅读器中打开该附件并定位到批注位置 */
async function jumpToAnnotation(attachmentItemID, ann) {
	try {
		let position = JSON.parse(ann.annotationPosition || "");
		await Zotero.Reader.open(attachmentItemID, position ? { position } : undefined);
	}
	catch (e) {
		// 位置缺失或解析失败时退化为仅打开 PDF
		try {
			await Zotero.Reader.open(attachmentItemID);
		}
		catch (e2) {
			Zotero.logError(e2);
		}
	}
}

/** 复制注释内容：评论优先（剥离 HTML 标签），无评论时复制引文 */
function copyAnnotationText(ann) {
	let text = stripHTMLForCopy(ann.annotationComment);
	if (!text) text = String(ann.annotationText || "").trim();
	if (!text) return false;
	try {
		return Zotero.Utilities.Internal.copyTextToClipboard(text) !== false;
	}
	catch (e) {
		Zotero.logError(e);
		return false;
	}
}

/** 剥离 HTML 标签用于复制；不含 "<" 的纯文本原样返回 */
function stripHTMLForCopy(html) {
	let text = String(html || "").trim();
	if (!text || text.indexOf("<") === -1) return text;
	return text
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|tr)>/gi, "\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, "\"")
		.replace(/&#39;/g, "'")
		.trim();
}


function buildAnnotationRow(doc, ann, attachmentItemID) {
	let type = ann.annotationType;
	let color = ann.annotationColor || "#ffd400";

	let row = doc.createElement("div");
	row.style =
		"padding: 0.5em 0.33em; border-bottom: 1px solid var(--fill-tertiary, rgba(127,127,127,0.25));"
		+ (attachmentItemID ? " cursor: pointer;" : "");
	row.dataset.annvRow = "1";

	// 头部：颜色圆点 + 类型名 + 页码
	let head = doc.createElement("div");
	head.style = "display: flex; align-items: center; gap: 0.5em;";

	let dot = doc.createElement("span");
	dot.style =
		"display: inline-block; width: 0.67em; height: 0.67em; border-radius: 50%; background-color: "
		+ color + "; flex: none;";
	head.appendChild(dot);

	let typeLabel = doc.createElement("span");
	typeLabel.textContent = ANNOTATION_TYPE_LABELS[type] || type;
	typeLabel.style = "font-weight: 600;";
	head.appendChild(typeLabel);

	let pageText = getAnnotationPageText(ann);
	if (pageText) {
		let pageLabel = doc.createElement("span");
		pageLabel.textContent = pageText;
		pageLabel.style = "color: var(--fill-secondary, GrayText); font-size: 0.92em;";
		head.appendChild(pageLabel);
	}

	// 复制按钮：复制评论（剥离 HTML），无评论时复制引文
	let copyBtn = doc.createElement("span");
	copyBtn.textContent = "复制";
	copyBtn.style =
		"margin-left: auto; flex: none; color: var(--accent-blue, #3074c8);"
		+ " font-size: 0.92em; cursor: pointer; user-select: none;";
	copyBtn.addEventListener("click", (event) => {
		event.stopPropagation(); // 不触发行的跳转
		if (copyAnnotationText(ann)) {
			copyBtn.textContent = "已复制";
			setTimeout(() => { copyBtn.textContent = "复制"; }, 1200);
		}
	});
	head.appendChild(copyBtn);

	row.appendChild(head);

	// 引文（高亮/下划线）
	let text = (ann.annotationText || "").trim();
	if (text) {
		let quote = doc.createElement("div");
		quote.textContent = text;
		quote.style =
			"margin-top: 0.25em; margin-left: 1.17em; padding: 0.17em 0.5em; border-left: 2px solid " + color + ";";
		row.appendChild(quote);
	}

	// 我的注释（评论，HTML 内容，净化后显示）
	if (ann.annotationComment) {
		let comment = doc.createElement("div");
		comment.style = "margin-top: 0.25em; margin-left: 1.17em; line-height: 1.5;";
		comment.appendChild(importSanitizedHTML(doc, ann.annotationComment));
		row.appendChild(comment);
	}

	// 图片/墨迹：显示缓存图
	if (type === "image" || type === "ink") {
		let img = buildAnnotationImage(doc, ann);
		if (img) {
			img.style = "display: block; margin-top: 0.33em; margin-left: 1.17em; max-width: 100%;";
			row.appendChild(img);
		}
	}

	// 整行可点击 → 跳转阅读器到批注位置
	if (attachmentItemID) {
		row.setAttribute("title", "点击跳转到批注在 PDF 中的位置");
		row.addEventListener("click", () => {
			jumpToAnnotation(attachmentItemID, ann);
		});
	}

	return row;
}

function getAnnotationPageText(ann) {
	if (ann.annotationPageLabel) {
		return "第 " + ann.annotationPageLabel + " 页";
	}
	// 没有页码标签时，从位置信息取 pageIndex
	try {
		let position = JSON.parse(ann.annotationPosition || "{}");
		if (position.pageIndex !== undefined) {
			return "第 " + (position.pageIndex + 1) + " 页";
		}
	}
	catch (e) {
		// 忽略无法解析的位置
	}
	return "";
}

function buildAnnotationImage(doc, ann) {
	try {
		let path = Zotero.Annotations.getCacheImagePath(ann);
		let img = doc.createElement("img");
		img.setAttribute("src", PathUtils.toFileURI(path));
		return img;
	}
	catch (e) {
		return null; // 没有缓存图时只显示文字部分
	}
}


/******************************************************************************/
/******************************* 笔记区块 **************************************/
/******************************************************************************/

/** 笔记区块适用于：常规文献与附件（含子笔记）；笔记条目本身不适用 */
function isNotesApplicable(item) {
	return !!item && !item.isNote() && (item.isRegularItem() || item.isAttachment());
}

function renderNotesSync({ doc, body, item, setEnabled }) {
	beginRender(body, item);
	body.replaceChildren();

	if (!isNotesApplicable(item)) {
		setEnabled(false);
		return;
	}
	setEnabled(true);
	mountZoomToolbar(doc, body);
	body.appendChild(buildTextBlock(doc, "加载中…"));
}

async function renderNotesAsync({ doc, body, item, setEnabled, setSectionSummary }) {
	let inst = beginRender(body, item);
	let seq = inst.seq;
	body.replaceChildren();

	if (!isNotesApplicable(item)) {
		setEnabled(false);
		return;
	}
	setEnabled(true);
	mountZoomToolbar(doc, body);
	body.appendChild(buildTextBlock(doc, "加载中…"));

	let notes = [];
	try {
		notes = item.getNotes()
			.map(id => Zotero.Items.get(id))
			.filter(Boolean);
	}
	catch (e) {
		Zotero.logError(e);
	}

	setSectionSummary(notes.length + " 条");

	if (!notes.length) {
		body.replaceChildren();
		mountZoomToolbar(doc, body);
		body.appendChild(buildTextBlock(doc, "该文献没有笔记"));
		return;
	}

	body.replaceChildren();
	mountZoomToolbar(doc, body);
	let root = doc.createElement("div");
	for (let note of notes) {
		root.appendChild(await buildNoteRow(doc, note));
		if (!isCurrentRender(inst, seq, item)) return; // 等待期间已切换条目或触发刷新
	}
	body.appendChild(root);
}

async function buildNoteRow(doc, note) {
	let row = doc.createElement("div");
	row.style =
		"padding: 0.67em 0.33em; border-bottom: 1px solid var(--fill-tertiary, rgba(127,127,127,0.25));";

	// 笔记标题
	let title = "";
	try {
		title = note.getNoteTitle();
	}
	catch (e) {
		// 标题不可用时退回默认
	}
	if (!title) {
		title = "无标题笔记";
	}
	let titleEl = doc.createElement("div");
	titleEl.textContent = title;
	titleEl.style = "font-weight: 600; margin-bottom: 0.33em;";
	row.appendChild(titleEl);

	// 笔记正文（HTML 净化后全文显示）
	let noteHTML = "";
	try {
		noteHTML = note.getNote();
	}
	catch (e) {
		Zotero.logError(e);
	}
	let content = doc.createElement("div");
	content.style = "line-height: 1.5;";
	content.appendChild(importSanitizedHTML(doc, noteHTML));
	await resolveNoteImages(doc, content, note);
	row.appendChild(content);

	return row;
}


/******************************************************************************/
/******************************* 笔记 HTML 净化 *********************************/
/******************************************************************************/

/**
 * 净化笔记 HTML 并导入到面板文档：
 *  - 移除危险标签（script/iframe/object 等）与 on* 事件属性、javascript: 链接
 *  - http(s) 图片保留；带 data-attachment-key 的图片标记后异步解析为附件文件；
 *    其余图片替换为「[图片]」占位
 */
function importSanitizedHTML(doc, html) {
	let frag = doc.createDocumentFragment();
	if (!html) return frag;

	try {
		let parsed = new DOMParser().parseFromString(html, "text/html");

		for (let el of Array.from(parsed.body.querySelectorAll(REMOVED_TAGS_SELECTOR))) {
			el.remove();
		}

		for (let el of parsed.body.querySelectorAll("*")) {
			for (let attr of Array.from(el.attributes)) {
				let name = attr.name.toLowerCase();
				if (name.startsWith("on")) {
					el.removeAttribute(attr.name);
					continue;
				}
				if ((name === "href" || name === "src" || name === "xlink:href")
					&& /^\s*javascript:/i.test(attr.value || "")) {
					el.removeAttribute(attr.name);
				}
			}
		}

		for (let img of Array.from(parsed.body.querySelectorAll("img"))) {
			let src = img.getAttribute("src") || "";
			if (/^https?:/i.test(src)) {
				img.setAttribute("style", "max-width: 100%;");
			}
			else if (img.hasAttribute("data-attachment-key")) {
				// Zotero 笔记内嵌图片：标记后由 resolveNoteImages 异步解析
				img.setAttribute("data-annnotes-pending", "1");
			}
			else {
				img.replaceWith(parsed.createTextNode("[图片]"));
			}
		}

		for (let node of Array.from(parsed.body.childNodes)) {
			frag.appendChild(doc.importNode(node, true));
		}
	}
	catch (e) {
		Zotero.logError(e);
	}
	return frag;
}

/** 把带 data-attachment-key 的笔记图片解析为附件文件的 file URI */
async function resolveNoteImages(doc, container, note) {
	let imgs = Array.from(container.querySelectorAll("img[data-annnotes-pending]"));
	for (let img of imgs) {
		img.removeAttribute("data-annnotes-pending");
		let resolved = false;
		try {
			let key = img.getAttribute("data-attachment-key");
			let att = key ? Zotero.Items.getByLibraryAndKey(note.libraryID, key) : null;
			if (att && att.isAttachment()) {
				let path = await att.getFilePathAsync();
				if (path) {
					img.setAttribute("src", PathUtils.toFileURI(path));
					img.setAttribute("style", "max-width: 100%;");
					resolved = true;
				}
			}
		}
		catch (e) {
			// 解析失败时退回占位文本
		}
		if (!resolved) {
			img.replaceWith(doc.createTextNode("[图片]"));
		}
	}
}


/******************************************************************************/
/******************************* 通知刷新 **************************************/
/******************************************************************************/

function registerNotifier() {
	notifierID = Zotero.Notifier.registerObserver(
		{
			notify: function (event, type, ids, extraData) {
				try {
					onNotifierEvent(event, type, ids);
				}
				catch (e) {
					Zotero.logError(e);
				}
			}
		},
		// 批注本身是 item（附件的子条目），增删改都通过 item 事件通知；
		// Notifier 无 'annotation' 类型，传入会抛 Invalid type 导致 startup 中断
		["item"],
		PLUGIN_ID
	);
}

/**
 * 注释/条目发生变化时，刷新显示对应条目的区块实例。
 * 子项（附件/笔记/注释）变化时同时刷新其父条目。
 */
function onNotifierEvent(event, type, ids) {
	if (!["add", "modify", "delete", "refresh", "trash"].includes(event)) return;

	// 批注删除后已无法反查父条目：Zotero.Items.get 返回空 → hasUnknown → 下方刷新全部区块

	let affected = new Set();
	let hasUnknown = false;
	for (let id of ids) {
		let item = Zotero.Items.get(id);
		if (!item) {
			hasUnknown = true;
			continue;
		}
		affected.add(item.id);
		let parentID = item.parentID;
		if (parentID) {
			affected.add(parentID);
			let parent = Zotero.Items.get(parentID);
			if (parent && parent.parentID) {
				affected.add(parent.parentID); // 附件的父文献
			}
		}
	}

	if (hasUnknown) {
		refreshAllInstances();
	}
	else {
		refreshInstances(affected);
	}
}

function refreshInstances(itemIDs) {
	for (let [body, inst] of Array.from(sectionInstances)) {
		if (!body.isConnected) {
			sectionInstances.delete(body);
			continue;
		}
		if (itemIDs.has(inst.itemID)) {
			callRefresh(inst);
		}
	}
}

function refreshAllInstances() {
	for (let [body, inst] of Array.from(sectionInstances)) {
		if (!body.isConnected) {
			sectionInstances.delete(body);
			continue;
		}
		callRefresh(inst);
	}
}

function callRefresh(inst) {
	if (!inst.refresh) return;
	try {
		inst.refresh();
	}
	catch (e) {
		Zotero.logError(e);
	}
}


/******************************************************************************/
/******************************* 面板自由缩放 **********************************/
/******************************************************************************/

/** body 根字号（12px 基准 × 缩放），内容行全部 em 排版随之整体缩放 */
function zoomRootFontSize() {
	return (12 * uiZoom).toFixed(2) + "px";
}

/** 把当前缩放应用到全部已挂载区块：根字号 + 工具条百分比 + 裁剪兜底 */
function applyZoomToBodies() {
	for (let [body] of Array.from(sectionInstances)) {
		if (!body.isConnected) continue;
		body.style.fontSize = zoomRootFontSize();
		let label = body.querySelector("[data-annv-zoom-label]");
		if (label) label.textContent = Math.round(uiZoom * 100) + "%";
		fixOpenHeightClipping(body);
	}
}

/** 修改缩放：钳制到 [ZOOM_MIN, ZOOM_MAX] 并按 0.1 取整 → 持久化 → 实时生效 */
function applyZoom(value) {
	uiZoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(value * 10) / 10));
	try {
		Zotero.Prefs.set(ZOOM_PREF, Math.round(uiZoom * 100));
	}
	catch (e) {
		Zotero.logError(e);
	}
	applyZoomToBodies();
}

/******************************************************************************/
/************************* 条目面板防撑爆样式 **********************************/
/******************************************************************************/

/**
 * 条目面板防撑爆样式表：长文本/大图/表格的 min-content（不可折行最小宽度）
 * 会把 flex 链（pane → .zotero-view-item）撑到超窗，视觉即「不折行」（实测
 * 100% 缩放下 357px 面板被内容撑到 694px）。两条规则分层兜底：
 * - overflow-wrap: anywhere —— 文本参与固有宽度计算时允许断行（break-word
 *   不参与 min-content 计算，只有 anywhere 有效），设在根上经继承覆盖全部内容；
 * - min-width: 0 —— 允许 flex 链收缩，大图/表格撑不出面板（改横向滚动）。
 * 按文档幂等注入：主窗口在 startup 注入，其余文档（阅读器侧栏等）随渲染回调补注。
 */
function ensurePaneWrapCSS(doc) {
	try {
		if (!doc || !doc.getElementById || doc.getElementById("annv-pane-wrap-css")) return;
		let style = doc.createElementNS("http://www.w3.org/1999/xhtml", "style");
		style.id = "annv-pane-wrap-css";
		style.textContent =
			".zotero-view-item { min-width: 0 !important; overflow-wrap: anywhere; }";
		(doc.head || doc.documentElement).appendChild(style);
	}
	catch (e) {
		// 注入失败不影响渲染主流程
	}
}

/**
 * 缩放工具条：A− / 百分比 / A+ / 重置，另支持在面板上 Ctrl+滚轮缩放。
 * 每次内容装配后挂一次（replaceChildren 会把它清掉），置于内容顶部；
 * 同时在 body 根元素应用当前缩放（em 排版即时生效，无需重渲染）。
 */
function mountZoomToolbar(doc, body) {
	ensurePaneWrapCSS(doc);
	body.style.fontSize = zoomRootFontSize();

	// Ctrl+滚轮缩放：body 元素跨渲染复用，只绑一次
	if (!zoomWheelBound.has(body)) {
		zoomWheelBound.add(body);
		body.addEventListener("wheel", (event) => {
			if (!event.ctrlKey) return;
			event.preventDefault(); // 阻止 Gecko 默认的整页缩放
			event.stopPropagation();
			applyZoom(uiZoom + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
		}, { passive: false, capture: true });
	}

	let bar = doc.createElement("div");
	bar.dataset.annvZoomBar = "1";
	bar.style =
		"display: flex; align-items: center; gap: 0.33em; justify-content: flex-end;"
		+ " padding: 0.17em 0.33em; margin-bottom: 0.17em;"
		+ " color: var(--fill-secondary, GrayText); font-size: 0.92em; user-select: none;";

	let mkBtn = (text, tip) => {
		let btn = doc.createElement("span");
		btn.textContent = text;
		btn.setAttribute("title", tip);
		btn.style =
			"flex: none; padding: 0.1em 0.5em; border-radius: 0.33em;"
			+ " background: var(--fill-quinary, rgba(127,127,127,0.12)); cursor: pointer;";
		return btn;
	};

	let minus = mkBtn("A−", "缩小（Ctrl+滚轮，最小 " + Math.round(ZOOM_MIN * 100) + "%）");
	minus.addEventListener("click", () => applyZoom(uiZoom - ZOOM_STEP));
	let label = doc.createElement("span");
	label.dataset.annvZoomLabel = "1";
	label.textContent = Math.round(uiZoom * 100) + "%";
	label.style = "flex: none; min-width: 3.2em; text-align: center;";
	let plus = mkBtn("A+", "放大（Ctrl+滚轮，最大 " + Math.round(ZOOM_MAX * 100) + "%）");
	plus.addEventListener("click", () => applyZoom(uiZoom + ZOOM_STEP));
	let reset = mkBtn("⟲", "恢复默认 100%");
	reset.addEventListener("click", () => applyZoom(1));

	bar.appendChild(minus);
	bar.appendChild(label);
	bar.appendChild(plus);
	bar.appendChild(reset);
	body.appendChild(bar);
	fixOpenHeightClipping(body);
	return bar;
}

/**
 * 平台 collapsible-section 展开稳态用 max-height: var(--open-height, auto) 裁剪内容，
 * 展开过渡中会写入具体 px 值、transitionend 时清回 auto。若内容高度在过渡结束后
 * 才变化（异步渲染完成 / 缩放），残留 px 会把后到内容裁掉看不见。
 * 展开态下把残留的 px 值清回 auto 恢复不限高（折叠态 max-height:0 不动）。
 */
function fixOpenHeightClipping(body) {
	try {
		let section = body.closest("collapsible-section");
		if (!section || !section.open) return;
		let cur = section.style.getPropertyValue("--open-height");
		if (cur && cur.trim().endsWith("px")) {
			section.style.setProperty("--open-height", "auto");
		}
	}
	catch (e) { /* 平台结构变化时静默跳过 */ }
}


/******************************************************************************/
/******************************* 渲染辅助 **************************************/
/******************************************************************************/

/** 记录一次渲染开始，返回实例记录（缺省时创建） */
function beginRender(body, item) {
	let inst = sectionInstances.get(body);
	if (!inst) {
		inst = { refresh: null, itemID: null, seq: 0 };
		sectionInstances.set(body, inst);
	}
	inst.seq++;
	inst.itemID = item ? item.id : null;
	return inst;
}

/** 判断该次异步渲染是否仍然有效（期间未切换条目、未触发新渲染） */
function isCurrentRender(inst, seq, item) {
	return inst.seq === seq && inst.itemID === (item ? item.id : null);
}

function buildTextBlock(doc, text) {
	let div = doc.createElement("div");
	div.textContent = text;
	div.style = "padding: 0.5em 0.33em; color: var(--fill-secondary, GrayText);";
	return div;
}

function buildGroupHeader(doc, title) {
	let div = doc.createElement("div");
	div.textContent = title;
	div.style =
		"padding: 0.67em 0.33em 0.33em; font-weight: 600; color: var(--fill-secondary, GrayText);";
	return div;
}


/******************************************************************************/
/************************** 真机自测（flag 门控）*******************************/
/******************************************************************************/

/**
 * 自测总闸：工作区根存在 annv-selftest.flag 时，启动后自动跑一轮逻辑自测，
 * 结果写入 annv-selftest.log。flag 不存在时零行为（连日志都不写）。
 * 测试完成后应删除 flag 文件；发布版可整体删除本分区。
 */
var SELFTEST_FLAG = "D:\\zotero_plugin_maker\\annv-selftest.flag";
var SELFTEST_LOG = "D:\\zotero_plugin_maker\\annv-selftest.log";
var klogState = { lines: [], writing: false, dirty: false };

function setupSelfTest() {
	(async () => {
		try {
			// flag 文件不存在时 getContentsAsync reject，恰好当"未启用"用
			await Zotero.File.getContentsAsync(SELFTEST_FLAG);
		}
		catch (e) {
			return;
		}
		try {
			klog("startup", true, "flag 存在，自测开始");
			// 等主窗口就绪（启动后主线程忙，宁可多等）
			let win = Zotero.getMainWindow();
			for (let waited = 0;
				(!win || win.closed || win.document.readyState !== "complete") && waited < 60000;
				waited += 1000) {
				await Zotero.Promise.delay(1000);
				win = Zotero.getMainWindow();
			}
			klog("main-window", !!win && !win.closed,
				win ? "readyState=" + win.document.readyState : "未获得主窗口");
			await runSelfTests();
		}
		catch (e) {
			klog("selftest-fatal", false, (e && e.stack) || String(e));
		}
	})();
}

/** 追加一条日志并整文件重写（IOUtils.writeUTF8 直写 + 5 秒 race 兜底） */
function klog(step, ok, detail) {
	klogState.lines.push(
		new Date().toISOString().slice(11, 23)
		+ " [" + (ok ? "OK" : "FAIL") + "] " + step
		+ (detail === undefined || detail === null ? "" : " :: " + String(detail).slice(0, 400)));
	flushKlog();
}

async function flushKlog() {
	if (klogState.writing) {
		klogState.dirty = true;
		return;
	}
	klogState.writing = true;
	let snapshot = klogState.lines.join("\n") + "\n";
	try {
		await Promise.race([
			IOUtils.writeUTF8(SELFTEST_LOG, snapshot),
			Zotero.Promise.delay(5000)
		]);
	}
	catch (e) { /* 落盘失败不致命，后续日志再试 */ }
	klogState.writing = false;
	if (klogState.dirty) {
		klogState.dirty = false;
		flushKlog();
	}
}

async function runSelfTests() {
	// T1: 大纲 worker 加载 pdf.js（验证 worker realm 可扩展 Map.prototype、
	// 能 import resource:// 下的 pdf.mjs / pdf.worker.mjs 并走 fake-worker 模式）
	try {
		let res = await outlineWorkerCall("ping", null);
		let ok = !!res && typeof res.version === "string";
		klog("T1-pdfjs", ok, "worker pdf.js version=" + ((res && res.version) || "无"));
		if (!ok) return;
	}
	catch (e) {
		klog("T1-pdfjs", false, (e && e.message) || String(e));
		return;
	}

	// T2: 找带本地文件的 PDF 附件（优先批注多的，方便后续验证）
	let candidates = [];
	try {
		let items = await Zotero.Items.getAll(Zotero.Libraries.userLibraryID, false);
		for (let it of items) {
			if (candidates.length >= 8) break;
			if (it && it.isFileAttachment()
				&& it.attachmentContentType == "application/pdf"
				&& await it.fileExists()) {
				candidates.push(it);
			}
		}
		candidates.sort((a, b) => {
			let na = 0, nb = 0;
			try { na = a.getAnnotations().length; } catch (e) { /* 未加载 */ }
			try { nb = b.getAnnotations().length; } catch (e) { /* 未加载 */ }
			return nb - na;
		});
		klog("T2-attachments", candidates.length > 0,
			"附件遍历命中 " + candidates.length
			+ (candidates.length
				? "，首个: id=" + candidates[0].id + " " + candidates[0].getDisplayTitle()
				: ""));
	}
	catch (e) {
		klog("T2-attachments", false, (e && e.message) || String(e));
		return;
	}
	if (!candidates.length) {
		klog("done", true, "库中没有带本地文件的 PDF 附件，后续测试跳过");
		return;
	}

	// T3: 大纲解析（逐个候选，取第一个有分节的）
	let att = null;
	let sections = null;
	for (let cand of candidates) {
		try {
			let filePath = await cand.getFilePathAsync();
			let t0 = Date.now();
			let sec = await getOutlineSections(cand.id, filePath);
			let ms = Date.now() - t0;
			if (sec && sec.length) {
				att = cand;
				sections = sec;
				let preview = sec.slice(0, 5)
					.map(x => "(p" + x.pageIndex + "/d" + x.depth + " " + x.title.slice(0, 16) + ")")
					.join(", ");
				klog("T3-outline", true,
					"选中 id=" + cand.id + "，节数=" + sec.length + "，耗时=" + ms + "ms，前5节: " + preview);
				break;
			}
			klog("T3-outline", false, "id=" + cand.id + " 无大纲（耗时=" + ms + "ms），试下一个候选");
		}
		catch (e) {
			klog("T3-outline", false, "id=" + cand.id + " 解析异常: " + ((e && e.message) || e));
		}
	}
	if (!att) {
		// 全部无大纲：用第一个候选验证平铺路径
		att = candidates[0];
		klog("T3-outline", false, "所有候选均无可用大纲，退化为平铺路径验证（附件 id=" + att.id + "）");
	}

	// T4: 分桶逻辑（真实 sections + 真实批注）
	try {
		let annotations = att.getAnnotations()
			.slice()
			.sort((a, b) => String(a.annotationSortIndex || "").localeCompare(String(b.annotationSortIndex || "")));
		let rows = annotations.map(a => ({ ann: a, pageIndex: getAnnotationPageIndex(a) }));
		let buckets = assignOutlineBuckets(rows, sections);
		if (buckets) {
			let total = buckets.reduce((n, b) => n + b.rows.length, 0);
			let summary = buckets.map(b => b.title.slice(0, 14) + "=" + b.rows.length).join(", ");
			klog("T4-buckets", total === rows.length,
				"桶数=" + buckets.length + "，行数=" + total + "/" + rows.length + ": " + summary);
		}
		else {
			klog("T4-buckets", rows.length >= 0, "无大纲 → 平铺（批注 " + rows.length + " 条）");
		}
	}
	catch (e) {
		klog("T4-buckets", false, (e && e.stack) || String(e));
	}

	// T5: DOM 构建（脱离真实面板构造后丢弃，不插入任何窗口）
	try {
		let win = Zotero.getMainWindow();
		if (win && !win.closed) {
			let doc = win.document;
			let annotations = att.getAnnotations()
				.slice()
				.sort((a, b) => String(a.annotationSortIndex || "").localeCompare(String(b.annotationSortIndex || "")));
			let group = { attachment: att, annotations, sections };
			let root = buildAnnotationList(doc, group);
			let headerCount = root.querySelectorAll("[data-annv-section-header]").length;
			let rowCount = root.querySelectorAll("[data-annv-row]").length;
			klog("T5-dom", rowCount === annotations.length,
				"节头=" + headerCount + "，行=" + rowCount + "/" + annotations.length + "（构建后立即丢弃）");
		}
		else {
			klog("T5-dom", false, "主窗口不可用");
		}
	}
	catch (e) {
		klog("T5-dom", false, (e && e.stack) || String(e));
	}

	// T6: 跳转参数与复制 API 可用性
	try {
		let annotations = att.getAnnotations();
		let withPos = annotations.find(a => a.annotationPosition);
		let parsed = withPos ? JSON.parse(withPos.annotationPosition) : null;
		let hasOpen = typeof Zotero.Reader.open === "function";
		let hasCopy = typeof Zotero.Utilities.Internal.copyTextToClipboard === "function";
		klog("T6-jump-copy", hasOpen && hasCopy,
			"Reader.open=" + hasOpen + "，copyTextToClipboard=" + hasCopy
			+ "，position 样例=" + (parsed
				? "pageIndex=" + parsed.pageIndex + "，rects=" + ((parsed.rects && parsed.rects.length) || 0)
				: "（该附件无批注位置数据）"));
	}
	catch (e) {
		klog("T6-jump-copy", false, (e && e.message) || String(e));
	}

	// T7: 定向诊断——标题含 "How Temporal Focus Shapes" 的文献的 PDF 大纲与批注归属
	try {
		let items2 = await Zotero.Items.getAll(Zotero.Libraries.userLibraryID, false);
		let target = null;
		for (let it of items2) {
			if (it && it.isRegularItem()
				&& String(it.getField("title") || "").indexOf("How Temporal Focus Shapes") >= 0) {
				target = it;
				break;
			}
		}
		if (!target) {
			klog("T7-probe", false, "未找到标题含 How Temporal Focus Shapes 的顶层文献");
		}
		else {
			let pdfAtt = null;
			for (let aid of target.getAttachments()) {
				let a = Zotero.Items.get(aid);
				if (a && a.attachmentContentType == "application/pdf") { pdfAtt = a; break; }
			}
			if (!pdfAtt) {
				klog("T7-probe", false, "文献 id=" + target.id + " 无 PDF 附件");
			}
			else {
				let filePath = await pdfAtt.getFilePathAsync();
				klog("T7-probe", true,
					"文献 id=" + target.id + "，PDF 附件 id=" + pdfAtt.id + "，路径=" + filePath);
				let data = await IOUtils.read(filePath);
				let probe = await outlineWorkerCall("probe", data, 60000);
				klog("T7-outline-raw", !!probe && probe.ok,
					probe ? JSON.stringify(probe) : "probe 无返回");
				let sec = await getOutlineSections(pdfAtt.id, filePath);
				klog("T7-sections", true, sec
					? "节数=" + sec.length + "，前6节: "
						+ sec.slice(0, 6)
							.map(x => "(p" + x.pageIndex + "/d" + x.depth + " " + x.title.slice(0, 20) + ")")
							.join(", ")
					: "getOutlineSections 返回 null → 平铺");
				let annotations = pdfAtt.getAnnotations().slice()
					.sort((a, b) => String(a.annotationSortIndex || "").localeCompare(String(b.annotationSortIndex || "")));
				let rows = annotations.map(a => ({ ann: a, pageIndex: getAnnotationPageIndex(a) }));
				let pnull = rows.filter(r => r.pageIndex === null).length;
				let pvals = rows.filter(r => r.pageIndex !== null).map(r => r.pageIndex);
				let buckets = assignOutlineBuckets(rows, sec);
				klog("T7-buckets", true,
					"批注=" + rows.length
					+ "，pageIndex null=" + pnull
					+ (pvals.length ? "，范围=" + Math.min.apply(null, pvals) + "-" + Math.max.apply(null, pvals) : "")
					+ "，buckets=" + (buckets
						? buckets.map(b => b.title.slice(0, 14) + "=" + b.rows.length).join(", ")
						: "null（平铺）"));
			}
		}
	}
	catch (e) {
		klog("T7-probe", false, (e && e.stack) || String(e));
	}

	// T8: 面板缩放（钳制 / 持久化 / 工具条 DOM / 根字号联动）
	try {
		let win = Zotero.getMainWindow();
		let doc = win && !win.closed ? win.document : null;
		if (!doc) {
			klog("T8-zoom", false, "主窗口不可用");
		}
		else {
			let saved = uiZoom;
			applyZoom(99);
			let clampedMax = uiZoom === ZOOM_MAX;
			applyZoom(-5);
			let clampedMin = uiZoom === ZOOM_MIN;
			let prefMid = null;
			try { prefMid = Number(Zotero.Prefs.get(ZOOM_PREF)) / 100; } catch (e) { /* 无 */ }
			applyZoom(1.3);
			let host = doc.createElement("div");
			mountZoomToolbar(doc, host);
			let bar = host.querySelector("[data-annv-zoom-bar]");
			let label = host.querySelector("[data-annv-zoom-label]");
			let fontSize = host.style.fontSize;
			// CSSOM 会把 15.60 归一成 15.6，期望值按同样方式序列化
			let expectFont = parseFloat((12 * 1.3).toFixed(2)) + "px";
			applyZoom(saved);
			let restored = uiZoom === saved;
			klog("T8-zoom",
				clampedMax && clampedMin && prefMid === ZOOM_MIN
				&& !!bar && !!label && label.textContent === "130%"
				&& fontSize === expectFont && restored,
				"钳制Max=" + clampedMax + "，钳制Min=" + clampedMin
				+ "，pref=" + prefMid
				+ "，工具条=" + !!bar + "，标签=" + (label && label.textContent)
				+ "，根字号=" + fontSize + "/" + expectFont
				+ "，还原=" + restored);
		}
	}
	catch (e) {
		klog("T8-zoom", false, (e && e.stack) || String(e));
	}

	// T9: 真实面板渲染（选中带批注的文献 → 等区块挂载 → 活 DOM 断言缩放与裁剪兜底）
	try {
		let win = Zotero.getMainWindow();
		let zp = win && win.ZoteroPane ? win.ZoteroPane : null;
		let att = Zotero.Items.get(3545);
		let parent = att && att.parentItemID ? Zotero.Items.get(att.parentItemID) : null;
		if (!zp || !parent) {
			klog("T9-realpanel", false, "前置缺失：zp=" + !!zp + "，parent=" + (parent && parent.id));
		}
		else {
			// 归一化缩放：pref 粘滞会让后续 sync 渲染盖章出非 12px 的根字号，font0 断言必挂；
			// 顺带经 applyZoomToBodies 清掉所有已挂载区块的 --open-height 残留 px
			applyZoom(1);
			// 跨合集定位：collectionsView.selectItem 会在库不同时自动切文库、等 itemsView 加载
			let picked = await zp.collectionsView.selectItem(parent.id);
			// 自愈：启动恢复选区时条目可能本就是选中项，平台不会触发重渲染；而自定义区块
			// 只在 itemDetails.render() → renderCustomSections() 里创建（注册后 updateID
			// 已变化，需要再来一次 render 才生效）。renderItemPane 幂等，直接强制一次。
			let ip = zp.itemPane;
			let details = ip && ip._itemDetails ? ip._itemDetails : null;
			let healed = null;
			try {
				if (ip && ip.getAttribute("collapsed") == "true") {
					// 面板折叠时平台跳过全部渲染（itemDetails.render 的 collapsed 门控）
					ip.setAttribute("collapsed", false);
				}
				if (details) {
					details.skipRender = false;
					details._pendingRender = false;
				}
				healed = await ip.renderItemPane(parent);
			}
			catch (e) {
				klog("T9-diag", true, "renderItemPane 异常（继续轮询）：" + ((e && e.message) || String(e)));
			}
			// 等外层区块元素挂载并完成 init（15s 超时兜底）；优先走库面板 itemDetails，
			// 避免命中其他标签页（如阅读器条目面板）里的同名区块。
			// 关键：平台会把 paneID 命名空间化为 CSS.escape(pluginID + "-" + paneID)
			// （pluginAPIBase._namespacedMainKey），dataset.pane 存的是这个键，
			// 用裸 paneID 匹配永远落空
			let nsPane;
			try {
				nsPane = win.CSS.escape(PLUGIN_ID + "-" + ANNOTATIONS_PANE_ID);
			}
			catch (e) {
				// 兜底：等价于 CSS.escape 对 @/. 的变换（两者均非十六进制数字，无需尾随空格）
				nsPane = PLUGIN_ID.replace(/[.@]/g, "\\$&") + "-" + ANNOTATIONS_PANE_ID;
			}
			let outer = null;
			let body = null;
			let deadline = Date.now() + 15000;
			while (Date.now() < deadline && !body) {
				try {
					if (details && details.initialized) {
						outer = details.getCustomPanes()
							.find(e => e.dataset.pane === nsPane) || null;
					}
				}
				catch (e) { /* _paneParent 未就绪时忽略 */ }
				if (!outer) {
					outer = Array.from(win.document.querySelectorAll("item-pane-custom-section"))
						.find(e => e.dataset.pane === nsPane) || null;
				}
				if (outer) body = outer.querySelector('collapsible-section [data-type="body"]');
				if (!body) await Zotero.Promise.delay(300);
			}
			if (!body) {
				// 诊断：区块没建出来，dump 平台内部状态（klog 单行截 400 字符，故分多行短消息）
				let allCustoms = Array.from(win.document.querySelectorAll("item-pane-custom-section"));
				let optDesc = "";
				try {
					let opts = Zotero.ItemPaneManager.customSectionData.options;
					optDesc = "注册数=" + opts.length + "，paneID=["
						+ opts.map(o => o.paneID).join("，") + "]";
				}
				catch (e) {
					optDesc = "customSectionData 异常：" + ((e && e.message) || e);
				}
				klog("T9-diag", true,
					"renderItemPane=" + healed + "，details=" + (details
						? "init=" + !!details.initialized + "/item=" + (details.item && details.item.id)
							+ "/skip=" + details.skipRender
						: "缺失") + "，" + optDesc);
				klog("T9-diag2", true,
					"nsPane=" + nsPane + "，DOM 区块 " + allCustoms.length + " 个["
					+ allCustoms.map(e => (e.dataset.pane || "无")
						+ "/init=" + !!e.initialized + "/hidden=" + e.hidden
						+ "/conn=" + e.isConnected).join("；") + "]"
					+ "，instances=" + sectionInstances.size);
				klog("T9-realpanel", false,
					"15s 内注释区块未挂载（selectItem=" + picked + "）");
			}
			else {
				let sec = body.closest("collapsible-section");
				// outer 的 skipRender/hidden 会让基类 _forceRenderAll 只置 pending 早退，
				// 记录并清除（正常应为 false，记录仅作诊断）
				let outerFlags = "hidden=" + outer.hidden + "/skip=" + outer.skipRender;
				if (outer.skipRender) outer.skipRender = false;
				if (outer.hidden) outer.hidden = false;
				if (!sec.open) sec.open = true; // 展开态才断言 --open-height 裁剪兜底
				// 强制渲染：平台 async 渲染有视口门控（itemDetails.render 里 isPaneVisible
				// + IntersectionObserver），区块在面板底部视口之外时 asyncRender 被跳过、
				// body 停在「加载中…」→ 行数=0。基类 _forceRenderAll 先清渲染缓存再直接跑
				// render()+asyncRender()，绕过视口门控；custom section 未挂基类 toggle
				// 监听，展开动作本身不触发渲染。
				let forced = false;
				let timedOut = false;
				try {
					await Promise.race([
						outer._forceRenderAll().then(() => { if (!timedOut) forced = true; }),
						Zotero.Promise.delay(20000).then(() => { timedOut = true; })
					]);
				}
				catch (e) {
					klog("T9-diag", true, "_forceRenderAll 异常：" + ((e && e.message) || String(e)));
				}
				// 等 beginRender 异步填充行（真实渲染内容落地），10s 超时兜底
				let rows = 0;
				let rowDeadline = Date.now() + 10000;
				while (Date.now() < rowDeadline) {
					rows = body.querySelectorAll("[data-annv-row]").length;
					if (rows > 0) break;
					await Zotero.Promise.delay(300);
				}
				await Zotero.Promise.delay(800); // 留给缩放工具条挂载与 --open-height 稳态
				let bar = body.querySelector("[data-annv-zoom-bar]");
				let font0 = parseFloat(body.style.fontSize);
				let oh0 = sec.style.getPropertyValue("--open-height");
				applyZoom(1.5);
				await Zotero.Promise.delay(300);
				let font1 = parseFloat(body.style.fontSize);
				// 活元素引用：applyZoom(1) 还原会经 applyZoomToBodies 实时改写 label 文本，
				// 断言与日志都必须在还原前捕获字符串值
				let label = body.querySelector("[data-annv-zoom-label]");
				let labelText = label ? label.textContent : null;
				let oh1 = sec.style.getPropertyValue("--open-height");
				// 残留 px 会把放大后的内容裁掉：展开稳态必须是 auto 或空
				let noClip0 = !(oh0 && oh0.trim().endsWith("px"));
				let noClip1 = !(oh1 && oh1.trim().endsWith("px"));
				applyZoom(1);
				let pass = rows > 0 && !!bar && Math.abs(font0 - 12) < 0.01 && Math.abs(font1 - 18) < 0.01
					&& labelText === "150%" && noClip0 && noClip1;
				klog("T9-realpanel", pass,
					"行数=" + rows + "，工具条=" + !!bar + "，字号=" + font0 + "→" + font1
					+ "，标签=" + labelText
					+ "，open-height=[" + oh0 + "]→[" + oh1 + "]"
					+ "，无裁剪=" + noClip0 + "/" + noClip1
					+ "，强制渲染=" + forced + "，outer=" + outerFlags);
				if (!pass) {
					// 失败诊断：bodyText 区分「加载中…」（async 未跑）、「该文献没有注释」
					// （收集为 0）、空（sync 未跑）；pending 标志区分 _forceRenderAll 早退
					klog("T9-diag3", true,
						"bodyText=[" + String(body.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60) + "]"
						+ "，pending sync=" + outer._syncRenderPending + "/async=" + outer._asyncRenderPending
						+ "，initialized=" + !!outer.initialized
						+ "，item=" + (outer.item && outer.item.id));
				}
			}
		}
	}
	catch (e) {
		klog("T9-realpanel", false, (e && e.stack) || String(e));
	}

	// T10: 自适应诊断（用户反馈：文献侧边栏放大后有内容显示不全）——
	// 只测量不改行为：raw 首测（此前不经任何 applyZoom）+ 全区块高度约束 +
	// 内部裁剪元素深扫 + 组标题省略统计 + 缩放扫描下的可视行数
	try {
		klog("T10-start", true, "自适应诊断开始（raw 首测）");
		let win10 = Zotero.getMainWindow();
		let zp10 = win10 && win10.ZoteroPane ? win10.ZoteroPane : null;
		let target10 = Zotero.Items.get(259);
		if (!zp10 || !target10 || !target10.isRegularItem()) {
			klog("T10-target", false, "zp=" + !!zp10 + "，id259=" + (target10 && target10.id));
		}
		else {
			klog("T10-target", true,
				"id=259 标题=[" + String(target10.getField("title") || "").slice(0, 50) + "]");
			let ip10 = zp10.itemPane;
			let det10 = ip10 && ip10._itemDetails ? ip10._itemDetails : null;
			try {
				if (ip10 && ip10.getAttribute("collapsed") == "true") ip10.setAttribute("collapsed", false);
				if (det10) { det10.skipRender = false; det10._pendingRender = false; }
				if (ip10) await Promise.race([ip10.renderItemPane(target10), Zotero.Promise.delay(15000)]);
			}
			catch (e) {
				klog("T10-diag", true, "renderItemPane 异常（继续）：" + ((e && e.message) || String(e)));
			}
			let sc = det10 && det10._paneParent ? det10._paneParent : null;
			if (!sc) {
				klog("T10-sc", false, "未取得 _paneParent");
			}
			else {
				// ① 布局与窗口
				let sw = win10.document.getElementById("zotero-layout-switcher");
				let scr = sc.getBoundingClientRect();
				klog("T10-geom", true,
					"orient=" + (sw ? sw.getAttribute("orient") : "无")
					+ "，win=" + win10.innerWidth + "x" + win10.innerHeight
					+ "，滚动容器=" + Math.round(scr.width) + "x" + Math.round(scr.height)
					+ "，scrollH=" + sc.scrollHeight + "，clientH=" + sc.clientHeight
					+ "，需滚动=" + (sc.scrollHeight - sc.clientHeight) + "px");
				// ② 每个折叠区块的展开高度约束（px 钉死即真裁剪）
				let secs10 = Array.from(sc.querySelectorAll("collapsible-section"));
				klog("T10-secN", true, "collapsible-section 共 " + secs10.length + " 个");
				for (let i = 0; i < secs10.length; i++) {
					let csx = secs10[i];
					let host = csx.closest("[data-pane]") || csx.parentElement;
					let oh = csx.style.getPropertyValue("--open-height");
					let ohc = win10.getComputedStyle(csx).getPropertyValue("--open-height");
					let parts = [];
					for (let kid of Array.from(csx.children)) {
						if (kid.classList && kid.classList.contains("head")) continue;
						let kcs = win10.getComputedStyle(kid);
						parts.push(kid.tagName + " mh=" + kcs.maxHeight
							+ " sh/ch=" + kid.scrollHeight + "/" + kid.clientHeight);
					}
					klog("T10-sec" + i, true,
						"[" + (host && host.dataset ? (host.dataset.pane || "?") : "?") + "]"
						+ " open=" + !!csx.open
						+ "，内联oh=[" + oh + "]，计算oh=[" + String(ohc || "").trim() + "]，"
						+ parts.join("；"));
				}
				// ③ 面板头（平台 max-height:25% overflow-y:auto）
				let hdr = win10.document.getElementById("zotero-item-pane-header");
				if (hdr) {
					klog("T10-header", true,
						"头部 sh/ch=" + hdr.scrollHeight + "/" + hdr.clientHeight
						+ "，裁剪=" + (hdr.scrollHeight > hdr.clientHeight + 2));
				}
				// ④ 自定义区块 body（注释 + 笔记）
				let bodies10 = [];
				try {
					if (det10 && det10.initialized) {
						bodies10 = det10.getCustomPanes()
							.map(e => e.querySelector('collapsible-section [data-type="body"]'))
							.filter(Boolean);
					}
				}
				catch (e) { /* 走兜底 */ }
				if (!bodies10.length) {
					bodies10 = Array.from(win10.document.querySelectorAll("item-pane-custom-section"))
						.map(e => e.querySelector('collapsible-section [data-type="body"]'))
						.filter(Boolean);
				}
				klog("T10-bodies", true, "自定义 body=" + bodies10.length + " 个");
				let annBody = bodies10.find(b => b.querySelector("[data-annv-row]")) || bodies10[0] || null;
				// ⑤ 内部裁剪元素深扫（横轴=长串不换行，纵轴=限高）
				let deepScan = (tag) => {
					let found = 0;
					for (let bd of bodies10) {
						let all = bd.querySelectorAll("*");
						for (let el of all) {
							if (found >= 10) break;
							let ecs = win10.getComputedStyle(el);
							let cutX = el.scrollWidth > el.clientWidth + 2 && ecs.overflowX !== "visible";
							let cutY = el.scrollHeight > el.clientHeight + 2 && ecs.overflowY !== "visible";
							if (cutX || cutY) {
								found++;
								klog(tag + found, true,
									el.tagName + (el.getAttribute("class") ? "." + el.getAttribute("class") : "")
									+ " sw/cw=" + el.scrollWidth + "/" + el.clientWidth
									+ " sh/ch=" + el.scrollHeight + "/" + el.clientHeight
									+ " ov=" + ecs.overflowX + "/" + ecs.overflowY
									+ " 文=[" + String(el.textContent || "")
										.replace(/\s+/g, " ").trim().slice(0, 36) + "]");
							}
						}
					}
					if (!found) klog(tag + "none", true, "无内部裁剪元素");
				};
				// ⑥ 组标题省略统计（全插件唯一 nowrap 元素）
				let scanTitles = (tag) => {
					let titles = sc.querySelectorAll("[data-annv-section-header] span");
					let cut = 0;
					let sample = "";
					for (let t of titles) {
						if (t.scrollWidth > t.clientWidth + 2) {
							cut++;
							if (!sample) sample = "例=[" + t.textContent.slice(0, 30) + "] 超"
								+ (t.scrollWidth - t.clientWidth) + "px";
						}
					}
					klog(tag, true, "组标题=" + titles.length + "，被省略=" + cut + " " + sample);
				};
				// ⑦ 缩放扫描 v2：静置监测（含 ::before spacer 探针）+ 横向溢出 + 滚到底循环验证
				for (let z of [1, 1.5, 2.5]) {
					applyZoom(z);
					let h0 = sc.scrollHeight;
					await Zotero.Promise.delay(800);
					let h1 = sc.scrollHeight;
					await Zotero.Promise.delay(800);
					let h2 = sc.scrollHeight;
					let sp0 = win10.getComputedStyle(sc, "::before");
					klog("T10-settle" + Math.round(z * 100), true,
						"scrollH=" + h0 + "→" + h1 + "→" + h2
						+ (h1 === h2 ? "（稳定）" : "（仍在增长！）")
						+ "，before高度=" + sp0.height
						+ "，minScrollVar=[" + String(win10.getComputedStyle(sc)
							.getPropertyValue("--min-scroll-height") || "").trim() + "]");
					let rows10 = annBody ? annBody.querySelectorAll("[data-annv-row]") : [];
					let titles = sc.querySelectorAll("[data-annv-section-header] span");
					let cut = 0;
					let cutMax = 0;
					for (let t of titles) {
						let d = t.scrollWidth - t.clientWidth;
						if (d > 2) {
							cut++;
							if (d > cutMax) cutMax = d;
						}
					}
					let hov = 0;
					for (let bd of bodies10) {
						for (let el of bd.querySelectorAll("*")) {
							let ecs = win10.getComputedStyle(el);
							if (el.scrollWidth > el.clientWidth + 2
								&& ecs.overflowX === "visible") hov++;
						}
					}
					klog("T10-zoom" + Math.round(z * 100), true,
						"行=" + rows10.length
						+ "，容器sw/cw=" + sc.scrollWidth + "/" + sc.clientWidth
						+ "，长词溢出=" + hov
						+ "，标题截断=" + cut + "（最大超" + cutMax + "px）");
					let lastTop = -1;
					for (let it = 0; it < 8; it++) {
						sc.scrollTop = sc.scrollHeight;
						await Zotero.Promise.delay(250);
						if (Math.abs(sc.scrollTop - lastTop) < 2) break;
						lastTop = sc.scrollTop;
					}
					let scrNow = sc.getBoundingClientRect();
					let gap = Math.round(sc.scrollHeight - sc.clientHeight - sc.scrollTop);
					let lastRow = rows10.length ? rows10[rows10.length - 1] : null;
					klog("T10-scroll" + Math.round(z * 100), true,
						"scrollTop=" + Math.round(sc.scrollTop)
						+ "，距底=" + gap + "px，到底=" + (gap <= 2)
						+ "，末行底=" + (lastRow
							? Math.round(lastRow.getBoundingClientRect().bottom) : 0)
						+ "/" + Math.round(scrNow.bottom)
						+ "，末行可见=" + (lastRow
							? lastRow.getBoundingClientRect().bottom <= scrNow.bottom + 2 : false));
					sc.scrollTop = 0;
					await Zotero.Promise.delay(150);
				}
				deepScan("T10-clip");
				scanTitles("T10-titles");
				applyZoom(1);
			}
		}
	}
	catch (e) {
		klog("T10-adapt", false, (e && e.stack) || String(e));
	}

	klog("done", true, "自测结束");
}
