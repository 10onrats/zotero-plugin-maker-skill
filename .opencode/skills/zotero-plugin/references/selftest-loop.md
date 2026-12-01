# klog flag 门控真机自测循环（keyword-graph-board 实测）

> 目的：改一轮代码 → 自动打包覆盖 → 重启 → 自动跑 TestA/TestB → 读日志判结果，
> 全程不需要人手点菜单。前置条件：用户已授权 kill / 重启 zotero.exe。
> flag 是总闸：工作区根没有 flag 文件时，自测代码零行为（连日志都不写），纯正常用户行为。

## 0. 插件侧需要的三样东西

```js
var KLOG_PATH  = "<工作区根>\\kgb-selftest.log";   // 日志写死到工作区根
var KLOG_FLAG  = "<工作区根>\\kgb-selftest.flag";  // 自测总闸
```

1. **门控探测**（setupSelfTest 开头，L1408-1423）：`Zotero.File` 没有 `exists()`——
   用 `Zotero.File.getContentsAsync(KLOG_FLAG)` 探测，文件不存在时 reject，恰好当 false 用。
   没 flag 直接 return，一行日志都不留。
2. **klog 落盘**（L100-144）三个坑全踩过：
   - `Zotero.File.putContentsAsync` **不支持追加** → 内存攒全量快照，每次整写；
   - 首次写可能**延迟几十秒落盘** → 优先 `IOUtils.writeUTF8` 直写，并 5 秒 `Promise.race` 兜底；
   - 并发写会乱序 → `klogWriting` / `klogDirty` 写链标志，写完发现 dirty 再来一轮。
3. **TestA（启动 ~1.5s）**：主窗口造一个 menupopup，走真实 updateMenuPopup + popupshowing
   钩子链路（与 buildCollectionContextMenu 的参数形状一致），读菜单项 label 验证「中文
   label 已写入且可见」。
   **TestB（启动 ~12s）**：取当前选中的 collectionTreeRow 直接调 onMenuCommand 打开看板，
   再用条目标签填测试关键词并 recompute，验证看板打开、节点渲染。
   主窗口未就绪就 setTimeout 重试。

## 1. 完整 PowerShell 循环（一轮自测 = 八步）

```powershell
$ws   = "<工作区根>"        # 例：D:\zotero_plugin_maker
$xpi  = "$ws\<插件名>\<插件名>.xpi"
$dest = "C:\Users\<用户>\AppData\Roaming\Zotero\Zotero\Profiles\<profile>\extensions\<插件id>.xpi"

# 1. 杀 Zotero：运行时经 jar: 资源持有已装 xpi 的句柄，不杀覆盖必失败（SKILL.md §11）
Stop-Process -Name zotero -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 800

# 2. 打包（记得先升 manifest version）
powershell -NoProfile -ExecutionPolicy Bypass -File "$ws\keyword-graph-board\build.ps1"

# 3. 覆盖 profile 里的 xpi
Copy-Item $xpi $dest -Force

# 4. 删旧日志
Remove-Item "$ws\kgb-selftest.log" -ErrorAction SilentlyContinue

# 5. 建 flag（内容随意，存在即启用）
Set-Content -Path "$ws\kgb-selftest.flag" -Value "1" -NoNewline

# 6. 启动
Start-Process "<Zotero 安装目录>\zotero.exe"

# 7. 等主线程忙完：启动后主线程忙 30-70 秒（实测 43 秒才跑 TestA），宁可多等
Start-Sleep -Seconds 60

# 8. 读日志
Get-Content "$ws\kgb-selftest.log"
```

## 2. 日志判读表

| 看什么 | 判读 |
|---|---|
| 连 `startup: rootURI=…` 都没有 | 插件**根本没加载**：先查步骤 1/3 是否真的杀掉并覆盖（比 xpi 大小/时间戳），再在 Zotero 日志（`-ZoteroDebugText -ZoteroDebug`）里搜 `SyntaxError`——**无 node/python 时启动日志就是语法检查器**，bootstrap.js 一处语法错误整个插件不加载 |
| `registerMenu: 注册成功 registeredMenuID=…` | 菜单注册 OK；显示"没有 Zotero.MenuManager"= 注册太早，没等 initializationPromise |
| `TestA: 结果=通过（label 已写入且可见）` | 菜单链路 OK；`失败——项被隐藏` = onShowing 没把 label 写上 |
| `onMenuCommand: libraryView=ZoteroPane(经典结构)` | 挂载点走了经典结构（本机预期）；`早退——…` 行说明 row 过滤或容器解析失败 |
| `collectItems: rowID=…, 搜索命中=N, 常规条目=M` | 条目采集 OK，N 应等于合集内条目数 |
| `recompute: 关键词=…, kwNodes=…, itemNodes=…, links=…` | 建图 OK；关键词=0 说明输入没传进 recompute |
| `TestB: 看板已打开, overlay=在` | 看板渲染 OK，overlay 已挂到容器 |
| 整个文件没有期望行 | 主线程还没忙完——再等 30 秒重读，别急着判失败 |

## 3. 测后纪律

1. **必删 flag**：`Remove-Item "$ws\kgb-selftest.flag"`。不删的话，用户每次重启都会跑
   TestA/TestB。
2. TestB 会把 40 字符测试串写进当前合集的 Prefs 记忆（`recompute` 每次都存）——污染一次；
   删 flag 后不再发生，不用手工清（下次在该合集正常输入会覆盖）。
3. 日志文件留着无妨（下次循环步骤 4 会删）；PDF 与 `*.xpi` 不进 git。
4. 发布版里 setupSelfTest 可整体删除；保留也无害（flag 门控 + 路径写死本机，换机器即静默）。
