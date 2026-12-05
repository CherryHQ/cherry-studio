# Agent Note: Separate local Agent connection identity and authorization

Status: proposed

English | [中文](2026-12-04-agent-provider-authorization.zh.md)

## Problem

The same provider row holds the stable local Agent connection identity and the encrypted environment that authorizes it. Several Agents can share that connection, and saved contexts can still refer to it after the last Agent moves away. Keeping the credentials for as long as those contexts exist retains credentials with no active binding. Removing the provider to revoke credentials would also remove the identity required by saved contexts.

This Spec addresses [Issue #26438](https://github.com/CherryHQ/cherry-studio/issues/26438) and revises the incompatible-account branch of [the Desktop Agent runtime capabilities Spec's AC44](./2026-11-26-desktop-agent-runtime-capabilities.md#acceptance-criteria).

## Proposal

- `agent_provider` owns connection identity and non-secret launch and account metadata. A provider has at most one `agent_provider_authorization` row. No row permits the CLI's ordinary authentication behavior. A row with ciphertext supplies the current Cherry-managed authorization. A row with `NULL` ciphertext records revocation and requires sign-in or configuration at the next authorized input, startup or resume.
- Append a migration that preserves provider and Agent IDs, bindings, saved contexts and native thread IDs. Move existing ciphertext only for providers with an Agent binding. For an unbound provider that held ciphertext, retain an empty authorization row. Providers with no prior ciphertext retain the no-row state.
- Compatible sign-in and credential rotation update the selected provider's authorization in place only when the signed-in and stored account identities are established and equal. An incompatible launch identity, a different account, or an unverified account match creates a new connection. On the next input, the new connection starts a fresh native thread and receives reference history from the selected branch once. The historical context keeps its original provider and native thread provenance.
- The existing Agent Services settings expose a confirmation for clearing saved credentials on the selected connection. All Agents sharing that provider see the cleared state. The trusted renderer may request revocation by provider ID and receives only a boolean. CLI-managed sign-in remains under the CLI's control. Revocation changes authorization in SQLite and makes no guarantee about storage-media erasure.
- Binding changes and the existing background orphan sweep reuse the same prune operation. When the last binding goes away, prune clears the managed authorization. It deletes the provider only after session contexts also release it.

## Alternatives considered

- A global account graph or cross-connection credential deduplication would couple unrelated connections and broaden the scope of rotation and revocation.
- A version column, invalidation bus or separate state machine would add coordination for a decision that the existing input admission path can make from the current authorization.
- A second cleanup timer would duplicate the existing orphan sweep's lifecycle and cleanup responsibility.
- A historical connection management page would add product surface beyond the existing settings action and automatic reclamation.

## Acceptance criteria

- AC1 — Upgrading a populated database preserves all provider IDs, bindings, contexts and native thread IDs. Bound providers keep their prior ciphertext and unbound providers with prior ciphertext record revocation. (verification: unit)
- AC2 — Compatible rotation with a verified account match retains the provider and native thread. A different account or an unverified match creates a new connection. On a branch with an existing native thread, a probe reporting only `authenticated: true` is an unverified match. The next input starts a fresh native thread on the new connection and hands off the selected branch's reference history once. The historical thread is never resumed through that sign-in. (verification: unit and Electron)
- AC3 — Confirming the settings action clears the chosen provider's ciphertext, preserves every binding, and reports that login or configuration is required even when the CLI probe says signed in or the executable is undetected. Cancel leaves the authorization intact. The CLI's own sign-in files remain untouched. (verification: unit, renderer and Electron)
- AC4 — New input and authorized startup or resume are rejected after revocation until the connection is authorized again. A turn already executing may finish. (verification: unit and Electron)
- AC5 — The same prune operation clears authorization when the final binding goes away, retains a provider while contexts reference it, and deletes it once its final reference is gone. (verification: unit)

The implementation owner records the migration, service, admission, IPC and renderer test evidence. The desktop reviewer verifies the confirmation, shared connection state, reauthorization and native handoff in an isolated profile. The documentation reviewer checks AC44 and both bilingual pairs.

## Risks

Revocation takes effect at input admission. An already executing turn may complete. An unbound provider retained solely by history may need authorization again before it can run.
