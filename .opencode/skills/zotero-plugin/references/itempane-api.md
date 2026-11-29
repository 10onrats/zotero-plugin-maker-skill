# Zotero 10 条目面板 API 参考（registerSection 完整契约）

> 全部内容从 Zotero 10 平台源码核对：`chrome/content/zotero/xpcom/pluginAPI/itemPaneManager.js`、
> `chrome/content/zotero/elements/itemPaneCustomSection.js`、`itemPaneSectionElementBase.mjs`、
> `itemDetails.js`（解包自 omni.ja，行号为解包后文件行号）。

## 1. registerSection(options)

`Zotero.ItemPaneManager.registerSection(options)` → 返回 `paneID` 字符串；校验失败返回 `false` 并打 warn 日志（不会抛异常）。

| 选项 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `paneID` | string | ✓ | 唯一 ID。不得与内建冲突：`info` `abstract` `attachments` `notes` `attachment-info` `attachment-annotations` `libraries-collections` `tags` `related`（itemPaneManager.js L288-299）。注意：平台的内建冲突检查用 `pluginID-paneID` 拼接键比较，实际不会命中裸名冲突（L300-303），**别依赖平台检查，自己加插件前缀** |
| `pluginID` | string | 建议 | 填了它，插件禁用/卸载时区块自动移除（L457）|
| `header` | SectionL10n \| SectionIcon | ✓ | 区块标题。图标 **16×16**（L458）。两种形状可混用（`{l10nID, icon, darkIcon}` 已实证可用）|
| `sidenav` | SectionL10n \| SectionIcon | ✓ | 右侧 sidenav 按钮。图标 **20×20**（L459）。同样可混用 |
| `bodyXHTML` | string | ✗ | 面板 body 的初始 innerHTML，**默认 XUL 命名空间**（L460）；一般不用，钩子里 createElement 即可 |
| `onInit` | hook | ✗ | 见 §2 |
| `onDestroy` | hook | ✗ | 见 §2 |
| `onItemChange` | hook | ✗ | 见 §2 |
| `onRender` | hook | ✓ | **必需**（L485 无 optional 标记），见 §2 |
| `onAsyncRender` | hook | ✗ | 见 §2 |
| `onToggle` | hook | ✗ | 区块折叠/展开时调用（L497）|
| `sectionButtons` | SectionButton[] | ✗ | 区块头部按钮：`{type, icon, darkIcon?, l10nID?, onClick}`。`type` 必须是合法 DOMString 且不含逗号（L50）；实际存储时会被 `[^a-zA-Z0-9-_] → -` 清洗（itemPaneCustomSection.js L174）；**初始化完成后再注册按钮会被拒绝并 warn**（L170-173）|

**SectionL10n** = `{ l10nID, l10nArgs? }`（L43-46）；**SectionIcon** = `{ icon, darkIcon? }`，不设 darkIcon 时用 icon（L37-40）。

## 2. 钩子契约与 props

官方 Do/Don't（itemPaneManager.js L461-496 注释）逐字整理：

| 钩子 | 时机 | 收到的 props | Do | Don't |
|---|---|---|---|---|
| `onInit` | 每个面板的每个区块元素初始化一次 | `paneID, doc, body, item, tabType, editable, setL10nArgs, setEnabled, setSectionSummary, setSectionButtonStatus, refresh` | ① 初始化数据 ② 挂外部钩子（如自己的 Notifier）| 渲染/刷新 UI。**`refresh()` 仅此钩子提供**；初始化期间调用 refresh 无效果（L101-104）|
| `onDestroy` | 区块元素销毁 | 仅 `paneID, doc, body`（基础 props，L232-234）| ① 释放资源 ② 摘掉外部钩子 | 渲染/刷新 UI |
| `onItemChange` | 区块的目标条目变化 | 完整 props：`paneID, doc, body, item, tabType, editable` + 四个 setter | ① 更新数据（**无需渲染**）② 用 `setEnabled` 更新启用态 | 渲染/刷新 UI |
| `onRender` | 初始同步渲染 | 完整 props（无 refresh）| createElement 并 append 到 `props.body` | **不能 async**（L487）。慢就拆到 onAsyncRender |
| `onAsyncRender` | 异步渲染 | 完整 props | 官方最佳实践：同步 onRender 算高度建盒子，异步 onAsyncRender 填实际内容（L492-496）| — |
| `onToggle` | 区块折叠/展开 | 完整 props + `event` | — | — |

**完整 props**（SectionHookArgs，L76-87）= `paneID, doc, body, item, tabType, editable, setL10nArgs, setEnabled, setSectionSummary, setSectionButtonStatus`，其中：

- `item` — 当前 Zotero.Item；`tabType` — 当前标签页类型（如 `"library"`/`"reader"`）；`editable` — 是否处于编辑模式。
- `setEnabled(enabled)` → 隐藏/显示整个区块（`this.hidden = !enabled`，itemPaneCustomSection.js L202）。
- `setSectionSummary(summary)` → 折叠状态下显示在区块头右侧的摘要（L203）。
- `setSectionButtonStatus(type, {disabled?, hidden?})` → 控制 sectionButtons 状态（L204-206；类型定义 L183-187）。
- `setL10nArgs(l10nArgs)` → 设置 header 的 l10n 参数（L201）。

⚠️ **`onItemChange` 的返回值被平台直接丢弃**（typedef 标 `@returns {boolean}` 但消费侧 `this._hooks.itemChange(props)` 不接返回值，itemPaneCustomSection.js L266）——别指望靠返回 false 阻止什么。

## 3. 渲染触发时机与去重（最重要的一节）

`onRender` / `onAsyncRender` **只在**以下情况被调用：

1. 区块元素首次挂载 / 首次进入视口；
2. **`[tabID, item.id]` 渲染依赖变化**：切标签页或切条目（itemPaneSectionElementBase.mjs L125-126 `_renderDependencies = [this._tabID, this._item?.id]`；L133+ `_isAlreadyRendered` 依赖相同则跳过）；
3. 区块从折叠展开（toggle → `_forceRenderAll`，L118-122）；
4. 插件调用 `onInit` 拿到的 `refresh()`（itemPaneCustomSection.js L226 → `_handleRefresh`）；
5. 元素被移除重建（disconnectedCallback 会重置渲染标记，L102-109）。

推论（骨架已内置对策）：

- **同条目同标签页下数据变了不会自动重渲染**——订阅 Zotero.Notifier，回调里调 `refresh()`；
- **异步渲染有竞态**——`onAsyncRender` 的每个 `await` 之后必须校验「期间没切条目/没触发新渲染」，否则旧数据写进新面板。用骨架的 `beginRender`/`isCurrentRender`（seq + itemID 双校验）。

另外 itemDetails.js L325-333：区块元素由 IntersectionObserver 懒加载管理，目标面板集合变化时自动摘除并 `sidenav.removePane`——所以 `pluginID` 填对了，禁用/卸载插件的清理是自动的。

## 4. 注销

`Zotero.ItemPaneManager.unregisterSection(paneID)` → boolean。传**注册时的原样 paneID 字符串**（内部缓存键就是裸 paneID，pluginAPIBase.mjs L153-154、L163-168；`unregisterSection` 把参数原样传给 `_remove`）。

## 5. registerInfoRow（条目信息区自定义行，简记）

另一个常用 API（itemPaneManager.js L575-608）：在条目 Info 区加一行。

```js
Zotero.ItemPaneManager.registerInfoRow({
	rowID: "mytool-row",          // 唯一
	pluginID: PLUGIN_ID,
	label: { l10nID: "mytool-row-label" },   // FTL 键
	position: { before: "dateAdded" },       // 可选定位；multiline/nowrap/editable 可选
	onGetData: ({ item }) => String(item.getField("myField")),  // 返回 string
	onSetData: ({ item, value }) => { ... }, // editable 时保存
	onItemChange: ({ item, setEnabled, setEditable }) => { ... }
});  // → rowID | false
```

配套：`refreshInfoRow(rowID)` 强制刷新（L643-644）、`unregisterInfoRow(rowID)`、`getInfoRowHook(rowID, type)`（L654）。

## 6. 已验证的 Zotero 数据 API 速查

| API | 说明 |
|---|---|
| `item.getNotes()` | 返回**笔记条目 ID 数组**，需再 `Zotero.Items.get(ids)` 取实体 |
| `item.isRegularItem()` / `item.isFileAttachment()` / `item.isNote()` / `item.isAnnotation()` | 类型判断 |
| `item.parentItemID` / `item.parentItem` | 向上追溯父条目 |
| `Zotero.Annotations.hasCacheImage(ann)` | **async**；注释是否有缓存位图 |
| `Zotero.Annotations.getCacheImagePath({libraryID, key})` | **sync**；返回缓存图路径（可能不存在）|
| `Zotero.PDFWorker.renderAttachmentAnnotations(attachmentID)` | 批量生成附件的注释缓存图（async）|
| `Zotero.Items.getByLibraryAndKey(libraryID, key)` | 笔记内嵌图片走 `data-attachment-key` 取回附件 |
| `item.getFilePathAsync()` / `PathUtils.toFileURI(path)` | 附件路径 → file:// URI |
| `Zotero.Notifier.registerObserver(observer, types, id)` | observer.notify(event, type, ids, extraData)；event ∈ add/modify/delete/refresh/trash |
| `Zotero.debug(str)` / `Zotero.logError(e)` | 日志输出 |
| bootstrap 沙箱全局 | `Zotero`、`Services`、`DOMParser`、`PathUtils`、`setTimeout`；`rootURI` 结尾带 `/` |

### Notifier 的坑（参考实现实证）

- 子条目（笔记/注释/附件）变化时 `ids` 是**子条目 ID**；`annotation` 的 delete 事件**无法反查父条目** → 只能刷新全部实例。
- `item` modify 要向上追溯到 `parentID` 及其父（附件/笔记的父是文献条目），逐个精确刷新对应实例。
- 通用兜底：拿不准就 `refreshAllSections()`（遍历 onInit 存下的 `refresh()`）。
