# Native Pi RPC runtime

Use a host-installed Pi CLI with the common thread handle. Tested with Pi 1.7.0.
The CLI must support prompt dispositions and the `agent_settled` event.
Install the package as a Node dependency and keep its `dist/extension.mjs` next
to the runtime entry when packaging a host.

```ts
import { runtimeId } from '@cherrystudio/agent-runtime'
import { createPiRuntime } from '@cherrystudio/agent-runtime-pi'

const runtime = createPiRuntime({
  backendId: runtimeId('local-pi'),
  launch: { executable: piPath, args: ['--no-session'], cwd, env },
  report: reportError
})
const created = await runtime.create({
  mcpServers: [{ name: 'kb', url: knowledgeUrl, headers: knowledgeHeaders }]
})
if (created.status !== 'confirmed') throw new Error(created.error.message)
const handle = created.value
```

For single-session legacy callers, `startPiSession(options)` remains exported and wraps one isolated Pi process directly.

Node starts the specified executable by default. Hosts can supply a custom
`SpawnStdio` for sandboxing or process tracking. Its
`closeAndJoin` should end stdin, wait for process exit and handle a stalled
child. Use `runtime.create(options)` for new sessions, `runtime.open(thread, { sessionFile })`
to restore a saved session via `--session`, and `runtime.shutdown()` to release all handles.
Use the returned handle's `observe`, `input.submit`, `interrupt`, `compact`, `contextUsage`,
and `release` operations. One handle owns one process. Observation covers live
turns from this connection. Use `onEvent` for additional native events.

The adapter adds `--mode rpc`. One prompt can be active at a time. Acknowledgement
means Pi accepted the prompt. A locally handled command has no model turn.
For a started turn, wait for the terminal `input.changed` event. Disconnects
leave outstanding input unanswered. Output-limit truncation also reports
`unanswered`. Interactive extension dialogs are cancelled.

Releasing the handle prevents new input. A dispatched turn continues until
settlement, then the adapter closes the process. Call `interrupt` before release
to request cancellation. A handled command that replaces the native session
retires the original handle.

## HTTP MCP

Only pass servers the host intends to expose to this session. Each server uses
Streamable HTTP. The extension reads the child-only configuration from
`CHERRY_PI_MCP`, removes it from the environment and registers discovered tools
as `mcp__<server>__<tool>`. Do not log the launch environment. Pi extensions run
inside the same process, so use a trusted extension set. No project or global
MCP configuration is written.

Discovery must finish before the handle is returned. A failed connection or
duplicate normalized tool name rejects startup. Tool calls carry the server's
headers and cancellation signal. Release the session in a finally block.

Servers stay available when Pi reloads extensions during navigation. Start a
new process when switching to a different server configuration or trust boundary.

## Native commands

Use `createPiRuntime(options)` for the common `AgentRuntime` entry (`create`, `open(thread, { sessionFile })`,
`shutdown`, and `piRuntimeCapabilities`). Use `startPiRpc(options)` for the full Pi 1.7.0 protocol. It owns a separate
process. Omit `--no-session` for persistent history. Supply `onEvent` at startup
to receive streaming, tool, retry and settlement events.

```ts
import { startPiRpc } from '@cherrystudio/agent-runtime-pi'

const client = await startPiRpc(options)
try {
  const result = await client.request({ type: 'switch_session', sessionPath })
  if (!result.cancelled) {
    const { messages } = await client.request({ type: 'get_messages' })
    renderHistory(messages)
  }
} finally {
  await client.close()
}
```

The package bundles the official Pi RPC declarations at build time. Consumers
can import `RpcCommand`, `RpcResponse` and `RpcSessionState` as types without
installing the SDK. Pass an official `RpcCommand` to `client.request(command)`.
The client assigns its own correlation ID, replacing any supplied `id`. All other
fields pass through unchanged. The command type determines the returned data.
Rejected commands throw. A prompt accepts text, optional images (base64 data
without a URL prefix, MIME type and `type: 'image'`) and an optional streaming
behavior. Thread input accepts the same images in the `images` field.
Await `agent_settled` before closing a process after a started prompt.

- Use `steer`, `follow_up` and `clear_queue` to adjust a running turn.
- Inspect models and thinking levels before selecting or cycling them.
- Read history through messages, incremental entries or the session tree.
  Re-read `get_state` after creating, switching, forking or cloning a session.
- Control automatic retry and compaction, cancel retries, request compaction,
  discover commands and read session statistics.
- Only explicit calls to `bash`, `abort_bash` and `export_html` send those RPCs.
  The host controls whether to offer them. Configure Pi's model tools separately.

Hosts own authentication, session listing and deletion. Existing ACP consumers
can keep using the ACP package. The native client returns raw Pi history and events.

## Verification

Build the package before running `pnpm exec vitest run packages/agent-runtime-pi/tests`.
Type checking compares the API with Pi's command union. The native test records
all 33 command names on stdin and uses local model and HTTP MCP fixtures.
Set `PI_RPC_TEST_CLI` to an independently installed Pi JavaScript entry to
repeat the scenario without workspace patches.

Both entry points accept `placement: 'auto'` (default) or `'isolated'`.
A Pi RPC stream has one current native session. Shared and in-process requests
fail before the adapter calls the launcher.
