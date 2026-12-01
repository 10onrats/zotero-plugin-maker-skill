/* ============================================================================
 * Insert tags (abstract-tagger) — bootstrap.js  v0.6.4
 *
 * 功能全景：
 *   - 双引擎：大模型 API（OpenAI 兼容 /chat/completions，网络错误与 429/5xx
 *     自动重试 1-2 次指数退避）+ 本地规则（词典/词频）
 *   - 标签语言跟随文献原文（v0.5.1）：英文文献输出英文标签、中文文献输出
 *     中文标签，LLM 提示词不做翻译；本地词频引擎本就双语兼容
 *   - 关键词优先（v0.6.0）：摘要含作者关键词节（Keywords:/关键词：…）时
 *     优先原样采用，不足上限再从正文补充（rules.keywordsFirst，双引擎生效）
 *   - PDF 关键词回退（v0.6.1）：摘要里没有 Keywords 节时（典型：Elsevier
 *     条目只存了摘要、作者关键词只印在 PDF 首页 ARTICLE INFO 里），读 PDF
 *     全文提取作者关键词再走 keywords 优先管线；复用 pdf.fallback 总开关，
 *     提取计数进 lastrun 诊断（stats.pdfKw）
 *   - 自动打标签（v0.6.0）：Notifier 监听新增文献（item/add），8 秒去抖合并
 *     后按默认引擎直接写入，不弹确认框、不弹失败窗（auto.enabled）
 *   - 作用范围：文献列表选中条目（附件/笔记等子条目自动解析到父条目）、
 *     整个分类含子分类（main/library/item、main/library/collection）
 *   - PDF 摘要回退：条目无摘要时自动读 PDF 附件前 N 页（默认 3）提取摘要
 *     再打标签（pdf.fallback / pdf.pages）；PDFWorker 失败时以
 *     attachmentText 缓存兜底
 *   - 写入管线：预取（无摘要→PDF 回退 / 摘要过短 / 标签已够 / 库只读）→ 确认 →
 *     生成标签 → ProgressWindow 进度 → 分块事务写入（每块 ~20 条，单块失败
 *     不中断批次）→ 失败显式弹窗反馈
 *   - 跳过阈值（write.skipThreshold）：只统计人工标签（排除 type=1 自动标签
 *     与 / 开头内部标签如 /unread），默认 0 = 不跳过
 *   - 诊断落盘（debug.report，默认开）：每次运行把引擎/计数/跳过明细/首条错误
 *     /样本写入 <数据目录>/abstract-tagger-lastrun.json，报障时直接读该文件定位
 *   - 门控自测：debug.selftest=true 时启动后自动运行 17 项自测，
 *     结果写 <数据目录>/abstract-tagger-selftest.json，结束自动复位 pref
 *   - 自测健壮性（v0.6.2/v0.6.3/v0.6.4）：单项 90s 超时护栏；期间禁用 Zotero
 *     autoSync（临时数据触发同步会让 saveTx 永久排队挂起）。v0.6.3 核实
 *     AutoSyncListener 只在启动读一次 pref，运行时改 pref 注销不了已注册
 *     的 observer——改为直接注销 observer + 清已排程 sync 定时器 + 等
 *     sync 空闲，并在自测开头统一清扫历轮泄漏的临时分类/条目。
 *     v0.6.4 取证证实第二类挂起：executeTransaction 提交后经 DB commit
 *     callback 走 Notifier.commit → trigger 逐个 await 全部观察者的
 *     notify()（notifier.js L167），外部插件观察者 promise 挂住会让
 *     saveTx/eraseTx 永不返回（事务已提交、DB 空闲，纯 promise 链挂）。
 *     对策：自测临时写入全部 skipNotifier 不进 notifier 队列
 *     （testCollectionScope 与 sweep；auto_notifier 测试因需真实通知
 *     机制除外）；残留清理改批量 Collections/Items.erase（单事务、跳过已
 *     级联删除的对象），不再复现 run 6「父删级联子→再删子永久挂」死法
 *
 * 已核实契约（Zotero 10 源码）：
 *   - MenuManager.registerMenu({ menuID, pluginID, target, menus })；
 *     MenuData 无 label 字段；带 event 构建时 onShowing 在 appendChild 后同步执行
 *     （menuManager.js L700-703），不带 event 时挂在 popupshowing(once) 上；
 *   - 菜单 ctx（zoteroPane.js L4136/L4687）：collection 菜单传
 *     { collectionTreeRows, tabType, tabID }，item 菜单另有 { items }；
 *     collectionTreeRow getter 已废弃且多选时 throw——一律用 collectionTreeRows[0]，
 *     且 Zotero 10 已移除 pane.collectionTreeRow；
 *   - Zotero.PDFWorker.getFullText(attachmentID, maxPages) →
 *     { text, extractedPages, totalPages }（pdfWorker/manager.js L612，
 *     要求附件为 PDF）；
 *   - GROUPED_TARGETS（main/library/*）顶层不允许 separator（子菜单内允许）；
 *   - PreferencePanes.register({ id, pluginID, src, scripts, label })，
 *     unregister 传 pane id；
 *   - Zotero.HTTP.request：options.timeout 单位毫秒；successCodes:false 时
 *     非 2xx 不抛错（返回带 status 的响应对象，由调用方按状态码决定重试/报错）；
 *     不传 successCodes 时非 2xx 抛 UnexpectedStatusException（含 status/responseText）；
 *   - Zotero.Item.getTags() 返回 {tag, type} 深拷贝（item.js L4721）；
 *     attachmentText 为 async getter，未缓存时最终走 PDFWorker.getFullText
 *     （item.js L4158），作为 PDFWorker 直接调用失败后的兜底；
 *   - Zotero.Items.getAsync(id)：异步取条目，子条目解析父条目用。
 * ============================================================================ */

const PLUGIN_ID = "abstract-tagger@zotero-plugin-maker";
const PLUGIN_VERSION = "0.6.4";
const PREF_PREFIX = "extensions.zotero.abstracttagger.";
const MENU_ID_ITEM = "abstract-tagger-item-menu";
const MENU_ID_COLLECTION = "abstract-tagger-collection-menu";
const PREFS_PANE_ID = "agtag-prefs-pane";

// 事务分块大小：兼顾性能与进度粒度
const CHUNK_SIZE = 20;

/******************************************************************************/
/********************************* 偏好读写 ***********************************/
/******************************************************************************/

// 统一走 Services.prefs + 完整键名（不用 Zotero.Prefs 短名，避免前缀歧义）

function getPrefString(key, def) {
	try { return Services.prefs.getStringPref(PREF_PREFIX + key, def); }
	catch (e) { return def; }
}

function getPrefInt(key, def) {
	try { return Services.prefs.getIntPref(PREF_PREFIX + key, def); }
	catch (e) { return def; }
}

function getPrefBool(key, def) {
	try { return Services.prefs.getBoolPref(PREF_PREFIX + key, def); }
	catch (e) { return def; }
}

// run 级配置缓存：一次打标签任务只在开头读一遍偏好。
// （v0.3.0 每个条目都重复 getPref/parseRules，大批量时是卡顿主因之一）
function loadRunConfig() {
	return {
		engine: getPrefString("engine", "llm"),
		// v0.5.0 默认 0（不跳过）：真实库条目普遍带 ≥2 个标签（含 Zotero 自动加的
		// /unread），旧默认 2 会把整批条目全部跳过——打不上标签的首要原因。
		// 统计口径见 countUserTags：只数人工标签。
		skipThreshold: getPrefInt("write.skipThreshold", 0),
		minAbstractLen: getPrefInt("write.minAbstractLen", 20),
		alwaysConfirm: getPrefBool("write.alwaysConfirm", true),
		// v0.6.0 规则：摘要含作者关键词节时优先采用，不足再从正文补充（默认开）
		keywordsFirst: getPrefBool("rules.keywordsFirst", true),
		llm: {
			baseURL: getPrefString("llm.baseURL", "https://api.deepseek.com/v1"),
			apiKey: getPrefString("llm.apiKey", ""),
			model: getPrefString("llm.model", "deepseek-chat"),
			maxTags: getPrefInt("llm.maxTags", 4),
			concurrency: getPrefInt("llm.concurrency", 2),
			timeoutSec: getPrefInt("llm.timeout", 60)
		},
		local: {
			rulesJSON: getPrefString("local.rules", "[]"),
			maxTags: getPrefInt("local.freq.maxTags", 4)
		},
		pdf: {
			fallback: getPrefBool("pdf.fallback", true),
			pages: Math.max(1, getPrefInt("pdf.pages", 3))
		}
	};
}

/******************************************************************************/
/******************************** 关键词优先 **********************************/
/******************************************************************************/

// 大小写不敏感查重（不修改原数组）
function hasTagCI(arr, tag) {
	let k = String(tag).toLowerCase();
	return arr.some(t => String(t).toLowerCase() === k);
}

// 从摘要文本中识别作者关键词节（v0.6.0 规则：keywords 优先）。
// 识别模式：标记前允许行首或句读标点（.。;；！？!?）——PDF 提取文本常把
// 换行折叠成一行；标记后必须跟冒号/破折号或空白（避免「的关键词是…」误判）。
//   英文  Keywords: / Key words: / Index terms:
//   中文  关键词 / 关键字 / 主题词（冒号、空格后跟内容）
// 返回清洗后的关键词数组（保序、大小写不敏感去重）；识别不到返回 []。
function splitKeywords(text) {
	let s = String(text || "");
	if (!s) return [];
	let re = /(?:(?:^|\n|[.。;；！？!?])\s*)(?:keywords?|key\s*words|index\s*terms|(?:关\s*键\s*词|关\s*键\s*字|主\s*题\s*词))\s*(?:[:：\-—]\s*|\s+)([^\n]+)/gi;
	let m, last = null;
	while ((m = re.exec(s)) !== null) {
		let content = m[1].trim();
		// 关键词行通常很短；超长视为正文误匹配
		if (content && content.length <= 200) last = content;
	}
	if (!last) return [];
	// 分隔：中英文逗号、分号、顿号、制表符（不按句点切，英文关键词可能含 .）
	let raw = last.split(/[,;；、\t]+|，+/);
	let out = [];
	for (let k of raw) {
		k = k.replace(/^[\s\.\-—·"“”']+/, "").replace(/[\s\.\-—·"“”'。]+$/, "").trim();
		if (!k || k.length > 60) continue;    // 过长是句子不是关键词
		if (/^[\d\.\s]+$/.test(k)) continue;  // 纯编号
		if (!hasTagCI(out, k)) out.push(k);
	}
	return out;
}

// v0.6.1：PDF 全文里的扁平关键词串 → 数组。三级策略：
//   ① 标点分隔（分号/逗号/顿号/间隔号）——最常见、最可靠
//   ② 换行或多空格（列间隙）分隔——双栏 PDF 提取文本常见
//   ③ 单空格连排（pdf.js 把竖排关键词折成一行）：每个词组首字母大写，
//     「小写词后跟大写词首」即为边界。例（真实 JBR 首页）：
//     "Employee-oriented social responsibility Organizational commitment …"
//     → ["Employee-oriented social responsibility", "Organizational commitment", …]
// 提不出边界（全小写连排）时整段作为一条返回，交给后续 ≤60 字符门槛兜底。
function keywordsFromFlatSegment(seg) {
	seg = seg.trim();
	if (!seg) return [];
	let pieces;
	if (/[,;；、·•]+/.test(seg)) {
		pieces = seg.split(/[,;；、·•]+/);
	} else {
		// ② 换行/多空格分隔要求「至少 2 条可用片段」才生效：单条或全超长时
		// 很可能是连排整行带着行尾换行（真实 JBR 首页即如此），应交给 ③
		let byLines = seg.split(/\n+|\s{2,}/).map(x => x.trim()).filter(Boolean);
		let okLines = byLines.filter(x => x.length <= 60);
		if (okLines.length >= 2) {
			pieces = okLines;
		} else {
			pieces = [];
			let cur = [];
			let prevLower = false;
			for (let tok of seg.split(/\s+/)) {
				let isCap = /^[A-Z]/.test(tok);
				if (cur.length && isCap && prevLower) {
					pieces.push(cur.join(" "));
					cur = [];
				}
				cur.push(tok);
				prevLower = /^[a-z]/.test(tok);
			}
			if (cur.length) pieces.push(cur.join(" "));
		}
	}
	let out = [];
	for (let k of pieces) {
		k = k.replace(/^[\s\.\-—·•"“”']+/, "").replace(/[\s\.\-—·•"“”'。]+$/, "").trim();
		if (!k || k.length > 60) continue;    // 过长是句子不是关键词
		if (/^[\d\.\s]+$/.test(k)) continue;  // 纯编号
		if (!hasTagCI(out, k)) out.push(k);
	}
	return out;
}

// v0.6.1：从 PDF 全文提取作者关键词——摘要（元数据）没有 Keywords 节时的
// 回退数据源。典型场景：Elsevier 导入条目只存摘要，作者关键词只印在 PDF
// 首页 ARTICLE INFO 区（换行未跟随元数据入库），如：
//   ARTICLE INFO\nKeywords:\n<关键词连排>\nABSTRACT\n<正文>
// 识别标记族与 splitKeywords 一致（Keywords:/Key words:/Index terms:/关键词…），
// 取最后一处匹配；无冒号/破折号跟随的裸标记要求后随词首大写或 CJK——排除正文
// 里换行恰好把普通词顶到行首的误判（如 “…search\nkeywords are used…”）。
// 标记后窗口截到行首区块标记（ABSTRACT/Introduction/©…）或空行。
// 找不到标记 / 提不出词返回 []。
function extractKeywordsFromPdfText(text) {
	let s = String(text || "").replace(/\r\n?/g, "\n")
		// PDF 提取文本常见不可见空隙（\xa0/\u2000-\u200b/\ufeff），统一折成空格
		.replace(/[\u00a0\u2000-\u200b\ufeff]/g, " ");
	if (!s) return [];
	let re = /(?:^|\n|[.。;；！？!?])[ \t]*(keywords?|key\s*words|index\s+terms|关\s*键\s*词|关\s*键\s*字|主\s*题\s*词)\s*([:：\-—]?)\s*(?=\S)/gi;
	let m, lastIdx = -1;
	while ((m = re.exec(s)) !== null) {
		if (!m[2]) {
			let rest = s.slice(re.lastIndex, re.lastIndex + 4);
			if (!/^[A-Z\u4E00-\u9FFF"'“‘(\[0-9]/.test(rest)) continue;
		}
		lastIdx = re.lastIndex; // 接受：记录内容起点（被拒绝的匹配不更新 lastIdx）
	}
	if (lastIdx < 0) return [];
	let seg = s.slice(lastIdx, lastIdx + 500);
	// 行首区块标记 = 关键词区结束（兼容全大写 ABSTRACT 与编号标题；
	// 编号后允许多个空白/点；含中文论文常见区块词）
	let stopRe = /^\s*(?:abstract|highlights?|introduction|background|motivation|related\s+work|references|acknowledg\w*|declaration|competing|data\s+availab\w*|article\s+info|jel\s+class|pacs|msc|graphical|©|https?:\/\/|摘要|正文|参考文献|引言|绪论|\d{1,2}[\s.、]+[A-Z\u4E00-\u9FFF])/im;
	let stop = stopRe.exec(seg);
	if (stop && stop.index > 0) seg = seg.slice(0, stop.index);
	let blank = seg.search(/\n\s*\n/);
	if (blank >= 0) seg = seg.slice(0, blank);
	return keywordsFromFlatSegment(seg);
}

// 关键词优先合成（v0.6.0）：作者关键词直接作为前几个标签，
// 不足 maxTags 时用 fallbackTags（引擎原始输出）大小写不敏感去重后补充
function mergeKeywordsFirst(keywords, fallbackTags, maxTags) {
	let out = [];
	for (let k of keywords) {
		if (out.length >= maxTags) break;
		if (!hasTagCI(out, k)) out.push(k);
	}
	for (let t of (fallbackTags || [])) {
		if (out.length >= maxTags) break;
		if (!hasTagCI(out, t)) out.push(t);
	}
	return out;
}

/******************************************************************************/
/******************************** 本地引擎 ************************************/
/******************************************************************************/

// n-gram 首尾虚字：切到这类边界的片段基本是坏切分，直接丢弃
const BAD_EDGE = /^[的和了与及在对于由从被将为就其这那个有不管更都很又也等通过基于利用随着此外等进行可向内外上下中之或是]$/;

// 中文整词泛词：出现频次极高但无标引价值
const ZH_GENERIC = new Set([
	"研究", "方法", "分析", "结果", "本文", "我们", "提出", "表明", "显示",
	"讨论", "探讨", "介绍", "阐述", "综述", "影响", "问题", "方面", "不同",
	"可能", "具有", "相关", "进行", "其中", "基于", "通过", "利用", "文章",
	"文献", "论文", "作者", "目的", "意义", "重要", "主要", "部分", "情况",
	"过程", "以上", "如下", "以及", "并且", "但是", "然而", "因此", "同时"
]);

// 英文停用词 + 学术泛词
const EN_STOPWORDS = new Set([
	"a", "an", "the", "of", "and", "or", "in", "on", "for", "with", "to", "by",
	"from", "as", "at", "is", "are", "was", "were", "be", "been", "this", "that",
	"these", "those", "it", "its", "we", "our", "us", "they", "their", "them",
	"can", "could", "may", "might", "will", "would", "shall", "should", "must",
	"which", "what", "who", "whom", "how", "than", "then", "also", "both", "each",
	"more", "most", "other", "others", "some", "such", "no", "not", "only", "so",
	"up", "out", "over", "under", "between", "into", "through", "during", "before",
	"after", "above", "below", "further", "once", "here", "there", "all", "any",
	"few", "own", "same", "too", "very", "now", "when", "where", "while", "because",
	"study", "studies", "paper", "papers", "research", "article", "work", "works",
	"method", "methods", "approach", "approaches", "result", "results", "conclusion",
	"conclusions", "experiment", "experiments", "experimental", "analysis",
	"propose", "proposed", "proposes", "present", "presents", "presented",
	"show", "shows", "shown", "based", "using", "use", "used", "uses", "new",
	"novel", "different", "various", "many", "several", "however", "therefore",
	"moreover", "furthermore", "finally", "first", "second", "third", "data",
	"number", "section", "figure", "table", "among", "well", "make", "made",
	"high", "low", "large", "small", "significant", "significantly", "important",
	"et", "al", "ie", "eg"
]);

// 词频统计引擎（兜底）：中文 2~4 字 n-gram + 停用过滤 + 标题加权 + 子串抑制；
// 英文分词 + 停用词过滤 + 词频排序。
// ⚠️ 已知局限：可能切出「深度学」这类半截词，属可接受的兜底质量。
function freqGenerateTags(title, abstract, maxTags) {
	let text = (title + "\n" + abstract).trim();
	if (!text || maxTags <= 0) return [];

	let zhSegments = text.match(/[\u4E00-\u9FFF]+/g) || [];
	let enWords = (text.match(/[A-Za-z][A-Za-z'-]+/g) || []).map(w => w.toLowerCase());

	// 中文 n-gram 频次（2~4 字）
	let zhCounts = new Map();
	for (let seg of zhSegments) {
		for (let n = 2; n <= 4; n++) {
			for (let i = 0; i + n <= seg.length; i++) {
				let g = seg.slice(i, i + n);
				if (BAD_EDGE.test(g[0]) || BAD_EDGE.test(g[g.length - 1])) continue;
				if (ZH_GENERIC.has(g)) continue;
				zhCounts.set(g, (zhCounts.get(g) || 0) + 1);
			}
		}
	}
	// 标题中出现过的片段 +1（标题词标引价值最高）
	for (let g of [...zhCounts.keys()]) {
		if (title.includes(g)) zhCounts.set(g, zhCounts.get(g) + 1);
	}
	// 频次≥2 才候选；得分 = 频次 × 长度微加权（缓解「机器」压过「机器学习」）
	let zhCands = [...zhCounts.entries()]
		.filter(([g, c]) => c >= 2)
		.map(([g, c]) => ({ tag: g, score: c * (1 + 0.35 * (g.length - 2)) }));

	// 英文词频
	let enCounts = new Map();
	for (let w of enWords) {
		if (w.length < 3 || EN_STOPWORDS.has(w)) continue;
		enCounts.set(w, (enCounts.get(w) || 0) + 1);
	}
	for (let w of [...enCounts.keys()]) {
		if (title.toLowerCase().includes(w)) enCounts.set(w, enCounts.get(w) + 1);
	}
	let enCands = [...enCounts.entries()]
		.filter(([w, c]) => c >= 2)
		.map(([w, c]) => ({ tag: w, score: c }));

	let all = zhCands.concat(enCands)
		.sort((a, b) => b.score - a.score || b.tag.length - a.tag.length);

	// 贪心选取：与已选标签互为子串的候选跳过（去冗余）
	let picked = [];
	for (let { tag } of all) {
		if (picked.length >= maxTags) break;
		let k = tag.toLowerCase();
		if (picked.some(p => {
			let pk = p.toLowerCase();
			return pk.includes(k) || k.includes(pk);
		})) continue;
		picked.push(tag);
	}
	return picked;
}

// 词典规则解析：[{"tag": "...", "keywords": ["..."]}, ...]
function parseRules(json) {
	try {
		let arr = JSON.parse(json);
		if (!Array.isArray(arr)) return [];
		return arr.filter(r => r && typeof r.tag === "string" && r.tag.trim()
			&& Array.isArray(r.keywords) && r.keywords.some(k => typeof k === "string" && k.trim()));
	} catch (e) {
		return [];
	}
}

// 词典匹配引擎：在 标题+摘要 中做大小写不敏感子串匹配，规则顺序即优先级
function dictGenerateTags(title, abstract, rules, maxTags) {
	let hay = (title + "\n" + abstract).toLowerCase();
	let picked = [];
	for (let r of rules) {
		if (picked.length >= maxTags) break;
		let hit = r.keywords.some(k => typeof k === "string" && k.trim()
			&& hay.includes(k.trim().toLowerCase()));
		if (hit) picked.push(r.tag.trim());
	}
	return picked;
}

// 本地引擎调度：有词典规则用词典，否则落词频兜底。
// cfg 缺省时读取（自测兼容直接调用）；批量管线传入 run 级缓存避免每条目重复解析
// pdfKws（v0.6.1）：批量管线在摘要无关键词节时从 PDF 全文预提的关键词数组；
// 传了就直接用（可为空数组），不传（自测直调）则仍从摘要识别
function localGenerateTags(title, abstract, cfg, pdfKws) {
	cfg = cfg || loadRunConfig();
	let maxTags = cfg.local.maxTags;
	// v0.6.0 规则：摘要含作者关键词时优先采用，不足再由引擎补充
	if (cfg.keywordsFirst) {
		let kws = Array.isArray(pdfKws) ? pdfKws : splitKeywords(abstract);
		if (kws.length) {
			let rules = parseRules(cfg.local.rulesJSON);
			let fill = rules.length
				? dictGenerateTags(title, abstract, rules, maxTags + kws.length)
				: freqGenerateTags(title, abstract, maxTags + kws.length);
			return mergeKeywordsFirst(kws, fill, maxTags);
		}
	}
	let rules = parseRules(cfg.local.rulesJSON);
	if (rules.length) return dictGenerateTags(title, abstract, rules, maxTags);
	return freqGenerateTags(title, abstract, maxTags);
}

/******************************************************************************/
/******************************** 大模型引擎 **********************************/
/******************************************************************************/

// 从模型回复中提取 JSON 数组（括号深度扫描，容忍前后夹杂说明文字/```代码块）
function extractJSONArrays(text) {
	let results = [];
	for (let i = 0; i < text.length; i++) {
		if (text[i] !== "[") continue;
		let depth = 0, inStr = false, esc = false, end = -1;
		for (let j = i; j < text.length; j++) {
			let ch = text[j];
			if (inStr) {
				if (esc) esc = false;
				else if (ch === "\\") esc = true;
				else if (ch === '"') inStr = false;
				continue;
			}
			if (ch === '"') { inStr = true; continue; }
			if (ch === "[") depth++;
			else if (ch === "]") {
				depth--;
				if (depth === 0) { end = j; break; }
			}
		}
		if (end < 0) continue;
		try {
			let v = JSON.parse(text.slice(i, end + 1));
			if (Array.isArray(v)) results.push(v);
		} catch (e) { /* 该片段不是合法 JSON，继续找下一个 */ }
		i = end;
	}
	return results;
}

// 从回复正文里挑出标签数组：优先取纯字符串数组，否则取字符串元素最多的数组
function extractTagsFromContent(content) {
	let best = [];
	for (let arr of extractJSONArrays(content)) {
		let strs = arr.filter(x => typeof x === "string" && x.trim());
		if (!strs.length) continue;
		if (strs.length === arr.length) return strs;
		if (strs.length > best.length) best = strs;
	}
	return best;
}

// 标签清洗 + 大小写不敏感去重（保持原顺序）
function dedupeTags(tags) {
	let seen = new Set();
	let out = [];
	for (let t of tags) {
		if (typeof t !== "string") continue;
		let s = t.trim();
		if (!s) continue;
		let k = s.toLowerCase();
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(s);
	}
	return out;
}

// 大模型引擎：OpenAI 兼容 POST {baseURL}/chat/completions
// cfg 缺省时读取（自测兼容直接调用）；批量管线传入 run 级缓存
// pdfKws（v0.6.1）：批量管线在摘要无关键词节时从 PDF 全文预提的关键词数组；
// 传了就直接用（可为空数组），不传（自测直调）则仍从摘要识别
async function llmGenerateTags(title, abstract, cfg, pdfKws) {
	cfg = cfg || loadRunConfig();
	let baseURL = String(cfg.llm.baseURL || "").trim().replace(/\/+$/, "");
	let apiKey = String(cfg.llm.apiKey || "").trim();
	if (!apiKey) {
		throw new Error("未配置 API Key：请在「Insert tags → 打开设置…」中填写后重试");
	}
	let model = String(cfg.llm.model || "").trim() || "deepseek-chat";
	let maxTags = Math.max(1, cfg.llm.maxTags || 4);
	let timeoutMs = Math.max(1, cfg.llm.timeoutSec || 60) * 1000; // pref 秒 → 毫秒

	let sys = "你是学术文献标引助手。根据给出的论文标题和摘要，提炼最多 " + maxTags
		+ " 个最能代表研究主题与方法的简短标签。要求：标签语言跟随文献原文——"
		+ "英文文献输出英文标签（1-5 个词），中文文献输出中文标签（2-10 字），"
		+ "不要把英文术语翻译成中文，也不要中英混译；每个标签语义不重复；"
		+ "只输出一个 JSON 字符串数组（例如 [\"tag1\",\"tag2\"]），"
		+ "不要输出任何解释、编号或其他内容。";
	let user = "标题：" + (title || "（无）") + "\n摘要：" + (abstract || "（无）");

	// v0.6.0 规则：摘要含作者关键词节时显式喂给模型并要求优先采用，
	// 解析回复后再做一次确定性合并兜底（模型不听话也保证关键词排前）
	let kws = cfg.keywordsFirst ? (Array.isArray(pdfKws) ? pdfKws : splitKeywords(abstract)) : [];
	if (kws.length) {
		user = "作者关键词（优先原样采用）：" + kws.join("; ") + "\n" + user;
		sys += "若用户消息提供了作者关键词，必须优先原样采用其中最相关的关键词，"
			+ "不足上限时再从摘要正文提炼补充。";
	}

	// 请求 + 重试（v0.5.0）：首次失败后最多再试 2 次，指数退避 1s/2s。
	// successCodes:false → 非 2xx 不抛错，手动按状态码分类：
	//   429 / 5xx → 瞬时故障，重试；其余非 2xx（401/404/400…）→ 确定性错误，直接报错；
	//   网络层异常（超时/断连）→ 重试。
	let lastErr = null;
	for (let attempt = 1; attempt <= 3; attempt++) {
		if (attempt > 1) await Zotero.Promise.delay(1000 * (attempt - 1));
		let req;
		try {
			req = await Zotero.HTTP.request("POST", baseURL + "/chat/completions", {
				headers: {
					"Content-Type": "application/json",
					"Authorization": "Bearer " + apiKey
				},
				body: JSON.stringify({
					model,
					messages: [
						{ role: "system", content: sys },
						{ role: "user", content: user }
					],
					temperature: 0.2
				}),
				timeout: timeoutMs,
				responseType: "text",
				successCodes: false
			});
		} catch (e) {
			lastErr = new Error("接口请求失败：" + (e && e.message ? e.message : e));
			continue;
		}
		let status = req ? req.status : 0;
		if (status === 429 || status >= 500) {
			lastErr = new Error("接口暂时不可用（HTTP " + status + "）");
			continue;
		}
		if (status && (status < 200 || status >= 300)) {
			let msg = "接口请求失败（HTTP " + status + "）："
				+ String(req.responseText || req.statusText || "").slice(0, 200);
			// 404 且 baseURL 不带 /v1 结尾：OpenAI 兼容接口最常见原因是缺 /v1
			//（如硅基流动应填 https://api.siliconflow.cn/v1）
			if (status === 404 && !/\/v\d+$/.test(baseURL)) {
				msg += " —— 提示：baseURL「" + baseURL + "」未以 /v1 结尾，"
					+ "OpenAI 兼容接口通常需要（在设置中改为 …/v1 后重试）";
			}
			throw new Error(msg);
		}

		let data;
		try {
			data = JSON.parse(req.responseText);
		} catch (e) {
			throw new Error("接口返回的不是有效 JSON：" + String(req.responseText || "").slice(0, 200));
		}
		let content = data && data.choices && data.choices[0]
			&& data.choices[0].message && data.choices[0].message.content;
		if (typeof content !== "string" || !content.trim()) {
			throw new Error("接口返回内容为空");
		}
		let tags = dedupeTags(extractTagsFromContent(content));
		if (!tags.length) {
			throw new Error("未能从模型回复中解析出标签数组，原始回复：" + content.slice(0, 200));
		}
		// v0.6.0：关键词优先兜底合并（模型未按要求排序时也强制 keywords 排前）
		if (kws.length) return mergeKeywordsFirst(kws, tags, maxTags);
		return tags.slice(0, maxTags);
	}
	throw lastErr || new Error("接口请求失败：重试次数已用完");
}

// 简单并发池：并发度 = min(concurrency, 剩余数)；worker 自行兜底，不向外抛错
async function runPool(entries, worker, concurrency) {
	let next = 0;
	let n = Math.max(1, Math.min(concurrency || 1, entries.length));
	let runners = [];
	for (let k = 0; k < n; k++) {
		runners.push((async () => {
			while (next < entries.length) {
				await worker(entries[next++]);
			}
		})());
	}
	await Promise.all(runners);
}

/******************************************************************************/
/******************************* 作用范围收集 **********************************/
/******************************************************************************/

// 把选中的任意条目解析为常规条目（v0.5.0）：常规条目保留；附件/笔记/注释等
// 子条目解析到父条目（AI Tags 同款行为——用户常直接选中 PDF 附件行，
// v0.4.0 直接过滤掉会误报「没有可处理的常规条目」）；按 id 去重；排除订阅源条目
async function resolveRegularItems(selected) {
	let seen = new Set();
	let out = [];
	for (let it of (selected || [])) {
		if (!it) continue;
		let target = null;
		if (typeof it.isRegularItem === "function" && it.isRegularItem()) {
			target = it;
		} else if (it.parentItemID) {
			try { target = await Zotero.Items.getAsync(it.parentItemID); }
			catch (e) { target = null; }
		}
		if (!target || target.isFeedItem) continue;
		if (typeof target.isRegularItem !== "function" || !target.isRegularItem()) continue;
		if (target.id == null || seen.has(target.id)) continue;
		seen.add(target.id);
		out.push(target);
	}
	return out;
}

// 收集文献列表选中的常规条目（子条目解析到父条目，见 resolveRegularItems）
async function collectSelectedItems() {
	let pane = Zotero.getActiveZoteroPane();
	if (!pane || !pane.itemsView || !pane.itemsView.getSelectedItems) {
		return { error: "请先在文献列表中选中条目" };
	}
	let selected;
	try {
		selected = pane.itemsView.getSelectedItems() || [];
	} catch (e) {
		return { error: "无法获取选中条目：" + e };
	}
	return { items: await resolveRegularItems(selected) };
}

// 收集整个分类（含全部子分类，递归）的常规条目；按条目 id 去重（同一条目
// 同时挂在父/子分类下时只处理一次）
function collectCollectionItems(collection) {
	let seen = new Set();
	let out = [];
	(function walk(coll) {
		let childItems = [];
		try { childItems = coll.getChildItems(false) || []; } catch (e) { /* 忽略 */ }
		for (let it of childItems) {
			if (it && typeof it.isRegularItem === "function" && it.isRegularItem()
				&& it.id != null && !seen.has(it.id)) {
				seen.add(it.id);
				out.push(it);
			}
		}
		let subs = [];
		try { subs = coll.getChildCollections(false) || []; } catch (e) { /* 忽略 */ }
		for (let sub of subs) {
			if (sub && sub.id != null) walk(sub);
		}
	})(collection);
	return out;
}

/******************************************************************************/
/********************************* 写入管线 ***********************************/
/******************************************************************************/

// 引擎解析：current → 读 pref；local → 按规则有无映射 dict/freq；非法值兜底 freq
function resolveEngine(choice) {
	let engine = choice === "current" ? getPrefString("engine", "llm") : choice;
	if (engine === "local") {
		engine = parseRules(getPrefString("local.rules", "[]")).length ? "dict" : "freq";
	}
	if (engine !== "llm" && engine !== "dict" && engine !== "freq") engine = "freq";
	return engine;
}

function engineDisplayName(engine) {
	if (engine === "llm") return "大模型";
	if (engine === "dict") return "本地词典";
	if (engine === "freq") return "词频统计";
	return "本地规则";
}

// ── PDF 摘要启发式提取（v0.4.0 新增）──────────────────────────────
// 输入 Zotero.PDFWorker.getFullText 得到的全文文本：
//   ① 定位「Abstract/摘要/Summary」标记，取其后的段落（≤1200 字符）
//   ② 行首出现正文/关键词标记（Introduction/关键词/参考文献/编号标题…）即截断
//   ③ 提取结果过短（<40 字符）时退回取正文开头；结尾裁到最后一个句读
function extractAbstractFromPDFText(rawText) {
	if (!rawText) return "";
	let text = String(rawText).replace(/\r\n?/g, "\n");
	// ① 定位摘要段起点（大小写不敏感，取最早出现的标记）
	let start = -1, mLen = 0;
	let lower = text.toLowerCase();
	for (let m of ["abstract", "摘要", "summary"]) {
		let idx = lower.indexOf(m);
		if (idx >= 0 && (start < 0 || idx < start)) { start = idx; mLen = m.length; }
	}
	let seg;
	if (start >= 0) {
		seg = text.slice(start + mLen, start + mLen + 1800).replace(/^[\s:：]+/, "");
	} else {
		seg = text.slice(0, 1000);
	}
	// ② 段落终点：正文/关键词/参考文献等标记（锚定行首；PDF 提取文本通常保留换行）
	let stopRe = /^\s*(introduction|background|related\s+work|motivation|keywords?|key\s+words|index\s+terms|references|关键词|关键字|参考文献|引言|绪论|\d{1,2}[\s.、][A-Z\u4E00-\u9FFF])/im;
	let m = stopRe.exec(seg);
	if (m && m.index > 30) seg = seg.slice(0, m.index);
	seg = seg.replace(/\s*\n\s*/g, " ").replace(/[ \t]+/g, " ").trim();
	// ③ 质量门槛：太短则退回取开头；结尾裁到最后一个句读避免半句话
	if (seg.length < 40) {
		seg = text.slice(0, 900).replace(/\s*\n\s*/g, " ").replace(/[ \t]+/g, " ").trim();
	}
	let cut = seg.slice(0, 1200);
	let lastEnd = -1;
	for (let p of ["。", ".", "！", "!", "？", "?", "；", ";"]) {
		lastEnd = Math.max(lastEnd, cut.lastIndexOf(p));
	}
	if (lastEnd > 60) cut = cut.slice(0, lastEnd + 1);
	return cut.trim();
}

// 读取条目首个 PDF 附件前 N 页全文文本（v0.6.1 由 readPdfAbstract 抽出的共享层）；
// 无 PDF / 失败返回 ""。PDFWorker 失败时以 attachmentText 缓存兜底。
async function readPdfText(item, maxPages) {
	let attIDs = [];
	try { attIDs = item.getAttachments(true) || []; }
	catch (e) { return ""; } // 附件条目上调用 getAttachments 会 throw，直接视为无 PDF
	attIDs = attIDs.filter(id => id != null);
	if (!attIDs.length) return "";
	let atts = Zotero.Items.get(attIDs) || [];
	let pdf = atts.find(a => a && typeof a.isPDFAttachment === "function" && a.isPDFAttachment());
	if (!pdf) return "";
	// v0.5.0：PDFWorker 直接调用失败/返回空文本时，退到 attachmentText
	// （Zotero 自带全文缓存层，内部最终也走 PDFWorker，可能命中已有缓存）
	let text = "";
	try {
		let res = await Zotero.PDFWorker.getFullText(pdf.id, maxPages);
		text = (res && res.text) || "";
	} catch (e) {
		Zotero.debug(`[abstract-tagger] PDFWorker 提取失败，尝试 attachmentText 兜底: ${e}`);
	}
	if (!text || !text.trim()) {
		try { text = (await pdf.attachmentText) || ""; }
		catch (e) { Zotero.debug(`[abstract-tagger] attachmentText 兜底失败: ${e}`); }
	}
	return text || "";
}

// 读取条目首个 PDF 附件前 N 页文本并提取摘要；无 PDF / 失败返回 ""。
// 提取结果仅在本次打标签流程的内存中使用，不回写条目摘要字段。
async function readPdfAbstract(item, maxPages) {
	return extractAbstractFromPDFText(await readPdfText(item, maxPages));
}

// v0.6.1：从条目 PDF 附件全文提取作者关键词——摘要（元数据）没有 Keywords
// 节时的回退数据源。无 PDF / 失败 / 提不出词返回 []。
// 提取结果仅在本次打标签流程的内存中使用，不回写条目。
async function readPdfKeywords(item, maxPages) {
	return extractKeywordsFromPdfText(await readPdfText(item, maxPages));
}

// 统计「人工标签」数（v0.5.0）：排除 type=1 自动标签与 / 开头内部标签
// （Zotero 保存条目会自动加 /unread、/read；订阅源更新等也会注入自动标签）。
// 旧代码按 getTags().length 全量统计，真实库条目几乎都 ≥2，导致默认阈值 2
// 时整批被跳过——这是「打不上标签」的首要原因（AI Tags 从不按标签数跳过）。
function countUserTags(item) {
	let tags = [];
	try { tags = item.getTags() || []; } catch (e) { return 0; }
	let n = 0;
	for (let t of tags) {
		if (!t || typeof t.tag !== "string") continue;
		if (t.tag.startsWith("/")) continue; // /unread /read 等内部标签
		if (t.type === 1) continue;          // 其他自动标签
		n++;
	}
	return n;
}

// 过滤 + 预取（v0.4.0 由同步 filterItems 改为异步 prepareItems）：
//   第一遍（同步）：库只读 / 无摘要 / 摘要过短 / 已有标签数达阈值
//   第二遍（并发池）：无摘要且开启 pdf.fallback 的条目 → 读 PDF 提取摘要
// cfg 由 processItems 传入（run 级缓存），返回 { todo, skip, pdf }
async function prepareItems(items, cfg) {
	let todo = [];
	let skip = { noAbstract: 0, short: 0, enoughTags: 0, readonly: 0 };
	let pdf = { ok: 0, fail: 0 };
	let needPdf = [];

	for (let item of items) {
		if (Zotero.Libraries.isEditable && !Zotero.Libraries.isEditable(item.libraryID)) {
			skip.readonly++;
			continue;
		}
		let abs = (item.getField("abstractNote") || "").trim();
		if (!abs) {
			if (cfg.pdf.fallback) needPdf.push(item);
			else skip.noAbstract++;
			continue;
		}
		if (cfg.minAbstractLen > 0 && abs.length < cfg.minAbstractLen) { skip.short++; continue; }
		if (cfg.skipThreshold > 0 && countUserTags(item) >= cfg.skipThreshold) { skip.enoughTags++; continue; }
		todo.push({ item, title: item.getField("title") || "", abstract: abs, fromPdf: false });
	}

	if (needPdf.length) {
		let total = needPdf.length;
		let done = 0;
		let pw = new Zotero.ProgressWindow({ window: Zotero.getMainWindow() });
		pw.changeHeadline(`Insert tags：读取 PDF 摘要 0/${total}`);
		pw.show();
		await runPool(needPdf, async (item) => {
			let entry = null;
			// 无摘要条目此前没查过标签数，这里补查（避免给标签已够的条目白读 PDF 后再跳过）
			let enoughTags = cfg.skipThreshold > 0 && countUserTags(item) >= cfg.skipThreshold;
			try {
				let abstract = await readPdfAbstract(item, cfg.pdf.pages);
				if (abstract && abstract.length >= 40 && !enoughTags) {
					entry = { item, title: item.getField("title") || "", abstract, fromPdf: true };
				} else {
					pdf.fail++;
				}
			} catch (e) {
				pdf.fail++;
				Zotero.debug(`[abstract-tagger] PDF 摘要提取失败（${item.getField("title")}）: ${e}`);
			}
			if (entry) {
				todo.push(entry);
				pdf.ok++;
			} else if (enoughTags) {
				skip.enoughTags++;
			} else {
				skip.noAbstract++;
			}
			done++;
			pw.changeHeadline(`Insert tags：读取 PDF 摘要 ${done}/${total}`);
		}, 3);
		pw.startCloseTimer(1200);
	}

	// 并发完成顺序不定，按条目 id 排序让批次顺序稳定（便于进度与复现）
	todo.sort((a, b) => (a.item.id || 0) - (b.item.id || 0));
	return { todo, skip, pdf };
}

// 轻量确认框（cfg.alwaysConfirm 优先于 pref，自测传 false 跳过弹窗）
function confirmStart(nTodo, nSkip, engine, cfg) {
	let always = cfg && typeof cfg.alwaysConfirm === "boolean"
		? cfg.alwaysConfirm
		: getPrefBool("write.alwaysConfirm", true);
	if (!always) return true;
	return Services.prompt.confirm(
		Zotero.getMainWindow(),
		"Insert tags",
		`将使用「${engineDisplayName(engine)}」对 ${nTodo} 个条目打标签（另有 ${nSkip} 个将被跳过）。继续？`
	);
}

// 与已有标签做大小写不敏感去重后 addTag，返回实际新增数
function applyTagsToItem(item, tags) {
	let existing = new Set(item.getTags().map(t => t.tag.toLowerCase()));
	let added = 0;
	for (let tag of tags) {
		let k = tag.toLowerCase();
		if (!existing.has(k)) {
			item.addTag(tag);
			existing.add(k);
			added++;
		}
	}
	return added;
}

function chunkArray(arr, size) {
	let out = [];
	for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
	return out;
}

// v0.6.1：摘要里没有作者关键词节时的 PDF 全文关键词回退（复用 pdf.fallback
// 总开关与 pdf.pages 页数）。返回关键词数组或 null（不需要/失败 → 引擎回退到
// 从摘要识别）。计数进 stats.pdfKw 随 lastrun 落盘；异常不外抛，生成照常进行。
async function pdfKeywordsForEntry(entry, cfg, stats) {
	if (!cfg.keywordsFirst || !cfg.pdf.fallback) return null;
	if (splitKeywords(entry.abstract).length) return null; // 摘要已有关键词节
	try {
		let kws = await readPdfKeywords(entry.item, cfg.pdf.pages);
		if (kws && kws.length) stats.pdfKw.ok++;
		else stats.pdfKw.empty++;
		return kws;
	} catch (e) {
		stats.pdfKw.fail++;
		Zotero.debug(`[abstract-tagger] PDF 关键词回退失败（${entry.title}）: ${e}`);
		return null;
	}
}

// 生成 + 分块事务写入 + 进度窗；单条生成失败只影响本条，单块失败不中断批次
// v0.4.0：run 级配置缓存（cfg），本地引擎每条让出主线程避免卡顿
// v0.5.0：返回 { stats, firstError, samples } 供 processItems 汇总反馈与诊断落盘
//（进度窗 3 秒自动关闭，失败详情只在弹窗/诊断文件里用户才看得到）
// v0.6.1：摘要无关键词节时逐条走 PDF 关键词回退（stats.pdfKw 记账）
async function writeAll(todo, skip, engine) {
	let cfg = loadRunConfig();
	let stats = { success: 0, notAdded: 0, genFailed: 0, failed: 0, pdfKw: { ok: 0, empty: 0, fail: 0 } };
	let firstError = "";
	let samples = [];
	let total = todo.length;
	let done = 0;
	let genDone = 0;
	let noteError = (label, e) => {
		let msg = String(e && e.message ? e.message : e);
		if (!firstError) firstError = label + "：" + msg.slice(0, 200);
		return msg;
	};

	let pw = new Zotero.ProgressWindow({ window: Zotero.getMainWindow() });
	pw.changeHeadline(`Insert tags 0/${total}`);
	pw.show();

	for (let group of chunkArray(todo, CHUNK_SIZE)) {
		// ---- 生成阶段（事务外：LLM 慢调用并发池；本地引擎分片让出） ----
		if (engine === "llm") {
			await runPool(group, async (entry) => {
				try {
					entry.tags = await llmGenerateTags(entry.title, entry.abstract, cfg,
						await pdfKeywordsForEntry(entry, cfg, stats));
				} catch (e) {
					entry.tags = null;
					stats.genFailed++;
					let msg = noteError("大模型生成失败（" + String(entry.title || "").slice(0, 40) + "）", e);
					Zotero.debug(`[abstract-tagger] 大模型生成失败（${entry.title}）: ${msg}`);
				}
				if (entry.tags && entry.tags.length && samples.length < 3) {
					samples.push({ title: String(entry.title || "").slice(0, 60), tags: entry.tags });
				}
				genDone++;
				pw.changeHeadline(`Insert tags：生成标签 ${genDone}/${total}`);
			}, cfg.llm.concurrency);
		} else {
			for (let entry of group) {
				try {
					entry.tags = localGenerateTags(entry.title, entry.abstract, cfg,
						await pdfKeywordsForEntry(entry, cfg, stats));
				} catch (e) {
					entry.tags = null;
					stats.genFailed++;
					let msg = noteError("本地生成失败（" + String(entry.title || "").slice(0, 40) + "）", e);
					Zotero.debug(`[abstract-tagger] 本地生成失败（${entry.title}）: ${msg}`);
				}
				if (entry.tags && entry.tags.length && samples.length < 3) {
					samples.push({ title: String(entry.title || "").slice(0, 60), tags: entry.tags });
				}
				genDone++;
				pw.changeHeadline(`Insert tags：生成标签 ${genDone}/${total}`);
				// 让出主线程：大批量时 UI 不再卡顿
				await Zotero.Promise.delay(0);
			}
		}

		// ---- 写入阶段 ----
		let results = [];
		try {
			await Zotero.DB.executeTransaction(async () => {
				for (let entry of group) {
					done++;
					let added = 0;
					if (entry.tags && entry.tags.length) {
						added = applyTagsToItem(entry.item, entry.tags);
						if (added > 0) await entry.item.save();
					}
					results.push(added > 0 ? "ok" : "none");
					pw.changeHeadline(`Insert tags ${done}/${total}`);
				}
			});
			for (let r of results) {
				if (r === "ok") stats.success++;
				else stats.notAdded++;
			}
		} catch (e) {
			stats.failed += group.length;
			let msg = noteError("写入事务失败", e);
			Zotero.debug("[abstract-tagger] 事务块写入失败（本块已回滚）: " + msg);
		}
	}

	let skipped = skip.noAbstract + skip.short + skip.enoughTags + skip.readonly;
	let summary = `完成：成功 ${stats.success} · 跳过 ${skipped} · 未新增 ${stats.notAdded}`
		+ (stats.genFailed ? ` · 生成失败 ${stats.genFailed}` : "")
		+ (stats.failed ? ` · 写入失败 ${stats.failed}` : "");
	pw.changeHeadline(summary);
	Zotero.debug(`[abstract-tagger] ${summary} `
		+ `(无摘要 ${skip.noAbstract} / 摘要过短 ${skip.short} / 标签已够 ${skip.enoughTags} / 库只读 ${skip.readonly})`);
	pw.startCloseTimer(3000);
	return { stats, firstError, samples };
}

// 诊断落盘（v0.5.0）：每次打标签运行把引擎/计数/跳过明细/首条错误/样本写入
// <数据目录>/abstract-tagger-lastrun.json。进度窗几秒即关、debug 日志普通用户
// 看不到，报障时让用户直接发这个文件即可定位。debug.report=false 关闭。
// 自测不经过 processItems，不受影响。
async function writeLastRunReport(data) {
	if (!getPrefBool("debug.report", true)) return;
	try {
		let dir = Zotero.DataDirectory.dir;
		let path;
		try { path = PathUtils.join(dir, "abstract-tagger-lastrun.json"); }
		catch (e) { path = dir + "/abstract-tagger-lastrun.json"; }
		await Zotero.File.putContentsAsync(path, JSON.stringify(data, null, 2));
	} catch (e) {
		Zotero.debug("[abstract-tagger] lastRun 诊断写入失败: " + e);
	}
}

// 统一管线入口：items → 预取（含 PDF 摘要回退）→ 确认 → 生成 → 写入
// v0.4.0：跳过原因汇总反馈；显式指定引擎时对跳过原因给出针对性提示
// v0.5.0：全程记录诊断并落盘；全部失败时弹窗展示首条错误
async function processItems(items, engine, opts) {
	opts = opts || {};
	let cfg = loadRunConfig();
	let t0 = Date.now();
	let diag = {
		plugin: PLUGIN_ID,
		version: PLUGIN_VERSION,
		finishedAt: null,
		durationMs: null,
		engine,
		context: opts.contextLabel || "选中条目",
		trigger: opts.autoRun ? "auto" : "manual",
		received: Array.isArray(items) ? items.length : 0,
		todo: 0,
		skip: null,
		pdf: null,
		stats: null,
		firstError: "",
		samples: [],
		status: ""
	};
	let finishDiag = async (status) => {
		diag.status = status;
		diag.finishedAt = new Date().toISOString();
		diag.durationMs = Date.now() - t0;
		await writeLastRunReport(diag);
	};

	try {
		let { todo, skip, pdf } = await prepareItems(items, cfg);
		diag.todo = todo.length;
		diag.skip = skip;
		diag.pdf = pdf;
		let nSkip = skip.noAbstract + skip.short + skip.enoughTags + skip.readonly;
		let scope = opts.contextLabel ? `${opts.contextLabel}中` : "";

		// 跳过原因明细（进 alert / debug）
		let skipDetail = `无摘要 ${skip.noAbstract} · 摘要过短 ${skip.short}`
			+ ` · 标签已够 ${skip.enoughTags} · 库只读 ${skip.readonly}`;

		if (!todo.length) {
			// 显式指定引擎时的针对性提示：为什么一条都做不了
			let hint = "";
			if (engine === "llm" && skip.noAbstract > 0 && !cfg.pdf.fallback) {
				hint = "\n\n提示：部分条目没有摘要。可在设置中开启「无摘要时读取 PDF 提取摘要」，"
					+ "或改用「使用本地规则打标签」补全元数据。";
			} else if (skip.enoughTags > 0) {
				hint = `\n\n提示：这 ${skip.enoughTags} 个条目已有 ${cfg.skipThreshold} 个及以上人工标签，按设置中的跳过阈值被跳过。`
					+ "如需强制补标签，可在设置中把「已有标签数达到阈值时跳过」改为 0。";
			}
			if (opts.autoRun) {
				// 自动模式不弹窗（用户可能正在操作），跳过详情进 debug 与诊断文件
				Zotero.debug(`[abstract-tagger] 自动打标签没有待处理条目：${scope}${skipDetail}${hint}`);
			} else {
				Zotero.alert(
					Zotero.getMainWindow(),
					"Insert tags",
					`${scope}没有需要打标签的条目。\n\n跳过统计：${skipDetail}${hint}`
				);
			}
			await finishDiag("no_todo");
			return;
		}

		// 大模型引擎缺 Key：确认前就失败，避免整批空跑
		if (engine === "llm" && !cfg.llm.apiKey.trim()) {
			if (opts.autoRun) {
				Zotero.debug("[abstract-tagger] 自动打标签跳过：尚未配置大模型 API Key");
			} else {
				Zotero.alert(
					Zotero.getMainWindow(),
					"Insert tags",
					"尚未配置大模型 API Key。\n\n请通过「Insert tags → 打开设置…」填入 API Key 后再使用大模型引擎，"
					+ "或改用「使用本地规则打标签」。"
				);
			}
			await finishDiag("no_api_key");
			return;
		}

		if (opts.noConfirm !== true && !confirmStart(todo.length, nSkip, engine, cfg)) {
			await finishDiag("cancelled");
			return;
		}

		let fromPdf = todo.filter(e => e.fromPdf).length;
		Zotero.debug(`[abstract-tagger] 待处理 ${todo.length}（其中 PDF 提取摘要 ${fromPdf}）`
			+ `；跳过明细：${skipDetail}`
			+ (cfg.pdf.fallback ? `；PDF 回退：成功 ${pdf.ok} / 失败 ${pdf.fail}` : ""));

		let { stats, firstError, samples } = await writeAll(todo, skip, engine);
		diag.stats = stats;
		diag.firstError = firstError;
		diag.samples = samples;
		await finishDiag("done");

		// 全部失败：进度窗 3 秒即关，必须弹窗把失败原因顶到用户眼前
		//（自动模式例外：不打断用户操作，失败详情落在 debug 与诊断文件）
		if (stats.success === 0 && (stats.genFailed + stats.failed) > 0) {
			if (opts.autoRun) {
				Zotero.debug(`[abstract-tagger] 自动打标签全部失败：${firstError || "未知"}`);
			} else {
				Zotero.alert(
					Zotero.getMainWindow(),
					"Insert tags",
					`本次打标签全部失败（待处理 ${todo.length} 个，成功 0 个）。\n\n`
					+ `失败原因：${firstError || "未知"}\n\n`
					+ `详细诊断已写入数据目录下的 abstract-tagger-lastrun.json，报障时请一并提交。`
				);
			}
		}
	} catch (e) {
		diag.firstError = diag.firstError || String(e && e.message ? e.message : e);
		try { await finishDiag("error"); } catch (_) { /* 落盘失败不掩盖原异常 */ }
		throw e;
	}
}

/******************************************************************************/
/******************************* 菜单与入口 ***********************************/

// MenuData 没有 label 字段：onShowing 钩子里直接写固定中文标签
function zhLabel(label) {
	return (event, ctx) => {
		if (ctx && ctx.menuElem) ctx.menuElem.setAttribute("label", label);
	};
}

// 打开设置窗口并定位到本插件面板
function openPrefsPane() {
	try {
		let win = Zotero.getMainWindow();
		if (Zotero.Utilities && Zotero.Utilities.Internal && Zotero.Utilities.Internal.openPreferences) {
			Zotero.Utilities.Internal.openPreferences(PREFS_PANE_ID);
		} else if (win && win.openPreferences) {
			win.openPreferences();
		} else {
			Zotero.alert(win, "Insert tags", "请从 工具 → 设置 打开「Insert tags」面板");
		}
	} catch (e) {
		Zotero.debug("[abstract-tagger] 打开设置失败: " + e);
	}
}

// 主入口：文献列表选中条目。choice = "current" | "llm" | "local"
async function runTagging(choice) {
	try {
		let engine = resolveEngine(choice);
		let { items, error } = await collectSelectedItems();
		if (error) {
			Zotero.alert(Zotero.getMainWindow(), "Insert tags", error);
			return;
		}
		if (!items.length) {
			Zotero.alert(Zotero.getMainWindow(), "Insert tags", "选中内容中没有可处理的常规条目。");
			return;
		}
		await processItems(items, engine);
	} catch (e) {
		Zotero.debug("[abstract-tagger] runTagging 异常: " + e);
		try {
			Zotero.alert(Zotero.getMainWindow(), "Insert tags", "执行出错：" + (e && e.message ? e.message : e));
		} catch (_) { /* 忽略 */ }
	}
}

// 主入口：整个分类（含子分类）。右键分类 → Insert tags
// v0.4.0：分类定位改为菜单 ctx.collectionTreeRows[0]（pane.collectionTreeRow getter 已废弃且多选 throw），
//         兜底走 pane.getSelectedCollection()（返回 row.ref，多选 throw，仅普通分类）
async function runCollectionTagging(choice, ctx) {
	try {
		let engine = resolveEngine(choice);
		let row = null;
		// 右键菜单 ctx 携带的选中行：右键即固定，不受点击时序影响；多选时取第一行
		if (ctx && Array.isArray(ctx.collectionTreeRows) && ctx.collectionTreeRows.length) {
			row = ctx.collectionTreeRows[0];
		}
		let collection = null;
		if (row && typeof row.isCollection === "function" && row.isCollection()
				&& row.ref && row.ref.id != null) {
			collection = Zotero.Collections.get(row.ref.id) || row.ref;
		}
		// 兜底：活动 ZoteroPane 当前选中分类（无 ctx / ctx 行不是普通分类时）
		if (!collection) {
			let pane = Zotero.getActiveZoteroPane();
			if (pane && typeof pane.getSelectedCollection === "function") {
				let c = null;
				try { c = pane.getSelectedCollection(); } catch (e) { c = null; } // 多选会 throw
				if (c && c.id != null) collection = Zotero.Collections.get(c.id) || c;
			}
		}
		if (!collection || collection.id == null) {
			Zotero.alert(Zotero.getMainWindow(), "Insert tags", "请先在左侧分类栏中选中一个分类。");
			return;
		}
		// 智能收藏夹（保存的搜索）/订阅源：友好提示而非报错（仅 row 路径可识别；
		// getSelectedCollection 兜底只会返回普通分类）
		if (row && row.isSearch && row.isSearch()) {
			Zotero.alert(Zotero.getMainWindow(), "Insert tags",
				"「智能收藏夹」（保存的搜索）是动态查询结果，不适合批量写入标签。\n请右键普通分类使用本功能。");
			return;
		}
		if (row && row.isFeed && row.isFeed()) {
			Zotero.alert(Zotero.getMainWindow(), "Insert tags", "订阅源（Feed）条目不支持批量打标签。");
			return;
		}
		let items = collectCollectionItems(collection);
		if (!items.length) {
			Zotero.alert(Zotero.getMainWindow(), "Insert tags",
				`分类「${collection.getField("name") || collection.name}」（含子分类）中没有常规条目。`);
			return;
		}
		await processItems(items, engine, { contextLabel: `分类「${collection.getField("name") || collection.name}」` });
	} catch (e) {
		Zotero.debug("[abstract-tagger] runCollectionTagging 异常: " + e);
		try {
			Zotero.alert(Zotero.getMainWindow(), "Insert tags", "执行出错：" + (e && e.message ? e.message : e));
		} catch (_) { /* 忽略 */ }
	}
}

/******************************************************************************/
/******************************** 自动打标签 **********************************/
/******************************************************************************/

// v0.6.0 规则：新增文献自动打标签（auto.enabled，默认开）。
// Notifier 监听 item/add，8 秒去抖合并批量导入后按默认引擎直接写入：
//   - 不弹确认框、不弹失败窗（打断用户操作），详情进 debug 与 lastrun.json
//   - 标签写入只触发 modify（item）与 item-tag 事件，不进 add 分支，无循环风险

// 自动打标签候选过滤：常规条目、非订阅源、所在库可编辑（同步过滤，
// 伪造对象 / 只读库条目在这里丢弃；伪造 id 由 runAutoTagging 的 getAsync 兜底）
function autoFilterItems(items) {
	let out = [];
	for (let it of (items || [])) {
		if (!it || typeof it.isRegularItem !== "function" || !it.isRegularItem()) continue;
		if (it.isFeedItem) continue;
		if (it.id == null) continue;
		try {
			if (typeof it.isEditable === "function" && !it.isEditable()) continue;
		} catch (e) { continue; }
		out.push(it);
	}
	return out;
}

const autoState = { queue: new Set(), armed: false, running: false, observerID: null };

function autoEnqueue(ids) {
	// 自测期间不启动自动流程（自测临时条目的 add 事件同样会进 Notifier）
	if (getPrefBool("debug.selftest", false)) return;
	if (!getPrefBool("auto.enabled", true)) return;
	for (let id of (ids || [])) {
		let n = Number(id);
		if (Number.isFinite(n)) autoState.queue.add(n);
	}
	if (!autoState.queue.size) return;
	autoScheduleDebounce();
}

// 防抖：notify 只入队 + 武装一次 8s 定时器；到点取走整批队列处理
function autoScheduleDebounce() {
	if (autoState.armed) return;
	autoState.armed = true;
	Zotero.Promise.delay(8000).then(() => {
		autoState.armed = false;
		let ids = Array.from(autoState.queue);
		autoState.queue.clear();
		if (!ids.length) return;
		return runAutoTagging(ids);
	}).catch(e => {
		Zotero.debug("[abstract-tagger] 自动打标签运行出错：" + e);
	});
}

// 解析真实条目（getAsync 兜底丢弃已删除/伪造 id）→ 复用 resolveRegularItems
// （子条目→父条目、去重）→ 按默认引擎无确认写入
async function runAutoTagging(ids) {
	if (autoState.running) {
		// 上一批还在写库：重新入队再排一轮，避免并发写
		for (let id of (ids || [])) autoState.queue.add(id);
		autoScheduleDebounce();
		return;
	}
	autoState.running = true;
	try {
		if (!getPrefBool("auto.enabled", true)) return;
		let items = [];
		for (let id of (ids || [])) {
			try {
				let it = await Zotero.Items.getAsync(id);
				if (it) items.push(it);
			} catch (e) { /* 已删除 / 伪造 id：丢弃 */ }
		}
		let candidates = await resolveRegularItems(autoFilterItems(items));
		if (!candidates.length) return;
		let cfg = loadRunConfig();
		Zotero.debug(`[abstract-tagger] 自动打标签开始：${candidates.length} 个新条目，引擎=${cfg.engine}`);
		await processItems(candidates, cfg.engine, {
			noConfirm: true,
			autoRun: true,
			contextLabel: "自动（新增文献）"
		});
	} finally {
		autoState.running = false;
	}
}

const AUTO_OBSERVER = {
	notify(event, type, ids, extraData) {
		if (event !== "add" || type !== "item") return;
		try { autoEnqueue(ids); }
		catch (e) { Zotero.debug("[abstract-tagger] 自动打标签入队失败：" + e); }
	}
};

function registerMenus() {
	// 条目右键菜单（main/library/item 属于 GROUPED_TARGETS，顶层 submenu 合法）
	try {
		Zotero.MenuManager.registerMenu({
			menuID: MENU_ID_ITEM,
			pluginID: PLUGIN_ID,
			target: "main/library/item",
			menus: [{
				menuType: "submenu",
				onShowing: zhLabel("Insert tags"),
				menus: [
					{
						menuType: "menuitem",
						onCommand: () => runTagging("current"),
						onShowing: zhLabel("开始打标签（使用当前引擎）")
					},
					{
						menuType: "menuitem",
						onCommand: () => runTagging("llm"),
						onShowing: zhLabel("使用大模型打标签")
					},
					{
						menuType: "menuitem",
						onCommand: () => runTagging("local"),
						onShowing: zhLabel("使用本地规则打标签")
					},
					{ menuType: "separator" },
					{
						menuType: "menuitem",
						onCommand: openPrefsPane,
						onShowing: zhLabel("打开设置…")
					}
				]
			}]
		});
		Zotero.debug("[abstract-tagger] 条目菜单注册成功");
	} catch (e) {
		Zotero.debug("[abstract-tagger] 条目菜单注册失败: " + e);
	}

	// 分类右键菜单：整个分类（含子分类）
	try {
		Zotero.MenuManager.registerMenu({
			menuID: MENU_ID_COLLECTION,
			pluginID: PLUGIN_ID,
			target: "main/library/collection",
			menus: [{
				menuType: "submenu",
				onShowing: zhLabel("Insert tags（整个分类）"),
				menus: [
					{
						menuType: "menuitem",
						// onCommand 契约：(event, ctx)；ctx.collectionTreeRows 为右键时固定的选中行
						onCommand: (ev, ctx) => runCollectionTagging("current", ctx),
						onShowing: zhLabel("开始打标签（使用当前引擎）")
					},
					{
						menuType: "menuitem",
						onCommand: (ev, ctx) => runCollectionTagging("llm", ctx),
						onShowing: zhLabel("使用大模型打标签")
					},
					{
						menuType: "menuitem",
						onCommand: (ev, ctx) => runCollectionTagging("local", ctx),
						onShowing: zhLabel("使用本地规则打标签")
					}
				]
			}]
		});
		Zotero.debug("[abstract-tagger] 分类菜单注册成功");
	} catch (e) {
		Zotero.debug("[abstract-tagger] 分类菜单注册失败: " + e);
	}
}

/******************************************************************************/
/****************************** 设置面板注册 **********************************/

function registerPrefsPane(rootURI) {
	try {
		Zotero.PreferencePanes.register({
			id: PREFS_PANE_ID,
			pluginID: PLUGIN_ID,
			src: rootURI + "prefs.xhtml",
			scripts: [rootURI + "preferences.js"],
			label: "Insert tags"
		});
		Zotero.debug("[abstract-tagger] 设置面板注册成功");
	} catch (e) {
		Zotero.debug("[abstract-tagger] 设置面板注册失败: " + e);
	}
}

/******************************************************************************/
/********************************* 门控自测 ***********************************/
/* debug.selftest=true 时 startup 后自动运行；结果写
 * <数据目录>/abstract-tagger-selftest.json；无论成败结束都把 pref 复位 false。
 * 约束：不弹任何阻塞对话框；临时条目/分类即建即删，净零残留。            */

function assert(cond, msg) {
	if (!cond) throw new Error(msg || "断言失败");
}

// 1) 偏好读写 roundtrip
function testPrefs() {
	let origEngine = getPrefString("engine", "llm");
	let origThr = getPrefInt("write.skipThreshold", 2);
	Services.prefs.setStringPref(PREF_PREFIX + "engine", "dict");
	Services.prefs.setIntPref(PREF_PREFIX + "write.skipThreshold", 7);
	let okEngine = getPrefString("engine", "") === "dict";
	let okThr = getPrefInt("write.skipThreshold", 0) === 7;
	Services.prefs.setStringPref(PREF_PREFIX + "engine", origEngine);
	Services.prefs.setIntPref(PREF_PREFIX + "write.skipThreshold", origThr);
	assert(okEngine && okThr, `roundtrip 失败 engine=${okEngine} threshold=${okThr}`);
	return `string/int roundtrip ✓（当前默认引擎=${origEngine}）`;
}

// 2) 词频引擎：目标词「深度学习」「医学影像」均多次出现且应入选
function testFreq() {
	let abs = "深度学习方法在医学影像分析中的应用。本文提出一种基于深度学习的医学影像分割模型，"
		+ "在多个医学影像数据集上验证了深度学习模型的有效性，推动了医学影像智能分析的发展。";
	let tags = freqGenerateTags("基于深度学习的医学影像分割", abs, 4);
	assert(tags.includes("深度学习"), "词频结果缺少「深度学习」: " + JSON.stringify(tags));
	assert(tags.includes("医学影像"), "词频结果缺少「医学影像」: " + JSON.stringify(tags));
	return "freq → " + JSON.stringify(tags);
}

// 3) 词典引擎：规则命中 + 大小写不敏感 + 坏规则回退词频
function testDict() {
	let orig = getPrefString("local.rules", "[]");
	try {
		Services.prefs.setStringPref(PREF_PREFIX + "local.rules", JSON.stringify([
			{ tag: "知识图谱", keywords: ["知识图谱", "Knowledge Graph"] },
			{ tag: "联邦学习", keywords: ["联邦学习"] }
		]));
		let tags = localGenerateTags("A Survey of Knowledge Graph", "本文系统综述知识图谱的构建与推理方法。");
		assert(JSON.stringify(tags) === JSON.stringify(["知识图谱"]),
			"dict 结果=" + JSON.stringify(tags) + "，期望 [\"知识图谱\"]");
		Services.prefs.setStringPref(PREF_PREFIX + "local.rules", "{bad json");
		let tags2 = localGenerateTags("基于深度学习的医学影像分割",
			"深度学习方法用于医学影像分析。深度学习模型在医学影像数据集上表现优异。");
		assert(Array.isArray(tags2) && tags2.length > 0, "坏规则未回退到词频引擎");
		return `dict 命中 ✓（${JSON.stringify(tags)}）；坏规则回退 freq ✓（${JSON.stringify(tags2)}）`;
	} finally {
		Services.prefs.setStringPref(PREF_PREFIX + "local.rules", orig);
	}
}

// 4) applyTagsToItem：临时条目 + 大小写不敏感去重（3 个标签 → 新增 2）
//    用户库装有其他插件，notifier 可能给临时条目注入额外标签，
//    因此 saveTx 后只断言「目标标签在、case 变体不在」，不断言总数
async function testApplyTags() {
	let item = new Zotero.Item("journalArticle");
	item.setField("title", "【abstract-tagger 自测临时条目，自动删除】");
	item.setField("abstractNote", "abstract-tagger selftest placeholder abstract. This temporary item is erased right after the check.");
	await item.saveTx();
	try {
		let added = applyTagsToItem(item, ["自测标签A", "自测标签a", "SelfTest B"]);
		assert(added === 2, `新增标签数=${added}，期望 2（大小写不敏感去重）`);
		await item.saveTx();
		let names = item.getTags().map(t => t.tag);
		assert(names.includes("自测标签A") && names.includes("SelfTest B"),
			`saveTx 后缺少目标标签: ${JSON.stringify(names)}`);
		assert(!names.includes("自测标签a"),
			`case 变体「自测标签a」不应单独写入: ${JSON.stringify(names)}`);
		return `大小写不敏感去重 ✓（3 个标签 → 新增 ${added}；saveTx 后标签=${JSON.stringify(names)}）`;
	} finally {
		try { await item.eraseTx(); }
		catch (e) { Zotero.debug("[abstract-tagger][selftest] 临时条目清理失败: " + e); }
	}
}

// 5) 设置面板已注册
function testPaneRegistered() {
	let panes = Zotero.PreferencePanes.pluginPanes || [];
	let pane = panes.find(p => p.id === PREFS_PANE_ID);
	assert(pane, `pluginPanes 中未找到 ${PREFS_PANE_ID}`);
	assert(pane.pluginID === PLUGIN_ID, "pane.pluginID 不匹配: " + pane.pluginID);
	return "面板已注册 ✓（label=" + (pane.rawLabel || pane.label || "") + "）";
}

// 6) 两个菜单均已注册
//    注意：注册后 MenuManager 会把 option.menuID 改写为
//    CSS.escape(pluginID + "-" + menuID)，不能用原始 menuID 全等比对；
//    按 pluginID 精确匹配 + menuID 后缀匹配，失败时 dump 现有注册便于诊断
function menuOptionDump(targetType) {
	try {
		return Zotero.MenuManager._menuManager.getCustomMenuOptions(targetType)
			.map(o => `${o.pluginID || "?"} :: ${o.menuID}`).join(" | ") || "(空)";
	} catch (e) {
		return "(dump 失败: " + e + ")";
	}
}

function testMenusRegistered() {
	let itemOpts = Zotero.MenuManager._menuManager.getCustomMenuOptions("main/library/item");
	let colOpts = Zotero.MenuManager._menuManager.getCustomMenuOptions("main/library/collection");
	assert(itemOpts.some(o => o.pluginID === PLUGIN_ID && o.menuID.endsWith(MENU_ID_ITEM)),
		`条目菜单未注册；现有 item 菜单: [${menuOptionDump("main/library/item")}]`);
	assert(colOpts.some(o => o.pluginID === PLUGIN_ID && o.menuID.endsWith(MENU_ID_COLLECTION)),
		`分类菜单未注册；现有 collection 菜单: [${menuOptionDump("main/library/collection")}]`);
	return "item/collection 菜单注册 ✓";
}

// 7) 合成菜单 DOM：顶层 + 子项的中文 label 全部正确
//    （无 event 调用时 onShowing 挂 popupshowing(once)，逐层 dispatch 触发）
async function testMenuDOM() {
	let win = Zotero.getMainWindow();
	let doc = win.document;
	let popup = doc.createXULElement("menupopup");
	doc.documentElement.appendChild(popup);
	try {
		let option = Zotero.MenuManager._menuManager
			.getCustomMenuOptions("main/library/item")
			.find(o => o.pluginID === PLUGIN_ID && o.menuID.endsWith(MENU_ID_ITEM));
		assert(option, "自测取菜单 option 失败；现有 item 菜单: [" + menuOptionDump("main/library/item") + "]");
		// 用内部方法只构建本插件菜单，避免其他插件 onShowing 的副作用
		Zotero.MenuManager._menuManager.updateMenuPopup(popup, option.menus, "main/library/item", {});

		let topMenu = popup.querySelector("& > menu");
		assert(topMenu, "合成 popup 中未找到顶层 menu");
		popup.dispatchEvent(new win.Event("popupshowing"));
		assert(topMenu.getAttribute("label") === "Insert tags",
			"顶层菜单 label=" + topMenu.getAttribute("label"));

		let subPopup = topMenu.querySelector("& > menupopup");
		assert(subPopup, "子菜单 popup 不存在");
		subPopup.dispatchEvent(new win.Event("popupshowing"));
		let labels = [...subPopup.querySelectorAll("menuitem")].map(mi => mi.getAttribute("label"));
		for (let l of ["开始打标签（使用当前引擎）", "使用大模型打标签", "使用本地规则打标签", "打开设置…"]) {
			assert(labels.includes(l), `缺少子菜单项「${l}」，实际=${JSON.stringify(labels)}`);
		}
		return `顶层「Insert tags」+ 4 个中文子项 ✓`;
	} finally {
		try { popup.remove(); } catch (e) { /* 忽略 */ }
	}
}

// 8) 面板真实渲染：打开设置窗口 → 轮询面板 DOM + 初始化哨兵（≤15s）
//    注意：preferences.xhtml 的 windowtype 是 "zotero:pref"（不是 "zotero:preferences"）
async function testPaneContent() {
	let prefsWin = null;
	try {
		Zotero.Utilities.Internal.openPreferences(PREFS_PANE_ID);
	} catch (e) {
		throw new Error("openPreferences 调用失败: " + e);
	}
	let deadline = Date.now() + 15000;
	let lastState = "设置窗口未打开";
	try {
		while (Date.now() < deadline) {
			prefsWin = Services.wm.getMostRecentWindow("zotero:pref");
			if (prefsWin && prefsWin.document) {
				let root = prefsWin.document.getElementById("agtag-prefs");
				if (root) {
					lastState = "root 已渲染，data-agtag-init=" + root.getAttribute("data-agtag-init")
						+ "，data-agtag-error=" + root.getAttribute("data-agtag-error");
					if (root.getAttribute("data-agtag-init") === "1") {
						let rg = prefsWin.document.getElementById("agtag-engine");
						let nRadio = rg ? rg.querySelectorAll("radio").length : 0;
						assert(nRadio >= 3, `引擎单选组 radio 数=${nRadio}，期望 ≥3`);
						return `面板渲染+初始化哨兵 ✓（radio=${nRadio}）`;
					}
				} else {
					lastState = "设置窗口已打开，但 #agtag-prefs 未渲染";
				}
			}
			await Zotero.Promise.delay(200);
		}
		throw new Error("15s 内面板未就绪；最后状态: " + lastState);
	} finally {
		try { if (prefsWin) prefsWin.close(); } catch (e) { /* 忽略 */ }
	}
}

// 9) 大模型引擎端到端（本机 mock：127.0.0.1:8787，回复正文夹带说明文字，
//    验证括号深度提取）；临时换 baseURL/key，finally 恢复
async function testLLMMock() {
	let origURL = getPrefString("llm.baseURL", "https://api.deepseek.com/v1");
	let origKey = getPrefString("llm.apiKey", "");
	Services.prefs.setStringPref(PREF_PREFIX + "llm.baseURL", "http://127.0.0.1:8787/v1");
	Services.prefs.setStringPref(PREF_PREFIX + "llm.apiKey", "selftest-mock-key");
	try {
		let tags = await llmGenerateTags("大模型自测标题", "这是给本地 mock 服务用的自测摘要，内容长度充足。");
		assert(JSON.stringify(tags) === JSON.stringify(["大模型标签A", "大模型标签B"]),
			"mock 结果=" + JSON.stringify(tags));
		return "mock 端到端 ✓ " + JSON.stringify(tags);
	} finally {
		Services.prefs.setStringPref(PREF_PREFIX + "llm.baseURL", origURL);
		Services.prefs.setStringPref(PREF_PREFIX + "llm.apiKey", origKey);
	}
}

// 10) 分类递归收集：临时分类+子分类+跨层重复条目 → 递归 + 按 id 去重
async function testCollectionScope() {
	const DBG = "[abstract-tagger][selftest] scope: ";
	// v0.6.4 根因修复：run 8 取证证实第二类挂起——saveTx 的事务提交后，
	// executeTransaction 经 DB commit callback 逐个 await notifier 观察者
	// （db.js L533-537 → notifier.js L167），测试中途恰逢外部插件异步
	// startup 插队（zotero-format-metadata APP_STARTUP），其观察者 promise
	// 挂住 → c2.saveTx 永不 resolve、i1.saveTx 从未被调用（事务已提交、
	// DB 空闲，纯 promise 链挂）。skipNotifier 让写入不进 notifier 队列，
	// 从源头隔离外部插件观察者。
	let libID = Zotero.Libraries.userLibraryID;
	Zotero.debug(DBG + "步骤1 创建父分类前");
	let c1 = new Zotero.Collection();
	c1.libraryID = libID;
	c1.name = "【abstract-tagger 自测-临时分类】";
	await c1.saveTx({ skipNotifier: true });
	Zotero.debug(DBG + "步骤2 创建子分类前");
	let c2 = new Zotero.Collection();
	c2.libraryID = libID;
	c2.name = "【abstract-tagger 自测-临时子分类】";
	c2.parentID = c1.id;
	await c2.saveTx({ skipNotifier: true });
	Zotero.debug(DBG + "步骤3 创建条目A前");
	let i1 = new Zotero.Item("journalArticle");
	i1.setField("title", "【自测条目A，自动删除】");
	await i1.saveTx({ skipNotifier: true });
	Zotero.debug(DBG + "步骤4 创建条目B前");
	let i2 = new Zotero.Item("journalArticle");
	i2.setField("title", "【自测条目B，自动删除】");
	await i2.saveTx({ skipNotifier: true });
	try {
		// addItem 是 async 且要求活动事务（无事务直接抛错），不需要再 saveTx；
		// getChildItems/getChildCollections 依赖 childItems/childCollections 数据已加载
		Zotero.debug(DBG + "步骤5 loadAllData 前");
		await c1.loadAllData();
		await c2.loadAllData();
		Zotero.debug(DBG + "步骤6 addItem 事务前");
		await Zotero.DB.executeTransaction(async () => {
			await c1.addItem(i1.id);
			await c2.addItem(i2.id);
			await c1.addItem(i2.id); // 跨层重复 → 应去重
		});
		Zotero.debug(DBG + "步骤7 递归收集前");
		let got = collectCollectionItems(c1);
		let ids = new Set(got.map(it => it.id));
		assert(got.length === 2, `收集条目数=${got.length}，期望 2（跨层重复按 id 去重）`);
		assert(ids.has(i1.id) && ids.has(i2.id), "递归收集缺少子分类条目");
		return `递归收集+去重 ✓（父1 + 子1 + 跨层重复1 → ${got.length} 条）`;
	} finally {
		Zotero.debug(DBG + "finally 批量清理前");
		// v0.6.4：改批量 erase——单事务内逐个删，已级联删除的对象 getAsync
		// 返回 null 自动 continue，不再复现 run 6「父删级联子→再删子永久挂」；
		// skipNotifier 同样隔离 delete 观察者
		try {
			let iids = [i1.id, i2.id].filter(x => x);
			if (iids.length) await Zotero.Items.erase(iids, { skipNotifier: true });
			let cids = [c2.id, c1.id].filter(x => x); // 子分类在前，先删子再删父
			if (cids.length) await Zotero.Collections.erase(cids, { skipNotifier: true });
		} catch (e) { Zotero.debug("[abstract-tagger][selftest] 临时对象清理失败: " + e); }
	}
}

// 11) PDF 摘要回退（v0.4.0）：合成文本过启发式 + 内存构造最小合法 PDF
//     （xref 偏移程序化计算）→ 挂到常规条目 → readPdfAbstract 走 PDFWorker 提取
async function testPDFAbstractFallback() {
	// 纯函数：摘要标记定位 + 正文截断
	let synthetic = "Some Paper Title\nAbstract\n"
		+ "Deep learning models improve semantic tagging of scholarly documents in this selftest paragraph.\n"
		+ "1 Introduction\nBody follows here.";
	let got = extractAbstractFromPDFText(synthetic);
	assert(got.includes("semantic tagging"), "合成文本提取=" + JSON.stringify(got));
	assert(!got.includes("Introduction"), "不应包含正文标记之后的内容");
	let noMark = extractAbstractFromPDFText(
		"Just plain body text with no labelled section at all, long enough to pass "
		+ "the quality gate of the fallback path in the heuristic extractor.");
	assert(noMark.includes("Just plain body"), "无标记回退=" + JSON.stringify(noMark));

	// 最小合法 PDF：Catalog/Pages/Page/Contents(Font Helvetica)/Font，全 ASCII
	let stream = [
		"BT", "/F1 12 Tf", "72 720 Td",
		"(Selftest Paper Title) Tj", "0 -24 Td",
		"(Abstract) Tj", "0 -20 Td",
		"(Deep learning models improve semantic tagging of scholarly documents in this selftest paragraph.) Tj",
		"ET"
	].join("\n") + "\n";
	let objs = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R"
		+ " /Resources << /Font << /F1 5 0 R >> >> >>",
		"<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
	];
	let header = "%PDF-1.4\n";
	let body = "";
	let offsets = [];
	for (let i = 0; i < objs.length; i++) {
		offsets.push(header.length + body.length);
		body += (i + 1) + " 0 obj\n" + objs[i] + "\nendobj\n";
	}
	let xrefStart = header.length + body.length;
	let xref = "xref\n0 " + (objs.length + 1) + "\n0000000000 65535 f \n";
	for (let off of offsets) {
		xref += String(off).padStart(10, "0") + " 00000 n \n";
	}
	let pdf = header + body + xref
		+ "trailer\n<< /Size " + (objs.length + 1) + " /Root 1 0 R >>\n"
		+ "startxref\n" + xrefStart + "\n%%EOF\n";

	let dir = Zotero.DataDirectory.dir; // 临时 PDF 放数据目录（自测结束即删）
	let pdfPath;
	try { pdfPath = PathUtils.join(dir, "abstract-tagger-selftest.pdf"); }
	catch (e) { pdfPath = dir + "/abstract-tagger-selftest.pdf"; }
	await Zotero.File.putContentsAsync(pdfPath, pdf);

	let item = new Zotero.Item("journalArticle");
	item.libraryID = Zotero.Libraries.userLibraryID;
	item.setField("title", "【自测条目C，自动删除】");
	await item.saveTx();
	let att = null;
	try {
		att = await Zotero.Attachments.importFromFile({ file: pdfPath, parentItemID: item.id });
		// getAttachments 内部 _requireData('childItems')：已识别的条目未加载会 throw，
		// 必须先 loadAllData()（附件已由 importFromFile 提交，DB 查询可见）
		await item.loadAllData();
		assert(att && typeof att.isPDFAttachment === "function" && att.isPDFAttachment(),
			"导入的附件应被识别为 PDF 附件");
		let abs = await readPdfAbstract(item, 3);
		assert(abs && abs.includes("semantic tagging"),
			"PDF 提取摘要失败：" + JSON.stringify(abs));
		return `PDF 摘要回退 ✓（提取 ${abs.length} 字符）`;
	} finally {
		if (att) { try { await att.eraseTx(); } catch (e) { /* 可能已随父级联删除 */ } }
		try { await item.eraseTx(); }
		catch (e) { Zotero.debug("[abstract-tagger][selftest] 临时条目清理失败: " + e); }
		try { await IOUtils.remove(pdfPath, { ignoreAbsent: true }); }
		catch (e) { Zotero.debug("[abstract-tagger][selftest] 临时 PDF 清理失败: " + e); }
	}
}

// 12) countUserTags（v0.5.0）：人工标签计数排除 type=1 自动标签与 / 开头内部标签
//     这是跳过阈值的新统计口径——真实库条目普遍带 Zotero 自动加的 /unread，
//     旧代码按 getTags().length 全量统计导致默认阈值下整批跳过
async function testCountUserTags() {
	let item = new Zotero.Item("journalArticle");
	item.setField("title", "【abstract-tagger 自测临时条目，自动删除】");
	await item.saveTx();
	try {
		item.addTag("自测人工标签甲", 0);
		item.addTag("自测人工标签乙", 0);
		item.addTag("自测自动标签丙", 1); // type=1 自动标签 → 排除
		item.addTag("/unread", 0);       // / 开头内部标签 → 无论 type 都排除
		await item.saveTx();
		let total = item.getTags().length;
		let n = countUserTags(item);
		assert(n === 2, `countUserTags=${n}，期望 2（共 ${total} 个标签中排除自动/内部标签）`);
		return `人工标签计数 ✓（getTags 共 ${total} → 计 ${n}）`;
	} finally {
		try { await item.eraseTx(); }
		catch (e) { Zotero.debug("[abstract-tagger][selftest] 临时条目清理失败: " + e); }
	}
}

// 13) resolveRegularItems（v0.5.0）：子条目（笔记）解析到父条目并按 id 去重
//     对齐 AI Tags：用户直接选中 PDF/笔记行时处理其父条目，而不是报「没有可处理条目」
async function testResolveChildToParent() {
	let parent = new Zotero.Item("journalArticle");
	parent.setField("title", "【abstract-tagger 自测临时父条目，自动删除】");
	await parent.saveTx();
	let note = new Zotero.Item("note");
	note.parentItemID = parent.id; // setter 内部转 parentKey（dataObject.js L277）
	note.setNote("abstract-tagger selftest placeholder note.");
	await note.saveTx();
	try {
		// [笔记, 父条目] 都解析到同一个父条目 → 去重后只剩 1 条
		let out = await resolveRegularItems([note, parent, null]);
		assert(out.length === 1, `解析结果 ${out.length} 条，期望 1（子条目→父条目后按 id 去重）`);
		assert(out[0].id === parent.id, "解析结果不是父条目");
		return "子条目→父条目解析 + 按 id 去重 ✓";
	} finally {
		try { await note.eraseTx(); }
		catch (e) { Zotero.debug("[abstract-tagger][selftest] 临时笔记清理失败: " + e); }
		try { await parent.eraseTx(); }
		catch (e) { Zotero.debug("[abstract-tagger][selftest] 临时父条目清理失败: " + e); }
	}
}

async function testKeywordsFirst() {
	// 英文关键词节（Keywords:，逗号/分号混排）
	let en = splitKeywords("This study proposes a novel framework.\n\nKeywords: deep learning; Transformer, graph neural networks; federated learning");
	assert(en.length === 4, `英文关键词解析 ${en.length} 条，期望 4`);
	assert(en[0] === "deep learning" && en[3] === "federated learning", "英文关键词内容/顺序错误: " + en.join("|"));

	// 中文关键词节（关键词：，分号）
	let zh = splitKeywords("本文提出一种新方法。\n关键词：深度学习；图神经网络；知识图谱");
	assert(zh.length === 3, `中文关键词解析 ${zh.length} 条，期望 3`);
	assert(zh[2] === "知识图谱", "中文关键词内容/顺序错误: " + zh.join("|"));

	// 无关键词节不应误判
	assert(splitKeywords("Plain abstract without any marker line at all.").length === 0, "无标记摘要被误判出关键词");

	// 优先合并：keywords 排前、大小写不敏感去重、maxTags 截断
	let merged = mergeKeywordsFirst(["Deep Learning", zh[0]], ["deep learning", "extra"], 4);
	assert(merged[0] === "Deep Learning" && merged[1] === "深度学习" && merged.length === 3 && merged[2] === "extra",
		"关键词排前 + CI 去重失败: " + merged.join("|"));
	let capped = mergeKeywordsFirst(["a", "b"], ["c", "d", "e"], 3);
	assert(capped.length === 3 && capped[2] === "c", "maxTags 截断失败: " + capped.join("|"));

	// 本地引擎端到端：关键词节排前，正文词频补足，总量不超上限
	let tags = localGenerateTags("Study of Deep Learning",
		"Deep learning models are widely used. We study deep learning representation learning. "
		+ "关键词：深度学习；图神经网络",
		{ local: { maxTags: 3, rulesJSON: "[]" }, keywordsFirst: true });
	assert(tags.length <= 3, `本地引擎输出 ${tags.length} 条，超出上限 3`);
	assert(tags.some(t => String(t).toLowerCase() === "深度学习"), "作者关键词未进入结果: " + tags.join("|"));
	return "关键词优先（识别 + 合并 + 本地引擎端到端）✓";
}

// v0.6.1：PDF 全文关键词提取纯函数（无条目、无 IO）
async function testPdfKeywordsExtract() {
	// 真实 JBR 首页形态（v0.6.1 修复目标条目 luStayLeaveInfluence2023）：
	// Keywords: 换行后 5 个词组单空格连排一行，行尾换行接 ABSTRACT
	let real = "Journal of Business Research 161 (2023) 113814\nARTICLE INFO\nKeywords:\n"
		+ "Employee-oriented social responsibility Organizational commitment "
		+ "Perceived organizational support Business strategy Organizational environment\n"
		+ "ABSTRACT\nWith the new-generation employees gradually becoming the main force in various industries.";
	let kws = extractKeywordsFromPdfText(real);
	assert(kws.length === 5, `真实 JBR 样本应提出 5 词，实际 ${kws.length}: ${kws.join("|")}`);
	assert(kws[3] === "Business strategy", "Business strategy 未按大写边界切出: " + kws.join("|"));

	// 分号风格（单行，e2e 用例同形态）
	let semi = extractKeywordsFromPdfText("Title\nKeywords: Deep learning; Knowledge graph; Selftest tagging\nABSTRACT\nBody.");
	assert(semi.join("|") === "Deep learning|Knowledge graph|Selftest tagging", "分号风格错误: " + semi.join("|"));

	// 多空格两列分隔
	let cols = extractKeywordsFromPdfText("Keywords: alpha beta  gamma delta\nABSTRACT");
	assert(cols.join("|") === "alpha beta|gamma delta", "多空格分隔错误: " + cols.join("|"));

	// 无标记不应误判；正文换行把普通词 keywords 顶到行首也不应误判
	assert(extractKeywordsFromPdfText("Some text without any list.\nABSTRACT\nBody.").length === 0, "无标记文本被误判");
	assert(extractKeywordsFromPdfText("Prior research\nkeywords are used across many domains.\nABSTRACT\nBody.").length === 0, "行首裸 keywords 被误判");

	// © 版权行截断 + 编号标题截断
	let cp = extractKeywordsFromPdfText("Keywords: Foo bar\n© 2023 Elsevier Inc.\nABSTRACT");
	assert(cp.join("|") === "Foo bar", "© 截断失败: " + cp.join("|"));
	let num = extractKeywordsFromPdfText("Keywords: Foo bar\n1. Introduction\nBody text here.");
	assert(num.join("|") === "Foo bar", "编号标题截断失败: " + num.join("|"));

	// 中文标记 + 摘要区块截断
	let zh = extractKeywordsFromPdfText("标题\n关键词：知识图谱；深度学习；本体\n摘要\n正文。");
	assert(zh.join("|") === "知识图谱|深度学习|本体", "中文标记错误: " + zh.join("|"));
	return "PDF 关键词提取（真实 JBR 样本 + 边界用例）✓";
}

// v0.6.1：合成 PDF 端到端——Keywords 行 → readPdfKeywords 恰得 3 词
async function testPdfKeywordsE2E() {
	// 最小合法 PDF（构造模式同 testPDFAbstractFallback）：每条 Tj 提取为一行
	let stream = [
		"BT", "/F1 12 Tf", "72 720 Td",
		"(Selftest Keywords Paper) Tj", "0 -24 Td",
		"(Keywords: Deep learning; Knowledge graph; Selftest tagging) Tj", "0 -20 Td",
		"(ABSTRACT) Tj", "0 -20 Td",
		"(Body text follows here.) Tj",
		"ET"
	].join("\n") + "\n";
	let objs = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R"
		+ " /Resources << /Font << /F1 5 0 R >> >> >>",
		"<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
	];
	let header = "%PDF-1.4\n";
	let body = "";
	let offsets = [];
	for (let i = 0; i < objs.length; i++) {
		offsets.push(header.length + body.length);
		body += (i + 1) + " 0 obj\n" + objs[i] + "\nendobj\n";
	}
	let xrefStart = header.length + body.length;
	let xref = "xref\n0 " + (objs.length + 1) + "\n0000000000 65535 f \n";
	for (let off of offsets) {
		xref += String(off).padStart(10, "0") + " 00000 n \n";
	}
	let pdf = header + body + xref
		+ "trailer\n<< /Size " + (objs.length + 1) + " /Root 1 0 R >>\n"
		+ "startxref\n" + xrefStart + "\n%%EOF\n";

	let dir = Zotero.DataDirectory.dir;
	let pdfPath;
	try { pdfPath = PathUtils.join(dir, "abstract-tagger-selftest-kw.pdf"); }
	catch (e) { pdfPath = dir + "/abstract-tagger-selftest-kw.pdf"; }
	await Zotero.File.putContentsAsync(pdfPath, pdf);

	let item = new Zotero.Item("journalArticle");
	item.libraryID = Zotero.Libraries.userLibraryID;
	item.setField("title", "【自测条目D，自动删除】");
	await item.saveTx();
	let att = null;
	try {
		att = await Zotero.Attachments.importFromFile({ file: pdfPath, parentItemID: item.id });
		await item.loadAllData();
		let kws = await readPdfKeywords(item, 3);
		assert(kws.length === 3, `PDF 关键词应恰 3 条，实际 ${kws.length}: ${kws.join("|")}`);
		assert(kws.join("|") === "Deep learning|Knowledge graph|Selftest tagging",
			"PDF 关键词内容错误: " + kws.join("|"));
		return "PDF 关键词回退端到端 ✓（" + kws.join("、") + "）";
	} finally {
		if (att) { try { await att.eraseTx(); } catch (e) { /* 可能已随父级联删除 */ } }
		try { await item.eraseTx(); }
		catch (e) { Zotero.debug("[abstract-tagger][selftest] 临时条目清理失败: " + e); }
		try { await IOUtils.remove(pdfPath, { ignoreAbsent: true }); }
		catch (e) { Zotero.debug("[abstract-tagger][selftest] 临时 PDF 清理失败: " + e); }
	}
}

async function testAutoNotifier() {
	let parent = new Zotero.Item("journalArticle");
	parent.setField("title", "[abstract-tagger selftest] auto notifier item");
	parent.setField("abstractNote", "关键词：测试A；测试B");
	await parent.saveTx();
	try {
		// 1) autoFilterItems：真实常规条目保留
		let kept = autoFilterItems([parent]);
		assert(kept.length === 1 && kept[0].id === parent.id, `常规条目应保留，实际 ${kept.length}`);

		// 2) 过滤：伪造不可编辑对象 / 非常规条目 / 订阅源条目
		let fake = { id: 987654321, isRegularItem: () => true, isFeedItem: false, libraryID: 999999, isEditable: () => false };
		assert(autoFilterItems([fake]).length === 0, "不可编辑库的伪造条目未被过滤");
		assert(autoFilterItems([{ id: 1, isRegularItem: () => false }]).length === 0, "非常规条目未被过滤");
		assert(autoFilterItems([{ id: 1, isRegularItem: () => true, isFeedItem: true }]).length === 0, "订阅源条目未被过滤");

		// 3) 伪造 id 无法解析为真实条目（runAutoTagging 的 getAsync 防线）
		let got = null;
		try { got = await Zotero.Items.getAsync(987654321); } catch (e) { got = null; }
		assert(!got, "不存在的 id 不应解析出条目");

		// 4) 观察者注册/注销 roundtrip（哑观察者，不触碰防抖队列）
		let dummy = { notify: () => 0 };
		let oid = Zotero.Notifier.registerObserver(dummy, ["item"], "abstract-tagger-selftest");
		assert(oid != null, "registerObserver 未返回 id");
		Zotero.Notifier.unregisterObserver(oid);

		// 5) 全程未调用 autoEnqueue：队列保持空、定时器未武装
		assert(autoState.queue.size === 0 && !autoState.armed, "自动队列应保持空闲");
		return "自动打标签过滤 + 观察者注册/注销 roundtrip ✓";
	} finally {
		try { await parent.eraseTx(); }
		catch (e) { Zotero.debug("[abstract-tagger][selftest] 临时条目清理失败: " + e); }
	}
}

// v0.6.3：自测启动清扫——删除历轮泄漏的临时分类与临时条目。泄漏只可能来自
// 超时护栏触发后仍挂起的测试（其 finally 未执行）；标记字符串含【】全角括号
// 唯一性足够，不会误删用户数据。
async function selftestSweep() {
	try {
		let stale = Zotero.Collections.getByLibrary(Zotero.Libraries.userLibraryID)
			.filter(c => c.name && (c.name === "【abstract-tagger 自测-临时分类】"
				|| c.name === "【abstract-tagger 自测-临时子分类】"));
		if (stale.length) {
			// v0.6.4：改批量 erase（原逐个 eraseTx 有级联死法——残留含父+子
			// 分类时父先删会级联删子，再删子即永久挂，run 6/run 8 各泄一轮）。
			// Zotero.Collections.erase 在单事务内逐个删，已级联删除的对象
			// getAsync 返回 null 自动 continue，任意顺序都安全；子分类排前
			// 先删更稳；skipNotifier 隔离 delete 观察者（run 8 证实外部插件
			// 观察者可能挂住 promise 链）
			let ordered = stale.slice().sort((a, b) =>
				(a.parentID != null ? 0 : 1) - (b.parentID != null ? 0 : 1));
			let ids = ordered.map(c => c.id);
			await Zotero.Collections.erase(ids, { skipNotifier: true });
			Zotero.debug(`[abstract-tagger][selftest] 启动清扫删除残留分类 ${ids.length} 个 [${ids.join(",")}]`);
		}
	} catch (e) { Zotero.debug("[abstract-tagger][selftest] 残留分类清理失败: " + e); }
	try {
		let s = new Zotero.Search();
		s.libraryID = Zotero.Libraries.userLibraryID;
		s.addCondition("title", "contains", "【自测条目");
		let ids = await s.search();
		if (ids.length) {
			// v0.6.4：批量 erase + skipNotifier（同上）
			await Zotero.Items.erase(ids, { skipNotifier: true });
			Zotero.debug(`[abstract-tagger][selftest] 启动清扫删除残留条目 ${ids.length} 个`);
		}
	} catch (e) { Zotero.debug("[abstract-tagger][selftest] 残留条目清理失败: " + e); }
}

async function runSelftest() {
	let results = [];
	let t0 = Date.now();
	// v0.6.3 同步对策：临时分类/条目的 notifier 事件会经 AutoSyncListener 排
	// 3 秒后的自动 sync；sync 一旦进行，后续 saveTx/eraseTx 会被永久挂起
	// （0.6.1 卡死根因）。已核实（syncEventListeners.js L105-114）：
	// AutoSyncListener 只在启动时读一次 sync.autoSync pref，运行时把 pref 置
	// false 并不会注销已注册的 observer（0.6.2 的做法因此无效），所以这里：
	// ① 直接注销 observer ② 清掉已排程的 sync 定时器 ③ 等待进行中的 sync
	// 结束 ④ 置 pref false 作兜底。
	const SYNC_AUTOSYNC_PREF = "extensions.zotero.sync.autoSync";
	let autoSyncExisted = false;
	let autoSyncOrig = false;
	try {
		autoSyncOrig = Services.prefs.getBoolPref(SYNC_AUTOSYNC_PREF);
		autoSyncExisted = true;
	} catch (e) { /* 从未设置过 */ }
	try { Services.prefs.setBoolPref(SYNC_AUTOSYNC_PREF, false); }
	catch (e) { Zotero.debug("[abstract-tagger][selftest] 禁用 autoSync 失败: " + e); }
	// ① 注销 AutoSyncListener 的 notifier observer（若已注册）
	let autoSyncWasRegistered = false;
	try {
		let asl = Zotero.Sync && Zotero.Sync.EventListeners
			&& Zotero.Sync.EventListeners.AutoSyncListener;
		if (asl && asl._observerID != null) {
			Zotero.Notifier.unregisterObserver(asl._observerID);
			asl._observerID = null;
			autoSyncWasRegistered = true;
			Zotero.debug("[abstract-tagger][selftest] 已注销 AutoSyncListener observer");
		}
	} catch (e) {
		Zotero.debug("[abstract-tagger][selftest] 注销 AutoSyncListener 失败: " + e);
	}
	// ② 清掉已排程未触发的自动 sync 定时器
	try {
		if (Zotero.Sync && Zotero.Sync.Runner
			&& typeof Zotero.Sync.Runner.clearSyncTimeout === "function") {
			Zotero.Sync.Runner.clearSyncTimeout();
		}
	} catch (e) { /* 忽略 */ }
	// ③ 等待正在进行的 sync 结束（上限 120s），避免 saveTx 撞上 sync 窗口
	try {
		let deadline = Date.now() + 120000;
		while (Zotero.Sync && Zotero.Sync.Runner && Zotero.Sync.Runner.syncInProgress
			&& Date.now() < deadline) {
			await Zotero.Promise.delay(500);
		}
		if (Zotero.Sync && Zotero.Sync.Runner && Zotero.Sync.Runner.syncInProgress) {
			Zotero.debug("[abstract-tagger][selftest] 等待 sync 空闲超时（120s），继续测试");
		}
	} catch (e) { /* 忽略 */ }
	// ⑤ 启动清扫：上一轮若有测试在 sync 窗口挂起，其 finally 不会执行，
	// 泄漏的临时分类/条目在此统一删除
	try { await selftestSweep(); }
	catch (e) { Zotero.debug("[abstract-tagger][selftest] 启动清扫失败: " + e); }
	let tests = [
		["prefs_roundtrip", testPrefs],
		["engine_freq", testFreq],
		["engine_dict", testDict],
		["apply_tags_dedupe", testApplyTags],
		["prefs_pane_registered", testPaneRegistered],
		["menus_registered", testMenusRegistered],
		["menu_dom_labels", testMenuDOM],
		["prefs_pane_content", testPaneContent],
		["llm_mock_e2e", testLLMMock],
		["collection_scope", testCollectionScope],
		["pdf_abstract_fallback", testPDFAbstractFallback],
		["count_user_tags", testCountUserTags],
		["resolve_child_to_parent", testResolveChildToParent],
		["keywords_first", testKeywordsFirst],
		["pdf_keywords_extract", testPdfKeywordsExtract],
		["pdf_keywords_fallback", testPdfKeywordsE2E],
		["auto_notifier", testAutoNotifier]
	];
	for (let [name, fn] of tests) {
		let entry = { name, ok: false, detail: "" };
		try {
			// 超时护栏：单个测试挂起（如 DB 锁等待）不拖死整个自测，报告必须能写出来。
			// v0.6.3：必须用 Promise.resolve().then(fn) 包一层——同步测试函数直接
			// fn() 返回 undefined，随后 p.catch 即抛 "p.catch is not a function"
			// （0.6.2 五个同步测试 FAIL 的根因），同步 throw 也一并转成 rejection
			let p = Promise.resolve().then(fn);
			p.catch(() => {}); // 防超时后原 promise 迟到的 rejection 变成 unhandled
			let msg = await Promise.race([
				p,
				Zotero.Promise.delay(90000).then(() => {
					throw new Error("timed out after 90s");
				})
			]);
			entry.ok = true;
			entry.detail = msg || "";
		} catch (e) {
			entry.ok = false;
			entry.detail = String(e && e.message ? e.message : e);
		}
		results.push(entry);
		Zotero.debug(`[abstract-tagger][selftest] ${entry.ok ? "PASS" : "FAIL"} ${name} ${entry.detail}`);
	}

	// 恢复 autoSync 原状态：pref 恢复；若本次注销了 observer 且 pref 原本为
	// true，重新注册让自动同步在本会话继续工作
	try {
		if (autoSyncExisted) Services.prefs.setBoolPref(SYNC_AUTOSYNC_PREF, autoSyncOrig);
		else Services.prefs.clearUserPref(SYNC_AUTOSYNC_PREF);
		if (autoSyncWasRegistered && autoSyncOrig) {
			Zotero.Sync.EventListeners.AutoSyncListener.register();
			Zotero.debug("[abstract-tagger][selftest] 已重新注册 AutoSyncListener observer");
		}
	} catch (e) { /* 保留禁用也无碍，下次启动会按 pref 恢复 */ }

	let report = {
		plugin: PLUGIN_ID,
		version: PLUGIN_VERSION,
		finishedAt: new Date().toISOString(),
		durationMs: Date.now() - t0,
		allPass: results.every(r => r.ok),
		results
	};
	try {
		let dir = Zotero.DataDirectory.dir;
		let path;
		try { path = PathUtils.join(dir, "abstract-tagger-selftest.json"); }
		catch (e) { path = dir + "/abstract-tagger-selftest.json"; }
		await Zotero.File.putContentsAsync(path, JSON.stringify(report, null, 2));
		Zotero.debug(`[abstract-tagger][selftest] 报告已写入 ${path}`);
	} catch (e) {
		Zotero.debug("[abstract-tagger][selftest] 报告写入失败: " + e);
	}
	return report;
}

/******************************************************************************/
/******************************** 生命周期 ************************************/

async function startup(data, reason) {
	await Zotero.initializationPromise;

	// 规范化 rootURI：结尾必须有 /
	let rootURI = (data.rootURI || data.resourceURI.spec);
	if (!rootURI.endsWith("/")) rootURI += "/";

	registerMenus();
	registerPrefsPane(rootURI);

	// v0.6.0：新增文献自动打标签——注册 Notifier 观察者（item/add）
	try {
		autoState.observerID = Zotero.Notifier.registerObserver(AUTO_OBSERVER, ["item"], "abstract-tagger-auto");
	} catch (e) {
		Zotero.debug("[abstract-tagger] 注册自动打标签观察者失败：" + e);
	}

	// 门控自测：debug.selftest=true 时运行一次并自动复位；不阻塞启动
	if (getPrefBool("debug.selftest", false)) {
		runSelftest()
			.then(report => {
				Zotero.debug(`[abstract-tagger][selftest] 全部完成 allPass=${report.allPass}`);
			})
			.catch(e => {
				Zotero.debug("[abstract-tagger][selftest] 运行异常: " + e);
			})
			.finally(() => {
				Services.prefs.setBoolPref(PREF_PREFIX + "debug.selftest", false);
			});
	}

	Zotero.debug(`[abstract-tagger] startup 完成 (reason=${reason}, rootURI=${rootURI})`);
}

function shutdown(data, reason) {
	// 卸载/禁用时插件菜单会被自动注销，这里显式注销兜底
	try { Zotero.MenuManager.unregisterMenu(MENU_ID_ITEM); } catch (e) { /* 忽略 */ }
	try { Zotero.MenuManager.unregisterMenu(MENU_ID_COLLECTION); } catch (e) { /* 忽略 */ }
	// unregister 传 pane id（不是 pluginID）
	try { Zotero.PreferencePanes.unregister(PREFS_PANE_ID); } catch (e) { /* 忽略 */ }
	// v0.6.0：注销自动打标签观察者，防止卸载/禁用后回调悬空
	try {
		if (autoState.observerID != null) Zotero.Notifier.unregisterObserver(autoState.observerID);
	} catch (e) { /* 忽略 */ }
	Zotero.debug("[abstract-tagger] shutdown 完成");
}

function install(data, reason) {
	// prefs.js 默认值由 Zotero 自动加载，无需处理
}

function uninstall(data, reason) {
	// 偏好分支由 Zotero 随插件卸载自动清除，无需处理
}

/******************************************************************************/
/***************************** 对外命名空间 ***********************************/

Zotero.AbstractTagger = {
	version: PLUGIN_VERSION,
	prefs: {
		get: getPrefString,
		getInt: getPrefInt,
		getBool: getPrefBool
	},
	engines: {
		freq: freqGenerateTags,
		dict: (title, abstract, maxTags) => dictGenerateTags(
			title, abstract, parseRules(getPrefString("local.rules", "[]")),
			maxTags || getPrefInt("local.freq.maxTags", 4)),
		local: localGenerateTags,
		llm: llmGenerateTags
	},
	pipeline: {
		resolveEngine,
		collectSelectedItems,
		collectCollectionItems,
		resolveRegularItems,
		countUserTags,
		prepareItems,
		extractAbstractFromPDFText,
		readPdfAbstract,
		applyTagsToItem,
		processItems
	},
	selftest: { run: runSelftest }
};
