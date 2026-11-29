# Zotero 10 插件 FTL 文案模板 —— 固定中文技巧
#
# 用法：把本文件内容原样放进插件的两处（两份内容完全相同，这样才能在任何
# 界面语言下都显示中文）：
#   locale/en-US/main.ftl
#   locale/zh-CN/main.ftl
#
# 规则：
#   - 键名 = bootstrap.js 里 header.l10nID / sidenav.l10nID；
#   - header 用 .label，sidenav 用 .tooltiptext；
#   - 文件 UTF-8 无 BOM；
#   - 插件不需要 default_locale，也不需要 _locales/ 目录（源码验证不报错）。

插件前缀-header-main =
    .label = 我的面板
插件前缀-sidenav-main =
    .tooltiptext = 我的面板

# 多区块时继续往下加，键名前缀保持一致：
# 插件前缀-header-second =
#     .label = 第二区块
# 插件前缀-sidenav-second =
#     .tooltiptext = 第二区块
