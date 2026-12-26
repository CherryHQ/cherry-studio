---
icon: globe
---

# 在 Cherry Studio 中连接 Agent Reach

当智能体需要只读检索和阅读常规网页搜索容易漏掉的内容——例如 YouTube 字幕、Reddit 帖子与评论、GitHub Issues/PR、X/Twitter 帖子、播客，以及小红书、B 站、V2EX 等平台正文——可以连接开源项目 [Agent Reach](https://github.com/Panniantong/Agent-Reach)（MIT 协议）提供的远程 MCP 服务。

Agent Reach 为只读工具，不会替你发帖、评论、点赞、发私信或操作账号密码。

{% hint style="info" %}
Agent Reach 远程 MCP 支持标准浏览器 OAuth 登录，无需在 Cherry Studio 中手动粘贴静态 API Key；也可以选择在本地使用 MIT 开源 CLI 版本。
{% endhint %}

## 配置连接

{% stepper %}
{% step %}
### 1. 添加远程 MCP 服务器

打开 Cherry Studio，进入【设置】→【MCP】→【MCP 服务器】→【添加】，选择快速创建：

- **名称**：填写 `Agent Reach`
- **类型**：选择【可流式传输的 HTTP (streamableHttp)】
- **URL**：填写

```text
https://agent-reach.ai/mcp
```

点击保存。新添加的服务器默认处于未启用状态，便于你先核对配置再开启。
{% endstep %}
{% step %}
### 2. 完成浏览器 OAuth 授权

打开该服务器顶部的启用开关，Cherry Studio 会自动发现 `https://agent-reach.ai/mcp` 的 OAuth 元数据并在系统浏览器中打开授权页面。在浏览器中完成登录后返回 Cherry Studio，等待连接状态变为【已连接】。

{% hint style="info" %}
如果所在网络环境需要代理，请先在 Cherry Studio 网络设置中配置代理，再开启该 MCP 服务器。
{% endhint %}
{% endstep %}
{% step %}
### 3. 检查工具并绑定到智能体

状态显示【已连接】后，打开服务器详情的【工具】标签页，确认已发现只读检索与阅读工具（如 `search`、`read` 等），按需调整【自动批准】策略。

然后打开【工作】→ 智能体菜单 →【编辑】→【MCP】，勾选启用 `Agent Reach`。绑定后即可在对话中直接贴出链接或主题让智能体读取正文、评论与字幕。
{% endstep %}
{% endstepper %}

## 停用或移除连接

如需暂停使用，可在【设置】→【MCP】→【MCP 服务器】中直接关闭 `Agent Reach` 的开关；不再需要时删除该条目即可。更多开源 CLI 用法与平台说明请参阅 [Agent Reach GitHub 仓库](https://github.com/Panniantong/Agent-Reach)。

本指南由 Agent Reach 维护者 `Panniantong` 贡献并维护。
