/**
 * 注释与笔记查看器（Annotations & Notes Viewer）
 *
 * 在条目面板右侧添加「注释」与「笔记」两个自定义区块：
 *  - 注释：聚合文献子附件（或附件自身）的全部 PDF 注释（高亮/下划线/笔记/图片/墨迹）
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
/******************************* 生命周期钩子 **********************************/
/******************************************************************************/

async function startup(data, reason) {
	await Zotero.initializationPromise;

	// rootURI 以 "/" 结尾，来自 startup 参数；兜底用 resourceURI
	let rootURI = data.rootURI || data.resourceURI.spec;
	if (!rootURI.endsWith("/")) {
		rootURI += "/";
	}

	registerSections(rootURI);
	registerNotifier();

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
	body.appendChild(buildTextBlock(doc, "加载中…"));

	// 收集注释：常规文献 → 子附件注释；附件 → 自身注释
	let groups = collectAnnotationGroups(item);
	let total = groups.reduce((n, g) => n + g.annotations.length, 0);
	setSectionSummary(total + " 条");

	if (total === 0) {
		body.replaceChildren();
		body.appendChild(buildTextBlock(doc, "该文献没有注释"));
		return;
	}

	// 图片/墨迹类注释需要缓存图，按附件批量渲染一次
	await ensureAnnotationCacheImages(groups);
	if (!isCurrentRender(inst, seq, item)) return; // 等待期间已切换条目或触发刷新

	body.replaceChildren();
	let root = doc.createElement("div");
	for (let group of groups) {
		if (!group.annotations.length) continue;
		// 多个附件时按附件分组显示
		if (groups.length > 1) {
			root.appendChild(buildGroupHeader(doc, group.attachment.getDisplayTitle()));
		}
		for (let ann of group.annotations) {
			root.appendChild(buildAnnotationRow(doc, ann));
		}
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

function buildAnnotationRow(doc, ann) {
	let type = ann.annotationType;
	let color = ann.annotationColor || "#ffd400";

	let row = doc.createElement("div");
	row.style =
		"padding: 6px 4px; border-bottom: 1px solid var(--fill-tertiary, rgba(127,127,127,0.25)); font-size: 12px;";

	// 头部：颜色圆点 + 类型名 + 页码
	let head = doc.createElement("div");
	head.style = "display: flex; align-items: center; gap: 6px;";

	let dot = doc.createElement("span");
	dot.style =
		"display: inline-block; width: 8px; height: 8px; border-radius: 50%; background-color: "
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
		pageLabel.style = "color: var(--fill-secondary, GrayText); font-size: 11px;";
		head.appendChild(pageLabel);
	}
	row.appendChild(head);

	// 引文（高亮/下划线）
	let text = (ann.annotationText || "").trim();
	if (text) {
		let quote = doc.createElement("div");
		quote.textContent = text;
		quote.style =
			"margin-top: 3px; margin-left: 14px; padding: 2px 6px; border-left: 2px solid " + color + ";";
		row.appendChild(quote);
	}

	// 我的注释（评论，HTML 内容，净化后显示）
	if (ann.annotationComment) {
		let comment = doc.createElement("div");
		comment.style = "margin-top: 3px; margin-left: 14px; line-height: 1.5;";
		comment.appendChild(importSanitizedHTML(doc, ann.annotationComment));
		row.appendChild(comment);
	}

	// 图片/墨迹：显示缓存图
	if (type === "image" || type === "ink") {
		let img = buildAnnotationImage(doc, ann);
		if (img) {
			img.style = "display: block; margin-top: 4px; margin-left: 14px; max-width: 100%;";
			row.appendChild(img);
		}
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
		body.appendChild(buildTextBlock(doc, "该文献没有笔记"));
		return;
	}

	body.replaceChildren();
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
		"padding: 8px 4px; border-bottom: 1px solid var(--fill-tertiary, rgba(127,127,127,0.25)); font-size: 12px;";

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
	titleEl.style = "font-weight: 600; margin-bottom: 4px;";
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
		["annotation", "item"],
		PLUGIN_ID
	);
}

/**
 * 注释/条目发生变化时，刷新显示对应条目的区块实例。
 * 子项（附件/笔记/注释）变化时同时刷新其父条目。
 */
function onNotifierEvent(event, type, ids) {
	if (!["add", "modify", "delete", "refresh", "trash"].includes(event)) return;

	// 注释被删除后无法反查父条目，直接刷新全部区块
	if (type === "annotation" && event === "delete") {
		refreshAllInstances();
		return;
	}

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
	div.style =
		"padding: 6px 4px; color: var(--fill-secondary, GrayText); font-size: 12px;";
	return div;
}

function buildGroupHeader(doc, title) {
	let div = doc.createElement("div");
	div.textContent = title;
	div.style =
		"padding: 8px 4px 4px; font-weight: 600; font-size: 12px; color: var(--fill-secondary, GrayText);";
	return div;
}
