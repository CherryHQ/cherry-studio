# Agent Note: Channel reconnection ownership

Status: proposed

English | [中文](2026-12-27-channel-reconnect-ownership.zh.md)

## Problem

A prolonged network outage can leave a channel offline until the user reconnects it manually.

## Current behavior and evidence

The [startup retry decision](../../archived/bug-fix/2026-11-02-channel-startup-retries.md) covers rejected `ChannelAdapter.connect()` calls. A resolved call can still be waiting for a handshake, polling or QR login. Discord, Slack, Telegram and Feishu stop after 50 retries and QQ after 100. A simulated 110-minute outage left Feishu offline after 51 handshake attempts, including the initial attempt.

## Bounded context and domain model

A channel has one desired connection per configuration revision. A transport can fail and recover within that revision. Message delivery, interactive login and local Web services have separate lifetimes.

## Ownership and boundaries

`ChannelManager` reads intent. `ChannelRuntime` schedules application retries. An adapter runs one attempt, classifies protocol outcomes and retains session state. An SDK recovering its own transport keeps control until it stops trying.

## Invariants

At most one retry waits per channel. Attempts run serially and check current intent. A disconnected status alone never triggers a retry. A retired adapter cannot schedule work or publish a result.

## Lifecycle, failure, and recovery

The first failed connection or transport loss counts as failure one. The first nine waits have ceilings of 1, 2, 4, 8, 16, 32, 60, 60 and 60 seconds. Each wait is randomized between 90% and 100% of its ceiling. From the tenth failure onward, each wait lasts 10 to 12 minutes. Retries continue while the channel remains enabled.

Once two hours have elapsed since the first failure, each retryable failure adds a prompt to check the configuration alongside the latest error. The retry timer only starts the next attempt, so crossing the two-hour mark during a wait leaves the status unchanged.

An offline-to-online transition or system wake brings a pending retry forward once, preserving the failure count and elapsed time. Telegram handles a wake itself when its poll is starting or running. It waits for the prior poll to finish before starting another.

An attempt spans teardown, adapter loading, protocol startup and cleanup after failure. The runtime combines recovery signals during that attempt into one immediate retry on transient failure. An intermediate disconnected status leaves the signal intact. Readiness, terminal failure or a change of intent discards it. A failed teardown must finish successfully before a replacement can start. The last error and any warning remain visible while retrying.

The runtime rechecks intent before connecting. If that read fails during a retry, it backs off and reads again before opening a connection. It publishes readiness immediately and resets the failure history after 30 seconds of uninterrupted connectivity or on explicit reconciliation. Disablement and disposal cancel pending and in-flight work.

Confirmed credential failures, fatal Discord close codes and WeCom replacement require user intervention. Wake and network changes cannot restart these channels. During token exchange, Feishu treats an explicit rejection of the app ID or secret, including an unknown or disabled app ([10014](https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code)), as terminal. The SDK also reports throttling and HTTP 403 as `permission_denied`, so this label alone allows a retry. SDK recovery and interactive QR login do not consume attempts. DingTalk hands off after five minutes without recovery and WeCom when the SDK exhausts transport retries.

If QQ rejects a `RESUME` with `INVALID_SESSION`, the adapter discards the session and immediately opens a fresh socket to the same gateway for one `IDENTIFY`. This fallback shares the original handshake deadline. A further rejection follows normal backoff.

## Falsifiable assumptions and revisit conditions

Resume requires the current adapter's session and deduplication state. Revisit the handoff if a retired SDK can still reconnect or deliver callbacks after cancellation.

## Alternatives considered

Removing only the caps leaves five independent schedulers. Recreating every adapter on every drop loses resume information. Retrying every disconnect competes with live SDK sessions.

Stopping after ten failures or a fixed outage duration can strand a channel when DNS or a platform recovers without a network event. Resetting on every handshake lets brief connections repeatedly trigger the shortest delay.

## Proposal

Extend the November 2 automatic recovery policy to transport loss and limit the frequency of long-running retries. `ChannelRuntime` uses one retry timer and its reconciler for rejected attempts and explicit recovery decisions. `resume` preserves the adapter and its session. `restart` retires the adapter immediately and replaces it after the delay. `manual` cancels automatic recovery. Discord, Slack and QQ share a 30-second deadline across gateway discovery and the socket handshake, ending at protocol readiness. Feishu bounds its initial SDK handshake to 30 seconds. Each adapter closes the stalled transport and ignores late callbacks.

## Compatibility and migration

No new IPC, settings, persisted state or dependencies. Rolling back restores the previous retry limits.

## Acceptance criteria

- AC1 — An enabled channel recovers after a prolonged outage without user action. After nine fast waits it retries every 10 to 12 minutes. Recovery signals advance one attempt, 30 stable seconds reset the history and the first retryable failure after two hours carries the warning. (verification: ChannelRuntime, ChannelManager and Feishu adapter tests)
- AC2 — Repeated reports cannot create overlapping connections or postpone a queued retry. Retries recheck intent and survive failed cleanup, loading and intent reads. A superseding revision, disablement or disposal prevents stale callbacks and overlapping transports. (verification: ChannelRuntime and ChannelManager tests)
- AC3 — Stalled handshakes time out. Discord and QQ retain valid sessions, QQ falls back once after a rejected resume, and Slack suppresses duplicate delivery. Explicit credential rejections stop retries while throttling and ambiguous Feishu errors remain retryable. (verification: Discord, QQ, Slack and Feishu SDK tests)
- AC4 — Telegram waits for the old poll on wake. QR login and SDK recovery do not start competing connections. DingTalk and WeCom hand recoverable failures back to the runtime, and WeCom replacement stops automatic recovery. (verification: ChannelManager, Telegram, WeChat, Feishu, DingTalk and WeCom tests)

## Risks

A platform may recover silently, leaving up to 12 minutes before the next attempt. Misclassifying a transient error could strand a channel. Starting another transport while an SDK is recovering could duplicate messages or interrupt a reply.
