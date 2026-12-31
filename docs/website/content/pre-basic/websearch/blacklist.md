---
icon: ban
---

# 网络搜索黑名单配置

不想让某些网站出现在联网搜索的结果里？打开【设置 → 内置工具 → 网络搜索】，在「关键词搜索」行点击「配置」，再展开「搜索结果设置」，即可在「黑名单」中逐条添加要屏蔽的网站。规则写法参考 [ublacklist](https://github.com/iorate/ublacklist)。

## 手动配置

在黑名单输入框里 **按行** 添加规则，支持两种写法：

* **匹配模式**（[match pattern](https://developer.mozilla.org/zh-CN/docs/mozilla/add-ons/webextensions/match_patterns)）：如 `*://*.example.com/*`
* **正则表达式**：如 `/example\.(net|org)/`

添加后，命中规则的网站就不会再出现在联网搜索的结果里。

***

### 获取帮助与提交反馈

如果您在配置或使用过程中遇到任何疑问、Bug 或有功能改进建议，请参考 [反馈与建议](../../question-contact/suggestions.md) 中提供的官方渠道。
