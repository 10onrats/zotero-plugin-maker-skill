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
| `Zotero.Items.getAll(libraryID, onlyTopLevel, includeDeleted, asIDs)` | **第二参是 onlyTopLevel，不是类型过滤**（items.js L122）；附件是子条目，传 `false` 拿全部再自行 `isFileAttachment()` + `attachmentContentType` 过滤 |
| `new Zotero.Search()` | ⚠️ Zotero 10 实测 `addCondition("contentType", "is", "application/pdf")` 抛 `Invalid condition 'contentType' in hasOperator()`——别用它找 PDF，改用上面的 getAll |
| bootstrap 沙箱全局 | `Zotero`、`Services`、`DOMParser`、`PathUtils`、`setTimeout`；`rootURI` 结尾带 `/` |
| bootstrap 沙箱全局（fx140 全量） | wantGlobalProperties 含 `Blob`、`URL`、`fetch`、`FileReader`、`TextDecoder/Encoder` 等（plugins.js L141-156），另 `Object.assign` 注入 `Worker`、`ChromeWorker`、`IOUtils`、`Localization`、`PathUtils`、定时器全套（L163-183）——**`new Worker(blobURL, {type:"module"})` 开箱即用，无需 importGlobalProperties** |

### Notifier 的坑（参考实现实证）

- 子条目（笔记/注释/附件）变化时 `ids` 是**子条目 ID**；`annotation` 的 delete 事件**无法反查父条目** → 只能刷新全部实例。
- `item` modify 要向上追溯到 `parentID` 及其父（附件/笔记的父是文献条目），逐个精确刷新对应实例。
- 通用兜底：拿不准就 `refreshAllSections()`（遍历 onInit 存下的 `refresh()`）。
- ⚠️ **types 数组不能用 `'annotation'`**（annotations-notes-viewer 1.1.1 实测）：`registerObserver(observer, ["annotation"])` 启动即抛
  `Invalid type annotation`（Notifier 的合法 type 白名单里没有它），且异常发生在 startup 内 → 插件后续初始化全部中断。
  监听批注变化用 `["item"]` + 在回调里按 `item.isAnnotation()` 过滤。

## 7. chrome realm 内建原型锁死（fx140 / Zotero 10 实测）与 PDF 解析的 worker realm 方案

**现象**：bootstrap 沙箱（system principal chrome realm）里 `Map.prototype is not extensible`。
pdf.js 的 `pdf.mjs` 顶层有内建原型 polyfill（`getOrInsertComputed` 等），在主线程 `importESModule("resource://zotero/reader/pdf/build/pdf.mjs")`
求值时直接抛错 → startup 中断。该锁不是 pref（greprefs.js / prefs.js 均无来源），是 Gecko 140 编译期 lockdown 行为，**主线程无解**。

**解法：把 pdf.js 搬进 Worker**（annotations-notes-viewer 1.1.2 实测通过，worker 内 pdf.js 5.7.0 正常解析大纲）：

1. worker realm 未被锁——Zotero 自带 document-worker 就带同款 polyfill 且正常工作，铁证。
2. 用沙箱自带的 `Blob` + `URL.createObjectURL` 把 worker 源码字符串做成 blob URL，`new Worker(url, { type: "module" })`（bootstrap 沙箱已注入 `Worker` 全局，见 §6）。
3. worker 内先 `globalThis.pdfjsWorker = await import("resource://zotero/reader/pdf/build/pdf.worker.mjs")` 再 `getDocument`：
   pdf.mjs 的 `#initialize()`（16322 行附近）查到 `globalThis.pdfjsWorker.WorkerMessageHandler` 即走 **fake-worker（同线程 LoopbackPort）**分支——
   不创建嵌套 Worker、不碰 `window.location`（worker realm 无 window，16330 行的真 worker 路径连实参求值都会 ReferenceError），最稳。
   同时显式设 `lib.GlobalWorkerOptions.workerSrc = "resource://zotero/reader/pdf/build/pdf.worker.mjs"`，防 16429 行 getter 在未设置时 throw。
4. PDF 字节主线程 `IOUtils.read(filePath)` 读入（Zotero manager.js 同款用法）后 `postMessage(msg, [data.buffer])` transfer 给 worker，worker 协议
   `{ id, cmd, data }` → `{ id, result }` / `{ id, error }`；worker 单例 + pending 表，`onerror` 时 reject 全部并置空单例下次重建。
5. `doc.getOutline()` / `getDestination()` / `getPageIndex()` 全在 worker 内做；fake-worker 模式解析在同线程进行，只解析 catalog 成本低。

**无 node 时的语法检查**：Chrome headless 两层验——外层 bootstrap.js 用「XHR 读源码 → 动态插 script → window.onerror」页面抓语法错；
内嵌 worker 源码字符串是运行时才解析的，另起一页 `new Function(OUTLINE_WORKER_SOURCE)` 单独验（`--allow-file-access-from-files --dump-dom --virtual-time-budget=5000`）。

## 8. PDF 大纲两级方案与正文提取兜底（annotations-notes-viewer 1.1.7 实测）

**Zotero 10 阅读器目录是两级方案**（omni.ja 解包 `pdf.worker.mjs` → `Module.getOutline()`）：
`getExistingOutline()`（PDF 内嵌书签）→ 空则 `extractOutline()`（**用正文文本反推大纲**）。用户在阅读器看到的大纲是后者的结果；
插件只调 pdf.js `doc.getOutline()` 就只读书签，无书签 PDF 大纲为空（annotations-notes-viewer 1.1.5 分节失效的根因）。
原版源码 grep `function extractOutline` / `getItemsWithDepth` / `parseNumberParts` 可核对。

**extractOutline 复刻要点**（在插件 worker 源内实装 `extractOutlineFromText`）：
- `getTextContent` 按页收行（行级近似 Zotero 的字符流）；主字体 = 各页首行字体众数；候选行 = 非主字体、`text.length < 100`、非句点结尾、非小写开头，**并剔除纯数字/符号行**——图表轴刻度如 `"1.5 2 2.5 3 0 2"` 会伪装成编号标题混进 h2（1.1.7 修复）。
- `fontID = fontName + "-" + fontSize + (全大写 ? "-U" : "")`；**相邻同 fontID 行合并成一个 range**——mock 测试里相邻标题会被并成一组而整组消失，组内 <3 项被滤掉；真实 PDF 标题间必隔正文所以没事。
- 字号聚类组过滤：组 ≥3 项；**prevalent 判定 = 组跨度 ≥ 全文档页数一半（`pagesNum / 2`，不是 `min(pagesNum,100)/2`）**。
- 关键词组（References/Bibliography 等，须组内文本无重复）定 h1；编号 `1.1`/`1.1.1` 经 `getItemsWithDepth` 校验（同级父编号间隔连续性 + 去重）后取最大组定 h2/h3。
- **原版怪癖（照抄才与阅读器一致）**：`h1.length < 4` 直接返回 null（宁可无大纲）；h3 建树时 `depth = 0` 与顶层同级；末尾 leaf 编号扫描是死代码，不用复刻。
- 增强偏差（有意超出原版）：关键词加「参考文献/致谢」；无关键词时取最大 prevalent 组当 h1；纯数字行过滤。
- worker 源是模板字面量：内部正则的 `\s` 必须写 `\\s`（单反斜杠运行时退化成字面量 `s`），key 分隔符同理写 `"\\n"`。

**超时保护**：worker 调用必须带超时——reject 后 `worker.terminate()` + 重建单例 + 结果缓存 null（平铺到文件变化/重启）；bootstrap 作用域没有 `Zotero.setTimeout`，用 `Zotero.Promise.delay` 做 race。

**验证方法**：先 mock 单测（Chrome headless eval worker 源片段 + 构造 `getTextContent` 假 doc，覆盖编号/无编号/关键词缺失/纯正文/轴刻度五场景）再真机 klog 自测；mock 测不到**组竞争**——刻度组曾以「最大组」身份挤掉真 h2 组，靠真机 `probe.extracted.preview` 才暴露。
