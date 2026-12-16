---
icon: chart-line
---
# Usage Statistics

Usage Statistics aggregates your **model invocation data in Cherry Studio into a visual dashboard**: total cost, token consumption, request volume, and top-performing models are displayed at a glance. It helps you estimate costs, identify abnormal consumption, and make informed decisions about model usage.

Open `Launchpad → Usage`. The page is divided into **Overview / Analysis / Requests** sections. In the top-right corner, you can switch between **Last 30 days / Last 90 days / Last year**, and all data is calculated based on the selected period.

<figure><img src="../../../../assets/344cc147221e745e6e208767.webp" alt=""><figcaption><p>Usage Statistics [Overview]: Top metric cards + daily activity heatmap below</p></figcaption></figure>

### Overview

A set of metric cards at the top:

| Metric | Description |
| --- | --- |
| **Total Cost** | Estimated spending within the period (converted based on public pricing for each model, for reference only) |
| **Request Count** | Total number of requests initiated |
| **Total Tokens** | Total input + output tokens |
| **Cache Hit Rate** | Percentage of prompt cache hits (cache reads ÷ observable inputs); higher rates reduce costs |
| **Active Days / Longest Streak** | Number of days with usage records and the longest consecutive usage streak |
| **Peak Day** | The date with the highest single-day usage and its token volume |
| **Top Model** | The model with the highest consumption within the period |
| **Daily Average** | Average daily token volume and request count |

The **Daily Activity** heatmap below displays usage intensity by day. You can switch between **Token / Cost** dimensions; darker colors indicate higher usage for that day.

<a id="explore--analysis"></a>

### Analysis

In **Analysis**, you can break down usage by **Group by** (Provider / Model / API key / Source), select a **Metric** (Tokens / Requests / Cost), choose a **Chart** (**Bar / Line / Pie**), and adjust **Granularity** (**Total / Daily / Weekly / Monthly**) to view distribution and trends.

### Request Details

**Requests** lists individual request records, helping you identify which requests generated the primary consumption.

> Want to filter specific requests? Click a named group or time-period data point in the **Analysis** chart to filter **Requests** to that period or group (the aggregate **Other** bucket cannot filter requests in **Total** mode). Click the clear (`×`) button on the filter badge next to **Requests** to return.

{% hint style="info" %}
Costs are **estimated values**: they are converted based on the model's public pricing. Actual billing is subject to the invoices from each model provider. Free models and local models do not incur costs.
{% endhint %}

***

### Get Help and Submit Feedback

If you have any questions, bugs, or feature improvement suggestions during configuration or usage, please refer to the official channels provided in [Feedback and Suggestions](../../question-contact/suggestions.md).
