/**
 * 关键词知识图谱（Keyword Graph Board）
 *
 * 在合集右键菜单添加「关键词知识图谱」：点开后中间栏条目列表区域被一块
 * 覆盖式看板取代，头部常驻关键词输入框（| 分隔多个，回车重算），
 * 主体用零依赖手写力导向渲染「关键词—文献」二部图：
 *  - 实线 = tag 命中，虚线 = 仅标题命中；
 *  - 关键词之间自动派生边，粗细 = 共享文献数；
 *  - 命中 ≥2 个关键词的「桥文献」带金色光晕，可一键「只看桥」；
 *  - 滚轮缩放 / 拖画布 / 拖节点钉住 / 悬停亮边；
 *  - 双击文献节点 → 关闭看板并在条目列表选中该文献；
 *  - Esc 或 × 关闭还原，切换合集自动清理。
 *
 * 菜单项通过 Zotero.MenuManager.registerMenu（target: main/library/collection）注册。
 * 菜单文案不依赖 Fluent：MenuData 不支持 label 字段，l10nID 又要求插件 FTL 在
 * 打包安装（rootURI 为 jar: 链接）时加载成功，均不可靠。实际做法是 onShowing 里
 * 直接对 context.menuElem setAttribute('label') 写死中文——真实链路中 onShowing
 * 由 popupshowing 触发、先于弹层渲染，必然生效。
 * 看板界面文案直接用 textContent 写死中文，全部动态节点 createElement 构建。
 *
 * 自测支持（调试期）：workspace 根放 kgb-selftest.flag 时，启动跑 Test A
 * （真实 updateMenuPopup 链路验证菜单 label），12 秒后跑 Test B（直接调
 * onMenuCommand 验证看板打开与渲染），日志写 workspace 根 kgb-selftest.log。
 */

"use strict";

var PLUGIN_ID = "keyword-graph-board@example.com";
var MENU_ID = "keyword-graph-board-collection-menu";
var MENU_LABEL = "关键词知识图谱";
var SVG_NS = "http://www.w3.org/2000/svg";
var KLOG_PATH = "D:\\zotero_plugin_maker\\kgb-selftest.log";
var KLOG_FLAG = "D:\\zotero_plugin_maker\\kgb-selftest.flag";
var MAX_NODES = 400;          // 命中节点（关键词+文献）上限，超过提示缩小范围
var MAX_KEYWORDS = 24;        // 单次参与计算的关键词上限

var rootURI = "";
var registeredMenuID = null;

/** 当前打开的看板实例集合（通常同时最多 1 个） */
var boards = new Set();


/******************************************************************************/
/******************************* 生命周期钩子 **********************************/
/******************************************************************************/

async function startup(data, reason) {
	await Zotero.initializationPromise;

	// rootURI 以 "/" 结尾；兜底用 resourceURI 并补齐尾斜杠
	rootURI = data.rootURI || data.resourceURI.spec;
	if (!rootURI.endsWith("/")) {
		rootURI += "/";
	}

	klog("startup: rootURI=" + rootURI);

	registerMenu();

	setupSelfTest();

	Zotero.debug("keyword-graph-board: 插件已启动");
}

function shutdown(data, reason) {
	// 关闭所有看板（取消动画/定时器、还原容器、移除覆盖层）
	for (let board of Array.from(boards)) {
		closeBoard(board);
	}

	// 注销右键菜单
	try {
		Zotero.MenuManager.unregisterMenu(registeredMenuID || MENU_ID);
	}
	catch (e) {
		Zotero.logError(e);
	}
	registeredMenuID = null;

	klog("shutdown: 菜单已注销，剩余看板=" + boards.size);
	flushKlog();

	Zotero.debug("keyword-graph-board: 插件已卸载");
}


/******************************************************************************/
/********************************* 自测日志 ***********************************/
/******************************************************************************/

var klogAll = [];          // 全量日志行（内存）
var klogWriting = false;   // 防并发写
var klogDirty = false;     // 写盘期间有新行，需要再写一轮

/** 记一行日志：进内存 + Zotero.debug，并异步落盘 */
function klog(msg) {
	let line = "[" + new Date().toISOString() + "] " + msg;
	klogAll.push(line);
	try {
		Zotero.debug("kgb-test " + line);
	}
	catch (e) {
		// debug 不可用时仅留内存
	}
	flushKlog();
}

/**
 * 全量快照整写落盘（Zotero.File.putContentsAsync 不支持追加，每次整写）。
 * 写链 klogWriting/klogDirty 防止并发写乱序。
 */
async function flushKlog() {
	if (klogWriting) {
		klogDirty = true;
		return;
	}
	klogWriting = true;
	try {
		let text = klogAll.join("\r\n") + "\r\n";
		// 真机上 Zotero.File.putContentsAsync 首次写可能长时间挂起（延迟几十秒落盘），
		// 优先用 IOUtils 直写；无论哪条路都加 5 秒超时竞速，超时释放写锁、下一轮全量重写
		let writePromise;
		if (typeof IOUtils !== "undefined" && IOUtils.writeUTF8) {
			writePromise = IOUtils.writeUTF8(KLOG_PATH, text);
		}
		else {
			writePromise = Zotero.File.putContentsAsync(KLOG_PATH, text);
		}
		await Promise.race([
			writePromise,
			new Promise(function (resolve) { setTimeout(resolve, 5000); })
		]);
		klogDirty = false;
	}
	catch (e) {
		try {
			Zotero.debug("kgb-test: 日志写盘失败 " + (e && e.message || e));
		}
		catch (e2) {
			// 忽略
		}
	}
	finally {
		klogWriting = false;
		if (klogDirty) {
			klogDirty = false;
			setTimeout(function () { flushKlog(); }, 50);
		}
	}
}


/******************************************************************************/
/********************************* 右键菜单 ***********************************/
/******************************************************************************/

function registerMenu() {
	try {
		if (!Zotero.MenuManager) {
			klog("registerMenu: 没有 Zotero.MenuManager，菜单不可用");
			return;
		}
		registeredMenuID = Zotero.MenuManager.registerMenu({
			menuID: MENU_ID,
			pluginID: PLUGIN_ID,
			target: "main/library/collection",
			menus: [
				{
					menuType: "menuitem",
					icon: rootURI + "icons/menu-light.svg",
					darkIcon: rootURI + "icons/menu-dark.svg",
					onShowing: onMenuShowing,
					onCommand: onMenuCommand
				}
			]
		});
		klog("registerMenu: 注册成功 registeredMenuID=" + registeredMenuID);
	}
	catch (e) {
		klog("registerMenu: 异常 " + (e && e.message || e));
		Zotero.logError(e);
	}
}

/**
 * 菜单即将显示：把中文 label 写死到菜单项元素上。
 * collection 菜单链路（buildCollectionContextMenu）传给 MenuManager 的参数没有
 * event 字段，onShowing 由 popupshowing 钩子（_addMenuHook）触发，此时
 * ev.target 是整个弹层，唯一可靠的句柄是 context.menuElem（菜单项元素本身）。
 * 无条件 setAttribute，不判断旧值。
 */
function onMenuShowing(ev, context) {
	try {
		let el = context && context.menuElem;
		if (el && typeof el.setAttribute === "function") {
			el.setAttribute("label", MENU_LABEL);
		}
		klog("onMenuShowing: menuElem=" + (el && el.tagName || "无")
			+ ", label=" + JSON.stringify(el && el.getAttribute && el.getAttribute("label"))
			+ ", ev.target=" + (ev && ev.target && (ev.target.tagName || ev.target.id) || "无"));
	}
	catch (e) {
		klog("onMenuShowing: 异常 " + (e && e.message || e));
	}
}

/** 菜单点击：context = { collectionTreeRows, tabType, tabSubType, tabID, menuElem } */
async function onMenuCommand(ev, context) {
	try {
		klog("onMenuCommand: 进入 rows=" + (context && context.collectionTreeRows ? context.collectionTreeRows.length : "无"));
		let row = context && context.collectionTreeRows && context.collectionTreeRows[0];
		if (!row) {
			klog("onMenuCommand: 早退——没有 collectionTreeRow");
			return;
		}
		// 订阅/Feed 行不放行；合集与文库（含群组文库）均可
		if (row.isFeed && row.isFeed()) {
			klog("onMenuCommand: 早退——feed 行");
			return;
		}
		let isCollection = row.isCollection && row.isCollection();
		let isLibrary = row.isLibrary && row.isLibrary();
		if (!isCollection && !isLibrary) {
			klog("onMenuCommand: 早退——既非合集也非文库 rowID=" + row.id);
			return;
		}

		let doc = ev.target.ownerDocument;
		let win = doc.defaultView;
		if (!win) {
			klog("onMenuCommand: 早退——没有 window");
			return;
		}

		let libraryView = null;
		let container = null;
		if (typeof win.ZoteroPane.getLibraryView === "function") {
			// 新结构（LibraryView 重构分支）：注册在 _libraryViews
			try {
				libraryView = win.ZoteroPane.getLibraryView(win.Zotero_Tabs.selectedID)
					|| win.ZoteroPane.libraryView
					|| win.document.querySelector("library-view")
					|| null;
			}
			catch (e) {
				libraryView = null;
			}
			if (libraryView) {
				try {
					// 元素内部 id 带后缀，必须走 getElement
					container = libraryView.getElement("zotero-items-pane-container");
				}
				catch (e) {
					// 失败则走通用 getElementById
				}
			}
		}
		if (!libraryView) {
			// 经典结构（本机 omni.ja 实测）：没有 LibraryView 元素与 getter，
			// getCollectionTreeRows / itemsView 直接挂在 ZoteroPane 上
			libraryView = win.ZoteroPane;
		}
		if (!libraryView) {
			klog("onMenuCommand: 早退——ZoteroPane 不存在");
			return;
		}
		klog("onMenuCommand: libraryView=" + (libraryView === win.ZoteroPane ? "ZoteroPane(经典结构)" : "LibraryView元素"));
		if (!container) {
			try {
				container = win.document.getElementById("zotero-items-pane-container");
			}
			catch (e) {
				// 取不到再走下面的早退
			}
		}
		if (!container) {
			klog("onMenuCommand: 早退——没有 zotero-items-pane-container");
			return;
		}

		let items = await collectItems(row);
		if (!items.length) {
			klog("onMenuCommand: 0 条常规条目，仍开看板（提示层可见）");
		}
		let rowLabel = "";
		try {
			rowLabel = (isCollection ? "合集：" : "文库：") + row.getName();
		}
		catch (e) {
			rowLabel = isCollection ? "合集" : "文库";
		}

		klog("onMenuCommand: 准备开板 rowID=" + row.id + ", " + rowLabel);
		openBoard({
			win: win,
			doc: doc,
			libraryView: libraryView,
			container: container,
			items: items,
			rowID: row.id,
			rowLabel: rowLabel
		});
	}
	catch (e) {
		klog("onMenuCommand: 异常 " + (e && e.stack || e && e.message || e));
		Zotero.logError(e);
	}
}

/**
 * 取合集（含子合集，强制 recursive，不看 recursiveCollections 偏好）或文库内
 * 的常规条目。写法与官方 collectionTreeRow.getItems 一致：
 * Zotero.Search + libraryID + noChildren + collectionID is + recursive。
 */
async function collectItems(row) {
	let s = new Zotero.Search();
	if (row.isCollection()) {
		s.libraryID = row.ref.libraryID;
		s.addCondition("collectionID", "is", row.ref.id);
		s.addCondition("recursive", "true");
	}
	else {
		s.libraryID = row.ref.libraryID;
		s.addCondition("libraryID", "is", row.ref.libraryID);
	}
	s.addCondition("noChildren", "true");
	let ids = await s.search();
	let items = Zotero.Items.get(ids).filter(function (item) {
		return item && item.isRegularItem();
	});
	klog("collectItems: rowID=" + row.id + ", 搜索命中=" + ids.length + ", 常规条目=" + items.length);
	return items;
}


/******************************************************************************/
/******************************** 图数据构建 **********************************/
/******************************************************************************/

/** 解析关键词输入：用 | 分隔（兼容全角｜，换行也算分隔），去重、去空白，数量封顶 */
function parseKeywords(text) {
	let seen = new Set();
	let out = [];
	String(text || "").split(/[|｜\r\n]+/).forEach(function (part) {
		let k = part.trim();
		if (!k) return;
		let key = k.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		out.push(k);
	});
	return out.slice(0, MAX_KEYWORDS);
}

/**
 * 构建「关键词—文献」二部图。
 *  - 文献命中关键词 = tag 子串命中（实线）或标题子串命中（虚线），大小写不敏感；
 *  - hits ≥ 2 的文献是「桥文献」。
 */
function buildGraph(items, keywords) {
	let lower = keywords.map(function (k) { return k.toLowerCase(); });
	let kwNodes = keywords.map(function (k, i) {
		return { id: "K" + i, type: "keyword", label: k, x: 0, y: 0, vx: 0, vy: 0, fx: null, fy: null };
	});
	let itemNodes = [];
	let links = [];

	for (let item of items) {
		let rawTitle = "";
		try {
			rawTitle = item.getField("title") || "";
		}
		catch (e) {
			// 无标题字段时跳过标题匹配
		}
		let title = rawTitle.toLowerCase();
		let tags = [];
		try {
			tags = item.getTags().map(function (t) { return String(t.tag || "").toLowerCase(); });
		}
		catch (e) {
			// 无标签时只做标题匹配
		}

		let hits = [];
		for (let i = 0; i < lower.length; i++) {
			let viaTag = tags.some(function (t) { return t.indexOf(lower[i]) !== -1; });
			let viaTitle = title.indexOf(lower[i]) !== -1;
			if (viaTag || viaTitle) {
				hits.push({ i: i, viaTag: viaTag });
			}
		}
		if (!hits.length) continue;

		// 方案2：平时显示短标题（20字），拖拽 / 悬停时才展开全名
		let label = rawTitle.length > 20 ? rawTitle.slice(0, 20) + "…" : rawTitle;
		let node = {
			id: "I" + item.id,
			type: "item",
			itemID: item.id,
			label: label,
			fullLabel: rawTitle,
			hits: hits.length,
			x: 0, y: 0, vx: 0, vy: 0, fx: null, fy: null
		};
		itemNodes.push(node);

		for (let h of hits) {
			links.push({
				source: kwNodes[h.i],
				target: node,
				type: h.viaTag ? "tag" : "title",
				itemNode: node,
				el: null
			});
		}
	}

	let byId = new Map();
	for (let n of kwNodes.concat(itemNodes)) {
		byId.set(n.id, n);
	}
	let bridgeCount = itemNodes.filter(function (n) { return n.hits >= 2; }).length;
	return {
		keywords: keywords,
		kwNodes: kwNodes,
		itemNodes: itemNodes,
		links: links,
		byId: byId,
		adj: new Map(),
		bridgeCount: bridgeCount
	};
}


/******************************************************************************/
/********************************* 看板 UI ************************************/
/******************************************************************************/

var BOARD_CSS = [
	".kgb-overlay { position: absolute; inset: 0; z-index: 1000; background: #ffffff;",
	"  color: #222222; display: flex; flex-direction: column;",
	"  font: 13px/1.5 system-ui, -apple-system, 'Segoe UI', sans-serif;",
	"  -moz-user-select: none; user-select: none; }",
	".kgb-header { display: flex; align-items: center; gap: 8px; padding: 8px 12px;",
	"  background: #f2f2f2; border-bottom: 1px solid #d9d9d9; flex-wrap: wrap; }",
	".kgb-title { font-weight: 600; font-size: 14px; color: #1a1a1a; white-space: nowrap; }",
	".kgb-coll { color: #6b7280; font-size: 12px; white-space: nowrap; max-width: 240px;",
	"  overflow: hidden; text-overflow: ellipsis; }",
	".kgb-input { flex: 1; min-width: 220px; background: #ffffff; border: 1px solid #c8ccd0;",
	"  color: #222222; padding: 4px 8px; border-radius: 4px; outline: none;",
	"  -moz-user-select: text; user-select: text; }",
	".kgb-input:focus { border-color: #5b8def; }",
	".kgb-btn { background: #ffffff; color: #333333; border: 1px solid #c8ccd0;",
	"  border-radius: 4px; padding: 3px 10px; cursor: pointer; white-space: nowrap; }",
	".kgb-btn:hover { background: #f0f2f5; }",
	".kgb-btn.on { background: #5b8def; border-color: #5b8def; color: #ffffff; }",
	".kgb-stats { color: #6b7280; font-size: 12px; white-space: nowrap; }",
	".kgb-tagbar { display: flex; flex-wrap: wrap; align-content: flex-start; gap: 4px; padding: 6px 12px;",
	"  background: #fafafa; border-bottom: 1px solid #e5e7eb; flex: none;",
	"  min-height: 22px; max-height: 60vh; overflow-y: auto; resize: vertical; }",
	".kgb-tagbar-empty { color: #9aa0a6; font-size: 12px; }",
	".kgb-chip { background: #ffffff; border: 1px solid #d1d5db; border-radius: 12px;",
	"  padding: 1px 9px; font-size: 11.5px; color: #374151; cursor: pointer;",
	"  white-space: nowrap; line-height: 1.6; }",
	".kgb-chip:hover { border-color: #5b8def; color: #1a1a1a; }",
	".kgb-chip.on { background: #5b8def; border-color: #5b8def; color: #ffffff; }",
	".kgb-close { background: none; border: none; color: #6b7280; font-size: 18px;",
	"  cursor: pointer; padding: 0 4px; line-height: 1; }",
	".kgb-close:hover { color: #1a1a1a; }",
	".kgb-body { flex: 1; position: relative; overflow: hidden; }",
	".kgb-hint { position: absolute; inset: 0; display: flex; align-items: center;",
	"  justify-content: center; color: #9aa0a6; font-size: 14px; text-align: center; padding: 0 48px; }",
	".kgb-svg { width: 100%; height: 100%; display: block; cursor: grab; }",
	".kgb-svg:active { cursor: grabbing; }",
	".kgb-edge { stroke: #4a90d9; stroke-width: 1.4; opacity: 0.55; pointer-events: none; }",
	".kgb-edge.kgb-title { stroke-dasharray: 4 3; opacity: 0.4; }",
	".kgb-svg.kgb-hovering .kgb-edge { opacity: 0.12; }",
	".kgb-svg.kgb-hovering .kgb-edge.kgb-active { opacity: 1; stroke-width: 2.4; }",
	".kgb-node { cursor: pointer; }",
	".kgb-node circle.kgb-dot { fill: #6fa8dc; stroke: #4a7fb5; stroke-width: 1; }",
	".kgb-node circle.kgb-halo { fill: none; stroke: #f5a623; stroke-width: 2.5; opacity: 0; }",
	".kgb-node.kgb-bridge circle.kgb-halo { opacity: 0.9; }",
	".kgb-node.kgb-keyword circle.kgb-dot { fill: #f5b942; stroke: #d99b1e; stroke-width: 1.5; }",
	".kgb-node text { fill: #333333; font-size: 11px; paint-order: stroke;",
	"  stroke: #ffffff; stroke-width: 3px; }",
	".kgb-node.kgb-keyword text { fill: #a06a00; font-weight: 600; font-size: 12.5px; }",
	".kgb-svg.kgb-hovering .kgb-node { opacity: 0.25; }",
	".kgb-svg.kgb-hovering .kgb-node.kgb-active { opacity: 1; }"
].join("\n");

/******************************************************************************/
/**************************** 记忆输入 + 标签统计 *****************************/
/******************************************************************************/

/**
 * 每个合集记住上一次输入的关键词：
 * 存在 Zotero 偏好里（extensions.zotero.keywordgraphboard.recent.<rowID>）。
 * 1.0.2 前用的 last.<rowID> 存的是 / 分隔串，分隔符改成 | 后直接作废，不迁移。
 * 重启不丢、零依赖。
 */
function keywordPrefKey(rowID) {
	return "keywordgraphboard.recent." + String(rowID || "").replace(/[^A-Za-z0-9_-]/g, "_");
}

function loadSavedKeywords(rowID) {
	try {
		let v = Zotero.Prefs.get(keywordPrefKey(rowID));
		return typeof v === "string" ? v : "";
	}
	catch (e) {
		return "";
	}
}

function saveKeywords(rowID, keywords) {
	try {
		Zotero.Prefs.set(keywordPrefKey(rowID), keywords.join("|"));
	}
	catch (e) {
		klog("saveKeywords: 异常 " + (e && e.message || e));
	}
}

/** 统计合集内条目的全部标签及出现次数（同一篇内重复标签只算一次） */
function buildTagCounts(items) {
	let map = new Map();
	for (let item of items) {
		let tags = [];
		try {
			tags = item.getTags().map(function (t) {
				return String(t.tag || "").trim();
			});
		}
		catch (e) {
			// 读不到标签的条目跳过
		}
		let seen = new Set();
		for (let name of tags) {
			if (!name) continue;
			let key = name.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			map.set(name, (map.get(name) || 0) + 1);
		}
	}
	let out = [];
	for (let entry of map) {
		out.push({ tag: entry[0], count: entry[1] });
	}
	// 出现次数多的在前，同次数按名称排
	out.sort(function (a, b) {
		return b.count - a.count || a.tag.localeCompare(b.tag, "zh-CN");
	});
	return out;
}

/** 渲染标签统计条：每个标签 + 出现次数，点击可加入 / 移出输入框 */
function renderTagbar(board) {
	let doc = board.doc;
	let tagbar = board.tagbarEl;
	while (tagbar.firstChild) {
		tagbar.removeChild(tagbar.firstChild);
	}
	board.tagChips = [];
	if (!board.tagCounts.length) {
		let none = doc.createElement("span");
		none.className = "kgb-tagbar-empty";
		none.textContent = "本合集条目暂无标签";
		tagbar.appendChild(none);
		return;
	}
	for (let tc of board.tagCounts) {
		let chip = doc.createElement("button");
		chip.className = "kgb-chip";
		chip.type = "button";
		chip.setAttribute("title", "点击把「" + tc.tag + "」加入或移出输入框");
		chip.textContent = tc.tag + " (" + tc.count + ")";
		chip.addEventListener("click", function () {
			toggleKeyword(board, tc.tag);
		});
		tagbar.appendChild(chip);
		board.tagChips.push({ tag: tc.tag, el: chip });
	}
	refreshTagChips(board);
}

/** 按当前输入高亮标签条上已选中的标签 */
function refreshTagChips(board) {
	let current = new Set(parseKeywords(board.inputEl.value).map(function (k) {
		return k.toLowerCase();
	}));
	for (let chip of (board.tagChips || [])) {
		chip.el.classList.toggle("on", current.has(chip.tag.toLowerCase()));
	}
}

/** 点击标签：在输入框里加入 / 移出该关键词并重算 */
function toggleKeyword(board, tag) {
	let keywords = parseKeywords(board.inputEl.value);
	let lowerTag = tag.toLowerCase();
	for (let i = 0; i < keywords.length; i++) {
		if (keywords[i].toLowerCase() === lowerTag) {
			keywords.splice(i, 1);
			board.inputEl.value = keywords.join(" | ");
			recompute(board);
			return;
		}
	}
	keywords.push(tag);
	board.inputEl.value = keywords.join(" | ");
	recompute(board);
}

/**
 * 打开看板：在同一条目容器上放一块覆盖层。
 * env = { win, doc, libraryView, container, items, rowID, rowLabel }
 */
function openBoard(env) {
	// 同一容器已有看板则先关闭重来
	for (let old of Array.from(boards)) {
		if (old.container === env.container) {
			closeBoard(old);
		}
	}

	let doc = env.doc;
	let prevPosition = null;
	try {
		prevPosition = env.container.style.position || null;
		env.container.style.position = "relative";
	}
	catch (e) {
		// 容器样式不可写时覆盖层仍能显示，只是定位可能不完美
	}

	let overlay = doc.createElement("div");
	overlay.className = "kgb-overlay";
	overlay.setAttribute("data-keyword-graph-board", "1");

	let styleEl = doc.createElement("style");
	styleEl.textContent = BOARD_CSS;
	overlay.appendChild(styleEl);

	// ── 头部：标题 + 合集名 + 输入框 + 只看桥 + 统计 + 关闭 ──
	let header = doc.createElement("div");
	header.className = "kgb-header";

	let title = doc.createElement("span");
	title.className = "kgb-title";
	title.textContent = MENU_LABEL;
	header.appendChild(title);

	let coll = doc.createElement("span");
	coll.className = "kgb-coll";
	coll.textContent = env.rowLabel || "";
	coll.title = env.rowLabel || "";
	header.appendChild(coll);

	let input = doc.createElement("input");
	input.className = "kgb-input";
	input.type = "text";
	input.placeholder = "输入关键词（多个用 | 分隔），回车生成图谱";
	header.appendChild(input);

	let clearBtn = doc.createElement("button");
	clearBtn.className = "kgb-btn";
	clearBtn.type = "button";
	clearBtn.textContent = "清空";
	clearBtn.title = "清空关键词输入框并重置图谱";
	header.appendChild(clearBtn);

	let bridgeBtn = doc.createElement("button");
	bridgeBtn.className = "kgb-btn";
	bridgeBtn.type = "button";
	bridgeBtn.textContent = "只看桥";
	bridgeBtn.title = "只显示命中 ≥2 个关键词的桥文献";
	header.appendChild(bridgeBtn);

	let stats = doc.createElement("span");
	stats.className = "kgb-stats";
	stats.textContent = "";
	header.appendChild(stats);

	let closeBtn = doc.createElement("button");
	closeBtn.className = "kgb-close";
	closeBtn.type = "button";
	closeBtn.textContent = "×";
	closeBtn.title = "关闭（Esc）";
	header.appendChild(closeBtn);

	overlay.appendChild(header);

	// ── 标签条：当前合集内所有标签 + 出现次数（点击加入 / 移出输入框）──
	let tagbar = doc.createElement("div");
	tagbar.className = "kgb-tagbar";
	overlay.appendChild(tagbar);

	// ── 主体：提示层 + SVG ──
	let body = doc.createElement("div");
	body.className = "kgb-body";

	let hint = doc.createElement("div");
	hint.className = "kgb-hint";
	hint.textContent = "输入关键词（多个用 | 分隔），回车生成图谱";
	body.appendChild(hint);

	let svg = doc.createElementNS(SVG_NS, "svg");
	svg.setAttribute("class", "kgb-svg");
	svg.style.display = "none";
	let viewport = doc.createElementNS(SVG_NS, "g");
	svg.appendChild(viewport);
	body.appendChild(svg);

	overlay.appendChild(body);
	env.container.appendChild(overlay);

	let board = {
		win: env.win,
		doc: doc,
		libraryView: env.libraryView,
		container: env.container,
		items: env.items,
		rowID: env.rowID,
		overlay: overlay,
		inputEl: input,
		bridgeBtn: bridgeBtn,
		statsEl: stats,
		tagbarEl: tagbar,
		tagCounts: buildTagCounts(env.items),
		tagChips: [],
		closeBtn: closeBtn,
		hintEl: hint,
		svgEl: svg,
		viewportEl: viewport,
		graph: null,
		view: { x: 0, y: 0, k: 1 },
		drag: null,
		hoverEl: null,
		onlyBridge: false,
		lastDragEnd: 0,
		prevContainerPosition: prevPosition,
		sim: { alpha: 0, rafID: 0, running: false },
		watcherID: 0,
		escHandler: null
	};

	// 输入框回车重算（避开中文输入法选词回车）
	input.addEventListener("keydown", function (e) {
		if (e.key !== "Enter" || e.isComposing) return;
		recompute(board);
	});

	// 清空输入框并重置图谱
	clearBtn.addEventListener("click", function () {
		input.value = "";
		try {
			input.focus();
		}
		catch (e) {
			// 聚焦失败无碍
		}
		recompute(board);
	});

	// 只看桥
	bridgeBtn.addEventListener("click", function () {
		board.onlyBridge = !board.onlyBridge;
		bridgeBtn.classList.toggle("on", board.onlyBridge);
		applyOnlyBridgeFilter(board);
	});

	// 关闭按钮
	closeBtn.addEventListener("click", function () {
		closeBoard(board);
	});

	// Esc 关闭（捕获阶段，避开输入法组合中的 Esc）
	board.escHandler = function (e) {
		if (e.key !== "Escape" || e.isComposing) return;
		e.stopPropagation();
		closeBoard(board);
	};
	doc.addEventListener("keydown", board.escHandler, true);

	// 缩放 / 拖拽 / 悬停 / 双击定位
	attachGraphInteractions(board, svg);

	// 切换合集 / 窗口销毁时自动清理。
	// 注意：LibraryView 元素上没有 collectionTreeRow 属性（官方源码全部走
	// getCollectionTreeRows()），直接读恒为 undefined，会把看板 0.8 秒内误关。
	board.watcherID = env.win.setInterval(function () {
		try {
			if (board.win.closed) throw new Error("window closed");
			let rows = board.libraryView.getCollectionTreeRows();
			let found = false;
			for (let r of rows) {
				if (r && r.id === board.rowID) {
					found = true;
					break;
				}
			}
			if (!found) throw new Error("collection changed");
		}
		catch (e) {
			closeBoard(board);
		}
	}, 800);

	boards.add(board);

	// 标签统计条 + 上次输入回填（有记录时直接出图）
	try {
		renderTagbar(board);
		// 标签条内容超过约两行时固定初始高度为两行（带滚动条），
		// 右下角手柄可拖大调小（CSS resize）；recompute 不重建标签条，拖过的尺寸会保留
		let tb = board.tagbarEl;
		if (tb.scrollHeight > 66) {
			tb.style.height = "66px";
		}
	}
	catch (e) {
		klog("renderTagbar: 异常 " + (e && e.message || e));
	}
	try {
		let saved = loadSavedKeywords(env.rowID);
		if (saved) {
			klog("openBoard: 回填上次输入 rowID=" + env.rowID + ", 长度=" + saved.length);
			input.value = saved;
			recompute(board);
		}
	}
	catch (e) {
		klog("restoreKeywords: 异常 " + (e && e.message || e));
	}

	try {
		input.focus();
	}
	catch (e) {
		// 聚焦失败无碍
	}

	return board;
}

/** 按当前输入重算图并重绘 */
function recompute(board) {
	let keywords = parseKeywords(board.inputEl.value);
	// 每个合集记住上一次输入（回车、点标签、打开自动回填都会走到这里）
	saveKeywords(board.rowID, keywords);
	let graph = buildGraph(board.items, keywords);
	board.graph = graph;
	klog("recompute: 关键词=" + keywords.length
		+ ", kwNodes=" + graph.kwNodes.length
		+ ", itemNodes=" + graph.itemNodes.length
		+ ", links=" + graph.links.length);
	board.onlyBridge = false;
	board.bridgeBtn.classList.remove("on");
	board.drag = null;
	board.hoverEl = null;

	// 停掉旧动画、清空旧图
	try {
		if (board.sim.rafID) board.win.cancelAnimationFrame(board.sim.rafID);
	}
	catch (e) {
		// 忽略
	}
	board.sim.running = false;
	board.sim.rafID = 0;
	while (board.viewportEl.firstChild) {
		board.viewportEl.removeChild(board.viewportEl.firstChild);
	}

	updateStats(board, graph);
	refreshTagChips(board);

	if (!keywords.length) {
		showHint(board, "请输入至少一个关键词");
		return;
	}
	if (!graph.itemNodes.length) {
		showHint(board, "没有文献命中这些关键词（匹配范围：合集内条目的标签与标题，含子合集）");
		return;
	}
	if (graph.kwNodes.length + graph.itemNodes.length > MAX_NODES) {
		showHint(board, "命中节点过多（关键词 " + graph.kwNodes.length
			+ " + 文献 " + graph.itemNodes.length + "，上限 " + MAX_NODES
			+ "），请减少关键词数量或使用更具体的关键词");
		return;
	}

	hideHint(board);
	buildSVG(board, graph);
	initPositions(graph);

	// 初始视图：图坐标原点放在画布中心
	let rect = board.svgEl.getBoundingClientRect();
	board.view = { x: rect.width / 2, y: rect.height / 2, k: 1 };
	applyTransform(board);

	board.sim.alpha = 1;
	startLoop(board);
}

function showHint(board, text) {
	board.hintEl.textContent = text;
	// Zotero 主窗口是 XHTML 文档，createElement 建的 div 不在 HTML 命名空间，
	// hidden 属性对它不生效（提示层会一直盖在图上并挡住鼠标事件），必须用 style.display
	board.hintEl.style.display = "flex";
	board.svgEl.style.display = "none";
}

function hideHint(board) {
	board.hintEl.style.display = "none";
	board.svgEl.style.display = "";
}

function updateStats(board, graph) {
	board.statsEl.textContent = "关键词 " + graph.kwNodes.length
		+ " · 文献 " + graph.itemNodes.length
		+ " · 桥文献 " + graph.bridgeCount;
}


/******************************************************************************/
/******************************** SVG 构建 ************************************/

/**
 * 依据 graph 建立边与节点的 SVG 元素，并建立 adj 邻接表（悬停高亮用）。
 * 边层在下、节点层在上；节点自带光晕圆 + 主圆 + 文本标签。
 */
function buildSVG(board, graph) {
	let doc = board.doc;
	let edgesG = doc.createElementNS(SVG_NS, "g");
	let nodesG = doc.createElementNS(SVG_NS, "g");
	board.viewportEl.appendChild(edgesG);
	board.viewportEl.appendChild(nodesG);

	for (let link of graph.links) {
		let line = doc.createElementNS(SVG_NS, "line");
		line.setAttribute("class", "kgb-edge kgb-" + link.type);
		line.setAttribute("x1", link.source.x);
		line.setAttribute("y1", link.source.y);
		line.setAttribute("x2", link.target.x);
		line.setAttribute("y2", link.target.y);
		edgesG.appendChild(line);
		link.el = line;
	}

	for (let node of graph.kwNodes.concat(graph.itemNodes)) {
		let g = doc.createElementNS(SVG_NS, "g");
		g.setAttribute("class", "kgb-node kgb-" + node.type + (node.type === "item" && node.hits >= 2 ? " kgb-bridge" : ""));
		g.setAttribute("data-id", node.id);

		let isKeyword = node.type === "keyword";
		let r = isKeyword ? 8 : 4.5;

		let halo = doc.createElementNS(SVG_NS, "circle");
		halo.setAttribute("class", "kgb-halo");
		halo.setAttribute("r", (r + 4.5).toFixed(1));
		g.appendChild(halo);

		let dot = doc.createElementNS(SVG_NS, "circle");
		dot.setAttribute("class", "kgb-dot");
		dot.setAttribute("r", r);
		g.appendChild(dot);

		let label = doc.createElementNS(SVG_NS, "text");
		label.setAttribute("x", r + 5);
		label.setAttribute("dy", "0.35em");
		label.textContent = node.label || "(无标题)";
		g.appendChild(label);
		node.labelEl = label;   // 方案2：保存引用以便展开 / 收起全名

		nodesG.appendChild(g);
		node.el = g;
	}

	// 邻接表：节点 id → [{ line, other }]
	graph.adj.clear();
	for (let link of graph.links) {
		addAdj(graph, link.source.id, link.el, link.target.id);
		addAdj(graph, link.target.id, link.el, link.source.id);
	}
}

function addAdj(graph, id, line, other) {
	let list = graph.adj.get(id);
	if (!list) {
		list = [];
		graph.adj.set(id, list);
	}
	list.push({ line: line, other: other });
}


/******************************************************************************/
/***************************** 力导向模拟 *************************************/

/** 初始位置：关键词围成内圈，文献随机撒在外围 */
function initPositions(graph) {
	let kws = graph.kwNodes;
	let R = Math.min(160, 50 + kws.length * 22);
	for (let i = 0; i < kws.length; i++) {
		let ang = (i / kws.length) * Math.PI * 2 - Math.PI / 2;
		kws[i].x = Math.cos(ang) * R;
		kws[i].y = Math.sin(ang) * R;
		kws[i].vx = 0;
		kws[i].vy = 0;
	}
	for (let node of graph.itemNodes) {
		let ang = Math.random() * Math.PI * 2;
		let r = 60 + Math.random() * 260;
		node.x = Math.cos(ang) * r;
		node.y = Math.sin(ang) * r;
		node.vx = 0;
		node.vy = 0;
	}
}

function startLoop(board) {
	if (board.sim.running) return;
	board.sim.running = true;
	board.sim.rafID = board.win.requestAnimationFrame(function () {
		frame(board);
	});
}

function frame(board) {
	if (!board.overlay.isConnected) {
		board.sim.running = false;
		return;
	}
	tick(board);
	updatePositions(board);
	if (board.sim.alpha > 0.012) {
		board.sim.rafID = board.win.requestAnimationFrame(function () {
			frame(board);
		});
	}
	else {
		board.sim.running = false;
	}
}

/** 单步模拟：斥力（O(n²)，≤400 节点可接受）+ 弹簧 + 向心 + 阻尼 + alpha 衰减 */
function tick(board) {
	let nodes = board.graph.kwNodes.concat(board.graph.itemNodes);
	let alpha = board.sim.alpha;
	let n = nodes.length;

	// 斥力：关键词间更强，让关键词彼此撑开
	for (let i = 0; i < n; i++) {
		let a = nodes[i];
		for (let j = i + 1; j < n; j++) {
			let b = nodes[j];
			let dx = a.x - b.x;
			let dy = a.y - b.y;
			let d2 = dx * dx + dy * dy;
			if (d2 > 360000) continue;   // 超过 ~600px 不算，省时
			if (d2 < 1) {
				dx = (Math.random() - 0.5) || 0.1;
				dy = (Math.random() - 0.5) || 0.1;
				d2 = dx * dx + dy * dy || 1;
			}
			let strength = (a.type === "keyword" || b.type === "keyword") ? 2600 : 1100;
			let f = strength * alpha / d2;
			let d = Math.sqrt(d2);
			let fx = dx / d * f;
			let fy = dy / d * f;
			a.vx += fx;
			a.vy += fy;
			b.vx -= fx;
			b.vy -= fy;
		}
	}

	// 弹簧：连边把两端拉向理想长度
	for (let link of board.graph.links) {
		let s = link.source;
		let t = link.target;
		let dx = t.x - s.x;
		let dy = t.y - s.y;
		let d = Math.sqrt(dx * dx + dy * dy) || 0.01;
		let rest = 130;
		let k = 0.012;
		let f = k * (d - rest);
		let fx = dx / d * f;
		let fy = dy / d * f;
		s.vx += fx;
		s.vy += fy;
		t.vx -= fx;
		t.vy -= fy;
	}

	// 向心 + 阻尼 + 积分（fx/fy 钉住的节点直接落位）
	for (let node of nodes) {
		let grav = node.type === "keyword" ? 0.004 : 0.0018;
		node.vx += -node.x * grav * alpha;
		node.vy += -node.y * grav * alpha;
		node.vx *= 0.85;
		node.vy *= 0.85;
		let speed = Math.sqrt(node.vx * node.vx + node.vy * node.vy);
		if (speed > 14) {
			node.vx = node.vx / speed * 14;
			node.vy = node.vy / speed * 14;
		}
		if (node.fx !== null) {
			node.x = node.fx;
			node.vx = 0;
		}
		else {
			node.x += node.vx;
		}
		if (node.fy !== null) {
			node.y = node.fy;
			node.vy = 0;
		}
		else {
			node.y += node.vy;
		}
	}

	board.sim.alpha *= 0.99;
}

/** 把当前坐标写回 SVG（节点 transform + 线端点） */
function updatePositions(board) {
	let graph = board.graph;
	if (!graph) return;
	for (let node of graph.kwNodes) {
		if (node.el) node.el.setAttribute("transform", "translate(" + node.x + "," + node.y + ")");
	}
	for (let node of graph.itemNodes) {
		if (node.el) node.el.setAttribute("transform", "translate(" + node.x + "," + node.y + ")");
	}
	for (let link of graph.links) {
		if (!link.el) continue;
		link.el.setAttribute("x1", link.source.x);
		link.el.setAttribute("y1", link.source.y);
		link.el.setAttribute("x2", link.target.x);
		link.el.setAttribute("y2", link.target.y);
	}
}


/******************************************************************************/
/***************************** 图交互 *****************************************/

function attachGraphInteractions(board, svg) {
	// ── 滚轮缩放（以指针为锚点）──
	svg.addEventListener("wheel", function (e) {
		e.preventDefault();
		let rect = svg.getBoundingClientRect();
		let px = e.clientX - rect.left;
		let py = e.clientY - rect.top;
		let factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
		let k = Math.min(6, Math.max(0.15, board.view.k * factor));
		let ratio = k / board.view.k;
		board.view.x = px - (px - board.view.x) * ratio;
		board.view.y = py - (py - board.view.y) * ratio;
		board.view.k = k;
		applyTransform(board);
	}, { passive: false });

	// ── 拖节点钉住 / 拖空白平移 ──
	svg.addEventListener("pointerdown", function (e) {
		if (e.button !== 0) return;
		let nodeG = e.target.closest ? e.target.closest(".kgb-node") : null;
		if (nodeG) {
			let node = board.graph && board.graph.byId.get(nodeG.getAttribute("data-id"));
			if (!node) return;
			board.drag = { kind: "node", node: node };
			expandLabel(node);   // 方案2：拖拽开始展开全名
		}
		else {
			board.drag = {
				kind: "pan",
				startX: e.clientX,
				startY: e.clientY,
				ox: board.view.x,
				oy: board.view.y
			};
		}
		try {
			svg.setPointerCapture(e.pointerId);
		}
		catch (err) {
			// 不支持捕获也能拖
		}
	});

	svg.addEventListener("pointermove", function (e) {
		let drag = board.drag;
		if (!drag) return;
		if (drag.kind === "node") {
			let p = toWorld(board, e);
			drag.node.fx = p.x;
			drag.node.fy = p.y;
			board.sim.alpha = Math.max(board.sim.alpha, 0.5);
			startLoop(board);
		}
		else {
			board.view.x = drag.ox + (e.clientX - drag.startX);
			board.view.y = drag.oy + (e.clientY - drag.startY);
			applyTransform(board);
		}
	});

	let endDrag = function (e) {
		if (board.drag && board.drag.kind === "node") {
			board.lastDragEnd = Date.now();   // 防止拖完误触发双击
			// 方案2：松手收起全名（指针仍悬停在该节点上则保留展开）
			if (board.hoverEl !== board.drag.node.el) {
				collapseLabel(board.drag.node);
			}
		}
		board.drag = null;
		try {
			svg.releasePointerCapture(e.pointerId);
		}
		catch (err) {
			// 忽略
		}
	};
	svg.addEventListener("pointerup", endDrag);
	svg.addEventListener("pointercancel", endDrag);

	// ── 悬停：亮起该节点全部连边与邻居 ──
	svg.addEventListener("pointerover", function (e) {
		let g = e.target.closest ? e.target.closest(".kgb-node") : null;
		if (!g || g === board.hoverEl) return;
		clearHover(board);
		let node = board.graph && board.graph.byId.get(g.getAttribute("data-id"));
		if (!node) return;
		let adj = board.graph.adj.get(node.id);
		if (!adj) return;
		board.hoverEl = g;
		board.svgEl.classList.add("kgb-hovering");
		g.classList.add("kgb-active");
		expandLabel(node);   // 方案2：悬停展开全名
		for (let a of adj) {
			a.line.classList.add("kgb-active");
			let other = board.graph.byId.get(a.other);
			if (other && other.el) {
				other.el.classList.add("kgb-active");
			}
		}
	});

	svg.addEventListener("pointerout", function (e) {
		let g = e.target.closest ? e.target.closest(".kgb-node") : null;
		if (!g) return;
		// 拖节点时指针捕获会触发 pointerout，不能在这里收起高亮与全名
		if (board.drag && board.drag.kind === "node") return;
		clearHover(board);
	});

	// ── 双击文献节点：关闭看板并在条目列表选中 ──
	svg.addEventListener("dblclick", function (e) {
		if (Date.now() - board.lastDragEnd < 350) return;
		let g = e.target.closest ? e.target.closest(".kgb-node") : null;
		if (!g) return;
		let node = board.graph && board.graph.byId.get(g.getAttribute("data-id"));
		if (!node || node.type !== "item") return;
		try {
			board.libraryView.itemsView.selectItem(node.itemID);
		}
		catch (err) {
			// 条目可能不在当前过滤视图里，静默失败（仍关闭看板）
		}
		closeBoard(board);
	});
}

/** 方案2：展开 / 收起文献节点全名（仅 item 节点且确有截断时生效） */
function expandLabel(node) {
	if (!node || !node.fullLabel || node.fullLabel === node.label) return;
	if (node.labelEl && node.labelEl.textContent !== node.fullLabel) {
		node.labelEl.textContent = node.fullLabel;
	}
}

function collapseLabel(node) {
	if (!node || !node.fullLabel || node.fullLabel === node.label) return;
	if (node.labelEl && node.labelEl.textContent !== node.label) {
		node.labelEl.textContent = node.label;
	}
}

function clearHover(board) {
	if (board.hoverEl) {
		let n = board.graph && board.graph.byId.get(board.hoverEl.getAttribute("data-id"));
		if (n) collapseLabel(n);
	}
	board.hoverEl = null;
	board.svgEl.classList.remove("kgb-hovering");
	let actives = board.svgEl.querySelectorAll(".kgb-active");
	for (let el of actives) {
		el.classList.remove("kgb-active");
	}
}

/** 屏幕坐标 → 图坐标 */
function toWorld(board, e) {
	let rect = board.svgEl.getBoundingClientRect();
	return {
		x: (e.clientX - rect.left - board.view.x) / board.view.k,
		y: (e.clientY - rect.top - board.view.y) / board.view.k
	};
}

function applyTransform(board) {
	let t = board.view;
	board.viewportEl.setAttribute("transform",
		"translate(" + t.x + "," + t.y + ") scale(" + t.k + ")");
}


/******************************************************************************/
/***************************** 过滤与清理 *************************************/

/** 只看桥：隐藏非桥文献节点与其连边；关键词节点保留 */
function applyOnlyBridgeFilter(board) {
	let graph = board.graph;
	if (!graph) return;
	let only = board.onlyBridge;
	for (let node of graph.itemNodes) {
		if (!node.el) continue;
		node.el.setAttribute("visibility", (only && node.hits < 2) ? "hidden" : "visible");
	}
	for (let link of graph.links) {
		if (!link.el) continue;
		link.el.setAttribute("visibility", (only && link.itemNode.hits < 2) ? "hidden" : "visible");
	}
}

/** 关闭看板：停动画/定时器、解绑文档级监听、还原容器、移除覆盖层 */
function closeBoard(board) {
	if (!boards.has(board)) return;
	boards.delete(board);
	klog("closeBoard: 关闭 rowID=" + board.rowID + ", 剩余看板=" + boards.size);

	// 关闭时也存一次：输入框里改了但还没回车的也能记住
	try {
		saveKeywords(board.rowID, parseKeywords(board.inputEl.value));
	}
	catch (e) {
		// 保存失败不影响关闭
	}

	try {
		if (board.sim.rafID) board.win.cancelAnimationFrame(board.sim.rafID);
	}
	catch (e) {
		// 忽略
	}
	try {
		if (board.watcherID) board.win.clearInterval(board.watcherID);
	}
	catch (e) {
		// 忽略
	}
	try {
		if (board.escHandler) {
			board.doc.removeEventListener("keydown", board.escHandler, true);
		}
	}
	catch (e) {
		// 忽略
	}
	try {
		if (board.prevContainerPosition === null) {
			board.container.style.removeProperty("position");
		}
		else {
			board.container.style.position = board.prevContainerPosition;
		}
	}
	catch (e) {
		// 忽略
	}
	try {
		board.overlay.remove();
	}
	catch (e) {
		// 忽略
	}
}


/******************************************************************************/
/****************************** 自测钩子 **************************************/
/******************************************************************************/

/**
 * workspace 根有 kgb-selftest.flag 时启用自测：
 *  - Test A：启动约 1.5 秒后，主窗口造一个 menupopup，走真实 updateMenuPopup +
 *    popupshowing 钩子链路（与 buildCollectionContextMenu 的参数形状一致），
 *    读菜单项 label 验证 Bug ①；
 *  - Test B：启动约 12 秒后，取当前选中的 collectionTreeRow 直接调 onMenuCommand，
 *    再用条目标签填关键词并重算，验证看板打开与节点渲染（Bug ②）。
 * 结果全部写 klog（kgb-selftest.log）。flag 由外部删除后恢复正常用户行为。
 */
async function setupSelfTest() {
	try {
		// Zotero.File 没有 exists()；getContentsAsync 与已验证可用的
		// putContentsAsync 同族，文件不存在时 reject，用它探测 flag
		let flagExists = false;
		try {
			let content = await Zotero.File.getContentsAsync(KLOG_FLAG);
			flagExists = content !== undefined && content !== null;
		}
		catch (e) {
			flagExists = false;
		}
		if (!flagExists) {
			klog("自测: 未启用（没有 flag）");
			return;
		}
		let win = Zotero.getMainWindow();
		if (!win) {
			klog("自测: 主窗口未就绪，3 秒后重试");
			setTimeout(function () { setupSelfTest(); }, 3000);
			return;
		}
		klog("自测: 启用，Test A 约 1.5s 后、Test B 约 12s 后执行");
		win.setTimeout(function () { runTestA(win); }, 1500);
		win.setTimeout(function () { runTestB(win); }, 12000);
	}
	catch (e) {
		klog("setupSelfTest: 异常 " + (e && e.message || e));
	}
}

/** Test A：真实 updateMenuPopup 链路验证菜单 label */
function runTestA(win) {
	let popup = null;
	try {
		klog("TestA: 开始, typeof updateMenuPopup=" + typeof Zotero.MenuManager.updateMenuPopup);
		popup = win.document.createXULElement("menupopup");
		popup.id = "kgb-selftest-popup";
		win.document.documentElement.appendChild(popup);
		// 参数形状完全照抄 buildCollectionContextMenu（zoteroPane.js L3998-4017）
		Zotero.MenuManager.updateMenuPopup(popup, "main/library/collection", {
			getContext: function () {
				return {
					collectionTreeRows: [],
					tabType: "library",
					tabSubType: undefined,
					tabID: (win.ZoteroPane && win.ZoteroPane.libraryView && win.ZoteroPane.libraryView.tabID) || null
				};
			}
		});
		klog("TestA: updateMenuPopup 完成, 弹层子节点数=" + popup.children.length);
		popup.dispatchEvent(new win.Event("popupshowing"));
		let candidates = Array.from(popup.querySelectorAll("menuitem.zotero-custom-menu-item"));
		klog("TestA: menuitem 数=" + candidates.length + candidates.map(function (el) {
			return " [" + (el.getAttribute("label") || "")
				+ " l10n=" + (el.getAttribute("data-l10n-id") || "")
				+ " hidden=" + el.hidden + "]";
		}).join(""));
		let item = candidates.find(function (el) {
			return el.getAttribute("label") === MENU_LABEL;
		});
		if (!item) {
			klog("TestA: 失败——弹层里没有 label=" + MENU_LABEL + " 的菜单项");
		}
		else {
			klog("TestA: 结果=" + (!item.hidden ? "通过（label 已写入且可见）" : "失败——项被隐藏"));
		}
	}
	catch (e) {
		klog("TestA: 异常 " + (e && e.stack || e && e.message || e));
	}
	finally {
		try {
			if (popup) popup.remove();
		}
		catch (e) {
			// 忽略
		}
	}
}

/** Test B：直接调 onMenuCommand，验证看板打开 + 填关键词重算 + 节点渲染 */
function runTestB(win) {
	try {
		klog("TestB: 开始, boards.size=" + boards.size);
		if (boards.size > 0) {
			klog("TestB: 已有看板在开（用户手动或遗留），跳过");
			return;
		}
		let rows = win.ZoteroPane.getCollectionTreeRows();
		klog("TestB: 当前选中行数=" + rows.length);
		let row = rows[0];
		if (!row) {
			klog("TestB: 失败——没有选中任何合集/文库行");
			return;
		}
		let rowDesc = "rowID=" + row.id;
		try {
			rowDesc += ", isCollection=" + (row.isCollection && row.isCollection())
				+ ", isLibrary=" + (row.isLibrary && row.isLibrary());
		}
		catch (e) {
			// 行类型判断失败不阻断
		}
		klog("TestB: " + rowDesc);

		let fakeEv = { target: { ownerDocument: win.document } };
		let ctx = {
			collectionTreeRows: rows,
			tabType: "library",
			tabID: win.Zotero_Tabs.selectedID
		};
		let p = onMenuCommand(fakeEv, ctx);
		if (p && typeof p.then === "function") {
			p.catch(function (e) {
				klog("TestB: onMenuCommand 拒绝 " + (e && e.stack || e));
			});
		}

		// 看板打开后填入关键词（取前几条条目的 tag）并重算，验证渲染
		win.setTimeout(function () {
			let board = null;
			try {
				for (let b of Array.from(boards)) {
					board = b;
					break;
				}
				if (!board) {
					klog("TestB: 失败——2 秒后仍没有看板实例");
					return;
				}
				klog("TestB: 看板已打开, overlay=" + (board.container.querySelector(".kgb-overlay") ? "在" : "无"));

				// 用条目标签当关键词，保证图里有节点
				let kws = [];
				for (let it of board.items) {
					try {
						for (let t of it.getTags()) {
							let s = String(t.tag || "").trim();
							if (s) kws.push(s);
						}
					}
					catch (e) {
						// 无标签走标题兜底
					}
					if (kws.length >= 8) break;
				}
				if (!kws.length && board.items.length) {
					try {
						kws = String(board.items[0].getField("title") || "").split(/\s+/).slice(0, 2);
					}
					catch (e) {
						// 忽略
					}
				}
				kws = kws.slice(0, 8);
				board.inputEl.value = kws.join("|");
				klog("TestB: 填入关键词=" + JSON.stringify(board.inputEl.value));
				recompute(board);

				win.setTimeout(function () {
					try {
						let g = board.graph;
						let rendered = board.svgEl.querySelectorAll(".kgb-node").length;
						klog("TestB: graph=" + (g ? "有" : "无")
							+ (g ? ", kwNodes=" + g.kwNodes.length
								+ ", itemNodes=" + g.itemNodes.length
								+ ", links=" + g.links.length : "")
							+ ", 渲染出的节点=" + rendered);
						klog("TestB: 结果=" + (g && rendered > 0 ? "通过（看板打开且节点渲染）" : "失败（无图或无节点）"));
					}
					catch (e) {
						klog("TestB: 检查阶段异常 " + (e && e.stack || e));
					}
					finally {
						for (let b of Array.from(boards)) {
							closeBoard(b);
						}
						klog("TestB: 已自动关闭看板，界面还原");
					}
				}, 2500);
			}
			catch (e) {
				klog("TestB: 填词/重算阶段异常 " + (e && e.stack || e));
			}
		}, 2000);
	}
	catch (e) {
		klog("TestB: 异常 " + (e && e.stack || e && e.message || e));
	}
}
