# @cherrystudio/remote-protocol

## Unreleased

### Patch Changes

- Declare the MIT license and include a package-local license file.

## 0.15.0

### Minor Changes

- [#30708](https://github.com/CherryHQ/cherry-studio/pull/30708) [`dbec73d`](https://github.com/CherryHQ/cherry-studio/commit/dbec73d355cc04022812ba147032392ece603e88) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Agent detail and runtime control RPCs (`agent.agents.get`, `agent.agents.updateControls`, `agent.sessions.setModel`, `agent.sessions.setEffort`, `agent.sessions.setConfigOption`, `agent.sessions.prepareControls`), enriched Agent/model metadata, optional session-creation `effort`, and bounded `session.controls` snapshots.

- [#30710](https://github.com/CherryHQ/cherry-studio/pull/30710) [`d0eff33`](https://github.com/CherryHQ/cherry-studio/commit/d0eff33fa57f78f7d3151ac3d1ab6dfffcbdcd33) Thanks [@DeJeune](https://github.com/DeJeune)! - Add `agent.attention.list`, O(1) `agent.catalog.sync`, and optional `sessionSchema.pendingInteractionCount` for cross-session attention discovery and incremental catalog sync.

- [#30711](https://github.com/CherryHQ/cherry-studio/pull/30711) [`b7a8dc9`](https://github.com/CherryHQ/cherry-studio/commit/b7a8dc9d8b6bb3692832d24ae8e44a28f2ffe392) Thanks [@DeJeune](https://github.com/DeJeune)! - Add `agent.followups.{list,enqueue,steer,edit,reorder,withdraw,setPaused}` RPC contracts and lightweight `sessionSchema.followups` summaries for in-flight follow-up queue management and steering.

- [#30709](https://github.com/CherryHQ/cherry-studio/pull/30709) [`c5e2da9`](https://github.com/CherryHQ/cherry-studio/commit/c5e2da9230dc61c120f18d204969faa4ca695861) Thanks [@DeJeune](https://github.com/DeJeune)! - Add remote session lifecycle and organization contracts (`agent.sessions.update`, `agent.sessions.delete`, `agent.sessions.restore`, and `agent.sessions.setWorkspace`), `search` and `inTrash` list filters, and additive `sessionSchema` metadata fields (`pinned`, `completedAt`, `linkedSource`, `lastActivityAt`, `deletedAt`).

- [#30712](https://github.com/CherryHQ/cherry-studio/pull/30712) [`9814f4d`](https://github.com/CherryHQ/cherry-studio/commit/9814f4d8a380b1fad737b1c8060528b12ea3f7ad) Thanks [@DeJeune](https://github.com/DeJeune)! - Add scheduled task mutations (`agent.tasks.create`, `agent.tasks.update`, `agent.tasks.delete`) and execution controls (`agent.tasks.pause`, `agent.tasks.resume`, `agent.tasks.run`, `agent.tasks.runs.cancel`).

## 0.14.2

### Patch Changes

- [#30706](https://github.com/CherryHQ/cherry-studio/pull/30706) [`9484a1d`](https://github.com/CherryHQ/cherry-studio/commit/9484a1d692c50424d6c1208175ceb8dc00788df9) Thanks [@DeJeune](https://github.com/DeJeune)! - Modularize Agent RPC primitives and derive `AgentMutation` automatically from command method descriptors while preserving all existing wire schemas and exports.

## 0.14.1

### Patch Changes

- [`273d46e`](https://github.com/CherryHQ/cherry-studio/commit/273d46e3842dc9a9749c9cabb6b9373f980a0a74) Thanks [@DeJeune](https://github.com/DeJeune)! - Document that a cancelled scheduled task run's `finishedAt` timestamp records when its stop was requested, since job recovery may settle the Job only at the next launch.

## 0.14.0

### Minor Changes

- [#27214](https://github.com/CherryHQ/cherry-studio/pull/27214) [`1ea723c`](https://github.com/CherryHQ/cherry-studio/commit/1ea723c336c983f2ccc064f1841b4077272194d7) Thanks [@zhangjiadi225](https://github.com/zhangjiadi225)! - Advertise content-addressed Local Agent avatars and return exact user turn counts on the first page of remote session history.

## 0.13.0

### Minor Changes

- [#26196](https://github.com/CherryHQ/cherry-studio/pull/26196) [`70201cf`](https://github.com/CherryHQ/cherry-studio/commit/70201cfe2febb611d3c5fa70017d10e2b24fb9c0) Thanks [@DeJeune](https://github.com/DeJeune)! - Add Relay endpoint metadata and QR v4 while preserving direct invitations and endpoint capability version 1.

## 0.12.0

### Minor Changes

- [#26139](https://github.com/CherryHQ/cherry-studio/pull/26139) [`7fe4093`](https://github.com/CherryHQ/cherry-studio/commit/7fe40937fbf12a3412975e19f9c7d58540129f5e) Thanks [@zhangjiadi225](https://github.com/zhangjiadi225)! - Advertise Desktop-driven interaction forms and support typed, action-based Agent submissions over remote access.

## 0.10.0

### Minor Changes

- [#25307](https://github.com/CherryHQ/cherry-studio/pull/25307) [`3cc092f`](https://github.com/CherryHQ/cherry-studio/commit/3cc092fea6b9e53a52823aee7af2e0b4a3a3b7d5) Thanks [@zhangjiadi225](https://github.com/zhangjiadi225)! - Add a negotiated desktop model catalog and an optional model selection when creating a remote Agent session.

## 0.9.0

### Minor Changes

- [#25406](https://github.com/CherryHQ/cherry-studio/pull/25406) [`aece413`](https://github.com/CherryHQ/cherry-studio/commit/aece413cdc83edabba7e9bbbf5c9e159970a3441) Thanks [@DeJeune](https://github.com/DeJeune)! - Export `createAgentJournalWriter` to apply streaming updates by part ID while maintaining the agent journal.

## 0.8.0

### Minor Changes

- [#24299](https://github.com/CherryHQ/cherry-studio/pull/24299) [`0648691`](https://github.com/CherryHQ/cherry-studio/commit/06486919592b74c5996dc3485051db9250a6073f) Thanks [@DeJeune](https://github.com/DeJeune)! - Add stable read-only Agent Task contracts for task discovery, configuration, execution history and revision-bound prompt content. Lists include schedule triggers and business update timestamps; runs include bounded display summaries. Tasks use the existing Agent authorization and expose persisted execution facts and readable result-session locations without adding capability flags or task storage.
  
  Add an optional taskId filter to agent.sessions.list so task conversations remain discoverable after execution history is collected, with existing visibility and pagination rules.

### Patch Changes

- [#24234](https://github.com/CherryHQ/cherry-studio/pull/24234) [`2e65759`](https://github.com/CherryHQ/cherry-studio/commit/2e6575901a59e6edb5748a2df18713f48635f658) Thanks [@DeJeune](https://github.com/DeJeune)! - Standardize public libraries on MIT and include package-local license files.

## 0.7.0

### Minor Changes

- [#21387](https://github.com/CherryHQ/cherry-studio/pull/21387) [`bc570d2`](https://github.com/CherryHQ/cherry-studio/commit/bc570d2b98f81be7922fbc1f879b8db530c5b60d) Thanks [@DeJeune](https://github.com/DeJeune)! - Add versioned pairing QR schemas supporting complete direct endpoints, and validation for advertised remote destinations.

## 0.6.0

### Minor Changes

- [#21992](https://github.com/CherryHQ/cherry-studio/pull/21992) [`8bf2fe2`](https://github.com/CherryHQ/cherry-studio/commit/8bf2fe28d50170eb7b04c99dd5f8bfcf1913f2ae) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Add the opt-in `agentMessageSummariesVersion: 1` capability and `agent.messages.list`
  `partsMode: 'paged'` request. Summaries omit `partIds` and retain message identity,
  revision and outcome metadata; clients enumerate complete parts through
  `agent.parts.list`. Requests without the mode retain the full-message contract.
  The list result type now includes `AgentMessageSummary`; consumers must narrow
  list items before treating them as full `AgentMessage` recovery snapshots.

## 0.5.0

### Minor Changes

- [#21527](https://github.com/CherryHQ/cherry-studio/pull/21527) [`755f06d`](https://github.com/CherryHQ/cherry-studio/commit/755f06d1a367aaef741e35e6e9896e1300682af5) Thanks [@DeJeune](https://github.com/DeJeune)! - Advertise optional source SHA-256 verification for Agent uploads and persist verified completion outcomes.

## 0.4.0

### Minor Changes

- [#21399](https://github.com/CherryHQ/cherry-studio/pull/21399) [`5485d7e`](https://github.com/CherryHQ/cherry-studio/commit/5485d7ef2974c2ac193a55427f6419461cb4cbd5) Thanks [@DeJeune](https://github.com/DeJeune)! - Add negotiated, bounded Agent attachment uploads and file-only messages with opaque upload references, resumable transfers, and revisioned attachment drafts for upload-before-send.

## 0.3.0

### Minor Changes

- [#21179](https://github.com/CherryHQ/cherry-studio/pull/21179) [`a03c8bb`](https://github.com/CherryHQ/cherry-studio/commit/a03c8bb3664e7eefe31a55d401d6bb433e5e6fec) Thanks [@DeJeune](https://github.com/DeJeune)! - Add an optional connection endpoint capability and an authenticated, capability-scoped address handoff method. Older peers retain their existing pairing and connection behavior.

## 0.2.0

### Minor Changes

- [#21172](https://github.com/CherryHQ/cherry-studio/pull/21172) [`2abe256`](https://github.com/CherryHQ/cherry-studio/commit/2abe256cbe3ab2da8b28262a268e0e2639fdcabe) Thanks [@zhangjiadi225](https://github.com/zhangjiadi225)! - Cache validated streaming text byte lengths so append offset checks encode only the new text after the first append, and export `textByteLength` so producers compute append offsets from the same cache. Keep wire fields, offset validation, atomic recovery, and completion digest checks unchanged.

## 0.1.0

### Minor Changes

- [#20717](https://github.com/CherryHQ/cherry-studio/pull/20717) [`b43fb49`](https://github.com/CherryHQ/cherry-studio/commit/b43fb49b6c345a30e0b0b3cd03885c05f3f6ef97) Thanks [@zhangjiadi225](https://github.com/zhangjiadi225)! - Publish the initial remote access packages: portable JSON-RPC and Agent recovery contracts, plus an encrypted Noise XX transport shared by desktop and mobile clients.
