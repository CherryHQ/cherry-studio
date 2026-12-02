# Sandbox package

Independent `@cherrystudio/sandbox` package. The public macOS, Windows and Linux backends use
`@microsoft/mxc-sdk@1.1.0`; the CLI and application callers share `SandboxManager`.
Node and Python guests can call registered host methods and receive host requests
through JSON-RPC 2.0 with Content-Length framing over standard input/output.

The 2026-10-12 acceptance decision prioritizes working sandbox execution and
bidirectional RPC. MXC's filesystem alias, local socket and process-group cleanup
semantics are accepted demo limitations, not startup blockers. There is no
unsandboxed fallback. Windows uses MXC ProcessContainer; Linux uses Bubblewrap.
Windows explicit deny overrides are rejected
because MXC 1.0.0 did not enforce them in native tests.

See [current architecture](../../docs/sandbox/architecture.md) for process boundaries,
module responsibilities, RPC flow, and implemented versus deferred capabilities.

## Linux

Linux selects MXC's Bubblewrap backend explicitly, with no LXC or unrestricted
fallback. Install `bubblewrap` 0.5.0+ and enable unprivileged user namespaces;
startup fails if the host cannot provide them. AppArmor or distribution policies
may block namespace creation even when Bubblewrap is installed.

The adapter supports original-path read/write grants, `network: deny`, raw streams
and Node/Python stdio RPC. Linux mount requests preserve caller symlink spellings
so MXC can recreate executable and granted-directory aliases; policy checks and
reports still use canonical paths. Proxy networking remains unsupported on Linux. Read-only
mount writes may fail with `EROFS`; hidden paths may fail with `ENOENT`. Explicitly
denied regular files are masked with `/dev/null`, so reads can return empty content
rather than a permission error. Writes to private namespace paths may succeed
without changing the host file at the same path; read-only grants must still reject
writes, and ungranted host files must remain unchanged. No process-tree or filesystem-alias certification
is implied by successful execution.

Native tests are opt-in on Linux so portable contract jobs do not require a host
sandbox installation. The Linux platform CI leg (scheduled or manually dispatched full CI) requires
Bubblewrap to work and runs:

```sh
SANDBOX_LINUX_TESTS=1 pnpm --dir packages/sandbox exec vitest run --config vitest.config.ts tests/cli.test.ts tests/rpc.test.ts
pnpm --dir packages/sandbox exec vitest run --config vitest.acceptance.config.ts tests/acceptance/cli.test.ts tests/acceptance/linux.test.ts tests/acceptance/diagnostics.test.ts
```

The current macOS development host has not executed these Linux native tests;
Linux readiness is established by that CI leg, not by platform-mocked contracts.

## Run

Requires the repository's Node 24.21+ (24.x) and macOS 15+, Windows 11, or Linux with Bubblewrap.
MXC officially supports Windows 11 24H2+; the local 23H2 test host is experimental
and is identified as such in the probe. The npm SDK includes its native library; normal
package builds do not require Rust or a self-written native supervisor.
The tsdown build emits ESM library/CLI entries and declarations, plus a standalone
CommonJS diagnostic guest with its dependencies bundled.

```sh
pnpm install
pnpm --filter @cherrystudio/sandbox build
pnpm --filter @cherrystudio/sandbox demo
pnpm --filter @cherrystudio/sandbox demo:rpc
pnpm --filter @cherrystudio/sandbox demo:rpc --python
```

Both RPC demos compute `20 → host double(20) → guest add(1) → { value: 41 }`.
The Python example uses Xcode command-line tools on macOS or `python.exe` on
Windows, or `python3` on Linux. Set `SANDBOX_PYTHON` to an explicit interpreter path if needed. Its
location is resolved on the host, before sandbox launch. It implements the wire
format directly and does not install a Python SDK. These examples grant read access
to their runtime/dependency folders explicitly; adapt those grants for your target.
RPC examples stage guest files and `vscode-jsonrpc` in a temporary directory,
avoiding broad grants to the checkout and pnpm store. Windows Node guests use
`--preserve-symlinks --preserve-symlinks-main`: default Node realpath traversal
needs metadata access to ancestors outside the grants. This is an example runtime
configuration, not an implicit change to commands passed to the API or CLI.

Tier 3 AppContainer/DACL host preparation is a legacy experimental path. Cherry
does not maintain it or run it in CI; native acceptance targets Windows 11 with
BaseContainer. The retained setup command below documents the earlier 23H2
experiment and is not a prerequisite for the supported CI path:

```powershell
pnpm --filter @cherrystudio/sandbox setup:windows
$env:SANDBOX_PYTHON = 'C:\path\to\python.exe'
pnpm --filter @cherrystudio/sandbox demo:rpc --python
```

The setup script invokes the packaged MXC host-prep tool. It adds non-inheriting
metadata permissions at the system-drive root and prepares `\Device\Null`.
Null-device preparation must be repeated after each reboot. Probe reports
`setup-required` with administrator requirements when preparation is missing;
starting refuses execution until setup succeeds. No automatic elevation or
startup task is installed. See the [official host preparation guide](https://github.com/microsoft/mxc/blob/v1.0.0/docs/backends/process-container/host-prep.md).

Windows streams require Node 24.21+ (24.x) or 26.8+. This checkout uses Electron
44.9.3 with Node 24.22.0. Older embedded runtimes fail closed at probe/start.

## Application diagnostics

Open **Settings → About & Feedback → Sandbox diagnostics** for four capability test
groups. Each group describes its coverage and retains its own results; rerunning a
group replaces only that group’s results. Localized case names lead to expandable
expected/actual evidence and reports. Run and stop controls remain above the scrollable
content. RPC and network groups also accept interactive input: edit the numeric value
and callback authorization, or edit a request URL and origin allowlist, then **Send
request**. The completed trace shows the effective policy, request, host callbacks,
response and cleanup; it is not a live event stream. The separate **Custom script** tab probes the backend or runs JavaScript
with the bundled Electron executable in Node mode. `SandboxService` owns the manager
through the application lifecycle. The typed `sandbox.probe`, `sandbox.run` and
`sandbox.stop` IPC routes expose a fixed script policy: no network, an isolated temporary
write directory, runtime-file read grants, 30 seconds maximum and 64 KiB output.
The renderer cannot choose an executable, environment, owner or filesystem grants.
Only one run per managed window is allowed; stop affects that window's run.
Window destruction and application shutdown cancel active runs. Completed cleanup
removes temporary files; uncertain cleanup retains the directory and logs its path.
Source is staged as a CommonJS file inside the per-run workspace, keeping accepted
32,768-character scripts out of the Windows command line. The file follows workspace
cleanup: uncertain cleanup retains it with the workspace. Memory/process quotas are
not enforced by this adapter.

The same dialog offers fixed **File permissions**, **Bidirectional RPC**, **Instance
management**, and **Network allowlist** diagnostics, individually or sequentially
with **Run all**. `sandbox.diagnose` accepts only a group name; the host chooses
fixtures and grants. Results distinguish passed, failed, unsupported, cancelled,
and inconclusive, and expose expected/actual evidence. Stop, window destruction,
and shutdown cancel the active group. One operation per window (four windows
maximum) owns up to two sandbox instances, with a 30-second group deadline.

The separate `sandbox.request` IPC accepts bounded RPC numbers and callback authorization,
or an HTTP(S) URL and up to 64 origin URLs. URL credentials are rejected; executable,
owner, host method names and filesystem grants remain host-owned. Interactive RPC runs
`compute(value) → host.double(value) → +1`. Network requests execute GET inside the guest
using the instance proxy, with normal TLS certificate verification, a 4 KiB response
preview and no automatic redirects. Certificate identity is checked against the destination
hostname or IP, including when the proxy supplies the underlying socket. Host/port grants ignore the origin URL's scheme.
An empty allowlist denies all targets. A manual response is not an isolation verdict;
unreachable external services can fail independently of sandbox policy.

The `/diagnostics` package entry runs these fixtures through `SandboxManager`.
Its Node guest is bundled at build time with the existing RPC peer; it needs no
read grant to the checkout or development dependencies. File tests use separate
read-only, writable and private directories, verify denied files remain unchanged,
and observe writes through an already-open host descriptor. RPC tests cover a
nested callback, authorization denial, concurrent responses and cancellation with
recovery. Instance tests check independent grants and stopping A while B responds.

Network diagnostics use two reachable, host-owned HTTP fixtures. macOS tests an
allowed HTTP target, rejected host/port, CONNECT admission, redirects to an
unlisted target, and direct TCP bypass denial. Destination counters and host
positive controls distinguish policy denial from an unreachable service. This is
HTTP/CONNECT acceptance. Separate native guest tests verify HTTPS IP identity using
trusted IP-SAN and localhost-only certificates, with direct HTTPS controls. Windows
proxy mode is currently unsupported and reported as such. These results do not
certify hard-link isolation or complete descendant cleanup.

The package builds during installation. Rebuild it after editing sandbox source:
`pnpm --filter @cherrystudio/sandbox build`. Windows packaging unpacks the MXC SDK
and Koffi; the service supplies MXC's supported `MXC_FFI_DIR` override for native
loading outside ASAR. Python RPC remains available through the package examples;
the application diagnostics entry executes JavaScript only, including its bundled RPC guest.

Electron 44.7 validates its installation directory ACL. A development checkout
inheriting package-specific AppContainer entries may need `ALL APPLICATION PACKAGES`
read/execute on **the Electron runtime directory**, as directed by Electron's fatal
startup diagnostic. This is separate from MXC host preparation, and the app does not
change installation ACLs automatically.

```text
CLI / caller → SandboxManager → MxcBackend → MXC SDK → Seatbelt / ProcessContainer target
                   ↕ stdio JSON-RPC ↔ guest
```

## CLI

```sh
pnpm --filter @cherrystudio/sandbox lab probe -- /usr/bin/true
pnpm --filter @cherrystudio/sandbox lab run -- /usr/bin/printf '%s\n' 'hello sandbox'
pnpm --filter @cherrystudio/sandbox lab run --read /absolute/directory -- /bin/cat /absolute/directory/file
```

`--read`, `--write`, `--deny-read`, `--deny-write` are repeatable. `--cwd` defaults
to the current drive root (`/` on macOS) and does not grant access. `--timeout-ms`
defaults to 10000. Paths must exist. Windows accepts local drive paths and rejects
UNC/device paths and alternate data streams. The public API takes an executable
and argv; the adapter uses POSIX quoting on macOS/Linux and Windows CRT quoting on
Windows, without a Windows command shell. The host environment is not inherited;
Windows supplies `SYSTEMROOT` and `LOCALAPPDATA` (cwd), overridable by explicit env.

```powershell
$node = (Get-Command node.exe).Source
pnpm --filter @cherrystudio/sandbox lab probe -- $node -e 'process.exit(0)'
pnpm --filter @cherrystudio/sandbox lab run -- $node -e 'process.stdout.write("hello sandbox")'
```

CLI `probe` returns the effective policy and limitations. `run` forwards streams
through the same public instance, reports completion on stderr, and returns the
command exit code. Limits return 124; unavailable/setup/I/O failures return 125;
interruption returns 128+signal. Use `node packages/sandbox/dist/cli/lab.mjs`
from the repository root to observe exact codes without pnpm's error wrapper.

## Host API and RPC

`new SandboxManager()` needs no supervisor path. Use `environmentId: native`,
`runtimeProfileId: mxc-command-v1`, and `network: { mode: deny }` (or macOS proxy mode below).
The manager owns instances, cancellation, startup/lifetime deadlines and bounded
I/O. Start returns an instance with `ready`, `completion`, `stop` and `snapshot`.
`dispose()` stops all owned instances. After target exit, stdout/stderr collection
continues through EOF and queue consumption, bounded by the smaller of
`ioDrainTimeoutMs` and `cleanupTimeoutMs`; SDK streams are disposed afterward.
When termination cannot be confirmed, bounded output cleanup still ends collection
with `OUTPUT_TRUNCATED`; the unresolved instance remains owned for a stop retry.
Early closure, output-budget drops, or drain deadline expiry produce
`OUTPUT_TRUNCATED`, even when no output remains buffered.

- `channel: none`: raw stdin/stdout/stderr; no RPC binding permitted. Cumulative stdout/stderr output defaults to `outputBytes: 1048576` (1 MiB).
- `channel: stdio`: requires a synchronous `configure(peer)` and asynchronous
  `authorize({ instanceId, ownerId, method, params, kind })` (`kind` is `'request' | 'notification'`).
  Identity comes from the host. RPC owns stdin/stdout, so those raw fields are null and
  RPC stdout traffic is excluded from `outputBytes`; stderr remains available and counts toward
  `outputBytes` only when `limits.outputBytes` is explicitly set.
- `peer.handle(name, handler)` and `peer.handleStream(name, handler)` register explicit
  methods; `peer.on(name, listener)` subscribes to authorized notifications.
  `peer.request(name, objectParams, { timeoutMs?, signal? })`, `peer.notify(name, objectParams)`,
  and `peer.requestStream(name, objectParams, { creditWindow?, timeoutMs?, signal? })`
  send requests, notifications, and credit-backpressured streams. Unknown methods and
  rejected authorization return JSON-RPC errors; failures surface as structured `RpcError`
  (`source`, `code`, `outcome: 'not-dispatched' | 'unknown' | 'response-received'`).
- Manager-launched `channel: stdio` guests must complete the `sandbox.hello` → `sandbox.ready`
  handshake before `instance.ready` resolves (bounded by `startupTimeoutMs`) and exit cleanly
  on host-initiated `sandbox.shutdown` (bounded by `stopGraceMs` / `stopTimeoutMs`). Node guests
  should use `connectSandboxRpc(configure, options?)` from `@cherrystudio/sandbox/rpc`, which
  wraps `createRpcPeer` (`vscode-jsonrpc` with `BoundedMessageReader`/`BoundedMessageWriter`)
  and performs the handshake and shutdown teardown automatically. Direct `createRpcPeer` calls
  default to `handshake: 'none'`.

See [rpcHost.mjs](./examples/rpcHost.mjs), [rpcGuest.mjs](./examples/rpcGuest.mjs)
and [rpcGuest.py](./examples/rpcGuest.py) for runnable examples. Standard output is
reserved for protocol frames in RPC mode; use stderr for guest diagnostics.

Configurable `rpcLimits` defaults are 4 MiB max frame, 4 KiB max header, 8 MiB inbound/outbound
buffer, 64 active requests and handlers, 30-second default request and handler timeouts,
10-second non-resetting frame timeout, and 1,000 notifications/second. Dedicated channels and
schema-bound method types remain deferred from the [API draft](../../docs/sandbox/api.md).
The Python example handles one nested callback at a time; it is an interoperability example,
not a general guest SDK.

## Network proxy policy

On macOS, `network: { mode: 'proxy', targets: [{ host: 'example.com', port: 443 }], upstreamProxyUrl? }`
starts a separate loopback HTTP/CONNECT proxy for each instance. MXC restricts
network egress to that proxy and supplies proxy environment variables. Clients
must honor those variables or configure their proxy explicitly. Ordinary Node
HTTP clients do not automatically use them; direct connections remain denied.

The adapter uses `proxy-chain` for forwarding and applies exact, case-insensitive
host/port grants to every HTTP request and CONNECT tunnel; wildcards are rejected.
In direct proxy mode, DNS names resolving to non-unicast addresses (via `ipaddr.js`,
exempting only `198.18.0.0/15` for Clash/Surge/Mihomo TUN fake-IP proxies) are refused
at connection time; private services require an explicit IP grant, such as `127.0.0.1`
and its port. When optional `upstreamProxyUrl` chaining is configured (credentials are
redacted in `effectivePolicy`), loopback IP literals still bypass the upstream proxy,
while allowlisted non-loopback hostnames are forwarded to the upstream proxy for final
DNS resolution; the local DNS lookup is best-effort defense-in-depth, so enforcing
private-destination blocking in chained mode depends on trusting the configured upstream
proxy (disclosed in `effectivePolicy.limitations`). CONNECT grants a TCP endpoint, not a
TLS identity, URL path or HTTP method policy. There is no TLS interception or certificate
validation bypass. A permitted service that itself proxies traffic is within the granted
trust boundary.

Stopping an instance closes the proxy and its active client connections; failed
cleanup remains owned for retry. Unexpected proxy server failure stops the target.
Windows proxy policy and unrestricted networking remain rejected. The editable
JavaScript runner continues to use `network: deny`.

## Accepted backend semantics

- On macOS, directory grants are path-based. Existing hard links in a grant can access an
  outside object, including one denied under its original name.
- On macOS, writable directory grants allow Unix socket access there. Network deny blocks
  IP connectivity; it does not promise denial of every local service.
- Completion reports `tree: unverified` after MXC has stopped the target and
  released SDK ownership. Detached descendants may survive. `cleanup: complete`
  refers to adapter/SDK resource handling, not proof that the whole tree is gone.
  `tree: unknown` still indicates an operational stop failure and remains owned
  for a retry. CLI success does not require a stronger tree guarantee.
- Unsupported process/memory quotas, mount remapping, dedicated channels and
  unsupported network modes are rejected instead of being silently reported as enforced.
- On macOS, `denyWrite` maps to MXC readonly paths and must lie within existing
  read/write grants. `denyRead` maps to fully denied paths (including writes).
- On Windows, all explicit `denyRead` / `denyWrite` overrides are rejected with
  `POLICY_UNSUPPORTED`. A native SDK reproduction read a denied file and wrote a
  readonly child under a writable parent. Use separate read-only and writable
  grants; do not rely on exceptions within writable grants until MXC is fixed.
- Windows AppContainer/DACL temporarily edits grant ACLs; stop releases SDK
  ownership and restores grant entries. System resources available to AppContainers
  remain accessible. Win32k calls are enabled for runtime DLL initialization;
  clipboard access and input injection are requested denied. UI isolation has not
  been independently tested; 23H2 lacks the newer Job input-injection limit.
  The Windows Job stopped a detached descendant in the local test, but the public
  completion still reports `tree: unverified`, not a general certification.

These differences are disclosed in `policyPreview.limitations` / ready's effective
policy. They do not prevent `probe: ready` under the accepted demo scope. Backend
loading or launch failures still refuse execution; they never run an ordinary child
as a fallback.

## Tests

```sh
pnpm --filter @cherrystudio/sandbox test
pnpm --filter @cherrystudio/sandbox test:acceptance
pnpm --filter @cherrystudio/sandbox typecheck
```

Regression tests cover CLI/API consistency, literal argv, refusal of unsupported
requests, Node/Python callbacks, host authorization, RPC timeout and disconnect.
The black-box CLI acceptance suite uses a small C fixture on macOS and Node on
Windows. It verifies allowed
reads, writes visible to an existing host descriptor, and denied outside reads
with a positive control, denied writes, and refusal of unsupported Windows deny
overrides. Windows tests also cover loopback refusal against a reachable listener,
granted file access, host ACL preservation or restoration, and special-path
rejection. BaseContainer grants do not require host ACL mutations. Detached
descendant termination is outside the required demo acceptance contract;
`tree: unverified` remains unchanged. Subprocess launch and detached descendant
cleanup have not passed acceptance on the hosted BaseContainer runner.
macOS requires Xcode command-line tools. Windows CI uses GitHub's hosted
`windows-11-arm` runner and checks the actual BaseContainer tier before running
CLI, Node/Python RPC and boundary tests. Windows Server CI runs only the sandbox
contract tests and performs no host preparation. A failed native job blocks the
required CI gate; ARM64 results do not establish x64 acceptance.
Unavailable backends fail acceptance explicitly, never pass by skipping execution.

The self-written Seatbelt backend, supervisor, build script and their dedicated
tests have been removed. MXC is the only backend implementation in this package.

The [backend research](../../docs/sandbox/backend-options.md) preserves earlier
security findings. Its former stronger gates are historical research targets, not
blocking conditions for this MXC demo. Local Windows results are from Windows 11
23H2 x64, Node 24.21.0 and Python 3.13.1. Windows 24H2+, ARM64 and packaged
Electron acceptance have not been performed on this host.
