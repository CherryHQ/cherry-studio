# Agent Note: Read-only phone screen for desktop agents

Status: proposed

English | [中文](2026-12-05-phone-screen-view.zh.md)

## Problem

Users who follow an agent's instructions on their phone take a screenshot, move it to the desktop and attach it to the conversation, once per step. The loop is slowest exactly where guidance matters: the agent says what to tap and cannot see the result until the user repeats the transfer.

The desktop agent should be able to see the user's whole phone screen, in any app, when it needs to. The phone also holds banking apps, chats and one-time codes, so permission control and an honest privacy disclosure are hard requirements, not polish.

The existing pieces do not cover this:

- The paired-device channel is phone-initiated JSON-RPC. The desktop has no request client and only sends one-way notifications such as `agent.events` and `agent.uploads.ack` (`packages/remote-transport/src/rpc.ts`, `src/main/services/remoteAccess/RemoteAccessService.ts`).
- Device grants are a closed set of two, `configuration` and `agent`, capped with `.max(2)` in the published `packages/remote-protocol/src/authorization.ts`. Settings can only delete a whole device, and `revokeRemoteCapability` maps every domain other than `agent` to the configuration grant.
- The desktop closes a connection after 60 seconds without traffic. The mobile app's connection lives in the app runtime, which iOS suspends in the background, which is exactly where the app is while the user works in another app.
- Developer paths such as ADB or iOS developer services can read the screen, but only with developer mode enabled.

## Proposal

### Already decided

- Images only. No accessibility tree or on-screen text extraction.
- Read-only. The agent tells the user where to tap and never injects input.
- The phone side answers from an OS-hosted component of the Cherry mobile app, not from the app's foreground runtime and not from OS-only mirroring. The local prototype below validated this on iOS.
- iOS ends sharing whenever the phone locks, including Auto-Lock. This is accepted: the phone app and the tool's error tell the user to keep the screen on and start sharing again.
- The first version connects directly only, over the LAN or a VPN. Cherry Relay is deferred to a later iteration: official Relay admits each connection with a Cherry Cloud access grant, which the extension cannot obtain without the app's Cloud sign-in. Until then, a phone on another network, such as mobile data or Wi-Fi that isolates clients, cannot share.
- Approval reuses the runtime-neutral builtin tool policy as `required` with `bypassApproval: 'lift'`. Full Access skips the prompt, including headless scheduled runs. Per-call `enforce` was rejected as too much friction.
- Permission control and privacy disclosure are the red line for every other choice below.

### Phone side (cherry-studio-app)

Capture runs in an OS-hosted component that keeps running while the user is in other apps, not in the app's foreground runtime:

- iOS: a ReplayKit broadcast upload extension. The user starts sharing from Control Center or an in-app picker. The system shows a persistent indicator and runs the extension until sharing stops, whether or not the app is suspended. The extension holds its own direct connection to the desktop's LAN or VPN endpoints and reads the device's pairing identity through the shared app group and keychain.
- Android: a foreground service of type `mediaProjection`, started after the system consent dialog, with a persistent notification and a Stop action.

While sharing, the component answers each capture request with the current frame, downscaled to the browser screenshot tool's budget (at most 1440 px per side and 1.6 MP). It sends nothing unprompted. Stopping sharing closes the screen channel at once, and resuming always requires a new start by the user. Because iOS also ends sharing when the phone locks, the share screen tells the user to keep the screen on while sharing.

### Protocol (`packages/remote-protocol`, `packages/remote-transport`)

- Add `screen` as an independent capability. Pairing approval lists it as a separate option, unchecked by default, and an `agent` or `configuration` grant never implies it. Revocation works per capability, and Settings can revoke `screen` without unpairing the device.
- Advertise support in the `connection.hello` result, following the remote interaction forms pattern. A side without support reports the feature as unavailable.
- Pull, not push. The desktop sends a `screen.captureRequested` notification carrying a request id. The phone answers with a `screen.frame` request whose image travels in binary records, framed like upload chunks but in its own domain under the `screen` grant, held in memory and never stored as an upload file.

### Desktop side

- A new Cherry-owned MCP server `phone` with one tool, `screenshot`, taking an optional `device` when more than one phone is sharing. Its policy entry is `tool('phone', 'screenshot', 'required')`.
- Mounted only in Pi and Claude Code agent sessions. It is not mounted in ACP runtimes, whose permission policy ignores the builtin registry, or in plain assistant chat, which has no Full Access mode.
- Returns MCP image content plus a text block with the device name and capture time, as `src/main/features/browser/mcp/tools/screenshot.ts` does, so the tool card shows the exact bytes the model received.
- Before contacting the phone, the tool refuses when the desktop switch is off, no device is sharing, the device lacks the `screen` grant, or the session model has no image input. An image the model cannot see is never captured.
- A desktop-wide switch, off by default, plus the per-agent tool toggle that already exists.

Resulting approval behavior, checked against the Claude Code guard rules and Pi's `decideApproval`:

| Turn | Default, acceptEdits, auto | Full Access |
|---|---|---|
| Interactive | Ask before every capture | Capture |
| Headless (scheduled task, delegation) | Deny | Capture |

Pi blocks the tool in plan mode, even under Full Access while a plan is active. Claude Code's plan-mode behavior for this tool is not yet verified. On iOS a locked phone is never sharing, so a scheduled capture succeeds only while the user keeps the phone unlocked and sharing.

### Privacy disclosure

The desktop switch, the `screen` pairing option and the phone's share start each state, without softening:

- The whole screen is captured: any app, notifications, one-time codes and chats.
- Captured images go to the model provider of the session that asked.
- Images stay in the conversation history in the database, so they are in every backup, including slim backups and WebDAV, S3 and Nutstore targets, and they are sent again with later turns of that conversation.
- Agents in Full Access, including their scheduled tasks, capture without asking.

Each approval card names the device and the receiving provider and model.

## Prototype findings

A local prototype, kept outside this repository, ran end to end on 2026-12-05: a minimal iOS app with a ReplayKit broadcast upload extension, a Node bridge on the Mac, and the bridge added to Cherry as a Streamable HTTP MCP server that an agent session called. It used a plain WebSocket on the LAN, without pairing or encryption.

| Measure | Result on iPhone 17, iOS 27.2.1 |
|---|---|
| Capture with the demo app in the background and another app in front | Works |
| Round trip from request to received JPEG | 33–265 ms |
| Encoding time | About 6 ms, 68 ms for the first frame |
| Frame | 663×1440 JPEG, about 67 KB |
| Extension memory headroom (`os_proc_available_memory`) | 260–291 MB |
| Manual lock or Auto-Lock | The system calls `broadcastFinished` with no pause or resume; sharing must be started again |

Not yet measured: incoming calls, Wi-Fi changes, blanking of secure content, iOS versions before 27, and Android.

## Open questions

1. Image retention: disclosure only, as drafted, or exclude phone screenshots from backups and replace them in later-turn replay? No redaction, expiry or backup exclusion exists today.
2. Externally originated headless turns: IM channel turns run with the channel's own permission mode (`src/main/ai/channels/ChannelMessageHandler.ts`). A Full Access channel would let whoever sends it a message trigger a capture and receive the result. Exclude the tool from channel turns?
3. Pi's denial text for approval-required tools says the tool "cannot run unattended", which is false for `lift` tools under Full Access (`packages/agent-behavior/src/core/approval/approval.ts`). Fix it in this work or separately?
4. Ownership and schedule of the native transport inside the iOS extension.

## Alternatives considered

- ADB or iOS developer services, as developer tools like `iph` use: richer, with on-screen text and input, but they require developer mode and pairing, so ordinary users cannot use them.
- OS mirroring (AirPlay to Mac, iPhone Mirroring, Windows Phone Link): no phone code, but platform-limited, and iPhone Mirroring keeps the phone locked, so the user cannot follow instructions on it.
- Continuous push of frames to the desktop: lower latency and no desktop-to-phone signal, but frames leave the phone without being asked for.
- Reusing phone uploads: ties screen access to the `agent` grant and stores frames as upload files.
- Android accessibility service for on-screen text: not needed because images suffice, and users rightly distrust the permission.
- `enforce`, asking before every capture even in Full Access: rejected as too much friction.
- A conversation-scoped "allow for this session" grant: no generic infrastructure exists, and Full Access already provides the low-friction path.
- An on-phone agent that operates the phone: a different product. This proposal stays read-only and desktop-driven.

## Acceptance criteria

- AC1 — Pairing approval offers `screen` as a separate option, off by default; `agent` and `configuration` grants never allow capture; revoking `screen` alone stops capture without unpairing the device (verification: shared protocol, main service and renderer tests)
- AC2 — Outside Full Access, interactive turns ask before every capture and headless turns are denied; under Full Access, interactive and scheduled turns capture without asking, in both Pi and Claude Code (verification: runtime guard unit tests)
- AC3 — The `phone` server is never mounted in ACP runtimes or plain assistant chat (verification: unit)
- AC4 — With the desktop switch off, no device sharing, no `screen` grant, or a model without image input, the tool returns an explanatory error and the phone receives no capture request; when no device is sharing, the error tells the agent to ask the user to keep the screen on and start sharing again (verification: main unit tests)
- AC5 — The tool card shows the exact image the model received, with the device name and capture time (verification: renderer)
- AC6 — With the Cherry app in the background and the user in another app, a capture returns that app's screen on iOS and Android (verification: device acceptance)
- AC7 — After the user stops sharing or the phone locks, the next capture fails, and capture never resumes without a new start by the user (verification: device acceptance)
- AC8 — The desktop switch, the `screen` pairing option and the phone's share start each show the disclosure in this Spec, and the approval card names the device, provider and model (verification: renderer and device acceptance)
- AC9 — A desktop or phone without the feature reports it as unavailable instead of failing the connection (verification: shared protocol tests)
- AC10 — When the phone cannot reach the desktop directly, the phone tells the user that the phone and the desktop must be on the same network or VPN (verification: device acceptance)

## Risks

- The iOS extension is a separate process without a React Native runtime, so the Noise channel, record framing and JSON-RPC need a native implementation there. Memory was not a constraint on iOS 27.2.1, with about 290 MB of headroom; earlier iOS versions are unmeasured and are commonly reported to cap broadcast extensions near 50 MB.
- Sharing ends on every lock. A user who lets the phone sleep sees captures fail until sharing starts again; the reminders reduce this but cannot prevent it.
- Screenshots persist in SQLite and every backup and are replayed to the provider. Disclosure is honest but does not reduce the exposure.
- On-screen text becomes model input. Read-only access limits what an injected instruction can do on the phone, but the agent still has its other tools.
- Changing the published capability enum and its limits requires coordinated mobile and desktop releases.
- Users who enabled Full Access for coding also grant unattended phone capture. The disclosure must make that explicit.
