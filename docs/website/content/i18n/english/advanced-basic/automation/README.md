---
description: Channels, scheduled tasks, and execution logs
icon: gears
---
# Automation and External Triggers

Cherry Studio's automation is not a standalone set of "bot settings." The Agent handles the work, channels manage sending and receiving messages from external platforms, and scheduled tasks start the Agent on a schedule.

<figure><img src="../../../../assets/9192f8151da563f9e9df7ba3.webp" alt="Automation relationship diagram: scheduled tasks, heartbeats, or channels trigger Agent execution and send results"><figcaption><p>Triggering, execution, notification, and run history are distinct stages; first run the Agent manually, then integrate components step by step. </p></figcaption></figure>

<a id="how-the-four-components-work-together"></a>

## How the Three Components Work Together

| Capability | Responsibility | Typical Use Cases |
| ----- | --------------- | ------------------ |
| Agent | Executes tasks and generates results | Summarization, checking, writing, file processing |
| Channel | Receives external messages and sends notifications | Slack channel bot, Telegram private chat |
| Scheduled Task | Runs the Agent at set times or intervals | Daily reports, weekly reports, one-time reminders, periodic checks |

## Correct Configuration Order

{% stepper %}
{% step %}
### 1. First, Run the Task in [Work]

Ensure the Agent's model, prompts, working directory, and tools can stably produce the expected results.
{% endstep %}

{% step %}
### 2. Then, Let the Agent Guide Channel Configuration

In the Agent conversation, specify the platform and purpose, for example, "Connect this Agent to a Slack channel to receive daily report requests." Prepare bot permissions and credentials as prompted.
{% endstep %}

{% step %}
### 3. Verify Status via Manual Settings

Open [Settings] → [Channels], check credentials, bound Agent, workspace, allowed session scope, and channel permission mode, then send a test message.
{% endstep %}

{% step %}
### 4. Finally, Create the Scheduled Task

You can let the Agent create it directly, or open [Scheduled Tasks] in the sidebar → [New]. Select the verified Agent, workspace, time, and notification channel.
{% endstep %}
{% endstepper %}

## Pre-Deployment Checklist

* Channels allow only required session or channel IDs;
* External entry points use [Inherit Agent Settings] or stricter permissions;
* Scheduled task prompts do not contain variable keys or paths;
* Manually [Run] once and review the run log;
* If it fails, locate the corresponding task in Cherry Studio to avoid misinterpreting "not sent" as "not executed."

## User Case: Weekday Operations Daily Report

The "Operations Daily Report" Agent reads data from the working directory and generates the daily report based on team skills. The Slack channel delivers the results to the specified Slack channel, and the scheduled task runs every weekday morning. Before going live, execute it manually, then send a message to the bot in Slack to establish the receiving target, and finally enable the schedule.

<details>

<summary>Where did heartbeats go?</summary>

Heartbeats are now scheduled tasks. After the upgrade, each heartbeat with a checklist becomes a scheduled task named `Heartbeat · <Agent name>`. It keeps its interval, timeout and paused state, and you manage it on the [Scheduled Tasks] page in the sidebar, where you can pause or delete it if you do not need it. A heartbeat with an empty checklist is not kept.

</details>
