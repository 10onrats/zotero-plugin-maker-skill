# Zotero 10 插件制作工作区

本仓库包含两部分：

| 目录 | 内容 |
|---|---|
| `.opencode/skills/zotero-plugin/` | **OpenCode Skill：Zotero 10 插件制作完整教程**——从零制作、打包、安装、调试、发布的端到端流程，附可直接复制的模板 |
| `annotations-notes-viewer/` | **示例插件**：条目面板右侧「注释」「笔记」两个独立区块 + 独立 sidenav 按钮，已实证安装进 Zotero 10 |

## OpenCode Skill 教程

`.opencode/skills/zotero-plugin/` 是一个 [OpenCode](https://opencode.ai) 的自定义 skill。把它复制到你自己项目的 `.opencode/skills/` 目录下，OpenCode 会自动发现并注册；之后对 agent 说「新建一个 Zotero 插件」或「我的 xpi 装不上」，它就会按教程脉络执行。

```
.opencode/skills/zotero-plugin/
├── SKILL.md                       主教程：六步流程（建文件夹 → manifest → bootstrap → 打包 → 自检 → 安装验证）
└── references/
    ├── manifest-template.json     manifest 模板（UTF-8 无 BOM）
    ├── bootstrap-skeleton.js      bootstrap.js 完整骨架（生命周期 + 渲染去重 + Notifier）
    ├── locale-template.ftl        FTL 文案模板（固定中文技巧）
    ├── build.ps1                  纯 PowerShell 零依赖打包脚本
    ├── itempane-api.md            registerSection 完整契约（源码级核对，含行号）
    └── troubleshooting.md         安装失败全链路排查指南
```

教程内容全部对照 Zotero 10 平台源码（omni.ja 解包）逐条核实，包括：

- `applications.zotero` 三要素（`id` / `update_url` / `strict_max_version`）缺一即拒装；
- 渲染按 `[tabID, item.id]` 去重——数据变化要靠 Notifier + `refresh()`；
- `onAsyncRender` 的过期渲染竞态与 seq + itemID 双校验方案；
- FTL 双目录技巧（en-US / zh-CN 同内容实现固定中文）；
- 「不兼容」弹窗是通用文案不可信——真实死因排查链路见 `references/troubleshooting.md`。

## 示例插件 annotations-notes-viewer

在选中文献条目的右侧面板显示「注释」「笔记」两个独立区块：列出全部注释（含图片预览）与全部笔记（渲染富文本），子条目变化时自动刷新。

```powershell
# 构建
powershell -NoProfile -ExecutionPolicy Bypass -File annotations-notes-viewer\build.ps1
# 产物：annotations-notes-viewer\annotations-notes-viewer.xpi
```

安装：Zotero → 工具 → 插件 → 右上齿轮 → Install Plugin From File → 选择 xpi。

需要 `strict_min_version: 10.0`（Zotero 10 / Firefox 128 ESR 平台）。

## 环境要求

- Windows + PowerShell 5.1（打包零第三方依赖）
- 文件编码铁律：`manifest.json` / `bootstrap.js` 无 BOM；`build.ps1` 带 UTF-8 BOM
