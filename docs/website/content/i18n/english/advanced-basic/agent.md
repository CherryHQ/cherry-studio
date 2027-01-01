---
description: Agents that let AI carry out tasks on its own
icon: robot
---

# Work / Agents

**Work** (also called **Agents**) is the system in Cherry Studio that can **call tools on its own, read and write files, and complete tasks across multiple steps** — it's not the same thing as a chat assistant, which is just a role preset. You'll find it under **Work in the left navigation bar** (not the top tab used in older tutorials).

{% hint style="success" %}
The easiest way to use it: tell the Agent what you want to accomplish and let it check for itself which models, tools, knowledge bases or channels are missing. Adjust things manually only when you need precise control.
{% endhint %}

<figure><img src="../../../assets/423b5b3c8e830efe73a0e87b.webp" alt="Work page with the agent and task list on the left, the conversation in the middle and a generated file preview on the right"><figcaption><p>The Work page: choose the agent, model and working directory along the top and enter your task below; manage tasks and agents on the left</p></figcaption></figure>

## What It Can Do

* **Read and write files**: give it a **working directory** and it can read, edit and create files there.
* **Call tools**: built-in tools, plus the [Skills](extensions/skills.md) and external [MCP](extensions/mcp/README.md) tools you attach.
* **Multi-step reasoning / subtasks**: break down a goal, dispatch sub-agents, and run background commands.
* **Plug into automation**: deploy it to IM platforms with [Channels](automation/channels.md), or run it on a schedule with [Scheduled Tasks](automation/scheduled-heartbeat.md).

## Quick Start

1. Open **Work** and choose an Agent. If you don't have one, click **Add Agent** and create one in four steps (Basic info / System Prompt / Skills / Knowledge). A new installation starts with one built-in Agent, **Cherry Assistant**, which handles everyday tasks, usage questions, and feedback.
2. If the task involves local files, choose a **working directory**; otherwise the default workspace is fine.
3. Describe the task in terms of "what should be delivered, which materials can be used, and what counts as done".
4. Follow **status / files / subtasks / message stream** in the right panel; with developer mode on, you can also see the **trace**.

<figure><img src="../../../assets/fa8f8e728cfe0f6eca0f741d.webp" alt="New Agent dialog on the Basic info step with avatar and name, runtime mode, permission mode and model"><figcaption><p>Creating an Agent: step 1 of 4 (Basic info)</p></figcaption></figure>

## Built-in Cherry Assistant

* **New vs. upgraded profiles**: New profiles include only **Cherry Assistant**. Profiles upgraded from earlier versions keep an existing **Cherry Support** along with its sessions and settings.
* **Deleting**: You can archive or permanently delete **Cherry Assistant** from the Agent list, session groups, or resource library, and it will not return after a restart or upgrade. If an upgraded profile still has **Cherry Support**, you can delete it too; however, it is not listed in the marketplace, so once archived it can only be restored from **Settings → Archive**, and permanently deleting it removes it for good. When no Agents remain and no session is open, **Work** displays **No agents yet** with **Add from marketplace** and **New Agent**.
* **Adding Cherry Assistant back**:
  * Open **Marketplace → Agents** and click **Add** on **Cherry Assistant** to bring it back in one click (an archived Assistant is restored with its settings and sessions archived with it; otherwise a new one is created with one empty session).
  * Restore an archived Cherry Assistant from **Settings → Archive**. If another one is already active, archive the active one first.
  * When you use the default selection action or **Try now** on a skill without an active Cherry Assistant, a prompt offers to add it back and then continues the original action. **Feedback** does the same, unless **Cherry Support** is still active: it then handles the feedback directly, without a prompt.

## Permission Modes

When an Agent works with files or commands, you can choose one of five permission modes, from most cautious to most hands-off: **Ask Before Acting / Plan Mode / Auto-accept Edits / Approve for Me / Full Access**. Use the more hands-off modes only for unattended runs (such as Channels or Scheduled Tasks).

{% hint style="warning" %}
**Using Cherry Assistant in channels**: A new channel bound to Cherry Assistant defaults to **Ask Before Acting**, while existing channels keep their stored mode. If you loosen permissions, keep these boundaries in mind:

* **Diagnostics access**: When **Full Access** is enabled, or **Auto Approve** is turned on for `diagnose`, anyone admitted by the channel (everyone who can message the bot if the allowlist is empty, or every member of an allowed chat) can request diagnostics (recent logs, app settings, provider names and hosts, MCP server commands, local paths, and computer name — never API keys). Auto Approve is stored per tool, so a choice turned on earlier for Cherry Support or desktop sessions also applies in Cherry Assistant's channels.
* **Running commands**: If you choose **Approve for Me** or **Full Access** (or inherit either), anyone admitted by the channel can have Cherry Assistant run commands on this computer.
* Configure an allowlist of allowed users or chats before loosening permissions on a channel.
{% endhint %}

<figure><img src="../../../assets/906c724fab374eec468add69.webp" alt="Permission mode dropdown listing Ask Before Acting, Plan Mode, Auto-accept Edits, Approve for Me and Full Access"><figcaption><p>The five permission modes</p></figcaption></figure>

***

## Want to Go Deeper?

See the Advanced Tutorials for the full workflow:

* [Agent Workspace](agent-workspace/README.md) — the complete way of working, from creation to delivery
* [Creating Agents and Dividing Work Across Models](agent-workspace/create-agent.md)
* [Working Directories, Tasks and Files](agent-workspace/workspaces-tasks-files.md)
* [Built-in Tools, Knowledge Bases, Skills and MCP](agent-workspace/tools-knowledge-skills-mcp.md)
* [Permissions, Memory and Background Tasks](agent-workspace/permissions-memory-background.md)

***

### Get Help and Submit Feedback

If you have any questions, bugs, or feature suggestions during configuration or use, please use the official channels listed in [Feedback and Suggestions](../question-contact/suggestions.md).
