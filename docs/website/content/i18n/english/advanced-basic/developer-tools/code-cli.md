---
icon: terminal
---
<a id="code-mate"></a>

# Agent services (Code CLI)

**Agent services** (Beta) is used to install, configure, and launch common programming command-line tools. Cherry Studio distinguishes between app-managed versions, versions already present in the system PATH, and the tool's own account login. It does not automatically overwrite system installations.

<figure><img src="../../../../assets/1c9579cffbe34237aa089ba2.webp" alt="Settings → Agent services: coding tools such as Claude Code, Codex and Kimi with their installation status on the left; Claude Code's program path, sign-in status and models grouped by provider on the right"><figcaption><p>① Select the tool on the left and confirm its installation status; ② On the right, check the program path and account status, and pick a model from the official subscription or a compatible provider. </p></figcaption></figure>

<a id="what-the-page-does"></a>

## What the Page Can Do

* Check if a tool is installed and if updates are available;
* Install, update, or remove Cherry Studio-managed tool copies;
* Detect tools already present in the system PATH;
* Select a provider, model, and parameters for CLIs that require model services;
* Preserve native login methods for CLIs that use their own account login;
* Open the CLI in a terminal;
* Adjust the executable path, launch arguments and environment variables in **Advanced Settings**.

The page includes tools such as Claude Code, OpenAI Codex, Antigravity CLI, OpenCode, Qwen Code, Kimi Code, Qoder CLI, GitHub Copilot CLI, Pi, Hermes Agent, OpenClaw, DeepSeek Harness and MiniMax Code. The actual visible items may change with product updates; refer to the page list for the current status.

For CLIs that use Cherry Studio model services, the **Models** list on the right is grouped by compatible provider. It also includes **Unified Gateway** ("Any CLI, every model"), which routes the CLI through Cherry Studio's gateway so it can use any model you have configured. You can drag providers to reorder them, and search the list with **Search providers…**.

<a id="usage-flow"></a>

## General Launch Process

{% stepper %}
{% step %}
<a id="1-open-code-mate-from-the-launchpad"></a>

### 1. Open **Agent services**

Go to **Settings → Agent services**, or click **Agent services** in **Launchpad**. Select the required tool on the left and check whether its status is Not Installed, Managed by Cherry Studio, or from the System (the program path on the right shows the executable actually in use).
{% endstep %}

{% step %}
### 2. Complete Installation or Login

If not installed, click **Install**. For CLIs that provide their own account login, follow the page prompts to complete native login (the page then shows **Signed in**). You do not need to select a provider from Cherry Studio.
{% endstep %}

{% step %}
### 3. Choose a Model

The **Models** list is grouped by provider; click a model to select it, and click **Sync models** to refresh the list. For tools that require Cherry Studio model services, you can select **Unified Gateway** or a compatible provider and model. The page filters by the interface type required by the CLI; incompatible providers are not listed.
{% endstep %}

{% step %}
### 4. Open in a Terminal

Click **Terminal** and choose the working directory and terminal when prompted. The working directory determines where the CLI launches; after launching, use read-only commands first to confirm the current path.
{% endstep %}

{% step %}
### 5. Launch and Verify

Confirm that the account or model is correct, then execute file modifications or commands. To change the executable path, launch arguments or environment variables, open **Advanced Settings** next to the tool name; the tool's own config file opens from **CLI Config File**.
{% endstep %}
{% endstepper %}

## Choosing a Model for Claude Code

With Claude Code selected, the top of the model list is the **Official Subscription** group:

* **Use native configuration**: keep Claude Code's own settings and signed-in account; Cherry Studio doesn't change the model;
* **Default (recommended)**, **Opus**, **Haiku** and **Fable**: pick a model from your Claude subscription directly.

The groups below are your configured model providers. Selecting one of their models makes Claude Code use that provider instead. After a change, run a small task to confirm requests work.

## DeepSeek Harness

<figure><img src="../../../../assets/4fec4a20de47fb6e9b9fcad0.webp" alt="DeepSeek Harness selected in Agent services: Not installed, with an Install button and models grouped by provider"><figcaption><p>① If not installed, click <strong>Install</strong> to complete the managed installation; after installation, pick a model from a compatible provider, configure default permissions and Agent mode, then launch the Web UI. </p></figcaption></figure>

The process for DeepSeek Harness differs from standard terminal CLIs: after installation and provider selection, it is run under Cherry Studio management, and a standalone Web UI can be opened. In the parameters, you can select the default Agent mode and default permissions:

| Configuration | Suitable For | Notes |
| -------- | -------------------------- | ------------- |
| **Standard** | May use files, Shell, retrieval, skills, planning, and sub-agents | Largest tool surface; use controlled permissions first |
| **PTC Code** | Requires combining multi-step tool operations via Code Mode | Better suited for complex coding tasks |
| **Minimal** | Only requires persistent Shell and text editor | Fewer dependencies, smaller capability scope |
| **Read-Only** | Inspect projects without writing files | Risky operations still request confirmation |
| **Workspace Write** | Allows modifying the current DSH workspace | Does not imply access to files outside the workspace |
| **Full Access** | Isolated, trusted, and recoverable environments | Does not request operation confirmation; highest risk |

## Distinguish Installation Sources

| Source | What Cherry Studio Does | How You Should Maintain It |
| ---------------- | ------------------ | ----------------- |
| Cherry Studio Managed | Installs, updates, and uninstalls the corresponding managed copy | Manage in **Agent services** or **Dependencies** |
| System PATH | Detects and uses directly, without overwriting | Update or uninstall using the original package manager |
| Tool Official Account | Preserves the tool's own login flow | Manage account and authorization in the tool's interface |
| App Built-in | Uses directly, does not provide system-level uninstallation | Updates with Cherry Studio |

{% hint style="warning" %}
After uninstalling the Cherry Studio managed copy, if a same-named executable file still exists in the system, the page will automatically fall back to the system version. When behavior changes, first confirm which source is currently being used.
{% endhint %}

<a id="user-case-launching-coding-tools-in-a-project-directory"></a>

## Use Case: Launching Coding Tools in a Project Directory

| Selection | Recommended Starting Point | Applicable Scenario | Notes |
| ----- | ----------------------------- | ------------ | ---------------- |
| Installation Source | Use the existing system version if available | Teams that already manage CLIs centrally | Updates and uninstallation remain the responsibility of the original package manager |
| Model Connection | First select a connection already verified as available in Cherry Studio | CLIs that require model services | Tools with native account login should follow the native login flow |
| Working Directory | Select only the current project directory | Modifying code, running checks | Confirm the terminal's current path after launching |
| First Command | Read-only view of project status | Verifying account, model, and directory | Allow file writing only after confirmation |

### Completion Criteria

The page identifies the installation source; the terminal opens in the correct directory; the minimal read-only command succeeds; and the account or model displayed by the tool matches expectations.

<details>

<summary>Why can't I find an already installed terminal or CLI? </summary>

Cherry Studio detects tools from the login environment and standard locations. Ensure the command runs in the login terminal, then restart the app to refresh the environment. Portable or non-standard paths currently require manual launch from that terminal.

</details>
