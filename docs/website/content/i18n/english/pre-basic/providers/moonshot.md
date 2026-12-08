# Moonshot AI (Kimi)

Moonshot AI builds the **Kimi** models, known for very long context windows — well suited to large documents and codebases. International users sign up on the global platform, platform.kimi.ai (formerly platform.moonshot.ai).

## Get API Key

* Sign up on the [Kimi API Platform](https://platform.kimi.ai/)
* Go to **API Keys** and create a `sk-...` key
* Top up your balance before first use

## Configure in Cherry Studio

* Open `Settings → Model Provider`, find **Moonshot AI** and open its page
* Click **Add API key**, paste your `sk-...` key, then click **Save and close**
* Keep the default **API Host** (`https://api.moonshot.ai`)
* Click **Sync models** and add the Kimi models you want (for example **Kimi K3.1 Pro**)

## Recommended Models

| Model | Best for |
| --- | --- |
| `kimi-k3.1-pro` | The current flagship: 1M-token context and native image understanding, for long documents, coding and deep reasoning |
| `kimi-k3.1-pro-highspeed` | Same capability as K3.1 Pro at about 2–3× the speed |
| `kimi-k3` | The previous flagship, also with a 1M-token context |

{% hint style="warning" %}
The `moonshot-v1` series, `kimi-k2.5` and other older models are being retired, and retired ones return errors; `kimi-k2.6` and `kimi-k2.7-code` are expected to be retired in late December 2026. If you added any of them, click **Sync models** again and switch to a model above. See the [official model list](https://platform.kimi.ai/docs/models) for the latest status.
{% endhint %}

## Suitable Scenarios

* **Long PDFs and documents**: Kimi's long context is where it stands out
* **Large code reviews**: send whole files at once without splitting them
* **Book-length summaries**: no need to chunk the text by hand

{% hint style="info" %}
* Moonshot offers context caching, which can cut token costs for repeated conversations; see its official documentation
* Using Kimi through Cherry Studio lets you combine it with assistants, knowledge bases and MCP tools
{% endhint %}

***

### Get Help and Submit Feedback

If you have any questions, bugs, or feature suggestions during configuration or use, please use the official channels listed in [Feedback and Suggestions](../../question-contact/suggestions.md).
