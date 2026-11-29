/* ============================================================================
 * Zotero 10 插件 bootstrap.js 骨架 —— 条目面板自定义区块
 *
 * 使用方法（新建插件时）：
 *   1. 只改下面 CONFIG 区，其余代码不用动（除非加区块/改行为）；
 *   2. FTL 键名 = CONFIG 的 l10nHeader / l10nSidenav（模板见 locale-template.ftl）；
 *   3. 图标放 icons/，文件名与 CONFIG 对应；header 16×16，sidenav 20×20。
 *
 * 已验证机制（详见 itempane-api.md）：
 *   - onRender/onAsyncRender 按 [tabID, item.id] 去重，数据变化不会自动重渲染，
 *     靠 Notifier 回调里调 refresh() 强制刷新；
 *   - onAsyncRender 完成前用户可能已切换条目，必须用 seq+itemID 校验丢弃过期渲染；
 *   - onItemChange 官方约定只更新数据/启用态，不渲染。
 * ============================================================================ */

/******************************************************************************/
/********************************* CONFIG *************************************/
/******************************************************************************/

const PLUGIN_ID = "插件名@作者域";           // 必须与 manifest.json 的 id 完全一致
const PANE_ID = "插件前缀-main";             // 必须带插件前缀，不得用内建 paneID
const L10N_HEADER = "插件前缀-header-main";  // FTL 键：header 用 .label
const L10N_SIDENAV = "插件前缀-sidenav-main";// FTL 键：sidenav 用 .tooltiptext
const ICON_HEADER = "main-light";            // icons/<name>.svg，header 16×16
const ICON_SIDENAV = "main-sidenav-light";   // icons/<name>.svg，sidenav 20×20
const NOTIFIER_TYPES = ["item"];             // 按需加 "annotation" 等

/******************************************************************************/
/***************************** 生命周期与全局状态 ******************************/
/******************************************************************************/

let notifierID = null;

/** body（面板 DOM 元素）→ { refresh, itemID, seq } 的实例表 */
const sectionInstances = new Map();

async function startup(data, reason) {
	await Zotero.initializationPromise;

	// rootURI 以 "/" 结尾；startup 阶段可能只有 resourceURI
	let rootURI = data.rootURI || data.resourceURI.spec;
	if (!rootURI.endsWith("/")) {
		rootURI += "/";
	}

	registerSections(rootURI);
	registerNotifier();
	Zotero.debug(PLUGIN_ID + ": 插件已启动");
}

function shutdown(data, reason) {
	if (notifierID) {
		Zotero.Notifier.unregisterObserver(notifierID);
		notifierID = null;
	}
	try {
		Zotero.ItemPaneManager.unregisterSection(PANE_ID); // 传注册时的原样字符串
	}
	catch (e) {
		Zotero.logError(e);
	}
	sectionInstances.clear();
}

function install(data, reason) { }
function uninstall(data, reason) { }

/******************************************************************************/
/********************************** 区块注册 ***********************************/
/******************************************************************************/

function registerSections(rootURI) {
	let icon = (name) => rootURI + "icons/" + name + ".svg";

	let sharedOnInit = ({ body, refresh }) => {
		sectionInstances.set(body, { refresh, itemID: null, seq: 0 });
	};

	let sharedOnDestroy = ({ body }) => {
		sectionInstances.delete(body);
	};

	let sharedOnItemChange = ({ body, item }) => {
		// 官方约定：这里只更新数据/启用态，不渲染。渲染交给 onRender/onAsyncRender
		let inst = sectionInstances.get(body);
		if (inst) {
			inst.itemID = item ? item.id : null;
		}
	};

	Zotero.ItemPaneManager.registerSection({
		paneID: PANE_ID,
		pluginID: PLUGIN_ID,   // 填了它，插件禁用/卸载时区块自动移除
		header: {
			l10nID: L10N_HEADER,
			icon: icon(ICON_HEADER),
			darkIcon: icon(ICON_HEADER.replace("light", "dark"))
		},
		sidenav: {
			l10nID: L10N_SIDENAV,
			icon: icon(ICON_SIDENAV),
			darkIcon: icon(ICON_SIDENAV.replace("light", "dark"))
		},
		onInit: sharedOnInit,
		onDestroy: sharedOnDestroy,
		onItemChange: sharedOnItemChange,
		onRender: renderSync,        // 同步渲染（不能 async）
		onAsyncRender: renderAsync   // 耗时内容放这里
	});
}

/******************************************************************************/
/********************************** 渲染 ***************************************/
/******************************************************************************/

/** 本区块适用的条目类型，按需修改 */
function isApplicable(item) {
	return !!item && (item.isRegularItem() || item.isFileAttachment());
}

function renderSync({ doc, body, item, setEnabled }) {
	beginRender(body, item);
	body.replaceChildren();

	if (!isApplicable(item)) {
		setEnabled(false);
		return;
	}
	setEnabled(true);
	body.appendChild(buildTextBlock(doc, "加载中…"));
}

async function renderAsync({ doc, body, item, setEnabled, setSectionSummary }) {
	let inst = beginRender(body, item);
	let seq = inst.seq;
	body.replaceChildren();

	if (!isApplicable(item)) {
		setEnabled(false);
		return;
	}
	setEnabled(true);

	/* === 把这里换成真正的数据获取 === */
	let data = await fetchData(item);

	// 每个 await 之后必查：过期渲染（期间切走条目/触发刷新）直接丢弃
	if (!isCurrentRender(inst, seq, item)) return;

	body.replaceChildren();
	if (!data) {
		body.appendChild(buildTextBlock(doc, "暂无内容"));
		return;
	}

	setSectionSummary(data.count + " 条");   // 折叠时显示在区块头的摘要
	let root = doc.createElement("div");
	// ...doc.createElement + textContent 构建内容，一律不用 innerHTML...
	body.appendChild(root);
}

/******************************************************************************/
/********************************* Notifier ************************************/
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
		NOTIFIER_TYPES,
		PLUGIN_ID
	);
}

function onNotifierEvent(event, type, ids) {
	if (!["add", "modify", "delete", "refresh", "trash"].includes(event)) return;

	// 坑：子条目（笔记/注释/附件）变化时 ids 是子条目 ID；
	// annotation 的 delete 无法反查父条目 → 直接刷全部。
	// item 变化要向上追溯到 parentID 及其父，逐个精确刷新（见参考实现）。
	refreshAllSections();
}

function refreshAllSections() {
	for (let inst of sectionInstances.values()) {
		if (inst.refresh) inst.refresh();   // onInit 给的 refresh()，强制重渲染（绕过去重）
	}
}

/******************************************************************************/
/***************************** 渲染去重（勿改动） ******************************/
/******************************************************************************/

/** 记录一次渲染开始；实例不存在时兜底创建 */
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

/** 该次异步渲染是否仍有效（期间未切条目、未触发新渲染） */
function isCurrentRender(inst, seq, item) {
	return inst.seq === seq && inst.itemID === (item ? item.id : null);
}

/******************************************************************************/
/********************************** 小工具 *************************************/
/******************************************************************************/

function buildTextBlock(doc, text) {
	let div = doc.createElement("div");
	div.textContent = text;
	div.style =
		"padding: 6px 4px; color: var(--fill-secondary, GrayText); font-size: 12px;";
	return div;
}

/** 示例：把耗时数据获取抽象成一个函数，方便在 await 后接 isCurrentRender */
async function fetchData(item) {
	// TODO: 换成本插件真正的数据逻辑
	return null;
}
