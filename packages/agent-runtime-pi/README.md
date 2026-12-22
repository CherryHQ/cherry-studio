# Native Pi RPC runtime

Use a host-installed Pi CLI with the common thread handle. Tested with Pi 1.7.0.
The CLI must support prompt dispositions and the `agent_settled` event.
Install the package as a Node dependency and keep its `dist/extension.mjs` next
to the runtime entry when packaging a host.

```ts
import { runtimeId } from '@cherrystudio/agent-runtime'
import { startPiSession } from '@cherrystudio/agent-runtime-pi'

const handle = await startPiSession({
  backendId: runtimeId('local-pi'),
  launch: { executable: piPath, args: ['--no-session'], cwd, env },
  spawn: spawnStdio,
  report: reportError,
  mcpServers: [{ name: 'kb', url: knowledgeUrl, headers: knowledgeHeaders }]
})
```

The host supplies a `SpawnStdio` from the common runtime contract. Its
`closeAndJoin` should end stdin, wait for process exit and handle a stalled
child. Use the returned handle's `observe`, `input.submit`, `interrupt`,
`contextUsage` and `release` operations. One handle owns one process. Use
Pi's session arguments to resume an existing session. Observation covers live
turns from this connection. Use `onEvent` for additional native events.

The adapter adds `--mode rpc`. One prompt can be active at a time. Acknowledgement
means Pi accepted the prompt. A locally handled command has no model turn.
For a started turn, wait for the terminal `input.changed` event. Disconnects
leave outstanding input unanswered. Interactive extension dialogs are cancelled.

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

## Coverage and migration limits

This package exposes four Pi 1.7.0 RPC commands through the thread handle.
The native session test exercises all four against a Pi subprocess, a local
model fixture and a header-protected MCP endpoint.

| RPC command | Tested behavior |
| --- | --- |
| `get_state` | Identify the native session and current model |
| `prompt` | Submit text, stream a reply, call a knowledge tool, report a model error |
| `abort` | Cancel an in-flight request and observe an aborted outcome |
| `get_session_stats` | Read the current context window |

The command set alone does not establish parity with the ACP adapter. In
particular, this package lacks image prompts, session listing and deletion,
history replay, model and thinking-level controls, command discovery and
specialized Pi tool presentation. The host owns authentication and CLI setup.
Queueing, steering, compaction control, branching, export and shell commands
are also outside this API.

The package typecheck compares the supported and unsupported sets with Pi's
`RpcCommand` union. On upgrade, classify new commands and add a native scenario
for any new support. Run `pnpm exec vitest run packages/agent-runtime-pi/tests`
from the repository root. Set `PI_RPC_TEST_CLI` to an independently installed
Pi JavaScript entry to repeat the integration scenario without workspace patches.
