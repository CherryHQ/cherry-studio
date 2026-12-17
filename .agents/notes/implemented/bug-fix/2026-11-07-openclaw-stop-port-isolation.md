# Agent Note: Stop only the Cherry-owned OpenClaw gateway

Status: implemented

English | [中文](2026-11-07-openclaw-stop-port-isolation.zh.md)

## Problem

OpenClaw stop used `pkill -9 openclaw` on POSIX, terminating unrelated gateways. Windows searched netstat output by a port substring, so stopping port 1879 could also terminate a listener on 18790. Port matching alone also selected unrelated applications on the configured port, including during application shutdown when no gateway had been started. CI also exposed a launched gateway that the command-line fallback could not identify, leaving its listener running when Stop was requested. Two focused Windows runs later stalled during shutdown before OpenClaw cleanup completed: shutdown unnecessarily entered synchronous listener discovery even when the application had never started a gateway.

After a port change, opening the WebUI overwrote the probe port and triggered duplicate registration. Explicit Stop then checked only the new port and could report success while the original gateway was still running (#27866).

## Decision

Retain the spawned child handle and its launch port. Explicit Stop terminates only that live process tree, even if the preference or in-memory port has changed. An exited handle cannot authorize termination. Clear ownership on exit. Report a successful managed stop only after confirming exit, verifying closure of the original port, clearing ownership and publishing stopped status.

Application shutdown terminates only a still-live spawned child through that retained handle, even if the configured port has since changed. It performs no external listener discovery or command-line lookup. Externally started gateways remain running.

While the child lives, start and sync requests for another port prompt the user to stop the gateway first. Even after a failed health probe, defer the latest preferred port until the child exits and the service is idle. Start service syncs the configuration before launching the gateway.

## Alternatives considered

- Global process-name termination crosses instance boundaries.
- Earlier versions matched exact TCP endpoints and inspected command lines to stop external gateways. The current ownership boundary leaves those processes under external control.
- Prefix matching a port can select a different gateway.
- Port occupancy or a generic HTTP health response does not establish the listener's OpenClaw identity.

## Consequences

External listeners remain running. Uninstall requires the current endpoint to be free and leaves the deferred port unchecked. If the owned child fails to exit or the original port remains occupied, Stop fails and publishes error status. Users can retry stopping a surviving child. No configuration or stored-data migration is required.

## Verification

- Regression — #27866 in `OpenClawService.test.ts` exercises cross-port requests, delayed exit, stop failures and immediate restart with the real process manager and simulated child events and listeners.
- Earlier regression — `pnpm exec vitest run --project main src/main/services/__tests__/OpenClawService.test.ts`: 169/169 passed, including live owned gateways after argv changes, exited/reused PIDs, a different configured port, exact-port isolation, legitimate identities, unrelated and unreadable listeners, misleading arguments, and shutdown without starting a gateway. Two newly added ownership cases failed before the child-handle correction and passed afterward. Six shutdown ownership cases also fail before the shutdown repair and pass afterward: externally started gateways survive, live owned children stop after a port change, and exited/reused child identities cannot authorize termination. All process termination is mocked.
- Review — independent verification of the preceding port-isolation revision confirmed all three review findings resolved, with no new confirmed defect.
- Electron — the earlier port-isolation revision passed a 13-test focused batch including CODE-03. Real CODE-03 passed with the child-handle correction; the focused `openclaw` report and cleanup gates passed, and the owned runtime directory was removed. Full E2E confirmation remains pending.
- Hosted Windows — [MP-111 at `2fd3f18efc`](https://github.com/CherryHQ/cherry-studio/actions/runs/42365258809) passed startup/tray persistence and normal shutdown across restarts. Application logs recorded shutdown completion in 30–35 ms. The notification case in the same run failed separately; this focused result does not establish full-suite acceptance.
