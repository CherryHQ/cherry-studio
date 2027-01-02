# Custom AI Service Provider

Cherry Studio not only integrates mainstream AI model services but also empowers you with powerful customization capabilities. Through the **Custom AI Service Provider** feature, you can easily connect to any AI model you need.

## Why Do You Need Custom AI Service Providers?

*   **Flexibility:** No longer limited by a predefined list of providers, you are free to choose the AI model that best suits your needs.
*   **Diversity:** Experiment with AI models from various platforms to discover their unique strengths.
*   **Controllability:** Directly manage your API keys and access addresses, ensuring security and privacy.
*   **Customization:** Integrate privately deployed models to meet the demands of specific business scenarios.

## How to Add a Custom AI Service Provider?

Adding your custom AI service provider to Cherry Studio takes just a few simple steps:

1.  **Open Settings:** In the left navigation bar of the Cherry Studio interface, click "Settings" (gear icon).
2.  **Go to Model Provider:** On the settings page, select "Model Provider" in the left menu.
3.  **Add Provider:** Click **+ Add Provider** at the bottom of the provider list to open the **Add Custom Provider** dialog.
4.  **Fill in Information:**
    *   **Avatar (optional):** upload an image, pick a built-in avatar, or keep the default letter avatar.
    *   **Provider Name** (required): an easy-to-identify name, e.g. MyCustomOpenAI.
    *   **API Key:** the key provided by your AI service.
    *   **Endpoint settings:** enter the API root URL (Base URL) for each protocol your service supports. **OpenAI** and **Anthropic** are shown by default; expand **More options** for the rest:
        *   **OpenAI Responses**
        *   **Gemini**
        *   **Image Generation Base URL:** used for `/images/generations`; leave blank to use the default chat endpoint Base URL
        *   **Image Edit Base URL:** used for image editing requests

        You only need to fill in the ones your service offers; a preview of the final request path appears below each field.
5.  **Save Configuration:** Click **Add**.

<figure><img src="../../../../assets/ab9b6b96091cbf6ff3ab4b92.webp" alt="The Add Custom Provider dialog with avatar, Provider Name, API Key and OpenAI / Anthropic endpoint fields"><figcaption><p>The Add Custom Provider dialog</p></figcaption></figure>

## Configure Custom AI Service Provider

After adding, you need to find the provider you just added in the list and configure it in detail:

1.  **Enable Status:** In the top-right corner of the provider's page, there is an enable switch. Turning it on means enabling this custom service.
2.  **API Key:**
    *   Enter the API Key provided by your AI service provider.
    *   Click the "Model Check" button on the right to verify the validity of the key.
3.  **API Host:**
    *   Check or change the API access address (Base URL) for the AI service.
    *   Please be sure to refer to the official documentation provided by your AI service provider to get the correct API address.
4.  **Model Management:**
    *   Click **Sync models** to fetch models automatically, or the **+** next to it to manually add the model ID you want to use under this provider. For example, `gpt-3.5-turbo`, `gemini-pro`, etc.
    *   If you are unsure of the specific model name, please refer to the official documentation provided by your AI service provider.
    *   Use the settings icon or "−" next to each model to edit or remove models that have already been added.

## Get Started

After completing the above configuration, you can select your custom AI service provider and model in Cherry Studio's chat interface and start conversing with AI!

## Using vLLM as a Custom AI Service Provider

vLLM is a fast and easy-to-use LLM inference library similar to Ollama. Here are the steps on how to integrate vLLM into Cherry Studio:

1.  **Install vLLM:** Install vLLM according to the official vLLM documentation ([https://docs.vllm.ai/en/latest/getting\_started/quickstart.html](https://docs.vllm.ai/en/latest/getting_started/quickstart.html)).

    ```sh
    pip install vllm # If you use pip
    uv pip install vllm # If you use uv
    ```
2.  **Start vLLM Service:** Start the service using vLLM's OpenAI-compatible API. There are two main methods, as follows:

    *   Start using `vllm.entrypoints.openai.api_server`

    ```sh
    python -m vllm.entrypoints.openai.api_server --model gpt2
    ```

    *   Start using `uvicorn`

    ```sh
    vllm --model gpt2 --served-model-name gpt2
    ```

    Ensure the service starts successfully and listens on the default port `8000`. Of course, you can also specify the vLLM service's port number using the `--port` parameter.

3.  **Add vLLM Provider in Cherry Studio:**
    *   Follow the steps described above to add a new custom AI service provider in Cherry Studio.
    *   **Provider Name:** `vLLM`
    *   **API Key:** Since vLLM does not require an API key, this field can be left blank or filled with any content.
    *   **Endpoint settings → OpenAI:** Enter the address of the vLLM service. By default, the address is: `http://localhost:8000/` (if a different port is used, please modify accordingly).
4.  **Configure vLLM Provider:**
    *   **Model Management:** Add the name of the model you loaded in vLLM. In the example of running `python -m vllm.entrypoints.openai.api_server --model gpt2` above, you should enter `gpt2` here.
5.  **Start Conversation:** Now, you can select the vLLM provider and the `gpt2` model in Cherry Studio to start a conversation with your vLLM-powered LLM!

## Using FreeAITokens as a Custom AI Service Provider

[FreeAITokens](https://github.com/timchosen/freeaitokens) is an open-source (MIT) local gateway that serves the free tiers of many AI providers from one address, using your own keys plus some providers that need no key. It picks a free model for each request and moves to another when one runs out.

1.  **Start FreeAITokens:** Add free provider keys (some providers need none), then start the gateway. Keep it running while you use Cherry Studio. The startup message prints a local token.

    ```sh
    npx freeaitokens add
    npx freeaitokens
    ```
2.  **Add FreeAITokens Provider in Cherry Studio:**
    *   Follow the steps described above to add a new custom AI service provider.
    *   **Provider Name:** `FreeAITokens`
    *   **API Key:** the local token from the startup message.
    *   **Endpoint settings → OpenAI:** `http://127.0.0.1:4949/`
3.  **Add the Model:** Click **Sync models**, or **+**, and add `free`. With this model ID the gateway chooses the model for each request.

{% hint style="warning" %}
Providers that need no key can be used even after you add keys. Some free tiers may train on prompts and answers (Kilo Gateway, which needs no key, is one), so check the providers' terms before sending anything sensitive.
{% endhint %}

## Using Inference.net as a Custom AI Service Provider

[Inference.net](https://inference.net/) provides hosted OpenAI-compatible and Anthropic-compatible inference endpoints with automatic prompt caching (cache-read discounts vary by model; see [live pricing](https://inference.net/models/)) and default Zero Data Retention (ZDR) on eligible models.

1.  **Get an API Key:** Create an API key in the [Inference.net dashboard](https://inference.net/).
2.  **Add Inference.net in Cherry Studio:**
    *   **Provider Name:** `Inference.net`
    *   **API Key:** Paste your Inference.net API key.
    *   **Endpoint settings → OpenAI:** `https://api.inference.net/v1`
    *   **Endpoint settings → Anthropic:** `https://api.inference.net/v1` (Cherry Studio appends `/messages` automatically; do not include `/messages`).
3.  **Sync Models:** Click **Sync models** to auto-discover models from `/v1/models`, or add IDs manually such as `moonshotai/kimi-k3.1-pro`, `kimi-k3.1-pro-cyber`, `deepseek-v4.1-flash`, `deepseek-v4.1-flash-1017-cyber`, or `glm-5.3`. See the live catalog at [https://inference.net/models.json](https://inference.net/models.json).

## Using Wafer as a Custom AI Service Provider

[Wafer](https://wafer.ai/) provides hosted OpenAI-compatible and Anthropic-compatible inference endpoints for open-weight models.

1.  **Get an API Key:** Sign in at [app.wafer.ai](https://app.wafer.ai/), add credits, and create an API key.
2.  **Add Wafer in Cherry Studio:**
    *   **Provider Name:** `Wafer`
    *   **API Key:** Paste your Wafer API key.
    *   **Endpoint settings → OpenAI:** `https://pass.wafer.ai/v1`
    *   **Endpoint settings → Anthropic:** `https://pass.wafer.ai/v1` (Cherry Studio appends `/messages` automatically; do not include `/messages`).
3.  **Sync Models:** Click **Sync models** to auto-discover models from `/v1/models`, or add IDs manually such as `GLM-5.3`, `Kimi-K3.1-Pro`, or `DeepSeek-V4.1-Flash`. See the live model list at [https://pass.wafer.ai/v1/models](https://pass.wafer.ai/v1/models) and the [Wafer model documentation](https://docs.wafer.ai/serverless/models).

## Using Router.dog as a Custom AI Service Provider

[Router.dog](https://router.dog/) is a third-party gateway that serves models from several makers through an OpenAI-compatible API.

1.  **Get an API Key:** Sign in at [Router.dog](https://router.dog/) and create a key on the API Keys page.
2.  **Add Router.dog in Cherry Studio:**
    *   **Provider Name:** `Router.dog`
    *   **API Key:** Paste your Router.dog API key.
    *   **Endpoint settings → OpenAI:** `https://api.router.dog/v1`
3.  **Sync Models:** Click **Sync models** to auto-discover models from `/v1/models`, or add IDs manually such as `gpt-6.2-sol`, `claude-sonnet-5.6`, or `deepseek-v4.1-flash`. See the full model list and prices at [https://router.dog/pricing](https://router.dog/pricing).

## Using AI API as a Custom AI Service Provider

[AI API (aiapi.network)](https://aiapi.network/) is an independent service, not affiliated with the model makers, that gives access to models made by other companies through an OpenAI-compatible API.

Requests are run by independent AI providers; see the [privacy policy](https://aiapi.network/privacy).

1.  **Get an API Key:** Sign in at [AI API](https://aiapi.network/), add prepaid credit, and create a key on the [API keys](https://aiapi.network/keys) page.
2.  **Add AI API in Cherry Studio:**
    *   **Provider Name:** `AI API`
    *   **API Key:** Paste your AI API key.
    *   **Endpoint settings → OpenAI:** `https://api.aiapi.network/v1`
3.  **Sync Models:** Click **Sync models** to auto-discover models from `/v1/models`, or add IDs manually such as `deepseek-v4.1-flash`, `glm-5.3-flash`, or `gpt-6.1-terra`. The list also includes image, video, audio, and embedding models, so add text models for chat. For a test message and common errors, see the [Cherry Studio setup page](https://aiapi.network/apps/cherry-studio).

## Using OakLM as a Custom AI Service Provider

[OakLM](https://oaklm.com/) is a prepaid inference API for DeepSeek, GLM, Kimi, Gemini and other models. Most of them read images as well as text. It has OpenAI-compatible and Anthropic-compatible endpoints.

1.  **Get an API Key:** Create an account at [oaklm.com](https://oaklm.com/#signup), add credit or choose a plan in **Billing**, then create a key in **API keys**. The key is shown only once.
2.  **Add OakLM in Cherry Studio:**
    *   **Provider Name:** `OakLM`
    *   **API Key:** Paste your OakLM API key.
    *   **Endpoint settings → OpenAI:** `https://api.oaklm.com/v1`
    *   **Endpoint settings → Anthropic:** `https://api.oaklm.com/v1` (Cherry Studio appends `/messages` automatically; do not include `/messages`).
3.  **Sync Models:** Click **Sync models** to auto-discover models from `/v1/models`, or add IDs manually such as `deepseek-v4.1-flash-1214`, `glm-5.4`, or `glm-5.3`. See [all models and prices](https://oaklm.com/models).

## Using Hubris as a Custom AI Service Provider

[Hubris](https://hubris.pro/) is a third-party gateway, billed in Russian rubles, that serves models from several makers through an OpenAI-compatible API.

1.  **Get an API Key:** Sign in at [Hubris](https://hubris.pro/), add credit, and create a key on the [keys page](https://hubris.pro/keys). The key is shown only once.
2.  **Add Hubris in Cherry Studio:**
    *   **Provider Name:** `Hubris`
    *   **API Key:** Paste your Hubris API key.
    *   **Endpoint settings → OpenAI:** `https://api.hubris.pro/v1`
3.  **Sync Models:** Click **Sync models** to auto-discover models from `/v1/models`, or add IDs manually such as `openai/gpt-6.2-sol`, `anthropic/claude-sonnet-5.6`, or `deepseek/deepseek-v4.1-flash`. IDs always include the vendor prefix. See [all models and prices](https://hubris.pro/models) and the [setup guide with screenshots](https://hubris.pro/docs/integrations/cherry-studio) (both in Russian).

## Using QuickSilver Pro as a Custom AI Service Provider

[QuickSilver Pro](https://quicksilverpro.io/) is an independent, prepaid gateway that serves models from several makers through OpenAI-compatible and Anthropic-compatible endpoints. Requests are run by compute partners; see the [privacy policy](https://quicksilverpro.io/privacy/).

1.  **Get an API Key:** Sign in to the [QuickSilver Pro dashboard](https://quicksilverpro.io/dashboard/), add credit, and create an API key. The key is shown only once.
2.  **Add QuickSilver Pro in Cherry Studio:**
    *   **Provider Name:** `QuickSilver Pro`
    *   **API Key:** Paste your QuickSilver Pro API key.
    *   **Endpoint settings → OpenAI:** `https://api.quicksilverpro.io/v1`
    *   **Endpoint settings → Anthropic:** `https://api.quicksilverpro.io/v1` (Cherry Studio appends `/messages` automatically; do not include `/messages`).
3.  **Sync Models:** Click **Sync models** to auto-discover models from `/v1/models`, or add IDs manually such as `deepseek-v4.1-flash-1214`, `glm-5.4`, or `gpt-6.2-sol`. The list also includes image and speech models, so add text models for chat. See [all models and prices](https://quicksilverpro.io/pricing/).

## Using ModelPop AI as a Custom AI Service Provider

[ModelPop AI](https://modelpop.dev/) is a unified multimodal AI API gateway providing OpenAI-compatible (`/v1/chat/completions`, `/v1/images/generations`, `/v1/videos`) and native Anthropic (`/v1/messages`) endpoints under a single pay-as-you-go USD API key, with no gateway media archiving or model training (optional Enterprise ZDR routing & DPA via [ModelPop Enterprise](https://modelpop.dev/enterprise)) and automatic `$0` refunds on failed media tasks (see [live pricing](https://modelpop.dev/pricing)).

1.  **Get an API Key:** Create an API key in the [ModelPop AI console](https://modelpop.dev/).
2.  **Add ModelPop AI in Cherry Studio:**
    *   **Provider Name:** `ModelPop AI`
    *   **API Key:** Paste your ModelPop AI API key (`sk-...`).
    *   **Endpoint settings → OpenAI:** `https://modelpop.dev/v1` (Cherry Studio appends `/chat/completions` automatically).
    *   **Endpoint settings → Anthropic:** `https://modelpop.dev/v1` (optional, for native Claude `/v1/messages`; Cherry Studio appends `/messages` automatically — do not include `/messages`). To send Claude requests through native `/v1/messages` instead of the default OpenAI endpoint, select **Anthropic** under the model's **Chat protocol**, or choose **Set as default** beside the Anthropic endpoint when appropriate.
3.  **Sync Models:** Click **Sync models** on the provider's model toolbar to discover active models via `GET /v1/models`, or add canonical IDs manually such as `claude-opus-5-6`, `claude-sonnet-5-6`, `gpt-6.3-astra`, `deepseek-v4-pro`, `gemini-4-argon`, `gpt-image-2.6-flare`, and `nano-banana-3` (the list also includes image and video models, so add text models for chat). Live model catalog & pricing JSON is published at `https://modelpop.dev/api/pricing`.

## Tips and Tricks

*   **Read the Documentation Carefully:** Before adding a custom service provider, be sure to carefully read the official documentation of the AI service provider you are using to understand key information such as API keys, access addresses, and model names.
*   **Check API Key:** Use the "Model Check" button to quickly verify the validity of the API key, avoiding usability issues due to incorrect keys.
*   **Pay Attention to API Address:** Different AI service providers and models may have different API addresses, so be sure to fill in the correct address.
*   **Add Models as Needed:** Please only add models that you will actually use, avoid adding too many unnecessary models.
