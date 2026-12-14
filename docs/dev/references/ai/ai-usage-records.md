---
description: AI usage records, frozen attribution, explicit cost recalculation, and MessageStats projection
sources:
  - src/shared/ai/localAgentUsage.ts
  - src/main/data/db/schemas/aiUsageRecord.ts
  - src/main/data/services/AiUsageRecordService.ts
  - src/main/ai/utils/usageCapture.ts
  - src/main/ai/hooks/billingHook.ts
  - src/shared/data/types/providerBilling.ts
  - src/shared/utils/providerBilling.ts
  - src/shared/utils/providerBillingDefaults.ts
  - src/shared/utils/usagePricing.ts
  - src/renderer/pages/settings/UsageSettings
  - src/renderer/pages/settings/ProviderSettings/BillingSettings/BillingPreview.tsx
---

# AI Usage Records

`ai_usage_record` stores quantities and costs for observable AI
provider invocations. One successful provider/model invocation produces one
`invocation` row. During v1 migration, one usage-bearing historical assistant
message produces one `legacy-aggregate` row whose `requestCount` is estimated
from its block sequence. Stored quantities and provider charges stay fixed.
Users can explicitly recalculate local estimates across all history.

The records drive two read models:

```text
provider/model/credential selection
              |
              v
   frozen capture context
              |
              v
      provider invocation
        | usage + cost
        | per-call metrics
        v
      ai_usage_record
        |             |
        |             +--> DataApi <--> Settings and Launchpad > Usage
        |
        +--> SUM by messageKind/messageId --> MessageStats usage/cost
                                      and providerPerformance

tool execution / approval lifecycle
              |
              +--> MessageStats.runtimeTiming

records + runtimeTiming --> message performance view model
```

This is analytics, not an invoice ledger. Capture writes are best effort and SDK retry
attempts that are not observable to Cherry Studio are not counted. Provider
invoices remain authoritative.

- Schema: `src/main/data/db/schemas/aiUsageRecord.ts`
- Service and capture contract: `src/main/data/services/AiUsageRecordService.ts`
- Capture factories: `src/main/ai/utils/usageCapture.ts`
- Capture coverage: `src/main/ai/hooks/billingHook.ts`
- Usage DataApi:
  - `GET /ai-usage-records`
  - `GET /ai-usage-records/stats`
  - `GET /ai-usage-records/timeline`
  - `GET /ai-usage-records/cost-recalculation` previews changes
  - `POST /ai-usage-records/cost-recalculation` applies current prices after confirmation

## Local Agent observations

`GET /ai-usage-records/local` paginates local observations by report date using
message JSON and legacy `local-agent:*` records.

| Scope | Source and interpretation |
| --- | --- |
| Native turn usage | Main writes `MessageData.localTurnUsage` with native session ID, reported model and tokens when available, report time and attribution. Cache and reasoning tokens are details of the totals. |
| Native session cost | Main writes `MessageData.localSessionCost`. Usage shows the last snapshot per Agent and native session within the window, in its reported currency. A cumulative amount can include earlier activity. Updates replace the amount, including decreases and zero. |
| Legacy turn summary | Historical synthetic records appear separately from provider lists, timelines and statistics. |

Usage keeps native summaries out of provider billing and token totals. Missing
values stay unknown. Explicit zeros and small positive costs remain distinguishable.
The shared cache carries live costs before a message exists.
`GET /agent-sessions/:sessionId/cost` reads persisted cost without starting a CLI.
A new native session resets the display to unknown. Renderer writes and forks
cannot copy or replace these observations.

Gateway correlation uses a connection-scoped credential lease while the configured
endpoint, credentials and native model match. Disposal revokes the lease. DeepSeek
Harness, OpenCode, Kilo and Poolside can use a process-only overlay. A public-key
request must match one active turn for the bound model. Ambiguous or unsupported
requests retain unknown attribution.

## Invariants and ownership

- Provider invocation usage and cost come from `ai_usage_record`. ACP cumulative
  costs are local diagnostic snapshots. See
  [Local Agent Runtime](./local-agent-runtime.md#protocol-behavior).
- Invocation capture only inserts records. It ignores duplicate `requestId` values
  and logs an integrity warning for a different payload. Only explicit cost
  recalculation can replace a stored estimate and its pricing snapshot.
- Native response correlation can fill an initially unknown message link, including
  a child message. It never changes tokens,
  cost, pricing, credential, or source snapshots and never inserts another charge.
- Message persistence owns content, status, and message-level end-to-end
  timings. It never creates or repairs usage records.
- `MessageStats` usage, cost, request counts, and `providerPerformance` are a
  materialized aggregate of records linked by `messageKind/messageId`.
- `MessageStats.runtimeTiming` is message-owned. It records tool execution and
  approval waits against one epoch-based message clock; it is never projected
  into a usage record.
- Record timings describe one provider invocation. Message timings describe
  the whole assistant message. Neither is projected into the other.
- Provider, model, source, pricing, and serving credential identity are frozen
  before the provider call. Completion never consults current configuration or
  rotation state.
- Every runtime route has one capture owner. Gateway-backed Agent traffic uses
  provider-call capture; external-CLI subscription traffic uses Agent SDK messages.

There is deliberately no operation table or persistence compensation layer.

## Billable operation contract

`BILLABLE_AI_OPERATIONS` and `AI_USAGE_RECORD_OPERATION_COVERAGE` form the
closed capture contract:

| Operation | Capture owner | Record behavior |
| --- | --- | --- |
| `streamText` | language model middleware | one row per successful `doStream`, written from its `finish` usage |
| `generateText` | language model middleware | one row per successful `doGenerate` |
| `embedMany` | aiCore embedding model middleware | one row per actual `doEmbed` batch |
| `generateImage` | aiCore image model middleware or custom transport owner | one row per actual provider generation |
| `rerank` | aiCore runtime handler | one row after a successful result; usage and cost may be null |

AI SDK batching is observed below `embedMany` and `generateImage`, so each real
provider call is counted separately. Tool-input repair explicitly reuses the
language usage middleware, making its `generateText` a separate invocation.

Failed calls do not produce successful records. A streaming call is recorded
only after its finish chunk supplies final usage; previously completed calls
remain recorded if a later step fails.

Custom async image jobs record after the vendor reports success and before
local download/FileManager persistence. Submit plus polling is one generation
invocation, not one invocation per poll. The stable job id makes restart
delivery idempotent, and a successful response with zero images is retained
with `imageCount = 0` even though the job is then failed as unusable.
When a new-format persisted `taskId` is resumed, the transport re-reads the
exact enabled submit key by the non-secret key id in the frozen capture
context. It never rotates to another account while polling the existing remote
task. Older queued jobs without a capture context remain unattributed and can
only use current configuration. If no `taskId` exists, recovery performs a new
selection, capture, timer, and submit.

## Immutable capture context

### Provider billing rules

The Cost calculation icon beside the provider's model filter opens draft billing
settings; Save applies them, Cancel discards edits, and Reset removes only
`providerSettings.billing`. Disabling schedules retains their rules.

- The generic default multiplier is 1. A matching period replaces it. Multipliers are
  finite and nonnegative; zero makes known prices free, not missing prices.
- Daily periods use a saved fixed UTC offset and whole-hour 24-hour pickers.
  Start is inclusive, end exclusive; `24:00` is allowed only as an end.
  End before start crosses midnight. Equal endpoints and overlaps are invalid;
  gaps use the default multiplier.
- `resolveProviderBilling` applies multipliers to effective model prices,
  including cache and token tiers, without changing currency or tier thresholds.
  The per-period unit-price preview uses the same resolver as usage capture.
- Trusted provider-reported costs take priority and are not multiplied.
- Each observable invocation freezes its pricing inputs before the provider call.
  User-defined schedules and DeepSeek defaults select their periods at invocation
  start. Later tool calls, retries and fallback models resolve again. Settings
  edits alone leave historical estimates intact.

DeepSeek's first-party Flash, Pro and the two retired Flash aliases inherit the
weekday schedule when no provider billing override or stored model-price override
exists. Provider preset identity and the actual `https://api.deepseek.com` host must
both match. Copies of that preset retain eligibility; third-party relays do not.
Defaults resolve on read for existing and new accounts. Reset removes the override
and restores applicable defaults; saving untouched defaults does not pin a copy.

The catalog holds USD peak token prices. In Beijing time, Monday–Friday periods
09:00–12:00 and 14:00–18:00 use multiplier 1; other times use 0.5. The schedule-level
`cn-weekdays` condition checks only the day of week, in every year. Weekday holidays
follow ordinary weekday rates; weekend makeup workdays remain off-peak. There is no
holiday table or missing-year fallback. Legacy settings without this condition still
apply daily. Snapshots retain default source and rule version. These are client estimates, not a claim
about DeepSeek's undisclosed cross-boundary settlement rule.

CherryIN's eight exact DeepSeek routes with published weekday pricing use the
same periods. The client's estimate freezes the peak token rates, then selects
the multiplier at invocation completion. When the response accounts for all cache
writes by duration, the estimate prices one-hour Messages writes at 1.6 times the
short-duration rate and 12-hour Chat Completions writes at twice that rate. The
usage record retains the original token counts. Missing or inconsistent duration
counts leave the cost unset. Saved provider multipliers replace the default schedule
and scale the published rates, including duration-specific cache writes and modality
rates. Explicit price overrides supply their own rates. [CherryIN pricing](https://open.cherryin.ai/api/pricing) · [New API billing rules](https://docs.newapi.pro/zh/docs/guide/feature-guide/admin/billing-expression)

The same resolver applies the published duration-specific rates for Claude Haiku
5.5, Kimi K3.1 Pro, and Kimi K3.1 Pro Highspeed. The Haiku rate changes above
100,000 total input tokens, including cache reads and writes. These models use the
same rates throughout the day. Their flat catalog prices stay unset so clients
without duration-aware estimates do not show a single cache-write price.

For nine CherryIN Gemini routes, including Nano Banana 3, the desktop uses the published audio-input or
image-output rates when the response supplies the applicable token split. A
generation response that omits the split leaves its cost unset. Raw usage details
are used for the estimate and are discarded after recording. [CherryIN pricing](https://open.cherryin.ai/api/pricing)

CherryIN's `openai/gpt-image-1` uses the fixed input, cache-read and output
rates captured for the request. Five GPT Image 2 routes use the published text-input, image-input,
cached-input and output rates. The estimate applies cached tokens to text input
first, then to image input. It requires token counts from the generation or edit
response. [CherryIN pricing](https://open.cherryin.ai/api/pricing)

The settings preview accepts a date and highlights the current period for today.
It uses the same default eligibility
and multiplier resolver as capture. Model price overrides remain undiscounted
unless the user explicitly saves provider billing rules. Turning off the calendar
or schedule persists that choice. The preview leaves historical costs unchanged.
Discounts do not apply to separately billed search, file and speech APIs.

| Invocation path | Pricing capture |
| --- | --- |
| Language calls and gateway agents | Each `doGenerate` / `doStream`. |
| Embedding, SDK image and rerank | Each provider call, below SDK batching/retries. Rerank may still lack billable usage. |
| Custom async images | Image submission. |
| Direct DSH / Claude Code / external CLI | Frozen connection prices, refreshed at reconciliation. Without a reliable start time, start-based schedules use the highest active daily multiplier and record `peak_fallback`, including the default for uncovered time. |

Missing required prices remain unpriced. Billing is stored in provider JSON and
preserved by duplication and backup. Older snapshots and billing settings remain
readable. Currency conversion and per-key schedules
are outside this contract.

Provider/model/key selection constructs `AiUsageCaptureContext` immediately
before invocation:

```ts
interface AiUsageCaptureContext {
  providerId: string
  providerName: string | null
  modelId: string
  modelName: string | null
  pricingSnapshot: AiUsagePricingSnapshot | null
  trustProviderReportedCost: boolean
  reportedCostCurrency: Currency | null
  credentialReceipt: AiUsageCredentialReceipt
  source: SourceSnapshot | null
  messageRef: {
    kind: 'chat' | 'agent-session'
    id: string
  } | null
}
```

Construction clones and recursively freezes every nested value. Stateless
operations explicitly carry a null message/source where appropriate.

The credential receipt contains no secret:

```ts
type AiUsageCredentialReceipt =
  | { attribution: 'explicit' | 'matched'; id: string; label?: string; masked: string }
  | { attribution: 'auth'; method: AiUsageRecordAuthMethod }
  | { attribution: 'unknown' }
```

`explicit` and `matched` require the selected configured key identity. `auth`
identifies provider-level OAuth/CLI/IAM authentication and cannot carry a key.
`unknown` carries neither. An unmatched override is `unknown`; it is never
attributed to a rotation pointer after the fact.

If a prewarmed Claude process is consumed, the connection uses that process's
stored receipt because it selected the credential that actually serves the
request.

## Record model

The table stores:

| Group | Fields |
| --- | --- |
| Identity | `id`, unique `requestId`, `recordKind`, `requestCount` |
| Optional ownership | `messageKind`, `messageId` |
| Provider/model snapshot | `providerId`, `providerName`, `modelId`, `modelName` |
| Source snapshot | `sourceType`, `sourceId`, `sourceName`, `sourceIcon` |
| Operation | `modality` |
| Credential snapshot | `apiKeyId`, `apiKeyLabel`, `apiKeyMasked`, `apiKeyAttribution`, `authMethod` |
| Usage | input/output/total/reasoning/cache token fields, `imageCount` |
| Cost | `cost`, `costCurrency`, `costSource`, `costBreakdown`, `pricingSnapshot` |
| Per-call performance | `timeFirstTokenMs`, `timeCompletionMs`, `timeThinkingMs` |
| Completion time | `createdAt` |

There are no foreign keys. Renaming or deleting a provider, model, source,
message, or configured key does not rewrite history. There is no `topicId`,
`captureSource`, or `updatedAt`.

Database checks enforce the kind/message/key/cost tuples, nonnegative finite
cost, nonnegative integer counters and timings, and image-only `imageCount`.
`invocation` rows have `requestCount = 1` and non-null provider/model identity.
`legacy-aggregate` rows have a message link and may lack provider/model
identity.

Null means unavailable or not applicable. Explicit zero remains observed data.

Request id namespaces are:

- language middleware: `ai-sdk:<providerId>:<uuid>`
- aiCore provider handlers: `ai-core:<modality>:<uuid>`
- Agent SDK: `claude-agent:<assistant-message-id>`
- custom async image: `custom-image:<job-id>`
- migration: `legacy:<message-kind>:<message-id>`

## Per-invocation metrics

Language metrics are measured around the actual model middleware:

- non-streaming `doGenerate`: completion duration only;
- streaming `doStream`: completion duration, first semantic output, and
  reasoning duration;
- the stream wrapper forwards every original chunk without reordering,
  replacing, or swallowing it.

Tokens per second are not stored. The list query and renderer derive:

```text
outputTokens / (timeCompletionMs - timeFirstTokenMs)
```

If TTFT is absent or is not before completion, the denominator is
`timeCompletionMs`. Missing/non-positive output or duration produces no value.

Embedding, image, and rerank completion time is measured by the owner around
the actual provider call. Direct/external Agent calls use the SDK's per-step
`ttft_ms` plus the monotonic `message_start` to terminal delta/stop interval;
steps without `ttft_ms` keep TTFT and completion null. Gateway-backed Agent
calls pass through the language middleware and have normal per-call metrics.
Legacy record metrics are also null; their historical message-level timings
stay in `MessageStats`.

## Cost semantics

The capture context contains this immutable pricing snapshot:

```ts
interface AiUsagePricingSnapshot {
  currency: Currency
  inputPerMillionTokens?: number
  outputPerMillionTokens?: number
  cacheReadPerMillionTokens?: number
  cacheWritePerMillionTokens?: number
  inputTokenTiers?: Array<{
    minInputTokens: number
    inputPerMillionTokens?: number
    outputPerMillionTokens?: number
    cacheReadPerMillionTokens?: number
    cacheWritePerMillionTokens?: number
  }>
  perImage?: { price: number; unit: 'image' | 'pixel' }
  capturedAt: string
}
```

Provider-reported cost is accepted only when the provider declares
`reportsActualCost` and the request-time context has a known currency. A wire
payload currency is authoritative; an amount-only payload is accepted only
when the provider registry explicitly declares `reportedCostCurrency`, which
is frozen into the context before the call. There is no default-currency
fallback or completion-time provider lookup. Otherwise the frozen pricing
snapshot is used.

Computed language cost is emitted only when every non-zero usage bucket can be
priced. Cache read/write use their own rates or the input rate, and uncached
input is derived by subtracting cache buckets when necessary so input is not
charged twice. When input-token pricing tiers are configured, the invocation's
all-in input token count selects the tier with the greatest
`minInputTokens` that does not exceed that count. That tier prices the whole
invocation; tiers are not progressive. A count exactly on a boundary enters
the new tier. If the input count is unavailable, tiered language cost remains
unpriced rather than assuming the base tier. Per-image pricing is used only
when a runtime model actually
supplies `pricing.perImage`. Token-priced CherryIN images use the provider's
reported token counts. Pixel pricing requires a reliable pixel count.
Provider cost breakdown is saved only when complete and equal to the reported
total.

Costs are never converted or summed across currencies.

## MessageStats projection

For each linked message, the service rebuilds usage/cost fields in the same
SQLite transaction as record insertion or late native response association:

- token fields sum per record; each row uses
  `totalTokens ?? inputTokens + outputTokens`;
- `requestCount = SUM(record.requestCount)`;
- `estimatedRequestCount` sums only legacy rows;
- `unpricedRequestCount` sums logical requests whose row has null cost;
- costs are grouped by currency and retain provider/computed request counts;
- explicit zero-cost rows remain priced;
- records that have output usage and a usable generation duration contribute
  to `providerPerformance.measuredOutputTokens` and
  `providerPerformance.generationDurationMs`; unmeasured records contribute to
  usage but not to either performance total;
- raw record timings are not copied into `MessageStats`.

The projector replaces only usage/cost/request/provider-performance fields and
preserves message-owned timing. A single data-layer merge primitive enforces
the inverse boundary for message finalization: runtime writers can submit only
`runtimeTiming`, while usage writers can submit only
`MessageUsageProjection`. Public message create DTOs do not accept `stats`.
Therefore record-first and message-first write order converge to the same
`MessageStats`.

Temporary message append reads the current projection. Promotion only rebuilds
that projection; it does not create a record. Agent message upsert follows the
same rule.

After capture commits, the service publishes changes for the three usage queries and
for any affected chat/agent message read model. A write failure is logged and
never changes the AI result.

## Multi-step message performance

New assistant messages may carry:

```ts
interface MessageProviderPerformance {
  measuredOutputTokens: number
  generationDurationMs: number
}

interface MessageRuntimeTiming {
  startedAt: number
  completedAt?: number
  spans: Array<ToolExecutionSpan | ApprovalWaitSpan>
}
```

There is no format-version field. New writers persist only `runtimeTiming`.
Absence of `runtimeTiming` identifies a historical message; only then may the
renderer normalize its scalar message timings into the same performance view
model. Scalar timing is never copied into a new runtime timeline because it
lacks absolute timestamps and tool/approval intervals.

`AiStreamManager` owns one runtime timing collector per message execution. AI
SDK tools report their exact execute interval through the existing loop hooks.
Direct/external Claude Agent tools use the SDK's
`PostToolUse`/`PostToolUseFailure.duration_ms`, which excludes approval and hook
time. Approval spans begin when the approval request is emitted and end on
approve, deny, abort, or error.

A continuation's context provider includes the persisted timing snapshot in
`PreparedDispatch`; `AiStreamManager` only consumes that seed. The collector
keeps the earliest root start and prior spans and writes the latest completion.
An approval decision and its span completion are committed in the same SQLite
transaction, so a restart between the decision and continuation cannot leave
the wait open.
Abort/error closes every observable active runtime span. This does not create a
successful provider record when the provider call itself has no final
usage/result.

The renderer reports two different rates:

```text
model TPS = SUM(measured output tokens) / SUM(measured generation duration)
end-to-end throughput = whole-message output tokens / wall-clock message duration
```

Tool and approval time is excluded from model TPS and included in end-to-end
throughput. Parallel intervals remain overlapping on the Model, Tool,
Approval, and Other lanes; their percentages are never added as if they were
serial.

## Agent runtime ownership

### External CLI subscription

Explicit Claude CLI subscription login carries
`{ owner: 'agent-sdk', credentialReceipt, frozenModels }`.
Every emitted invocation id is globally namespaced by its driver (`claude-agent:`;
historical records can also use `pi-agent:` or `dsh-agent:`) before it crosses the runtime contract; the host persists that id
verbatim for cross-runtime idempotency.

Each Claude SDK assistant message supplies provider request id, actual nested
model, and usage:

- consecutive updates with the same id merge by maximum field value;
- a new id, steer boundary, or successful result commits pending invocations;
- abort, error, query close, or connection close commits only steps with
  provider completion evidence and discards the current in-flight step;
- a committed id is immutable; a late repeat logs an anomaly and is ignored;
- native response IDs join invocations to root or child product messages;
  ownership follows the native output after any steer boundary. Multiple child
  blocks sharing one API response ID charge its first projected block, not each block;
- completion may precede ownership. The host persists the invocation immediately
  with `messageRef: null`, then fills the message link
  when the native identity arrives;
- primary/plan/small nested models resolve independently against the frozen
  model map;
- result-level `modelUsage`, duration, and total cost are reconciliation data,
  not record inputs.

The response-to-message mapping survives a product turn roll. Finishing a
provider call after that roll cannot move its usage onto the newer message.

Historical direct Claude, Pi and DSH invocation records remain available after runtime migration.

### Gateway-backed Agent

The connection carries `{ owner: 'provider-calls' }`; SDK usage events do not
create billing records. Pi, Pi Durable and Cherry-managed Claude models use this path; native usage
remains available for context and display. Trusted in-process gateway context supplies the frozen source to
normal AiService language middleware. The gateway creates its wire response ID
before dispatch. Pi, Pi Durable and Claude Code preserve it through native output,
allowing either completion or message publication to arrive first. No current-turn
guess, provider response-ID rewrite, or extra relationship table is required.

Gateway usage is written as soon as a provider invocation completes, with its
request-time source, pricing and credentials. A later native response ID associates
it with the actual assistant message, including a child message. Hidden native
auxiliary calls remain unbound when no corresponding message is emitted; they
remain in usage totals and are never assigned to the next active reply.

Desktop-owned Pi summary and verification requests capture their initiating
runtime context before the gateway hop. Capture tokens remain session-bound for
request validation; the billing record does not store a separate session ID.
Message details query `messageKind` and `messageId`. Calls without a message remain
available in the general invocation list.

## Historical migration

Previously imported usage records remain in SQLite. New v1 imports require the [intermediate upgrade release](../data/v2-migration-guide.md). The current application does not rerun conversion.
Explicit recalculation can price imported aggregates once using their stored quantities.

## Explicit cost recalculation

**Recalculate costs** in Settings or Launchpad checks all historical provider
usage, independent of dashboard filters and the 366-day query limit. GET returns
`affectedCount`, the number of physical rows whose amount, currency, source or
breakdown would change. A zero count opens an informational popup. Cancellation
leaves storage unchanged. POST rechecks eligibility using current prices and
returns the actual count, which can differ if records or prices changed.

The service matches the exact raw model ID within the recorded provider, including
disabled configurations. It keeps provider-like prefixes intact and tries adding
`models/` only for an effective `GOOGLE_GENERATE_CONTENT` endpoint. Ambiguous
matches leave the record unchanged.

Start-based schedules use the recorded billing instant, then the snapshot time,
then completion. Explicitly unknown starts use peak fallback. Historical
`external-cli` records without `pricedAt` also use peak fallback, even if the
original snapshot lacks an unknown-start marker or is missing. Scheduled
CherryIN billing uses completion. Historical free-quota attribution stays intact.

The service preserves provider charges (including zero), local-agent observations,
missing models, incomplete rates and mixed-currency pricing. It skips rerank,
pixel pricing, multi-request tiered aggregates and rules requiring discarded
modality splits or cache-write durations. Fixed GPT Image 1 rates can use stored
token counts. Explicit zero rates can replace a missing estimate with zero.

One transaction updates only `cost`, `costCurrency`, `costSource` (set to
`computed`), `costBreakdown` and `pricingSnapshot`. A snapshot change alone
does not trigger a write. Errors roll back the transaction. Only a nonempty
commit publishes changes for the usage list, stats and timeline. Recalculation
never signals new invocations or rebuilds `message.stats` or
`agent_session_message.stats`. Message details may therefore show an earlier
estimate after Usage totals change.

## Query API and freshness

`GET /ai-usage-records` is keyset-paginated (`limit` default 50, max 200) and
sorts by `createdAt`, `totalTokens`, `cost`, `timeFirstTokenMs`, or
`tokensPerSecond`. Cost sort requires `costCurrency` so unlike currencies never
compete in the sort order, while keeping unpriced and other-currency rows after
matching-currency entries rather than hiding them. Supplying `messageKind` and
`messageId` together restricts the list to one message; supplying only one is
rejected. Optional group-dimension filters (`providerId`, `modelId`,
`sourceType`, `sourceId`, `apiKeyId`, `apiKeyAttribution`, `authMethod`) narrow
the list to match a clicked analytics bucket.

The message details card enables this message-scoped query only while the card
is open and follows its keyset cursor until the message's records are loaded.
Invocation timestamps supply the Model lane in the duration distribution;
individual invocation rows are not rendered as a detail list. Its compact
model TPS comes from the complete materialized `providerPerformance`, so
record pagination cannot change the headline value.

Stats and timeline queries require an inclusive range of at most 366 days and
server-limit top-N groups. `recordCount` counts rows; `requestCount` counts
logical calls. Request ranking uses logical request count. Grouped timeline
returns explicit Other buckets; monetary series stay separated by currency.

The Usage page subscribes to the three DataApi change notifications and
debounces revalidation by 300 ms. This keeps an open page fresh even though
global SWR focus/reconnect revalidation is disabled.

## Known limitations

- A crash after a provider succeeds but before the best-effort SQLite insert
  can lose a record.
- Provider-internal retries invisible to Cherry Studio are not separate calls.
- Direct Agent SDK steps that omit `ttft_ms`, and all legacy rows, have no
  honest per-call latency.
- Individual provider steps with missing duration are omitted from the
  duration distribution and excluded from model TPS rather than estimated
  from tool/message events.
- Rerank is counted but may have null usage and cost.
- Topic duplication copies content and message-owned timing only. It does not
  duplicate usage/cost/provider-performance facts under new message ids.
- An image estimate requires a per-image price or sufficient token details for
  a supported CherryIN pricing rule. A trusted provider cost takes precedence.
- Historical serving keys cannot be reconstructed and remain `unknown`.
- Estimated local cost is not an invoice, and currencies are not converted.

## File map

| File | Role |
| --- | --- |
| `src/shared/data/types/aiUsageRecord.ts` | Entity and snapshot schemas |
| `src/shared/data/api/schemas/aiUsageRecords.ts` | Bounded queries and all-history cost recalculation |
| `src/main/data/db/schemas/aiUsageRecord.ts` | SQLite table and constraints |
| `src/main/data/services/AiUsageRecordService.ts` | Capture contracts, insert owner, cost recalculation, projection, queries, cursors, and message-stats merge policy |
| `src/main/ai/utils/usageCapture.ts` | Immutable provider/model/key/pricing capture factories |
| `src/main/ai/runtime/types.ts` | Agent runtime capture-owner contract |
| `src/main/ai/hooks/billingHook.ts` | Language middleware and operation coverage |
| `packages/aiCore/src/core/runtime/` | Embedding/image/rerank provider-call events |
| `src/main/ai/runtime/claudeCode/ClaudeCodeRuntimeDriver.ts` | Direct Agent SDK capture |
| `src/main/ai/runtime/piDurable/gatewayModelBinding.ts` | Pi Durable gateway binding and native context/display usage |
| `src/renderer/pages/settings/UsageSettings/` | Usage read model consumers |
