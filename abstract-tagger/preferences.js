/* Insert tags — 设置面板逻辑
 *
 * ⚠️ 重要：Zotero 的 PreferencePanes._loadPane 先用 loadSubScript 执行本文件，
 * 之后才把面板 DOM 插入文档（preferences.js L313-345 为同一同步块，append 在后）。
 * 顶层立即 getElementById 必然拿到 null —— 必须轮询等待根元素出现后再初始化。
 *
 * 脚本在 Cu.Sandbox(window, { sandboxPrototype: window }) 中执行，
 * document / window / Services / Zotero 均可经原型链访问。
 * 全部控件即时生效，读写走 Services.prefs 完整键名。
 */
(function () {
	const P = "extensions.zotero.abstracttagger.";
	const ROOT_ID = "agtag-prefs";

	function $(id) {
		return document.getElementById(id);
	}

	// 等根元素插入文档后再初始化（每 50ms 轮询，上限 8s）
	function whenReady(cb, timeoutMs) {
		let t0 = Date.now();
		function tick() {
			let root = document.getElementById(ROOT_ID);
			if (root) {
				cb(root);
				return;
			}
			if (Date.now() - t0 > (timeoutMs || 8000)) {
				Zotero.debug("[abstract-tagger] 设置面板初始化超时：未找到 #" + ROOT_ID);
				return;
			}
			window.setTimeout(tick, 50);
		}
		tick();
	}

	function getStr(key, def) {
		try { return Services.prefs.getStringPref(P + key, def); }
		catch (e) { return def; }
	}

	function getInt(key, def) {
		try { return Services.prefs.getIntPref(P + key, def); }
		catch (e) { return def; }
	}

	function getBool(key, def) {
		try { return Services.prefs.getBoolPref(P + key, def); }
		catch (e) { return def; }
	}

	// ---- 词典规则校验 ----
	function parseRulesJSON(json) {
		let arr;
		try {
			arr = JSON.parse(json);
		} catch (e) {
			return { error: "JSON 解析失败：" + e.message };
		}
		if (!Array.isArray(arr)) {
			return { error: "顶层必须是 JSON 数组，例如 [{\"tag\": …, \"keywords\": […]}]" };
		}
		if (!arr.length) {
			return { error: "数组为空（保存后将回退到词频引擎）" };
		}
		let problems = [];
		let valid = 0;
		for (let i = 0; i < arr.length; i++) {
			let r = arr[i];
			if (!r || typeof r !== "object" || Array.isArray(r)) {
				problems.push("第 " + (i + 1) + " 项不是对象");
				continue;
			}
			if (typeof r.tag !== "string" || !r.tag.trim()) {
				problems.push("第 " + (i + 1) + " 项缺少非空 tag");
				continue;
			}
			if (!Array.isArray(r.keywords) || !r.keywords.some(k => typeof k === "string" && k.trim())) {
				problems.push("第 " + (i + 1) + " 项（" + r.tag + "）缺少 keywords 或全为空");
				continue;
			}
			valid++;
		}
		return { valid, total: arr.length, problems };
	}

	function validateRules() {
		let res = parseRulesJSON($("agtag-rules").value.trim() || "[]");
		let status = $("agtag-rules-status");
		if (res.error) {
			status.textContent = "✗ " + res.error;
		} else if (res.problems.length) {
			status.textContent = "✗ 有效 " + res.valid + "/" + res.total + " 条；问题：" + res.problems.join("；");
		} else {
			status.textContent = "✓ 有效规则 " + res.valid + " 条";
		}
	}

	// ---- 载入当前值 ----
	function load() {
		$("agtag-engine").value = getStr("engine", "llm");
		$("agtag-skip-threshold").valueAsNumber = getInt("write.skipThreshold", 0);
		$("agtag-min-abstract-len").valueAsNumber = getInt("write.minAbstractLen", 20);
		$("agtag-always-confirm").checked = getBool("write.alwaysConfirm", true);
		$("agtag-auto-enabled").checked = getBool("auto.enabled", true);
		$("agtag-keywords-first").checked = getBool("rules.keywordsFirst", true);
		$("agtag-pdf-fallback").checked = getBool("pdf.fallback", true);
		$("agtag-pdf-pages").valueAsNumber = getInt("pdf.pages", 3);
		$("agtag-llm-baseurl").value = getStr("llm.baseURL", "https://api.deepseek.com/v1");
		$("agtag-llm-apikey").value = getStr("llm.apiKey", "");
		$("agtag-llm-model").value = getStr("llm.model", "deepseek-chat");
		$("agtag-llm-maxtags").valueAsNumber = getInt("llm.maxTags", 4);
		$("agtag-local-maxtags").valueAsNumber = getInt("local.freq.maxTags", 4);
		let rules = getStr("local.rules", "[]");
		try {
			$("agtag-rules").value = JSON.stringify(JSON.parse(rules), null, 2);
		} catch (e) {
			$("agtag-rules").value = rules;
		}
		validateRules();
	}

	// ---- 即时保存 ----
	function bindInt(id, key, min, max) {
		$(id).addEventListener("change", (e) => {
			let v = Math.round(e.target.valueAsNumber);
			if (Number.isNaN(v)) v = min;
			v = Math.max(min, Math.min(max, v));
			e.target.valueAsNumber = v;
			Services.prefs.setIntPref(P + key, v);
		});
	}

	function bindText(id, key) {
		$(id).addEventListener("change", (e) => {
			Services.prefs.setStringPref(P + key, String(e.target.value || "").trim());
		});
	}

	function bind() {
		$("agtag-engine").addEventListener("command", (e) => {
			if (e.target && e.target.value) {
				Services.prefs.setStringPref(P + "engine", e.target.value);
			}
		});

		bindInt("agtag-skip-threshold", "write.skipThreshold", 0, 50);
		bindInt("agtag-min-abstract-len", "write.minAbstractLen", 0, 10000);
		bindInt("agtag-pdf-pages", "pdf.pages", 1, 30);
		bindInt("agtag-llm-maxtags", "llm.maxTags", 1, 20);
		bindInt("agtag-local-maxtags", "local.freq.maxTags", 1, 20);

		bindText("agtag-llm-baseurl", "llm.baseURL");
		bindText("agtag-llm-apikey", "llm.apiKey");
		bindText("agtag-llm-model", "llm.model");

		$("agtag-rules").addEventListener("change", () => {
			Services.prefs.setStringPref(P + "local.rules", $("agtag-rules").value);
			validateRules();
		});
		$("agtag-rules-validate").addEventListener("command", () => validateRules());

		$("agtag-always-confirm").addEventListener("command", (e) => {
			Services.prefs.setBoolPref(P + "write.alwaysConfirm", !!e.target.checked);
		});

		$("agtag-auto-enabled").addEventListener("command", (e) => {
			Services.prefs.setBoolPref(P + "auto.enabled", !!e.target.checked);
		});

		$("agtag-keywords-first").addEventListener("command", (e) => {
			Services.prefs.setBoolPref(P + "rules.keywordsFirst", !!e.target.checked);
		});

		$("agtag-pdf-fallback").addEventListener("command", (e) => {
			Services.prefs.setBoolPref(P + "pdf.fallback", !!e.target.checked);
		});
	}

	whenReady((root) => {
		try {
			load();
			bind();
			// 初始化完成哨兵：门控自测据此判断面板脚本已成功跑完
			// （用 setAttribute 而非 dataset：沙箱内 XUL 元素的 Xray 包装器不保证暴露 dataset）
			root.setAttribute("data-agtag-init", "1");
			Zotero.debug("[abstract-tagger] 设置面板初始化完成");
		} catch (e) {
			try { root.setAttribute("data-agtag-error", String(e)); } catch (_) { /* 忽略 */ }
			Zotero.debug("[abstract-tagger] 设置面板初始化失败: " + e);
		}
	});
})();
