# 形态二完整契约：合集右键菜单 + 覆盖式看板（源码级）

> 行号来自 `keyword-graph-board/bootstrap.js`（v1.0.6，已真机验证）。照抄时把 `kgb-` 前缀、
> `keyword-graph-board@example.com`、中文文案换成你自己的。真机为经典结构（见 §3），
> 新旧两种结构代码都写好了，直接复用即可。

## 0. 与形态一（条目面板区块）的差异总览

| 维度 | 形态一 annotations-notes-viewer | 形态二 keyword-graph-board |
|---|---|---|
| 入口 | 条目面板右侧区块 + sidenav 按钮 | 合集/文库右键菜单项 |
| 挂载 | ItemPaneManager.registerSection 管理的 body | 自己往 `zotero-items-pane-container` 塞覆盖层 |
| 文案 | FTL 双目录（l10nID）| **不依赖 Fluent**：MenuData 不支持 label 字段，l10nID 又要求插件 FTL 经 jar: rootURI 加载成功，均不可靠——onShowing setAttribute + textContent 写死中文（参考实现里的 `locale/` 目录是无害遗留物，可删）|
| 生命周期 | onInit/onDestroy 钩子托管 | 自己 Set + watcher 管理，shutdown 全量注销 |
| 记忆 | 无需 | Zotero.Prefs 按合集 rowID 分键 |

## 1. 菜单注册（L158-184）

```js
registeredMenuID = Zotero.MenuManager.registerMenu({
	menuID: MENU_ID,            // "keyword-graph-board-menu"，自定义唯一
	pluginID: PLUGIN_ID,        // 传入后禁用/卸载插件时菜单自动移除
	target: "main/library/collection",   // main/library/collection 三种 target
	menus: [{
		menuType: "menuitem",
		icon: rootURI + "icons/menu-light.svg",      // 16×16 浅色
		darkIcon: rootURI + "icons/menu-dark.svg",   // 16×16 深色
		onShowing: onMenuShowing,
		onCommand: onMenuCommand
	}]
});
```

- 调用前必须 `await Zotero.initializationPromise`（否则 `Zotero.MenuManager` 可能还没挂上）。
- 返回 registeredMenuID；shutdown 里 `Zotero.MenuManager.unregisterMenu(registeredMenuID)`（L74）。
- 没有 `Zotero.MenuManager` 时 try/catch 早退即可，插件其余功能不受影响（L160-163）。

## 2. onShowing / onCommand 契约

### onShowing(ev, context)（L193-206）——中文 label 在这里写死

实测坑：注册参数里写 label **不可靠**——MenuData 不支持 label 字段，l10nID 又要求插件 FTL
在打包安装（rootURI 为 jar: 链接）时加载成功，均不可靠。collection 菜单链路
（`buildCollectionContextMenu`）传给 MenuManager 的参数没有 event 字段，onShowing 由
popupshowing 钩子（`_addMenuHook`）触发——**先于弹层渲染，必然生效**——此时 `ev.target`
是**整个弹层**。唯一可靠句柄是 `context.menuElem`（菜单项元素本身）：

```js
function onMenuShowing(ev, context) {
	let el = context && context.menuElem;
	if (el && typeof el.setAttribute === "function") {
		el.setAttribute("label", "关键词知识图谱");   // 无条件 set，不判断旧值
	}
}
```

### onCommand(ev, context)（L209-315）

`context = { collectionTreeRows, tabType, tabSubType, tabID, menuElem }`。

1. `row = context.collectionTreeRows[0]`，没有早退。
2. 过滤：`row.isFeed()` 早退；只放行 `row.isCollection()` / `row.isLibrary()`（群组文库也算 isLibrary）。
3. `doc = ev.target.ownerDocument` → `win = doc.defaultView`。
4. 解析挂载点（§3）→ `openBoard(env)`。

## 3. 挂载点：双结构兼容（L236-280）

真机 omni.ja 实测为**经典结构**：没有 `<library-view>` 元素、没有 `getLibraryView` getter、
没有 `_libraryViews`；`getCollectionTreeRows()` / `itemsView` 直接挂在 `win.ZoteroPane` 上。

```js
let libraryView = null, container = null;
if (typeof win.ZoteroPane.getLibraryView === "function") {
	// 新结构（LibraryView 重构分支）
	libraryView = win.ZoteroPane.getLibraryView(win.Zotero_Tabs.selectedID)
		|| win.ZoteroPane.libraryView
		|| win.document.querySelector("library-view") || null;
	if (libraryView) {
		// 元素内部 id 带后缀，必须走 getElement，不能 getElementById
		container = libraryView.getElement("zotero-items-pane-container");
	}
}
if (!libraryView) {
	libraryView = win.ZoteroPane;                       // 经典结构
	container = win.document.getElementById("zotero-items-pane-container");
}
```

## 4. 覆盖式面板生命周期

### openBoard(env)（L620-846）

1. 同容器已有看板先 closeBoard（L622-626）。
2. 保存 `container.style.position || null` → 置 `"relative"`（L629-636），关闭时恢复。
3. `overlay.className = "kgb-overlay"`：CSS `position:absolute; inset:0; z-index:1000; background:#fff`（L442）；第一子元素塞插件自己的 `<style>`（BOARD_CSS）。
4. 头部：标题 + 合集名 + 单行 input + 清空按钮 + 只看桥 + 统计 + 关闭；ESC 关闭（keydown capture，L785）。
5. `boards.add(board)` + 启动 watcher（§5）。
6. renderTagbar + 回填上次输入，有记录直接 recompute（L813-836）；最后 `input.focus()`。

### closeBoard(board)（L1342-1396）——清理清单，每项独立 try/catch

1. 把输入框当前值（含未回车）`saveKeywords` 补存（L1347-1353）。
2. `cancelAnimationFrame(rafID)`。
3. `clearInterval(watcherID)`。
4. `removeEventListener("keydown", escHandler, true)`。
5. 恢复 `container.style.position`（prev 为 null 则 `removeProperty`）。
6. `overlay.remove()`。
7. `boards.delete(board)`。

### watcher：切合集/关窗自动退出（L790-809）

```js
board.watcherID = env.win.setInterval(function () {
	if (board.win.closed) throw new Error("window closed");
	let rows = board.libraryView.getCollectionTreeRows();
	// …rows 里找不到 board.rowID → throw → closeBoard
}, 800);
```

**坑**：LibraryView 元素上没有 `collectionTreeRow` 属性（官方源码全部走 `getCollectionTreeRows()`），
直接读恒为 undefined，会把看板 0.8 秒内误关——必须遍历 `getCollectionTreeRows()`。

## 5. 每合集记忆（Zotero.Prefs，L497-524）

```js
function keywordPrefKey(rowID) {
	// 实际落盘为 extensions.zotero.keywordgraphboard.recent.<rowID>
	return "keywordgraphboard.recent." + String(rowID || "").replace(/[^A-Za-z0-9_-]/g, "_");
}
Zotero.Prefs.set(keywordPrefKey(rowID), keywords.join("|"));
let saved = Zotero.Prefs.get(keywordPrefKey(rowID));
```

- 键里清洗 rowID（防特殊字符）；存 `|` 分隔串；recompute 每次都存（回车/点标签/自动回填都覆盖，L849-852）；closeBoard 再补存一次；「清空」存空串也是有效状态。
- 旧键方案变更时直接作废不迁移（本项目 1.0.2 的 `last.*` 就这么废掉的）。

## 6. 采集与解析

### collectItems(row)（L316-334）

```js
let s = new Zotero.Search();
s.libraryID = row.ref.libraryID;
s.addCondition(row.isCollection() ? "collectionID" : "libraryID", "is", row.ref.id/libraryID);
s.addCondition("recursive", "true");     // 只对合集加：含子合集
s.addCondition("noChildren", "true");
let ids = await s.search();
return Zotero.Items.get(ids).filter(i => i && i.isRegularItem());
```

### parseKeywords（L341-360）

分隔**只认 `|`**（兼容全角 `｜`；换行也切开——无害，为 textarea 方案留的兼容），
去重、去空白，数量封顶 MAX_KEYWORDS=24；总节点 MAX_NODES=400 超限提示缩小范围。

## 7. 力导向 SVG（零依赖）

- SVG 一律 `createElementNS("http://www.w3.org/2000/svg", ...)`（SVG_NS 常量 L31）；普通 div 用 createElement。
- 动画：`win.requestAnimationFrame` 驱动 tick（L1050+）：
  - 斥力 O(n²)（≤400 节点可接受）：d²>360000 剪枝；d²<1 时随机扰动防死锁；关键词-关键词斥力 2600、其余 1100；
  - 弹簧：连边拉向理想长度 rest≈130、k≈0.012；
  - 向心 + 阻尼 + alpha 衰减到阈值后停表（`sim.running = false`）。
- 数据结构：`board.graph = { kwNodes, itemNodes, links }`；node = `{ id, type:"keyword"|"item", label, x, y, vx, vy, itemID?, hits? }`。
- 显隐切换、重算都走 recompute（L849+）：停旧动画 → 清空旧图 → 重建。**recompute 不重建标签条**，用户拖过的尺寸保留。
- 交互（attachGraphInteractions，L1153+）：滚轮缩放、拖拽节点、悬停高亮邻居、双击文献节点定位条目 `board.libraryView.itemsView.selectItem(node.itemID)`（L1270）。

## 8. UI 细节沉淀（实测好用）

- **标签统计条**（renderTagbar L560+）：flex-wrap chips，点击 chip = 把标签加入/移出输入框（L578）；可拖拽调高：CSS `resize: vertical; min-height:22px; max-height:60vh; align-content:flex-start`，openBoard 渲染后 `scrollHeight > 66` 则固定初始高 66px（L818-821）。
- **清空按钮**（L668-675）：位于输入框与只看桥之间；点击 = 清空输入框 → `input.focus()` → recompute（空输入显示提示层并存空记忆）。
- **桥文献**：命中 ≥2 个关键词的文献节点带金色光晕（`.kgb-halo` L484），「只看桥」按钮切换 `applyOnlyBridgeFilter`（L1327）；recompute 会重置 onlyBridge 状态（L859-860）。
- 关键词-文献连线保留；**关键词间共现连线已剪除**（建图 shared Map、渲染、物理力、过滤、CSS 五处），不要恢复。

## 9. XHTML 坑汇总（主窗口是 XHTML 文档，不是 XUL）

| 坑 | 表现 | 正解 |
|---|---|---|
| `hidden` 属性 | 被元素自身 CSS display 规则覆盖，提示层一直盖在图上挡鼠标事件（L911 注释）| 显隐一律 `style.display = "flex"/"none"`（L912-918）|
| tooltip | XHTML 没有 XUL 的 tooltiptext | `setAttribute("title", …)`（L578/L671）|
| SVG 元素 | createElement 出来的是 HTMLUnknownElement | `createElementNS(SVG_NS, …)` |
| 样式隔离 | 碰 Zotero 内建类名会互相污染 | 插件自己的 `<style>` + 独家 class 前缀（`kgb-`）|
| 输入框 | textarea 体验过重 | 单行 `<input type="text">`，回车/失焦提交 |

## 10. Do / Don't

**Do**
- startup 等 `initializationPromise` 再注册菜单；shutdown 注销菜单。
- 所有 DOM 操作 try/catch 包住（Zotero 主线程不能被插件炸掉）。
- 关闭看板时把未回车的输入也存住。
- 交互功能（缩放/拖拽/双击定位）在 watch 到容器变化前就接好。

**Don't**
- 不要直接读 `collectionTreeRow` 属性（undefined → watcher 误关）。
- 不要用 `hidden` 属性做显隐。
- 不要依赖注册参数里的 menu label。
- 不要建关键词间共现线（实测噪音大，已删）。
