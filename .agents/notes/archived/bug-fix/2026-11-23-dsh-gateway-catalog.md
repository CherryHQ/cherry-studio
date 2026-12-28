# Agent Note: Keep DeepSeek Harness gateway model selection live

Status: implemented

English | [中文](2026-11-23-dsh-gateway-catalog.zh.md)

## Problem

Cherry previously registered only the current CodeMate gateway model in a new DeepSeek Harness ACP process. Harness resolves the model recorded in the native session during resume. Switching models removed that entry from the process catalog even while the model was still available in the gateway.

## Decision

Build the ACP catalog from the same available-model listing the gateway already uses. Keep the selected model as the startup default and retain its single-model credential. Project model metadata into the fields accepted by Harness. Apply selections already advertised by the process through ACP between turns. Update its single-model authorization after ACP confirms the selection and hold prompt admission until both changes finish. Close the connection if either change cannot be confirmed.

## Alternatives considered

- Retrying with the model named in the error would make a first resume fail and require another process launch.
- Authorizing the full catalog would change what a spawned process can call.

## Consequences

Switching among advertised models keeps the process, native session and transcript. A model missing from the connected catalog requires a new launch. A session whose model has been removed from the available catalog can still need recovery support from Harness.

## Verification

- Regression — `DeepSeekHarnessService.test.ts` checks that an available previous model remains in the overlay, its metadata fits the Harness schema, and the credential only authorizes the selected model.
- Regression — `connections.test.ts` and `ApiGatewayService.test.ts` cover turn boundaries, credential isolation, revocation and failure to update authorization.
- Regression — Native DSH `0.2.2-rc.5` on macOS sent a second prompt to the new model with the first answer in its history through a single ACP process.
