---
name: Zotero 插件制作
description: 从零制作、打包、安装、调试、发布 Zotero 10 插件的完整教程（manifest 三要素、条目面板 registerSection、合集右键菜单 MenuManager.registerMenu、覆盖式中间栏看板、力导向 SVG、Zotero.Prefs 记忆、渲染去重、Notifier 刷新、build.ps1 零依赖打包、klog flag 门控真机自测循环、xpi 安装失败/"不兼容"弹窗排查链路、update.json 发布）。在本工作区新建或修改 Zotero 插件、遇到 xpi 装不上、或需要条目面板/右键菜单/通知等 API 时使用。
---

# Zotero 10 插件制作完整教程

完整可运行的参考实现有两个，做任何新插件都按对应形态的脉络走，细节 API 与模板在 `references/`：

- `annotations-notes-viewer/` —— **形态一：条目面板区块**（右侧「注释」「笔记」两个独立区块 + 独立 sidenav 按钮，已实证安装进 Zotero 10）。
- `keyword-graph-board/` —— **形态二：合集右键菜单 + 覆盖式看板**（合集右键 →「关键词知识图谱」→ 中间栏覆盖式力导向 SVG 看板，v1.0.6 真机验证通过；无 locale/FTL，文案全部代码内写死中文）。

**模板与参考文件索引：**

| 文件 | 用途 |
|---|---|
| `references/manifest-template.json` | manifest 模板（UTF-8 无 BOM，替换占位符即可用）|
| `references/bootstrap-skeleton.js` | bootstrap.js 完整骨架（生命周期 + 注册 + 渲染去重 + Notifier，改 CONFIG 区即可用）|
| `references/locale-template.ftl` | FTL 文案模板（固定中文技巧）|
| `references/build.ps1` | 打包脚本（UTF-8 带 BOM；按脚本所在目录名命名 xpi；纯 PowerShell 零依赖，可直接复用）|
| `references/itempane-api.md` | 形态一 registerSection 完整契约（源码级：全部钩子 props、渲染去重机制、Do/Don't、行号；§6 数据 API 速查含 Notifier/getAll/Search 坑，§7 chrome realm Map.prototype 锁死与 PDF 解析的 worker realm 方案）|
| `references/board-api.md` | 形态二完整契约（MenuManager.registerMenu 源码级契约、覆盖式面板挂载/恢复、Zotero.Prefs 记忆、力导向 SVG、XHTML 坑）|
| `references/selftest-loop.md` | klog flag 门控真机自测循环（完整 PowerShell 命令、TestA/TestB、日志判读表；§4 定型安装协议 + 三大坑：旧实例假象、addonStartup.json.lz4、stdout 重定向观测法）|
| `references/troubleshooting.md` | 安装失败全链路排查（含源码行号表、debug 启动参数、覆盖安装句柄占用）|

## 0. 硬性约束（本项目约定，任何插件都要遵守）

- 在你的插件工作区根目录（下文记作 `<工作区>`，任意位置皆可）下，每个插件一个子文件夹 `<工作区>\<插件名>\`，构建产物 xpi 输出在插件文件夹内。
- **安装任何软件或第三方库前必须先询问用户。** 构建只用纯 PowerShell + .NET（零依赖）。
- 面板与菜单文案固定中文，不随 Zotero 界面语言变化（形态一实现技巧见 §4；形态二直接在代码里写死，见 §10）。
- 固定交互只用 Zotero 内置方式：双击 sidenav 按钮固定区块、右键菜单。**不写长按手势代码**。
- 用户已授权 kill / 重启 zotero.exe 做真机自测循环（§11、§12），除此之外动 Zotero 进程或装东西前仍要先问。
- 自测 flag（如 `kgb-selftest.flag`）**测完必删**，不留档（见 §12）。
- PDF 与 `*.xpi` 不进 git。

## 1. 第一步：新建插件文件夹

最小可安装结构（只含前四个文件即可安装；icons/ 区块图标建议保留）：

```
<工作区>\<插件名>\
├── manifest.json        ← 必需，UTF-8 无 BOM
├── bootstrap.js         ← 必需，插件入口
├── build.ps1            ← 从 references/build.ps1 原样复制（带 BOM，勿改编码）
├── locale\
│   ├── en-US\main.ftl   ← 两份内容完全相同（固定中文技巧，见 §4）
│   └── zh-CN\main.ftl
└── icons\               ← header 图标 16×16、sidenav 图标 20×20，SVG
    ├── xxx-light.svg / xxx-dark.svg            （header 用）
    └── xxx-sidenav-light.svg / xxx-sidenav-dark.svg （sidenav 用）
```

**从模板创建时必须替换的占位符（全局搜一遍，一个都别漏）：**

| 占位符 | 出现位置 | 规则 |
|---|---|---|
| `<插件名>` | 文件夹名、manifest name、xpi 名 | 中文名 OK |
| `<插件id>` | manifest `applications.zotero.id`、bootstrap PLUGIN_ID | 格式 `名字@域`，如 `my-tool@example.com`；**一经安装不可更改**（改 id = 换插件）|
| `<paneID前缀>` | bootstrap 中各 PANE_ID、FTL 键名 | 短横线小写前缀，如 `mytool-`；**必须带前缀**，不得用 Zotero 内建 paneID（info/abstract/attachments/notes/attachment-info/attachment-annotations/libraries-collections/tags/related）|

## 2. 第二步：manifest.json（Zotero 10 实测必需字段）

以 `references/manifest-template.json` 为底：

```json
{
	"manifest_version": 2,
	"name": "插件中文名",
	"version": "1.0.0",
	"description": "中文描述",
	"author": "作者",
	"applications": {
		"zotero": {
			"id": "插件名@作者域",
			"update_url": "https://example.com/<插件名>/update.json",
			"strict_min_version": "10.0",
			"strict_max_version": "10.*"
		}
	}
}
```

**关键事实（源码级验证，行号见 references/troubleshooting.md）：**

- ⚠️ **`applications.zotero` 三要素 `id` / `update_url` / `strict_max_version` 缺一即拒装**。这是装不上时的最高频死因：缺任一 → manifestError → "Extension is invalid" → ERROR_CORRUPT_FILE → 弹「可能与该版本不兼容」。
  - 本地开发 `update_url` 可填占位符（如 `https://example.com/<插件名>/update.json`），不可达只影响"检查更新"，静默无弹窗；发布时换成真实地址（§9）。
- **必须 MV2 + `applications.zotero`**。不要用 `browser_specific_settings`：Zotero 10 在读取 zotero 字段之前就把该键置空了。
- `strict_min_version` 不允许含 `*`（直接 throw）；`strict_max_version` 允许 `10.*`（Services.vc 把 `*` 当无穷大）。
- manifest.json 必须 **UTF-8 无 BOM**（首字节 `7B`）。中文 name/description 完全合法。
- `icons` 键可省略（缺失按 `{}` 处理）；不要写顶层 `min_version`（已废弃）。
- 无 `default_locale` 且无 `_locales/` 目录时 initAllLocales 不报错——所以用 §4 的技巧不需要 default_locale。

## 3. 第三步：bootstrap.js

以 `references/bootstrap-skeleton.js` 为底，完整骨架已含全部模式。此处只讲必须理解的机制：

### 3.1 生命周期（四个函数全部要有）

| 函数 | 做什么 |
|---|---|
| `startup(data, reason)` | `await Zotero.initializationPromise` → 规范化 `rootURI`（结尾补 `/`）→ 注册区块、注册 Notifier |
| `shutdown(data, reason)` | 注销 Notifier、`unregisterSection(paneID)`（传注册时的原样字符串）、清 Map |
| `install(data, reason)` / `uninstall(data, reason)` | 留空即可 |

bootstrap 沙箱注入的全局：`Zotero`、`Services`、`DOMParser`、`PathUtils`、`setTimeout`。`rootURI` 以 `/` 结尾（startup 阶段用 `data.rootURI || data.resourceURI.spec`）。

### 3.2 区块注册（registerSection）

```js
Zotero.ItemPaneManager.registerSection({
	paneID: "mytool-main",          // 必须带插件前缀
	pluginID: PLUGIN_ID,            // 填了它，禁用/卸载插件时区块自动移除
	header:  { l10nID: "mytool-header-main",  icon: icon("main-light"),  darkIcon: icon("main-dark") },
	sidenav: { l10nID: "mytool-sidenav-main", icon: icon("main-sidenav-light"), darkIcon: icon("main-sidenav-dark") },
	onInit: sharedOnInit,           // 存 refresh()，建 Map 条目
	onDestroy: sharedOnDestroy,     // 删 Map 条目
	onItemChange: sharedOnItemChange, // 只更新数据/启用态，不渲染（官方 Don't）
	onRender: renderSync,           // 同步渲染，不能 async
	onAsyncRender: renderAsync      // 耗时内容放这里
});
```

返回 `paneID` 字符串或 `false`（校验失败）。**每钩子的完整 props、渲染触发时机、官方 Do/Don't 见 `references/itempane-api.md`**——写钩子前必读。

### 3.3 渲染去重（骨架已内置，必须保留这个模式）

平台的 `onRender`/`onAsyncRender` 以 `[tabID, item.id]` 去重：同条目同标签页**不会**因数据变化自动重渲染（数据变化要靠 Notifier 里调 `refresh()`）。而 `onAsyncRender` 完成前用户可能已切走条目——过期异步回调会把 A 条目的内容写进 B 条目的面板。

骨架的解法（seq + itemID 双重校验）：

```js
function beginRender(body, item) {          // 每次渲染开始时调用
	let inst = sectionInstances.get(body);
	if (!inst) { inst = { refresh: null, itemID: null, seq: 0 }; sectionInstances.set(body, inst); }
	inst.seq++;
	inst.itemID = item ? item.id : null;
	return inst;
}
function isCurrentRender(inst, seq, item) { // 每个 await 之后调用
	return inst.seq === seq && inst.itemID === (item ? item.id : null);
}
// onAsyncRender 内：
let inst = beginRender(body, item);
let seq = inst.seq;
/* ...await 前的同步内容... */
await somethingSlow();
if (!isCurrentRender(inst, seq, item)) return; // 过期渲染直接丢弃
body.replaceChildren(); /* ...真正写入... */
```

### 3.4 数据变化 → Notifier 刷新

订阅 `"item"`（和需要的类型如 `"annotation"`），回调里对所有活跃实例调 `onInit` 拿到的 `refresh()`（它内部走强制重渲染，绕过去重）。坑：**子条目（笔记/注释/附件）变化时 ids 是子条目 ID，annotation 的 delete 事件无法反查父条目**——此时直接刷新全部实例；item modify 则要向上追溯到 parentID 及其父。完整模式见骨架 `registerNotifier` / `onNotifierEvent`。

### 3.5 HTML 与图片

- 动态内容一律 `doc.createElement` + `textContent`（天然免净化）。需要插入富文本 HTML 时用参考实现 `annotations-notes-viewer/bootstrap.js` L470 的 `importSanitizedHTML`（DOMParser 解析 → 删危险标签/on* 属性/javascript: 协议 → importNode）。
- `item.getNotes()` 返回**笔记条目 ID 数组**，需再 `Zotero.Items.get(ids)` 取实体。
- 笔记内嵌图片：`data-attachment-key` → `Zotero.Items.getByLibraryAndKey(libraryID, key)` → `getFilePathAsync()` → `PathUtils.toFileURI(path)`。
- 注释缓存图：`Zotero.Annotations.hasCacheImage(ann)` 是 **async**；`Zotero.Annotations.getCacheImagePath({libraryID, key})` 是 **sync**。图片/墨迹注释无缓存图时可 `Zotero.PDFWorker.renderAttachmentAnnotations(attachmentID)` 批量生成。

## 4. 第四步（可并行）：面板中文文案 = FTL 双目录技巧

Zotero 用 Fluent 加载 `locale\<界面语言>\main.ftl`。要"永远显示中文"，把 **en-US 和 zh-CN 两份 main.ftl 写成完全相同的中文内容**（模板：`references/locale-template.ftl`）：

```ftl
mytool-header-main =
    .label = 我的面板
mytool-sidenav-main =
    .tooltiptext = 我的面板
```

- 键名与 bootstrap 里 `header.l10nID` / `sidenav.l10nID` 一一对应；header 用 `.label`，sidenav 用 `.tooltiptext`。
- 插件无 `default_locale`、无 `_locales/` 目录 → initAllLocales 不会报错（源码验证）。
- 文件无 BOM，UTF-8。

## 5. 第五步：build.ps1 打包（零依赖）

`references/build.ps1` 原样复制到插件文件夹即可，无需修改——它按**脚本所在目录名**命名 xpi。运行（执行策略默认会拦）：

```
powershell -NoProfile -ExecutionPolicy Bypass -File "<工作区>\<插件名>\build.ps1"
```

要点（已实证）：

- 用 `System.IO.Compression.ZipArchive` 逐条目写入；**manifest.json 必须是 zip 第一条目**；条目路径一律正斜杠。
- 排除 build.ps1、README.md、*.xpi。
- 编码铁律：**需要被 PS 5.1 读取的文件（build.ps1 自身）存 UTF-8 带 BOM**；**manifest.json 不带 BOM**（首字节 `7B`）。write 工具生成的文件要检查这两点。
- 验证文件内容用 `[System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)`；PS 5.1 控制台中文乱码只是显示问题。
- .NET ZipArchive 产物 nsIZipReader 完全接受（本项目已实证）；与其他打包工具的字节差异（UTF-8 位 0x0800、madeBy 高字节 OS 位）均良性，不必模仿。

## 6. 装前自检（每次构建后）

```powershell
$xpi = "<工作区>\<插件名>\<插件名>.xpi"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead($xpi)
"entries: " + $z.Entries.Count + "  first: " + $z.Entries[0].FullName   # first 必须 manifest.json
$m = $z.Entries[0]; $r = New-Object System.IO.StreamReader($m.Open(), [System.Text.Encoding]::UTF8)
$text = $r.ReadToEnd(); $r.Close(); $z.Dispose()
"first byte: " + $text[0]                                                # 必须是 { （无 BOM）
$m2 = [System.IO.File]::ReadAllBytes($xpi)[0..2] -join ' '               # xpi 首条目无关此行，忽略
$json = $text | ConvertFrom-Json                                          # JSON 必须合法
"manifest ok: " + $json.applications.zotero.id
```

四项判据：条目数正确、manifest.json 是第一条目、首字符 `{`（无 BOM）、JSON 可解析且三要素齐全。

## 7. 第六步：安装与验证

Zotero → 工具 → 插件 → 右上齿轮 → **Install Plugin From File** → 选 xpi。

成功判据：

1. 插件列表出现且无红色报错条目；
2. 选中一个文献条目，右侧面板出现新区块和 sidenav 按钮，文案是中文；
3. 切换条目内容跟随刷新；改动数据（如加笔记）后 1-2 秒内自动刷新（Notifier 生效）。

调试手段：以 `zotero.exe -ZoteroDebugText -ZoteroDebug` 启动看日志；Ctrl+Shift+J 开错误控制台；代码里 `Zotero.debug("...")` 输出到日志。

形态二的成功判据：右键合集/文库出现中文菜单项，点开后中间栏被覆盖式看板占满并出图；再次安装/升级后用 §11 循环覆盖。

## 8. 装不上？走排查链路（不要信弹窗）

弹窗「该插件可能与当前版本的 Zotero 不兼容」**是通用文案**——addon-install-disabled / blocked / failed 三种失败弹同一句，不可信。

按 `references/troubleshooting.md` 的完整链路走。最高频三死因，先查：

1. manifest 三要素（id / update_url / strict_max_version）缺一；
2. manifest.json 带 BOM 或不是 zip 第一条目；
3. paneID / l10nID / 图标路径对不上（这属于装上了但区块空白，查 Zotero 日志）。

## 9. 发布：update.json（源码验证的格式）

manifest 里的 `update_url` 指向的 JSON，用于"检查更新"。格式（AddonUpdateChecker.parseJSONManifest）：

```json
{
	"addons": {
		"<插件id，与 manifest 完全一致>": {
			"updates": [
				{
					"version": "1.0.1",
					"update_link": "https://github.com/<用户>/<仓库>/releases/download/v1.0.1/<插件名>.xpi",
					"update_hash": "sha256:<xpi 的 SHA-256 十六进制>",
					"applications": { "zotero": { "strict_min_version": "10.0" } }
				}
			]
		}
	}
}
```

- `version` 必需；`update_link` 必需（https）；`update_hash` 可选但推荐，格式必须是 `sha256:` 或 `sha512:` 前缀。
- `applications` 整个可省略（默认 minVersion 7.0 / maxVersion `*`）。
- 结构错误只导致"无可用更新"，静默不报错——发布后自行核对 GitHub release 地址可达。

## 10. 形态二：合集右键菜单 + 覆盖式看板（keyword-graph-board 实测）

不需要 locale/FTL：MenuManager 的 MenuData 不支持 label 字段，l10nID 又要求插件 FTL
经 jar: rootURI 加载成功（不可靠），所以菜单与看板文案全部在 bootstrap.js 里写死中文
（菜单 label 靠 onShowing setAttribute，看板靠 createElement + textContent），manifest 也不用
`default_locale`。参考实现里的 `locale/` 目录是无害遗留物。manifest 三要素与 MV2 要求与形态一完全一致（§2）。

### 10.1 菜单注册（Zotero.MenuManager.registerMenu）

```js
registeredMenuID = Zotero.MenuManager.registerMenu({
	menuID: MENU_ID,               // 自定义唯一 id
	pluginID: PLUGIN_ID,           // 填了它，禁用/卸载插件时菜单自动移除
	target: "main/library/collection",
	menus: [{
		menuType: "menuitem",
		icon: rootURI + "icons/menu-light.svg",   // 16×16
		darkIcon: rootURI + "icons/menu-dark.svg",
		onShowing: onMenuShowing,
		onCommand: onMenuCommand
	}]
});
```

- startup 里 `await Zotero.initializationPromise` 后注册；shutdown 里 `Zotero.MenuManager.unregisterMenu(registeredMenuID)`。
- **中文 label 必须在 onShowing 里写死**（实测坑）：collection 菜单链路（buildCollectionContextMenu）传给 MenuManager 的参数没有 event 字段，onShowing 由 popupshowing 钩子触发，此时 `ev.target` 是整个弹层——唯一可靠句柄是 **`context.menuElem`**（菜单项元素本身）。无条件 `el.setAttribute("label", "中文菜单名")`，不判断旧值；注册参数里写 label 不可靠。
- onCommand 拿到的 `context = { collectionTreeRows, tabType, tabSubType, tabID, menuElem }`；`row = context.collectionTreeRows[0]`。先过滤：`row.isFeed()` 早退，只放行 `isCollection()` / `isLibrary()`（群组文库也算 isLibrary）。`doc = ev.target.ownerDocument`。

### 10.2 覆盖式中间栏看板

- **挂载点**：`zotero-items-pane-container`。真机 omni.ja 实测为经典结构——没有 `<library-view>` 元素、没有 `getLibraryView` getter，`getCollectionTreeRows()` / `itemsView` 直接挂在 `win.ZoteroPane` 上。代码按新结构试探（`libraryView.getElement("zotero-items-pane-container")`，元素内部 id 带后缀必须走 `getElement`，不能直接 getElementById），失败回退 `libraryView = win.ZoteroPane` + `win.document.getElementById(...)`。两种都写。
- **覆盖**：保存 `container.style.position` → 置 `"relative"`；overlay `position:absolute; inset:0; z-index:1000; background:#fff`。关闭时 `prevPosition === null` 就 `style.removeProperty("position")`，否则赋回，再 `overlay.remove()`。
- **自动清理 watcher**：`setInterval` 800ms 检查 `win.closed` 和 `getCollectionTreeRows()` 里 rowID 是否还在，不在就 closeBoard（切合集/关窗自动退出）。**坑**：LibraryView 元素上没有 `collectionTreeRow` 属性（官方源码全走 `getCollectionTreeRows()`），直接读恒为 undefined，会把看板 0.8 秒内误关。
- **关闭清理清单**（每项独立 try/catch）：cancelAnimationFrame、clearInterval、removeEventListener("keydown", …, true)、恢复 position、`overlay.remove()`、把输入框当前值（含未回车）补存 Prefs。

### 10.3 每合集记忆（Zotero.Prefs）

```js
Zotero.Prefs.set("mytool.recent." + rowID, keywords.join("|"));
let saved = Zotero.Prefs.get("mytool.recent." + rowID);
```

- 键前缀必须带插件名；按 `collectionTreeRow.id` 分键，每个合集记住上次输入；打开看板时回填并直接出图。
- 关闭看板时再存一次（输入框改了没回车的也能记住）；「清空」时存空串也是有效状态。
- 换记忆键方案时不迁移旧键（旧键作废即可，别写迁移代码）。

### 10.4 采集条目与力导向 SVG（零依赖）

- 采集：`new Zotero.Search()` + `addCondition("collectionID","is",row.ref.id)` + `addCondition("recursive","true")` + `addCondition("noChildren","true")` → `s.search()` → `Zotero.Items.get(ids).filter(i => i.isRegularItem())`。文库行改用 `addCondition("libraryID","is",row.ref.libraryID)`。
- 关键词解析只认 `|` 分隔（兼容全角 `｜`），去重去空白，数量封顶（关键词 24、总节点 400，超限提示缩小范围）。
- 图形：`createElementNS("http://www.w3.org/2000/svg", ...)`（SVG 必须用 NS 版；普通 div 用 createElement）；动画 `win.requestAnimationFrame` 单步模拟：斥力 O(n²)（≤400 节点可接受，d²>360000 剪枝、重合随机扰动）+ 弹簧（rest≈130、k≈0.012）+ 向心 + 阻尼 + alpha 衰减到阈值停。关键词-文献连线保留；关键词间共现连线实测价值低已剪除，不要恢复。
- 交互：滚轮缩放、拖拽节点、悬停高亮、双击文献节点定位条目（`libraryView.itemsView.selectItem(node.itemID)`）。完整数据结构与参数见 `references/board-api.md`。

### 10.5 XHTML 坑（主窗口是 XHTML 文档，不是 XUL）

- `hidden` 属性会被元素自身 CSS 的 display 规则覆盖而失效（实测：提示层一直盖在图上挡鼠标事件）——显示/隐藏一律 `style.display = "flex" / "none"`。
- tooltip 用 `setAttribute("title", …)`；XHTML 没有 XUL 的 tooltiptext。
- `classList` / `style` 可正常用；样式用插件自己注入的 `<style>` + 独家 class 前缀（如 `kgb-`），别碰 Zotero 内建类名。
- 输入框保持单行 `<input type="text">`（textarea 方案实测撤回）；回车/失焦提交；解析函数兼容换行分隔无害。
- 可拖拽调高的区块（如标签统计条）：CSS `resize: vertical; min-height; max-height: 60vh; align-content: flex-start`，首次渲染后按内容定初始高；重算数据时**不要重建**该区块，否则用户拖过的尺寸丢失。

## 11. 覆盖安装迭代循环（改一轮装一轮）

插件装过一次后不再走 §7 手动安装，用循环覆盖（用户已授权 kill / 重启 zotero.exe）：

```powershell
# 1. 必须先杀：Zotero 运行时经 jar: 资源持有已装插件 xpi 的文件句柄（实测），
#    不杀直接覆盖必失败
Stop-Process -Name zotero -Force -ErrorAction SilentlyContinue
# 2. 打包
powershell -NoProfile -ExecutionPolicy Bypass -File "<工作区>\<插件名>\build.ps1"
# 3. 覆盖 profile 里的 xpi
Copy-Item "<工作区>\<插件名>\<插件名>.xpi" `
  "C:\Users\<用户>\AppData\Roaming\Zotero\Zotero\Profiles\<profile>\extensions\<插件id>.xpi" -Force
# 4. 启动
Start-Process "<Zotero 安装目录>\zotero.exe"
```

- **每轮改代码必须升 manifest version**（1.0.0 → 1.0.1 …），避免"装上了没生效"的误判。
- 验证：插件列表无红色报错、菜单/看板行为符合预期；装不上或行为异常走 §8 排查。

## 12. 真机自测循环：klog flag 门控

bootstrap.js 内置一个由 flag 文件门控的自测模块，每轮改动自动验证（完整命令与日志判读表见 `references/selftest-loop.md`）：

- **门控**：工作区根放 `kgb-selftest.flag` 才启用。运行时用 `Zotero.File.getContentsAsync` 探测（`Zotero.File` 没有 exists()，文件不存在时 reject，恰好当 false 用）。没有 flag = 纯正常用户行为。
- **klog 落盘**：日志写死到工作区根。坑：`Zotero.File.putContentsAsync` 不支持追加、且首次写可能延迟几十秒落盘——解法是全量快照整写 + 优先 `IOUtils.writeUTF8` 直写 + 5 秒 Promise.race 兜底 + 写链 writing/dirty 标志防并发乱序。
- **TestA**（启动 ~1.5s）：主窗口造 menupopup 走真实 popupshowing 链路，验证菜单 label 已写入且可见。**TestB**（启动 ~12s）：取当前选中 collectionTreeRow 直接调 onMenuCommand，填测试关键词 recompute，验证看板打开与节点渲染。
- **节奏**：启动后主线程忙 30-70 秒（实测 43 秒才跑 TestA），读日志要等够再读。
- **判读**：启动日志连 `startup:` 行都没有 = 插件根本没加载——先查 §11 的 xpi 是否覆盖成功，再在日志里搜 `SyntaxError`（无 node/python 时，启动日志就是语法检查器）。
- **纪律**：测完必删 flag，不留档；TestB 会把测试关键词写进该合集的 Prefs 记忆（污染一次，删 flag 后不再发生）。

## 13. 新插件检查清单

形态一（条目面板区块）：

1. [ ] 建文件夹，复制 references/ 四个模板 + icons
2. [ ] 全局替换占位符：插件名 / 插件id / paneID 前缀 / FTL 键名 / 图标文件名
3. [ ] manifest.json：三要素齐全、无 BOM（首字节 `7B`）
4. [ ] bootstrap.js：CONFIG 区改完；onRender 不 async；onAsyncRender 每个 await 后 isCurrentRender；onItemChange 不渲染
5. [ ] `powershell -NoProfile -ExecutionPolicy Bypass -File build.ps1`
6. [ ] §6 四项自检全过
7. [ ] 安装 + §7 三条成功判据
8. [ ] 装不上 → §8 / references/troubleshooting.md，不要信弹窗文案

形态二（右键菜单 + 覆盖式看板）另加：

9. [ ] MenuManager.registerMenu 注册 + onShowing 写死中文 label（§10.1）
10. [ ] 挂载点双结构兼容；position 保存/恢复；关闭清理清单逐项 try/catch（§10.2）
11. [ ] Zotero.Prefs 每合集记忆 + 关闭时补存（§10.3）
12. [ ] SVG 一律 createElementNS；显隐用 style.display 不用 hidden（§10.5）
13. [ ] 覆盖安装走 §11 循环，每轮升版本号
14. [ ] 需要自动化验证时接 klog 自测（§12），测完删 flag
