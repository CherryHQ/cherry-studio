# Agent Note: Channel reconnection ownership

Status: implemented

English | [中文](2026-12-27-channel-reconnect-ownership.zh.md)

## Problem

A prolonged network outage could leave a channel offline until the user reconnected it manually.

## Current behavior and evidence

The [startup retry decision](../../archived/bug-fix/2026-11-02-channel-startup-retries.md) covers rejected `ChannelAdapter.connect()` calls. A resolved call can still be waiting for a handshake, polling or QR login. Previously, Discord, Slack, Telegram and Feishu stopped after 50 retries and QQ after 100. A simulated 110-minute outage left Feishu offline after 51 handshake attempts, including the initial attempt.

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

Telegram propagates a rejected command registration to the caller. Slack treats `not_allowed_token_type` from either startup API as a credential error. WeCom stops on the first rejected subscription. If the caller is still waiting for authentication, the connection attempt fails with a credential error. During later SDK recovery, the channel reports the failure through its status. The SDK's default authentication waits total 31 seconds, longer than the 30-second startup deadline, which would otherwise start a new client before the SDK reports failure.

If QQ rejects a `RESUME` with `INVALID_SESSION` or [close code 4006 or 4007](https://github.com/tencent-connect/bot-docs/blob/645787a45937e5d9c4f0f61afefdffde0f38696e/docs/develop/api-v2/dev-prepare/error-trace/websocket.md), the adapter discards the session and immediately opens a fresh socket to the same gateway for one `IDENTIFY`. This fallback shares the original handshake deadline. A further rejection follows normal backoff.

## Falsifiable assumptions and revisit conditions

Resume requires the current adapter's session and deduplication state. Revisit the handoff if a retired SDK can still reconnect or deliver callbacks after cancellation.

## Alternatives considered

Removing only the caps leaves five independent schedulers. Recreating every adapter on every drop loses resume information. Retrying every disconnect competes with live SDK sessions.

Stopping after ten failures or a fixed outage duration can strand a channel when DNS or a platform recovers without a network event. Resetting on every handshake lets brief connections repeatedly trigger the shortest delay.

## Decision

This extends the November 2 automatic recovery policy to transport loss and limits the frequency of long-running retries. `ChannelRuntime` uses one retry timer and its reconciler for rejected attempts and explicit recovery decisions. `resume` preserves the adapter and its session. `restart` retires the adapter immediately and replaces it after the delay. `manual` cancels automatic recovery. Discord, Slack and QQ share a 30-second deadline across gateway discovery and the socket handshake, ending at protocol readiness. Feishu bounds its initial SDK handshake to 30 seconds. Each adapter closes the stalled transport and ignores late callbacks.

## Compatibility and migration

No new IPC, settings, persisted state or dependencies. Rolling back restores the previous retry limits.

## Consequences

During a prolonged outage, an enabled channel continues to make occasional connection attempts. If the platform recovers silently, the next attempt can take up to 12 minutes to start.

## Verification

- AC1 — `ChannelRuntime.test.ts` checks randomized backoff, slow retries and the stability window. `ChannelManager.test.ts` covers network restoration and wake during backoff and connection attempts, and checks that the first failure after two hours triggers the warning. `FeishuAdapter.test.ts` checks recovery after a long outage without a network event.
- AC2 — `ChannelRuntime.test.ts` checks coalescing, recovery after teardown, loading and intent read failures, status during retries, disablement and disposal. `ChannelManager.test.ts` checks an archived Agent before retry. `FeishuAdapter.test.ts` replaces a stalled retry after a configuration change.
- AC3 — Discord, QQ and Slack tests check stalled gateway requests and handshakes, session continuity and redelivery. QQ tests cover the single fallback after a rejected resume. `FeishuSdkLifecycle.test.ts` distinguishes throttling and ambiguous HTTP failures from rejected app credentials. Confirmed credential failures stop retries, including Discord gateway HTTP 401.
- AC4 — `TelegramAdapter.test.ts` covers polling conflicts, wake and cancellation. `ChannelManager.test.ts` checks that a wake during grammY startup waits for the old poll. Feishu and WeChat adapter tests cover SDK recovery and QR expiry. DingTalk and WeCom tests check that recovery signals survive intermediate disconnects until SDK handoff. A loopback WebSocket accepts the first WeCom SDK subscription and rejects the next. The explicit reconnect fails and no automatic retry follows. A separate test checks that authentication failure during SDK recovery also stops retries.
