# 自定义服务商

Cherry Studio 不仅集成了主流的 AI 模型服务，还赋予了您强大的自定义能力。通过 **自定义 AI 服务商** 功能，您可以轻松接入任何您需要的 AI 模型。

## 为什么需要自定义 AI 服务商？

* **灵活性：** 不再受限于预置的服务商列表，自由选择最适合您需求的 AI 模型。
* **多样性：** 尝试各种不同平台的 AI 模型，发掘它们的独特优势。
* **可控性：** 直接管理您的 API 密钥和访问地址，确保安全和隐私。
* **定制化：** 接入私有化部署的模型，满足特定业务场景的需求。

## 如何添加自定义 AI 服务商？

只需简单几步，即可在 Cherry Studio 中添加您的自定义 AI 服务商：

<figure><img src="../../assets/3ffd3c5a02122cfed15ab840.webp" alt=""><figcaption></figcaption></figure>

1. **打开设置：** 在 Cherry Studio 界面左侧导航栏中，点击“设置”（齿轮图标）。
2. **进入模型服务：** 在设置页面中，选择“模型服务”选项卡。
3. **添加提供商：** 在“模型服务”页面中，您会看到已有的服务商列表。点击列表下方的“+ 添加服务商”按钮，打开“添加自定义提供商”弹窗。
4. **填写信息：** 在弹窗中，您需要填写以下信息：
   * **提供商名称：** 为您的自定义服务商起一个易于识别的名称（例如：MyCustomOpenAI）。
   * **API 密钥** 您从您的服务商那里获得的 API 密钥。
   * **端点设置** 默认可以添加 **OpenAI** 和 **Anthdropic** 端点。您也可以点击“更多设置”，来添加 **OpenAl Responses**、**Gemini**、**图像生成 Base URL** 和 **图像编辑 Base URL**。Cherry Studio 将向端点发送请求。

{% hint style="warning" %}
请务必参考您的 AI 服务商提供的官方文档，获取正确的 API 端点与密钥。
{% endhint %}

{% hint style="info" %}
您也可以在“更多设置”中，选择从预设创建，适用于 Coding Plan 接入、多个账号管理或项目隔离；端点 和 API Key 可独立配置。
{% endhint %}

6. **保存配置：** 填写完毕后，点击“添加”按钮保存您的配置。

## 配置自定义 AI 服务商

<figure><img src="../../assets/c004d8129b5c02a76f730f96.webp" alt=""><figcaption></figcaption></figure>

添加完成后，您需要在列表中找到您刚刚添加的服务商，并进行详细配置：

1. **启用状态** 在自定义服务商列表中，已经启用的自定义服务商右侧会显示一个绿色的圆点。您可以在服务商页面右上角开启或关闭此服务商。
2. **模型管理：**
    * 点击“获取模型列表”按钮 Cherry Studio 会尝试从您的服务商获取模型列表，获取成功后可以添加与删除模型。

    * 点击“+”按钮，手动添加此提供商下您想要使用的模型 ID。例如 `gpt-5.6-sol`、`gemini-3.7-flash` 等。

    <figure><img src="../../assets/9d61f2bb25ee1c6303bcda20.webp" alt=""><figcaption></figcaption></figure>

    * 如果您不确定具体的模型名称，请参考您的 AI 服务商提供的官方文档。
    * 您可以点击模型右侧的“-”来删除模型，点击设置按钮来编辑模型的名称、类型、价格等数据。

## 开始使用

完成以上配置后，您就可以在 Cherry Studio 的聊天界面中，选择您自定义的 AI 服务商和模型，开始与 AI 进行对话了！

## 使用 vLLM 作为自定义 AI 服务商

vLLM 是一个类似 Ollama 的快速且易于使用的 LLM 推理库。以下是如何将 vLLM 集成到 Cherry Studio 中的步骤：

1. **安装 vLLM：** 按照 vLLM 官方文档（[https://docs.vllm.ai/en/latest/getting\_started/quickstart.html](https://docs.vllm.ai/en/latest/getting_started/quickstart.html)）安装 vLLM。

    ```sh
    pip install vllm # 如果你使用 pip
    uv pip install vllm # 如果你使用 uv
    ```
2. **启动 vLLM 服务：** 使用 vLLM 提供的 OpenAI 兼容接口启动服务。主要有两种方式，分别如下：

    * 使用 `vllm.entrypoints.openai.api_server` 启动

    ```sh
    python -m vllm.entrypoints.openai.api_server --model gpt2
    ```

    * 使用 `uvicorn` 启动

    ```sh
    vllm --model gpt2 --served-model-name gpt2
    ```

确保服务成功启动，并监听在默认端口 `8000` 上。 当然， 您也可以通过参数 `--port` 指定 vLLM 服务的端口号。

3. **在 Cherry Studio 中添加 vLLM 服务商：**
   * 按照前面描述的步骤，在 Cherry Studio 中添加一个新的自定义 AI 服务商。
   * **提供商名称：** `vLLM`
   * **提供商类型：** 选择 `OpenAI`。
4. **配置 vLLM 服务商：**
   * **API 密钥：** 因为 vLLM 不需要 API 密钥，可以将此字段留空，或者填写任意内容。
   * **API 地址：** 填写 vLLM 服务的 API 地址。默认情况下，地址为： `http://localhost:8000/`（如果使用了不同的端口，请相应地修改）。
   * **模型管理：** 添加您在 vLLM 中加载的模型名称。 在上面运行 `python -m vllm.entrypoints.openai.api_server --model gpt2` 的例子中, 应该在此处填入 `gpt2`
5. **开始对话：** 现在，您可以在 Cherry Studio 中选择 vLLM 服务商和 `gpt2` 模型，开始与 vLLM 驱动的 LLM 进行对话了！

## 使用 FreeAITokens 作为自定义 AI 服务商

[FreeAITokens](https://github.com/timchosen/freeaitokens) 是一个开源（MIT）的本地网关，通过一个地址提供多家 AI 服务商的免费额度，使用您自己的密钥以及部分无需密钥的服务商。它会为每个请求选择一个免费模型，额度用完后自动切换到其他模型。

1. **启动 FreeAITokens：** 添加免费服务商的密钥（部分服务商无需密钥），然后启动网关，并在使用 Cherry Studio 期间保持运行。启动信息中会显示本地令牌。

    ```sh
    npx freeaitokens add
    npx freeaitokens
    ```
2. **在 Cherry Studio 中添加 FreeAITokens 服务商：**
   * 按照前面描述的步骤，添加一个新的自定义 AI 服务商。
   * **提供商名称：** `FreeAITokens`
   * **API 密钥：** 启动信息中显示的本地令牌。
   * **端点设置 → OpenAI：** `http://127.0.0.1:4949/`
3. **添加模型：** 点击“获取模型列表”或“+”按钮，添加 `free`。使用该模型 ID 时，由网关为每个请求选择模型。

{% hint style="warning" %}
即使您已添加密钥，无需密钥的服务商仍可能被使用。部分免费服务可能会使用提示词和回答进行训练（例如无需密钥的 Kilo Gateway），发送敏感内容前请先查看相应服务商的条款。
{% endhint %}

## 使用 Inference.net 作为自定义 AI 服务商

[Inference.net](https://inference.net/) 提供兼容 OpenAI 与 Anthropic 的托管推理 API，支持自动提示缓存（缓存读取折扣因模型而异，详情见 [实时价格](https://inference.net/models/)），并在符合条件的模型上默认启用零数据保留（ZDR）。

1. **获取 API 密钥：** 在 [Inference.net 控制台](https://inference.net/) 创建 API Key。
2. **添加自定义服务商：**
   * **提供商名称：** `Inference.net`
   * **API 密钥：** 填入您的 Inference.net API Key。
   * **OpenAI 端点地址：** `https://api.inference.net/v1`
   * **Anthropic 端点地址：** `https://api.inference.net/v1`（Cherry Studio 会自动拼接 `/messages`，请勿手动追加 `/messages`）。
3. **同步模型列表：** 点击“获取模型列表”，Cherry Studio 会通过 `GET /v1/models` 自动发现可用模型，或手动添加如 `moonshotai/kimi-k3.1-pro`、`kimi-k3.1-pro-cyber`、`deepseek-v4.1-flash`、`deepseek-v4.1-flash-1017-cyber`、`glm-5.3` 等模型 ID。完整实时模型列表与价格可查看 [https://inference.net/models.json](https://inference.net/models.json)。

## 使用 Wafer 作为自定义 AI 服务商

[Wafer](https://wafer.ai/) 提供兼容 OpenAI 与 Anthropic 的托管推理 API，用于调用开放权重模型。

1. **获取 API 密钥：** 登录 [app.wafer.ai](https://app.wafer.ai/)，充值后创建 API Key。
2. **添加自定义服务商：**
   * **提供商名称：** `Wafer`
   * **API 密钥：** 填入您的 Wafer API Key。
   * **端点设置 → OpenAI：** `https://pass.wafer.ai/v1`
   * **端点设置 → Anthropic：** `https://pass.wafer.ai/v1`（Cherry Studio 会自动拼接 `/messages`，请勿手动追加 `/messages`）。
3. **同步模型列表：** 点击“同步模型”，Cherry Studio 会通过 `GET /v1/models` 自动发现可用模型，或手动添加如 `GLM-5.3`、`Kimi-K3.1-Pro`、`DeepSeek-V4.1-Flash` 等模型 ID。实时模型列表可查看 [https://pass.wafer.ai/v1/models](https://pass.wafer.ai/v1/models)，模型说明见 [Wafer 文档](https://docs.wafer.ai/serverless/models)。

## 使用 Router.dog 作为自定义 AI 服务商

[Router.dog](https://router.dog/) 是第三方模型聚合服务，通过兼容 OpenAI 的接口提供多家厂商的模型。

1. **获取 API 密钥：** 登录 [Router.dog](https://router.dog/)，在「API 密钥」页面创建 API Key。
2. **添加自定义服务商：**
   * **提供商名称：** `Router.dog`
   * **API 密钥：** 填入您的 Router.dog API Key。
   * **端点设置 → OpenAI：** `https://api.router.dog/v1`
3. **同步模型列表：** 点击“同步模型”，Cherry Studio 会通过 `GET /v1/models` 自动发现可用模型，或手动添加如 `gpt-6.2-sol`、`claude-sonnet-5.6`、`deepseek-v4.1-flash` 等模型 ID。完整模型列表与价格可查看 [https://router.dog/pricing](https://router.dog/pricing)。

## 使用 AI API 作为自定义 AI 服务商

[AI API（aiapi.network）](https://aiapi.network/) 是一项独立服务，与模型厂商没有关联，通过兼容 OpenAI 的接口提供其他公司开发的模型。

请求由独立的 AI 服务商处理，详见[隐私政策](https://aiapi.network/privacy)（英文）。

1. **获取 API 密钥：** 登录 [AI API](https://aiapi.network/)，充值后在 [API keys](https://aiapi.network/keys) 页面创建 API Key。
2. **添加自定义服务商：**
   * **提供商名称：** `AI API`
   * **API 密钥：** 填入您在 AI API 创建的 API Key。
   * **端点设置 → OpenAI：** `https://api.aiapi.network/v1`
3. **同步模型列表：** 点击“同步模型”，Cherry Studio 会通过 `GET /v1/models` 自动发现可用模型，或手动添加如 `deepseek-v4.1-flash`、`glm-5.3-flash`、`gpt-6.1-terra` 等模型 ID。列表中还包含图像、视频、音频和嵌入模型，用于聊天时请添加文本模型。测试消息与常见错误说明见 [Cherry Studio 设置页面](https://aiapi.network/apps/cherry-studio)（英文）。

## 使用 OakLM 作为自定义 AI 服务商

[OakLM](https://oaklm.com/) 提供预付费的推理 API，支持 DeepSeek、GLM、Kimi、Gemini 等模型，其中大多数除文本外还能读取图片，兼容 OpenAI 与 Anthropic 接口。

1. **获取 API 密钥：** 在 [oaklm.com](https://oaklm.com/#signup) 注册账户，在 **Billing** 页面充值或选择套餐，然后在 **API keys** 页面创建密钥。密钥只显示一次。
2. **添加自定义服务商：**
   * **提供商名称：** `OakLM`
   * **API 密钥：** 填入您的 OakLM API Key。
   * **端点设置 → OpenAI：** `https://api.oaklm.com/v1`
   * **端点设置 → Anthropic：** `https://api.oaklm.com/v1`（Cherry Studio 会自动拼接 `/messages`，请勿手动追加 `/messages`）。
3. **同步模型列表：** 点击“同步模型”，Cherry Studio 会通过 `GET /v1/models` 自动发现可用模型，或手动添加如 `deepseek-v4.1-flash-1214`、`glm-5.4`、`glm-5.3` 等模型 ID。全部模型与价格可查看 [https://oaklm.com/models](https://oaklm.com/models)。

## 使用 Hubris 作为自定义 AI 服务商

[Hubris](https://hubris.pro/) 是以俄罗斯卢布计费的第三方模型聚合服务，通过兼容 OpenAI 的接口提供多家厂商的模型。

1. **获取 API 密钥：** 登录 [Hubris](https://hubris.pro/)，充值后在[密钥页面](https://hubris.pro/keys)创建 API Key。密钥只显示一次。
2. **添加自定义服务商：**
   * **提供商名称：** `Hubris`
   * **API 密钥：** 填入您的 Hubris API Key。
   * **端点设置 → OpenAI：** `https://api.hubris.pro/v1`
3. **同步模型列表：** 点击“同步模型”，Cherry Studio 会通过 `GET /v1/models` 自动发现可用模型，或手动添加如 `openai/gpt-6.2-sol`、`anthropic/claude-sonnet-5.6`、`deepseek/deepseek-v4.1-flash` 等模型 ID。模型 ID 必须包含厂商前缀。全部模型与价格可查看 [https://hubris.pro/models](https://hubris.pro/models)，带截图的设置说明见 [Hubris 文档](https://hubris.pro/docs/integrations/cherry-studio)（均为俄文）。

## 使用 QuickSilver Pro 作为自定义 AI 服务商

[QuickSilver Pro](https://quicksilverpro.io/zh/) 是一项独立的预付费模型聚合服务，通过兼容 OpenAI 与 Anthropic 的接口提供多家厂商的模型。请求由合作的算力服务商处理，详见[隐私政策](https://quicksilverpro.io/zh/privacy/)。

1. **获取 API 密钥：** 登录 [QuickSilver Pro 控制台](https://quicksilverpro.io/dashboard/)，充值后创建 API Key。密钥只显示一次。
2. **添加自定义服务商：**
   * **提供商名称：** `QuickSilver Pro`
   * **API 密钥：** 填入您的 QuickSilver Pro API Key。
   * **端点设置 → OpenAI：** `https://api.quicksilverpro.io/v1`
   * **端点设置 → Anthropic：** `https://api.quicksilverpro.io/v1`（Cherry Studio 会自动拼接 `/messages`，请勿手动追加 `/messages`）。
3. **同步模型列表：** 点击“同步模型”，Cherry Studio 会通过 `GET /v1/models` 自动发现可用模型，或手动添加如 `deepseek-v4.1-flash-1214`、`glm-5.4`、`gpt-6.2-sol` 等模型 ID。列表中还包含图像和语音模型，用于聊天时请添加文本模型。全部模型与价格可查看 [https://quicksilverpro.io/zh/pricing/](https://quicksilverpro.io/zh/pricing/)。

## 使用 Wireseal 作为自定义 AI 服务商

[Wireseal](https://wireseal.dev/) 是一个开源 AI 网关，将免信用卡免费 AI 额度与自带密钥（BYOK）服务商统一到兼容 OpenAI 与 Anthropic 的接口后面，并提供可选的 Ed25519 加密回执。

1. **选择托管或自托管：**
   * **托管版（`wireseal.dev`）：** 登录 [wireseal.dev/keys](https://wireseal.dev/keys) 创建作用域 API Key（`wsl_live_...`），基础地址为 `https://api.wireseal.dev/v1`。
   * **自托管（Docker / Railway）：** 部署 [github.com/arshiaxbt/wireseal](https://github.com/arshiaxbt/wireseal) 并配置 `WIRESEAL_SELFHOST_API_KEY`（请仅将该密钥发送到您自己的自托管实例），默认本地 Docker 基础地址为 `http://localhost:8787/v1`（或 `<您的自托管地址>/v1`）。
2. **添加自定义服务商：**
   * **提供商名称：** `Wireseal`
   * **API 密钥：** 填入 `wsl_live_...`（托管版）或 `WIRESEAL_SELFHOST_API_KEY`（自托管）。
   * **端点设置 → OpenAI：** `https://api.wireseal.dev/v1`（托管版），或 `http://localhost:8787/v1` / `<您的自托管地址>/v1`（自托管）。
   * **端点设置 → Anthropic：** `https://api.wireseal.dev/v1`（托管版），或 `http://localhost:8787/v1` / `<您的自托管地址>/v1`（自托管）。Cherry Studio 会自动拼接 `/messages`，请勿手动追加 `/messages`。
3. **同步模型列表：** 点击“同步模型”，Cherry Studio 会通过 `<base-url>/models` 自动发现可用模型，或手动添加如 `wireseal/auto`、`wireseal/never-stop`、`deepseek/deepseek-v4.1-flash-1214`、`qwen/qwen4-35b-a3b` 等模型 ID。托管版实时模型列表可查看 [https://api.wireseal.dev/v1/models](https://api.wireseal.dev/v1/models)，开发说明见 [Wireseal 文档](https://wireseal.dev/developers)。

## 提示与技巧

* **仔细阅读文档：** 在添加自定义服务商之前，请务必仔细阅读您所使用的 AI 服务商的官方文档，了解 API 密钥、访问地址、模型名称等关键信息。
* **检查 API 密钥：** 使用“检查”按钮可以快速验证 API 密钥的有效性，避免因密钥错误导致无法使用。
* **关注 API 地址：** 不同的 AI 服务商和模型，API 地址可能有所不同，请务必填写正确的地址。
* **模型按需添加:** 请只添加您实际上会用到的模型, 避免添加过多无用模型.

***

### 获取帮助与提交反馈

如果您在配置或使用过程中遇到任何疑问、Bug 或有功能改进建议，请参考 [反馈与建议](../../question-contact/suggestions.md) 中提供的官方渠道。
