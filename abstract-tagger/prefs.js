// Insert tags — 默认偏好（插件根目录 prefs.js，Zotero 自动加载）

// 引擎选择：llm | dict | freq
pref("extensions.zotero.abstracttagger.engine", "llm");

// ---- 大模型引擎（OpenAI 兼容接口）----
pref("extensions.zotero.abstracttagger.llm.baseURL", "https://api.deepseek.com/v1");
pref("extensions.zotero.abstracttagger.llm.apiKey", "");
pref("extensions.zotero.abstracttagger.llm.model", "deepseek-chat");
pref("extensions.zotero.abstracttagger.llm.maxTags", 4);
pref("extensions.zotero.abstracttagger.llm.concurrency", 2);
pref("extensions.zotero.abstracttagger.llm.timeout", 60);

// ---- 本地规则引擎 ----
// 词典规则 JSON：[{"tag": "深度学习", "keywords": ["深度学习", "CNN"]}, ...]
// 词典无有效规则时自动回退到词频引擎
pref("extensions.zotero.abstracttagger.local.rules", "[]");
pref("extensions.zotero.abstracttagger.local.freq.maxTags", 4);

// ---- 写入策略 ----
// 已有「人工标签」数达到阈值时跳过该条目；0 = 不跳过（v0.5.0 默认）。
// 统计口径只数人工标签：排除 Zotero 自动加的 /unread /read 等内部标签
// 与 type=1 自动标签（真实库条目普遍带 ≥2 个此类标签，旧默认 2 会导致整批跳过）
pref("extensions.zotero.abstracttagger.write.skipThreshold", 0);
pref("extensions.zotero.abstracttagger.write.alwaysConfirm", true);
// 摘要短于该字数时跳过（避免噪声标签）；0 = 不限
pref("extensions.zotero.abstracttagger.write.minAbstractLen", 20);

// ---- 规则（v0.6.0）----
// 新增文献时自动打标签：Notifier 监听 item/add，8 秒去抖合并后按默认引擎
// 直接写入（不弹确认框；全失败只记 debug 与 lastrun.json，不打断操作）
pref("extensions.zotero.abstracttagger.auto.enabled", true);
// 摘要含作者关键词节（Keywords:/Key words:/Index terms:/关键词/关键字/主题词）
// 时优先原样采用，不足上限再由引擎从正文提炼补充（LLM 与本地引擎均生效）
pref("extensions.zotero.abstracttagger.rules.keywordsFirst", true);

// ---- PDF 摘要回退（v0.4.0）----
// 条目没有摘要时，读取其 PDF 附件前几页提取摘要参与打标签（不回写摘要字段）
pref("extensions.zotero.abstracttagger.pdf.fallback", true);
// 最多读取的页数（1-30）
pref("extensions.zotero.abstracttagger.pdf.pages", 3);

// ---- 调试 ----
// 置 true 时启动后自动运行门控自测，结果写入
// <数据目录>/abstract-tagger-selftest.json，随后自动复位为 false
pref("extensions.zotero.abstracttagger.debug.selftest", false);
// 每次打标签运行结束把诊断信息（引擎/计数/跳过明细/首条错误/标签样本）写入
// <数据目录>/abstract-tagger-lastrun.json，报障时直接读该文件定位
pref("extensions.zotero.abstracttagger.debug.report", true);
