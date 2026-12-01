# 注释与笔记查看器（Annotations & Notes Viewer）

Zotero 7 插件：在条目面板右侧添加「**注释**」与「**笔记**」两个自定义区块，点击任意文献即可查看其 PDF 注释与子笔记全文。

## 功能

### 注释区块
- 常规文献：聚合所有子附件（PDF 等）的注释，多附件时按附件标题分组
- 文件附件：显示附件自身的注释
- 每条注释显示：颜色圆点、中文类型名（高亮 / 下划线 / 笔记 / 图片 / 墨迹）、页码、引文原文、「我的注释」内容
- 图片 / 墨迹注释自动渲染缓存图（缺失时调用 PDFWorker 批量生成）
- 按 `annotationSortIndex` 排序，与阅读器内顺序一致
- **复制**：行内「复制」按钮，复制「我的注释」（剥离 HTML），无评论时复制引文
- **跳转**：点击注释行在阅读器中打开该 PDF 并定位到批注位置
- **大纲分节**：依据 PDF 书签大纲分节显示，节头可展开 / 收起（折叠状态跨刷新记忆）；无大纲或解析失败时自动退化为平铺

### 笔记区块
- 常规文献与附件：显示全部子笔记的标题与全文（HTML 净化后渲染）
- 笔记内嵌图片自动解析为对应附件文件；网络图片保留；其他图片显示 `[图片]` 占位

### 通用
- 两个区块各占一个左侧导航（sidenav）按钮，可拖动排序
- **固定面板**使用 Zotero 内置机制：双击 sidenav 按钮，或右键 → 「固定面板」
- 切换文献时区块自动更新；注释 / 笔记 / 附件变化时通过 Notifier 自动刷新
- 不适用的条目类型自动隐藏（如笔记条目）
- 区块头部与 sidenav 文案固定中文，不随界面语言变化

## 环境要求

- Zotero 7.0+（开发验证环境：Zotero 10.0.8 / Firefox 140 ESR，安装于 `D:\zotero`）
- Windows PowerShell 5.1+（仅打包需要）

## 打包

```powershell
cd D:\zotero_plugin_maker\annotations-notes-viewer
.\build.ps1
```

生成 `annotations-notes-viewer.xpi`。打包排除 `build.ps1`、`README.md` 与已有 `.xpi`；zip 条目路径强制使用正斜杠；`manifest.json` 为第一个条目。

## 安装

方式一（推荐）：Zotero 菜单 → 工具 → 插件 → 右上角齿轮 → 「Install Plugin From File…」→ 选择 `.xpi` → 重启 Zotero。

方式二：将 `.xpi` 复制到 profile 的 `extensions\` 目录（文件名保持 `.xpi`）→ 重启 Zotero。

## 目录结构

```
annotations-notes-viewer/
├── manifest.json            # MV2 清单（applications.zotero）
├── bootstrap.js             # 插件入口：注册区块、Notifier 刷新、渲染逻辑
├── build.ps1                # 打包脚本
├── README.md
├── locale/
│   ├── zh-CN/main.ftl       # 区块标题与 sidenav 提示（中文）
│   └── en-US/main.ftl       # fallback，内容同为中文
└── icons/                   # 8 个 SVG：header 16px / sidenav 20px × 亮暗主题
    ├── annotations-light.svg  / annotations-dark.svg
    ├── annotations-sidenav-light.svg / annotations-sidenav-dark.svg
    ├── notes-light.svg        / notes-dark.svg
    └── notes-sidenav-light.svg       / notes-sidenav-dark.svg
```

## 技术要点

- 通过 `Zotero.ItemPaneManager.registerSection` 注册两个自定义区块（`annotations-viewer` / `notes-viewer`），`shutdown` 时 `unregisterSection` 释放
- 同步 `onRender` 只负责清空 body、置「加载中…」与 `setEnabled`；数据获取与渲染放在异步 `onAsyncRender`
- `refresh` 仅在 `onInit` 的 props 中提供，故 `onInit` 时按 `body` 元素记入 Map，Notifier 事件据此调用 `refresh()`
- render / asyncRender 以 `[tabID, item.id]` 去重自动重跑，切换文献无需插件干预
- 笔记 HTML 经 DOMParser 净化（移除危险标签 / `on*` 属性 / `javascript:` 链接）后 `importNode` 注入
- 序号（seq）机制丢弃等待期间过期的异步渲染结果
