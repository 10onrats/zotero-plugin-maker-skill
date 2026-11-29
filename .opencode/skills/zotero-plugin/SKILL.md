---
name: Zotero 插件制作
description: 从零制作、打包、安装、调试、发布 Zotero 10 插件的完整教程（manifest 三要素、bootstrap.js 条目面板 registerSection、渲染去重、Notifier 刷新、build.ps1 零依赖打包、xpi 安装失败/"不兼容"弹窗排查链路、update.json 发布）。在本工作区新建或修改 Zotero 插件、遇到 xpi 装不上、或需要条目面板/通知等 API 时使用。
---

# Zotero 10 插件制作完整教程（D:\zotero_plugin_maker）

完整可运行的参考实现：`annotations-notes-viewer/`（条目面板右侧「注释」「笔记」两个独立区块 + 独立 sidenav 按钮，已实证安装进 Zotero 10）。做任何新插件都按本文脉络走，细节 API 与模板在 `references/`。

**模板与参考文件索引：**

| 文件 | 用途 |
|---|---|
| `references/manifest-template.json` | manifest 模板（UTF-8 无 BOM，替换占位符即可用）|
| `references/bootstrap-skeleton.js` | bootstrap.js 完整骨架（生命周期 + 注册 + 渲染去重 + Notifier，改 CONFIG 区即可用）|
| `references/locale-template.ftl` | FTL 文案模板（固定中文技巧）|
| `references/build.ps1` | 打包脚本（UTF-8 带 BOM；按脚本所在目录名命名 xpi；纯 PowerShell 零依赖，可直接复用）|
| `references/itempane-api.md` | registerSection 完整契约（源码级：全部钩子 props、渲染去重机制、Do/Don't、行号）|
| `references/troubleshooting.md` | 安装失败全链路排查（含源码行号表、debug 启动参数）|

## 0. 硬性约束（本项目约定，任何插件都要遵守）

- 每个插件一个子文件夹 `D:\zotero_plugin_maker\<插件名>\`，构建产物 xpi 输出在插件文件夹内。
- **安装任何软件或第三方库前必须先询问用户。** 构建只用纯 PowerShell + .NET（零依赖）。
- 面板文案固定中文，不随 Zotero 界面语言变化（实现技巧见 §4）。
- 固定交互只用 Zotero 内置方式：双击 sidenav 按钮固定区块、右键菜单。**不写长按手势代码**。

## 1. 第一步：新建插件文件夹

最小可安装结构（只含前四个文件即可安装；icons/ 区块图标建议保留）：

```
D:\zotero_plugin_maker\<插件名>\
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
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\zotero_plugin_maker\<插件名>\build.ps1"
```

要点（已实证）：

- 用 `System.IO.Compression.ZipArchive` 逐条目写入；**manifest.json 必须是 zip 第一条目**；条目路径一律正斜杠。
- 排除 build.ps1、README.md、*.xpi。
- 编码铁律：**需要被 PS 5.1 读取的文件（build.ps1 自身）存 UTF-8 带 BOM**；**manifest.json 不带 BOM**（首字节 `7B`）。write 工具生成的文件要检查这两点。
- 验证文件内容用 `[System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)`；PS 5.1 控制台中文乱码只是显示问题。
- .NET ZipArchive 产物 nsIZipReader 完全接受（本项目已实证）；与其他打包工具的字节差异（UTF-8 位 0x0800、madeBy 高字节 OS 位）均良性，不必模仿。

## 6. 装前自检（每次构建后）

```powershell
$xpi = "D:\zotero_plugin_maker\<插件名>\<插件名>.xpi"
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

## 10. 新插件检查清单

1. [ ] 建文件夹，复制 references/ 四个模板 + icons
2. [ ] 全局替换占位符：插件名 / 插件id / paneID 前缀 / FTL 键名 / 图标文件名
3. [ ] manifest.json：三要素齐全、无 BOM（首字节 `7B`）
4. [ ] bootstrap.js：CONFIG 区改完；onRender 不 async；onAsyncRender 每个 await 后 isCurrentRender；onItemChange 不渲染
5. [ ] `powershell -NoProfile -ExecutionPolicy Bypass -File build.ps1`
6. [ ] §6 四项自检全过
7. [ ] 安装 + §7 三条成功判据
8. [ ] 装不上 → §8 / references/troubleshooting.md，不要信弹窗文案
