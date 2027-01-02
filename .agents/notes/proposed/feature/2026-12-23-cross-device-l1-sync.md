# Agent Note: Cross-device sync for personal work configuration

Status: proposed

English | [中文](2026-12-23-cross-device-l1-sync.zh.md)

## Problem

People who switch devices currently need to rebuild their work configuration. Sync must preserve local changes through an outage, account change or recovery. Self-hosting must work independently of Cherry Cloud, and official hosting must enforce subscription eligibility.

## Proposal

Use the protocol and release sequence in the [multi-device sync design](https://mcnnox2fhjfq.feishu.cn/docx/CNY4dEeURoGrSVx3jeDcVQsvnOc), revision 299, as the baseline. Deliver L1 first. It covers allowlisted preferences, Providers and model choices, Agent and Assistant definitions, prompts, quick phrases, custom translation languages, and their configuration groups, favorites and ordering. Quotas and availability are controlled per space by the server. Clients report the effective scope and why individual items are pending. L2 raises configuration limits. L3 adds conversation history and L4 adds file transport. Each tier has its own rollout and acceptance.

Local profiles remain usable independently. Enabling sync binds an explicit server and space. Preview and back up eligible legacy configuration before importing it. Capture new edits in the same SQLite transaction as the local value. Keep unconfirmed edits and original operation IDs through pause, retry and restart. Separate transport batches, operation identity and content key version. Advance reads, acknowledgements and notifications only to the published boundary. Apply remote pages and record their cursors atomically.

Share a versioned wire schema across both clients and keep each local database schema behind its adapter. Preserve unknown optional fields. Hold a required unknown event and its exact page until the client can process it. Merge safe independent changes and preserve conflicting versions. Map Providers, models and references using stable sync IDs. Keep credentials and execution grants on the device. A changed endpoint or tool requirement needs local approval before use. Preserve a restricted prompt's scope while its target is unavailable.

Both modes use Go and PostgreSQL with client-side encryption. Self-hosting uses independent device authorization. Official hosting adds space selection and current paid entitlement. Keep the official sync store separate from the account and subscription store. Backup, recovery, removal and revocation have independently verified boundaries. Treat live revocation and permanent-deletion decisions as authoritative when recovering an older database.

## Alternatives considered

Whole-profile backup helps with manual recovery but cannot safely separate live edits, credentials, platform settings and profile ownership. Whole-record replacement makes an older client able to overwrite newer fields. Opening conversation history and files with L1 would add transfer and recovery dependencies to configuration sync.

## Acceptance criteria

- AC1 — A local profile remains usable offline. In an isolated network, a self-hosted space operates without Cherry Cloud. Official sync requires explicit selection and a valid subscription. Expiry pauses transport, preserves local edits, and renewals resume against the original space. (verification: service integration in both modes and packaged clients)
- AC2 — With legacy data and an in-flight edit, switch A to B and back. Import only confirmed data belonging to the current space, protect it with a recovery point, and contain queued callbacks in their original profile. (verification: desktop and mobile account lifecycle tests)
- AC3 — Interrupt local persistence, drop an upload acknowledgement, restart both sides, and fail over the official database. The original batch can be reconciled without duplicate operations or early success. No confirmed data is lost. Repeat a read and confirm the cursor moves only with the committed local page. (verification: SQLite and PostgreSQL fault integration tests)
- AC4 — Restore and edit Providers, custom models and default references across devices. Keep existing local credentials, require approval for changed endpoints, and preserve missing references without silently choosing or calling another model. (verification: desktop and mobile data service tests)
- AC5 — Record applicability, value domain, reset, round-trip and downgrade evidence for each of the 144 candidate preference keys. Confirm app behavior for Agent and Assistant definitions, local execution approval, restricted prompt bindings and configuration ordering. Identify unsupported fields individually. (verification: field matrix and packaged desktop and mobile client tests)
- AC6 — Run an old client against current data. Editing known fields preserves unknown optional fields. An unknown required event blocks its affected stream, retains its page and replays after upgrade. Repeat without losing an offline edit. (verification: versioned protocol tests and old client builds)
- AC7 — With desktop A offline, a newly approved desktop C restores A's supported settings and phone B's latest theme, including configuration dependencies and platform-specific preferences. Both modes report published, usable locally and pending states. L1 sync payloads never contain conversational data, file contents or Provider credentials. (verification: three-device end-to-end tests in both modes)
- AC8 — Restore a backup taken before a revocation or permanent deletion. Production-shaped recovery prevents revival of removed data and keeps unconfirmed edits recoverable. Test automatic cleanup, out-of-order acknowledgements and paused writes. (verification: recovery drills and product fault tests)
- AC9 — Service operators see usage and can pause imports, publication or destructive actions within the affected scope. Expired policies and quotas block only the affected work and preserve pending changes. Each later tier uses its own capacity and recoverability gate. (verification: administrative and deployment acceptance tests)

## Risks

Multiple local representations can turn a correct wire record into the wrong projected value. Keep fixtures tied to real migrations and validate through normal product write and recovery paths. Encrypted payloads limit service-side diagnosis. Report aggregate policy, progress and errors while checking content completeness on a trusted client.

The local P0 lab exercises synthetic device and subscription cases with production SQLite migrations and isolated PostgreSQL. Production acceptance still requires the clients, account service, database failover, recovery drills and deployment gates listed above. The conversation and attachment-binding fixtures validate protocol prerequisites for later tiers.
