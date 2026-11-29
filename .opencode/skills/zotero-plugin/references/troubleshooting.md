# Zotero 10 插件安装失败排查指南（源码行号对照）

> 行号来自解包后的平台源码。解包命令（`-C dest` 写在成员名之前）：
>
> ```
> tar -xf "<Zotero安装目录>\omni.ja" -C <解包目录>          # 平台层：modules/
> tar -xf "<Zotero安装目录>\app\omni.ja" -C <解包目录>      # 应用层：chrome/content/zotero/
> ```

## 0. 铁律：弹窗文案不可信

「**该插件可能与当前版本的 Zotero 不兼容**」是通用文案——`addon-install-disabled` / `addon-install-blocked` / `addon-install-failed` 三种失败在 standalone.js 走同一分支弹同一句（L1168-1184；zh-CN 文案在 zotero.properties）。弹窗只说明"失败了"，不说明原因。

## 1. 三分支定位失败阶段

先查 profile（`C:\Users\<用户>\AppData\Roaming\Zotero\Zotero\Profiles\<profile>\`）里的 `extensions.json`，搜插件 id：

### 分支 A：extensions.json 里**无痕迹** → 失败发生在写库之前（zip 读取 / manifest 解析阶段）

按 §2、§3 逐项检查。这是最高频分支，死因 90% 在 manifest。

### 分支 B：extensions.json **有痕迹**但显示 disabled / 不兼容

- Zotero 10 **强制严格兼容**：XPIInstall.sys.mjs 写死 strictCompatibility（L507），与任何 pref 无关。
- 但兼容性判断很难真失败——`Services.vc.compare` 语义正常。先回头核对 §2 的版本号写法（`strict_min_version` 含 `*` 会直接 throw，XPIInstall.sys.mjs L495-497）。
- `prefs.js` 搜 `xpinstall` / `checkCompatibility`：一般无需干预。
- 签名不会被拒：签名分支被 `mustSign()` 门控（XPIDatabase.sys.mjs L2655+ 的 `isUsableAddon`；AddonSettings.sys.mjs REQUIRE_SIGNING = MOZ_REQUIRE_SIGNING = false），未签名 xpi 合法。

### 分支 C：装上了但区块空白/不出现

不是安装问题，是运行时问题，按 §5 查。

## 2. manifest 校验规则（分支 A 首查清单）

按顺序核对，全部来自源码：

1. **`applications.zotero` 三要素**：`id` / `update_url` / `strict_max_version`——缺任一即 manifestError（Extension.sys.mjs L1874-1883 的 Zotero 补丁检查）。**这是实测最高频死因**。
2. manifestError 会 push 进 errors（Extension.sys.mjs L1040-1056），errors 非空时 loadManifestFromWebManifest 抛 "Extension is invalid"（XPIInstall.sys.mjs L481-487）→ ERROR_CORRUPT_FILE。
3. **必须 MV2 + `applications.zotero`**，不要 `browser_specific_settings`（Zotero 10 在读取 zotero 字段前将其置空）。
4. `strict_min_version` **不允许含 `*`**（直接 throw，XPIInstall.sys.mjs L495-497）；`strict_max_version` 允许 `10.*`（Services.vc 把 `*` 当无穷大）。
5. id 格式必须是 `名字@域`（如 `my-tool@example.com`）。
6. JSON 语法合法、UTF-8 **无 BOM**（首字节 `7B`）。
7. 不要写顶层 `min_version`（已废弃）；`icons` 缺失没事（按 `{}` 处理）。
8. 无 `default_locale` 且无 `_locales/` 目录时 initAllLocales **不报错**（两者都没有则跳过）——FTL 双目录技巧合法。
9. 其余 manifestError 触发条件（hidden+browser_action、geckoProfiler、特权权限、experiment_apis、字典路径）普通插件不涉及，可忽略。

## 3. zip 层检查（分支 A 次查清单）

- **manifest.json 必须是 zip 第一条目**（构建脚本用 Sort 保证，见 build.ps1）。
- 条目路径必须正斜杠。
- 文件编码：manifest.json 无 BOM；build.ps1 本身要 UTF-8 带 BOM（PS 5.1 读取）。
- 构建工具：.NET ZipArchive 产物 nsIZipReader 完全接受（本项目已实证）。通用位标志 UTF-8 位（0x0800）、madeBy 高字节 OS 位差异均良性。
- 快速验证命令见 SKILL.md §6。

## 4. 仍无定论：看真实日志

1. 以调试参数启动后重装，日志里有真实异常（含 additionalErrors）：
   ```
   zotero.exe -ZoteroDebugText -ZoteroDebug
   ```
2. 错误控制台：Ctrl+Shift+J。
3. 对照法：与已装成功插件的 manifest 逐字段对比（profile `extensions\` 下的 xpi 样本）。

## 5. 运行时问题（分支 C）：装上了但区块不出现

| 症状 | 死因 | 修法 |
|---|---|---|
| 区块和 sidenav 都没有 | `pluginID` 没填 / 注册返回了 false | 看 Zotero 日志里的 warn（registerSection 失败不抛异常只 warn）；确认 `Zotero.ItemPaneManager.registerSection` 返回值 |
| 区块有但标题是键名（如 `mytool-header-main`）或空白 | FTL 键对不上 / locale 文件没打进 xpi | l10nID 与 FTL 键逐字核对；解包 xpi 确认 `locale\en-US\main.ftl` 存在 |
| 图标不显示 | 路径错 / 文件没打包 | `rootURI + "icons/xxx.svg"` 拼出来的名字与 xpi 内条目一致；header 16×16、sidenav 20×20 |
| 切条目内容不刷新 | 没接 Notifier（渲染按 `[tabID, item.id]` 去重）| 见 itempane-api.md §3，Notifier 回调里调 `refresh()` |
| 内容偶尔串台（A 条目内容显示在 B）| 异步渲染竞态 | onAsyncRender 每个 await 后 `isCurrentRender` 校验 |
| 报某 API 不是函数 | 版本差异 | 用解包源码核对该 API 是否存在于 Zotero 10 |

## 6. 源码对照速查表

| 文件 | 关键内容 | 行号 |
|---|---|---|
| `modules/Extension.sys.mjs` | Zotero 必需字段检查（id/update_url/strict_max_version）| L1874-1883 |
| 同上 | ExtensionData.parseManifest 起点 | L1833 起 |
| 同上 | manifestError → errors.push | L1040-1056 |
| 同上 | initAllLocales（default_locale 与 _locales/ 不匹配才报错）| — |
| `modules/addons/XPIInstall.sys.mjs` | loadManifestFromWebManifest；errors 非空抛 "Extension is invalid" | L453-607（抛点 L481-487）|
| 同上 | strict_min_version 含 `*` 直接 throw | L495-497 |
| 同上 | strictCompatibility 强制开启 | L507 |
| 同上 | Install.loadManifest；全部 ERROR_CORRUPT_FILE 抛点 | L1577-1759（L1582/L1594/L1604/L1666/L1710）|
| `modules/addons/XPIDatabase.sys.mjs` | isUsableAddon；mustSign 依赖 AddonSettings（Zotero 为 false）；targetApplication 只认 `zotero@zotero.org` | L2655+ |
| `modules/addons/AddonSettings.sys.mjs` | REQUIRE_SIGNING = MOZ_REQUIRE_SIGNING = false | — |
| `chrome/content/zotero/standalone/standalone.js` | 安装弹窗监听与通用文案分支 | L1168-1184 |
