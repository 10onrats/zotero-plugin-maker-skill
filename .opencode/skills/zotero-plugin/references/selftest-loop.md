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

## 4. annotations-notes-viewer 实测增补（2026-12-02，Zotero 10.0.8 / fx140）

### 4.1 定型安装协议（每轮固定顺序，比 §1 多了三处防呆）

```powershell
# 0) 杀干净 + 确认真死了（Zotero 主进程 + 2 子进程共 3 个）
Get-Process zotero -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 3
(Get-Process zotero -ErrorAction SilentlyContinue) -ne $null   # 必须为 False

# 1) 打包（先升 manifest version）
powershell -NoProfile -ExecutionPolicy Bypass -File "$ws\<插件>\build.ps1"

# 2) 覆盖 xpi：目标偶发被占用（jar 句柄释放有延迟），先删再拷，拷完验字节数
Remove-Item $dest -Force -ErrorAction SilentlyContinue
Copy-Item $xpi $dest -Force
(Get-Item $dest).Length        # 必须与新打的 xpi 一致

# 3) 删 addonStartup.json.lz4 强制启动重建（务必在 Zotero 未运行时删）
Remove-Item "<profile>\addonStartup.json.lz4" -Force -ErrorAction SilentlyContinue

# 4) 清旧观测文件 + 建 flag
Remove-Item "$ws\*-selftest.log", "$ws\*-out.log", "$ws\*-err.log" -Force -ErrorAction SilentlyContinue
Set-Content "$ws\<插件>-selftest.flag" "run" -Encoding ascii

# 5) stdout/stderr 重定向启动（文件名带插件前缀，与第 4 步通配对齐，
#    且被 .gitignore 的 annv-* 覆盖，不会误入 git）
Start-Process "<Zotero 安装目录>\zotero.exe" -WorkingDirectory "<Zotero 安装目录>" `
  -RedirectStandardOutput "$ws\<插件>-out.log" -RedirectStandardError "$ws\<插件>-err.log"

# 6) 等 65s → 读日志判读（乱码是控制台显示问题，文件本身 UTF-8）
Start-Sleep -Seconds 65
Get-Content "$ws\<插件>-selftest.log" -Encoding UTF8
```

配套 prefs.js 三行（一次性配置）：

```js
user_pref("browser.dom.window.dump.enabled", true);   // Zotero.debug 输出落到 stdout
user_pref("extensions.zotero.debug.log", true);       // Zotero 自身 debug 开关
user_pref("extensions.autoDisableScopes", 0);         // 手工拷进 extensions/ 的 xpi 不被判禁用
```

### 4.2 三大坑（全部实测踩过）

1. **旧实例没死透 → 假象「全部没生效」**。第二实例会被 profile 锁挡掉直接退出：stdout 0 字节、
   extensions.json 不刷新、无自测日志，而**旧实例的窗口还开着**，极易误判成「插件没加载 / 换 xpi
   失败」。判别法：`Get-Process zotero | Format-Table Id, StartTime, MainWindowTitle -AutoSize`，
   **看 StartTime 是否是本次启动时间**；两个子进程 MainWindowTitle 为空是正常的。
   无自测日志时先消歧：没加载 / startup 中断 / await 挂起（见 §4.3）。
2. **addonStartup.json.lz4 不删 → 新 xpi 不立即应用**。XPIProvider 是二段式：覆盖 xpi 后本轮启动
   仍可能跑旧版本（extensions.json 里的 version 不变），删掉该文件强制启动时重建最稳。
   （拷进 extensions/ 的 xpi 属 foreignInstall，`extensions.autoDisableScopes=0` 缺了会被启动即禁用。）
3. **观测通道 = debug.log + stdout 重定向**。§4.1 三行 pref + `-RedirectStandardOutput/Error` 后，
   全部 Zotero.debug 落 stdout 文件，插件 startup 抛错连堆栈都在里面——无 node 环境下这就是最强
   真机观测（比截屏可靠）。控制台显示的 GBK 乱码无害，文件是 UTF-8，用 `Get-Content -Encoding UTF8` 读。

### 4.3 自测代码设计教训

- **首个 klog 必须在第一个 await 之前**：startup 里某个 await 一旦挂起/抛错就一行日志都没有，
  「无日志」分不清是没加载、startup 中断还是 await 挂起。定型结构：flag 探测 → 立即
  `klog("startup")` → 主窗口 `readyState` klog → 再逐项跑测试。
- **关键 await 加超时兜底**：自测里任何 await（如 worker ping）都应 `Promise.race` 一个 15-20s
  超时写 `klog(..., false, "…超时")`，保证任何情况下日志有结论。
- **数据 API 先验后用**：`Zotero.Search` 的 `contentType` 条件在 Zotero 10 抛
  `Invalid condition 'contentType' in hasOperator()`；`Zotero.Items.getAll` 第二参是 onlyTopLevel
  不是类型过滤，附件是子条目要传 `false`（详见 references/itempane-api.md §6）。跑错 API 会误报
  「库空」，把功能问题掩盖成环境问题。
- **手工动 extensions.json**：用 `ReadAllText`/`WriteAllText` 保持 UTF-8（PS5.1
  `ConvertFrom-Json` 按 ANSI 读，中文字段全坏），改前先备份，且只在 Zotero 关闭时动。
- **无 node 的语法检查**：Chrome headless 两层验——外层 bootstrap.js 用「XHR 读源码 → 动态插
  script → window.onerror」抓语法错；内嵌 worker 源码字符串运行时才解析，另用
  `new Function(workerSource)` 单独验（详见 references/itempane-api.md §7 末尾）。
- **滚到底断言要循环到收敛**：单发 `scrollTop = scrollHeight` 后读回会「滚不到底」——平台
  scrollToPane 会经 `--min-scroll-height`（itemPaneContainerBase 的 `_makeSpaceForPane`）在
  容器尾部追加 `offsetTop + 容器高` 的空白且**只增不减**（棘轮），叠加布局稳定期内容还会继续
  长高。正确做法：循环「设 scrollTop → 等 250ms → scrollTop 不再变化才收敛」，再判
  `scrollHeight - clientHeight - scrollTop ≤ 2`。
- **「显示不全」先测几何再改代码**：1.1.14/1.1.15 排查结论——内容滚不到 ≠ 裁剪；真正截断只有
  一处（组标题 `nowrap + ellipsis`，长英文大纲标题被省略号吃掉），改成
  `overflow-wrap: break-word; white-space: normal` 后三档缩放全零截断。诊断块套路：逐区块测
  `--open-height`/max-height/scrollHeight vs clientHeight、深扫 overflow≠visible 的内部元素、
  每档缩放静置 1.6s 看 scrollHeight 是否仍在漂。
