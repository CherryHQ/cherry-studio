# Apple Calendar helper

Private native boundary for the built-in `@cherry/apple-calendar` MCP server on macOS 14
or later. Main launches the `cherry-apple-calendar` executable as a stdio MCP server; this
package owns EventKit, the MCP protocol, and the tool results. There is no TypeScript client.

Other systems never see the server. `src/main/data/services/mcpServerSupport.ts` holds the
macOS 14 rule; Main refuses to install the preset there and treats an installed row, such as
one restored from a Mac backup, as disabled, including in the API gateway. The UI hides both,
and the server's settings page, through `mcp.preset.list_unsupported`.

The server mode never requests calendar access. When access is missing, every tool returns
English guidance that names where to grant it, so the model cannot invent events. Two
subcommands exist for Main's settings page:

- `cherry-apple-calendar status` prints `{"status":"<state>"}` without prompting.
- `cherry-apple-calendar request-access` shows the system prompt only while access is
  undetermined, then prints the resulting status.

The write tools (`events_create`, `events_update`, `events_delete`) are listed in the preset's
`disabledAutoApproveTools`, so agents ask before running them. Installed rows keep the list they
were installed with: a new or renamed write tool needs that list and a seeder for installed rows.

The calendar tools, date parsing and event output are adapted from iMCP under the MIT license;
see [LICENSE-iMCP.md](./LICENSE-iMCP.md).

## Build and test

`pnpm dev`, `pnpm debug`, `pnpm dev:watch` and `pnpm start` prepare the helper on macOS. They
build it when missing or older than its sources, and reuse it otherwise. Run
`pnpm prepare:apple-calendar` to prepare it independently. Other hosts skip it.

```sh
pnpm --filter @cherrystudio/apple-calendar test
pnpm --filter @cherrystudio/apple-calendar typecheck
pnpm --filter @cherrystudio/apple-calendar test:native
pnpm --filter @cherrystudio/apple-calendar build:native -- --arch arm64
```

Maintainers need Xcode 26 or later to compile the Swift package. Pull-request CI has no macOS
runner, so run `test:native` locally after changing the Swift sources. On macOS,
`pnpm check --all --group platform` also builds, probes and tests the helper.

Packaging builds the helper in `before-pack` and copies it to `Contents/Helpers/`. The helper
runs with the hardened runtime, so `scripts/packaging/mac-sign.js` signs it with
`build/entitlements.apple-calendar.plist`, which holds only the calendar entitlement. Two smoke
checks speak MCP over stdio to the real executable:

```sh
pnpm --filter @cherrystudio/apple-calendar smoke:macos
pnpm --filter @cherrystudio/apple-calendar smoke:packaged "/path/to/Cherry Studio.app"
```

The first checks the helper in `dist`. The second also verifies the package's signatures, the
helper's entitlements and architectures, and the calendar usage description. Started from a
terminal, both see the terminal's calendar access, not Cherry Studio's.

During `pnpm dev`, macOS attributes the calendar prompt to the terminal that started the app,
not to Cherry Studio. The prompt shows the Cherry Studio name only in a packaged build.

The terminal's own `Info.plist` therefore decides whether the request can succeed. Full access
on macOS 14 needs `NSCalendarsFullAccessUsageDescription`. Terminal.app declares no calendar key,
and some terminals declare only the older `NSCalendarsUsageDescription`, so a request from them
can fail without showing a prompt. Develop from a terminal that declares the full-access key, or
test access on a packaged build:

```sh
plutil -extract NSCalendarsFullAccessUsageDescription raw "/Applications/<Terminal>.app/Contents/Info.plist"
```
