---
icon: globe
---

# Connect Agent Reach

Use [Agent Reach](https://github.com/Panniantong/Agent-Reach) (MIT) when your agent needs read-only, structured access to sources standard web search often misses — including YouTube transcripts, Reddit threads and comments, GitHub issues and PRs, X/Twitter posts, podcasts, and web pages (as well as regional platforms such as Bilibili, V2EX, and Xiaohongshu).

Agent Reach is strictly read-only: it never posts, comments, likes, sends messages, or handles account passwords.

{% hint style="info" %}
The hosted Agent Reach MCP endpoint uses standard browser OAuth, so you do not need to paste static API keys into Cherry Studio. If you prefer everything on your own machine, you can also use the MIT open-source local CLI.
{% endhint %}

## Configure the connection

{% stepper %}
{% step %}
### 1. Add a remote MCP server

Open **Settings → MCP → MCP Servers → Add → Quick Create** in Cherry Studio:

- **Name**: `Agent Reach`
- **Type**: **Streamable HTTP (streamableHttp)**
- **URL**:

```text
https://agent-reach.ai/mcp
```

Save the entry. Newly added servers start disabled so you can review the endpoint before enabling it.
{% endstep %}
{% step %}
### 2. Sign in with browser OAuth

Toggle the server switch on. Cherry Studio discovers the OAuth metadata exposed by `https://agent-reach.ai/mcp` and opens your browser to complete sign-in. After authorizing, return to Cherry Studio and wait for the status to show **Connected**.

{% hint style="info" %}
If your network requires a proxy, configure proxy settings in Cherry Studio before enabling the MCP server.
{% endhint %}
{% endstep %}
{% step %}
### 3. Inspect tools and bind an agent

Once **Connected**, open the **Tools** tab in the server details to inspect the available read-only tools (such as `search` and `read`) and review **Auto Approve** preferences.

Open **Work → agent menu → Edit → MCP** and enable `Agent Reach` for the agents that need cross-platform reading. You can then paste supported URLs or research queries directly in chat.
{% endstep %}
{% endstepper %}

## Disable or remove the connection

Toggle the `Agent Reach` switch off in **Settings → MCP → MCP Servers** to pause access, or delete the entry when it is no longer needed. For local open-source CLI usage and full platform documentation, see the [Agent Reach GitHub repository](https://github.com/Panniantong/Agent-Reach).

This guide is contributed and maintained by `Panniantong`, maintainer of Agent Reach.
