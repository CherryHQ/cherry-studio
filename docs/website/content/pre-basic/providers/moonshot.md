# Moonshot AI (Kimi)

Moonshot AI（月之暗面）是国内知名大模型团队，主打产品是 **Kimi**，以 **超长上下文** 见长：旗舰模型支持 100 万 token 上下文，适合把大段文档 / 代码交给 AI 处理。

## 获取 API Key

* 前往 [Kimi API 开放平台](https://platform.kimi.com/)（原 platform.moonshot.cn）注册账号
* 进入 `API Keys` 页面创建 `sk-...` 密钥
* API 按用量计费，首次调用前需要在平台充值

## 在 Cherry Studio 配置

* 打开 `设置 → 模型服务`，找到 **Moonshot AI** 服务商进入详情页
* 填入 `sk-...` 密钥
* API 地址默认 `https://api.moonshot.cn`
* 点击 **获取模型列表**，添加需要的模型

## 推荐用法

| 模型 | 适合场景 |
|---|---|
| `kimi-k3.1-pro` | 当前旗舰：100 万 token 上下文，原生支持图片理解，适合长文档分析、写代码和深度推理 |
| `kimi-k3.1-pro-highspeed` | 与 K3.1 Pro 能力相同，速度约快 2～3 倍，适合对响应速度要求高的场景 |
| `kimi-k3` | 上一代旗舰，同样支持 100 万 token 上下文 |

{% hint style="warning" %}
`moonshot-v1` 系列、`kimi-k2.5` 等旧模型正在陆续下线，已下线的调用会报错；`kimi-k2.6`、`kimi-k2.7-code` 预计在 2026 年 12 月底下线。如果之前添加过这些模型，重新点击 **获取模型列表**，换成上表中的模型。以 [官方模型列表](https://platform.kimi.com/docs/models) 为准。
{% endhint %}

## 适合的场景

* **超长 PDF / 文档分析**：Moonshot 长上下文优势最明显
* **大段代码 review**：可以一次塞进完整文件不切分
* **整本电子书摘要**：长上下文模型省去手动切片麻烦

{% hint style="info" %}
* Moonshot 的"上下文缓存"功能可显著降低重复对话的 token 消耗，参考其官方文档
* Kimi 在网页端有自己的对话界面，但通过 Cherry Studio 接入 API 可以用上 Cherry Studio 的助手、知识库、MCP 工具等扩展能力
{% endhint %}

***

### 获取帮助与提交反馈

如果您在配置或使用过程中遇到任何疑问、Bug 或有功能改进建议，请参考 [反馈与建议](../../question-contact/suggestions.md) 中提供的官方渠道。
