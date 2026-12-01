# Insert tags（abstract-tagger）设计方案

> 目标：在 Zotero 10 中，根据文献摘要自动提炼标签并**批量直接写入**，支持「选中条目」和「整个分类」两种范围，内置「大模型 API」和「本地规则」双引擎。

## 1. 用户交互设计

### 1.1 条目右键菜单（target: `main/library/item`）

```
摘要打标签 ▸
   ├─ 开始打标签（使用当前引擎）
   ├─ 使用大模型打标签
   ├─ 使用本地规则打标签
   └─ 打开设置…
```

### 1.2 分类右键菜单（target: `main/library/collection`）

```
摘要打标签（整个分类）▸
   ├─ 开始打标签（使用当前引擎）
   ├─ 使用大模型打标签
   └─ 使用本地规则打标签
```

递归收集分类及其全部子分类下的**常规条目**（`item.isRegularItem()`，排除附件/笔记/注释）。

### 1.3 执行流程（直接应用，无预览窗口）

1. 收集条目 → 过滤：无摘要的跳过、**已有标签数 ≥ 阈值（默认 2，可设 0=不跳过）的跳过**
2. 弹轻量确认框：「将对 N 个条目打标签（另有 M 个将被跳过）。继续？」（设置里可关）
3. 右下角 `Zotero.ProgressWindow` 显示实时进度（第 x/N 条）
4. 每条：生成 3~5 个标签 → 与已有标签**大小写不敏感去重** → `item.addTag()` → 事务保存
5. 结束统计：「成功 X · 跳过 Y（无摘要 A / 标签已够 B / 失败 C）」，3 秒自动关闭
6. 单条失败不中断批次；LLM 鉴权失败（401/403）时中止并提示检查 Key

## 2. 双引擎设计

### 2.1 大模型引擎（默认）

- **接口**：OpenAI 兼容的 `POST {baseURL}/chat/completions`，用 `Zotero.HTTP.request()` 发起
- 预设适配：DeepSeek、OpenAI、Moonshot、Ollama（`http://localhost:11434/v1`，Key 填 `ollama`）等，用户只填 Base URL + Key + 模型名
- **并发**：同时 2 路（可调），避免打爆免费额度；单条超时 30s，失败自动重试 1 次
- **默认提示词**（可在设置中自定义，含 `{abstract}` 与 `{maxTags}` 占位符）：

```
你是学术文献标引助手。阅读以下文献摘要，提炼不超过 {maxTags} 个主题标签：
- 优先使用中文学科通用术语（如：深度学习、气候变迁、Meta 分析）
- 每个标签 2~10 个字，不加序号和 # 号
- 标签之间用中文逗号分隔，只输出标签本身，不要任何解释或前言
摘要：{abstract}
```

- **解析**：剥掉 ``` 代码围栏 → 若是 JSON 数组直接用 → 否则按 `，,、;` 和换行切分 → 清洗（去空、截断到 30 字、去重、取前 maxTags 个）
- 标签语言选项：跟随摘要（默认）/ 强制中文 / 强制英文（通过追加到提示词实现）

### 2.2 本地规则引擎（零网络、零成本）

两个子策略：

**a) 词典匹配（精准，推荐日常用）**
- 设置面板里维护规则表，一行一条，格式直观：`标签 = 关键词1, 关键词2, CNN`
- 在 标题+摘要 中做大小写不敏感的子串匹配，命中任意关键词 → 写入该标签
- 规则以 JSON 存于偏好 `local.rules`，面板负责序列化/反序列化

**b) 词频统计（兜底，无词典时用）**
- 中文：2~4 字 n-gram 滑窗 + 内置中文停用词 → 按出现频次排序
- 英文：分词 → 去停用词 → 词频排序
- 取前 N 个（默认 4）作为标签，合并标题中的高频词优先
- ⚠️ 局限（诚实说明）：n-gram 可能切出「深度学」这类半截词，属于可接受的兜底质量；追求质量请用大模型引擎或词典匹配

引擎选择存于偏好 `engine`（`llm` | `dict` | `freq`），右键菜单三个入口只是临时指定本次用哪个。

## 3. 技术要点（API 已对照 Zotero 源码核实）

### 3.1 菜单注册 — `Zotero.MenuManager`（Zotero 8+ 正式 API）

源码 `menuManager.js` 的关键契约：

- `registerMenu({ menuID, pluginID, target, menus })`，顶层**必须传 `menus` 数组**；子项支持 `menuitem`/`separator`/`submenu`
- MenuData **没有 `label` 字段**，只有 `l10nID`；为免去 FTL 加载/卸载，用 `onShowing` 钩子直接写中文标签（符合本项目"面板文案固定中文"约定）：

```js
menus: [{
    menuType: "submenu",
    onShowing: (event, ctx) => ctx.menuElem.setAttribute("label", "摘要打标签"),
    menus: [
        { menuType: "menuitem", onCommand: () => runCurrentEngine(),
          onShowing: (e, c) => c.menuElem.setAttribute("label", "开始打标签（使用当前引擎）") },
        // ...
    ],
}]
```

- `main/library/*` 属于 GROUPED_TARGETS：**顶层不允许 separator**（自动分组机制会加）；多个插件菜单过多时 Zotero 会自动折叠进子菜单，无需处理
- 插件禁用/卸载时**自动注销**菜单，shutdown 里仍显式 `unregisterMenu(menuID)` 兜底
- `onCommand(ev, ctx)` 里不依赖 ctx，统一用 `Zotero.getActiveZoteroPane()` 取选中条目/分类，行为最稳

### 3.2 取数与写入

```js
// 范围收集
let items = pane.itemsView.getSelectedItems();          // 条目菜单
let coll  = pane.getSelectedCollection();               // 分类菜单 → 递归 getChildCollections()/getChildItems()
let libItems = Zotero.Items.getAll(libraryID, true);    // 整库（只取顶层条目）

// 过滤
let abs = item.getField("abstractNote")?.trim();
if (!abs || item.getTags().length >= prefSkipThreshold) skip();

// 批量写入（分块事务，每块 ~20 条，兼顾性能与进度粒度）
await Zotero.DB.executeTransaction(async () => {
    for (let item of chunk) {
        for (let tag of newTags) if (!existing.has(tag.toLowerCase())) item.addTag(tag);
        await item.save();
    }
});
```

### 3.3 进度提示 — `Zotero.ProgressWindow`

```js
let win = new Zotero.ProgressWindow({ window: Zotero.getMainWindow() });
win.changeHeadline(`摘要打标签 ${i}/${total}`);
win.show();
// 完成后 win.startCloseTimer(3000);
```

### 3.4 偏好设置

- 插件根目录 `prefs.js` 提供默认值（Zotero 自动加载），键名前缀 `extensions.zotero.abstracttagger.*`
- 面板：`Zotero.PreferencePanes.register({ pluginID, src: "prefs.xhtml", scripts: ["preferences.js"] })`，卸载时自动移除
- prefs.xhtml 是 XHTML 片段（无 `<!DOCTYPE>`），顶层用多个 `<groupbox>` 以支持偏好搜索；所有 id/class 带 `agtag-` 前缀防冲突
- 关键偏好：`engine`、`llm.baseURL/apiKey/model/maxTags/tagLang/prompt/concurrency/timeout`、`local.rules/freq.maxTags/stopwords`、`write.skipThreshold(默认2)/alwaysConfirm(默认true)`

### 3.5 HTTP 请求

```js
let req = await Zotero.HTTP.request("POST", baseURL + "/chat/completions", {
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, temperature: 0.3,
        messages: [{ role: "user", content: prompt }] }),
    responseType: "json", timeout: prefTimeout * 1000,
});
let text = req.response?.choices?.[0]?.message?.content ?? "";
```

## 4. 文件结构（对照工作区模板）

```
abstract-tagger\
├── manifest.json        ← 三要素齐全（id: abstract-tagger@zotero-plugin-maker），UTF-8 无 BOM
├── bootstrap.js         ← 生命周期 + MenuManager 注册 + PreferencePanes 注册（无 ItemPane 区块、无 Notifier）
├── prefs.js             ← 默认偏好（Zotero 自动加载）
├── prefs.xhtml          ← 设置面板片段（XHTML fragment）
├── preferences.js       ← 面板逻辑（读写 Zotero.Prefs、规则表编辑）
├── build.ps1            ← 原样复制 references/build.ps1（不改，UTF-8 带 BOM）
└── icons\
    └── tag-light.svg / tag-dark.svg   ← 菜单图标 16×16（可选，fill="context-fill"）
```

说明：本插件**无条目面板区块、无 l10n 需求**（菜单/面板文案用 onShowing/硬编码中文），故不需要 `locale/` 与 sidenav 图标；`README.md` 本身会被 build.ps1 排除，不进 xpi。

## 5. 边界与容错

| 场景 | 处理 |
|---|---|
| 条目无摘要 | 跳过并计入统计（不报错） |
| 摘要 < 20 字 | 默认跳过（可关），避免生成噪声标签 |
| API Key 未配置 | 点大模型菜单时提示打开设置 |
| LLM 超时/5xx | 单条重试 1 次后计入失败，继续批次 |
| 只读群组库 | 捕获保存异常，计入失败 |
| 标签重复 | 与已有标签大小写不敏感比对后再 addTag |
| 大分类（1000+ 条） | 分块事务 + 并发受控 + 确认框提示预计耗时 |
| 用户中途关闭进度窗 | v1 跑完当前批次即止；v2 加中止标志位 |

## 6. 实施里程碑

1. **M1 骨架**：manifest + bootstrap + build.ps1，装进 Zotero 10，两个右键菜单出现、设置面板出现
2. **M2 写入管线**：选中条目 → 词频兜底引擎 → 进度窗 → 标签落库，用 3~5 条测试条目验证
3. **M3 本地词典引擎 + 设置面板**：规则编辑、跳过阈值、确认开关
4. **M4 大模型引擎**：HTTP、并发、重试、提示词模板
5. **M5 分类/整库范围 + §装前自检（四项判据）+ 安装验证（三条成功判据）**

## 7. 发布

- manifest `update_url` 先用占位符；发布时按 skill §9 的 update.json 格式挂 GitHub Releases（带 `sha256:` update_hash）
