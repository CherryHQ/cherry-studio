# Lint rules

## Native platform tests

`native-platform/explicit-tags` requires `native/macos` and `native/windows`
tags to appear in `.native.test` or `.native.spec` TypeScript files. A Vitest
`runIf` or `skipIf` on a direct `process.platform` or `os.platform()` predicate
needs a tag on the case or an enclosing suite, including in ordinary test files.
Use a single-registration suppression with a reason for fixture compatibility,
Linux-only cases, or contracts selected by a dedicated workflow.
Run native tests locally with `pnpm check --all --group platform` on the host under test.

`native-platform/no-posix-path-mock` rejects hardcoded POSIX-rooted
strings returned by direct Vitest overrides of `application.getPath()` in
Application and file service tests. Use `mkdtemp(join(tmpdir(), prefix))`
for filesystem fixtures, build paths with `node:path`, and remove the temporary
directory after the test. Explicit `path.posix` and `path.win32` assertions
can still describe platform-specific path strings.

## Structured cloning

The built-in Oxlint rules `no-restricted-globals` and `no-restricted-properties`
reject `structuredClone`, including static access and destructuring through
`globalThis`, `window`, `self`, and `global`. The restriction also applies to tests
within the existing lint scope. It does not resolve global-object aliases or dynamic
property names; this is a code-review guardrail, not a security boundary.

Prefer explicit construction or structural sharing. Do not mechanically replace a
deep copy with another deep-copy helper or JSON serialization. When isolation or
transfer semantics require this API, suppress only the specific call and explain
the preserved boundary, expected frequency and data size. Remaining
exceptions preserve explicit isolation or transfer boundaries; they do not certify
that the copy is inexpensive. Streaming paths must select changed data before copying.

```ts
// oxlint-disable-next-line no-restricted-globals -- Capture the small form once per save while editing continues.
const submitted = structuredClone(form.getValues())
```

Qualified access uses `no-restricted-properties` in the suppression instead.
Reasons are required by review convention; the built-in rules do not validate
comment descriptions. Avoid file-wide or directory-wide exceptions.

Run `pnpm test:scripts scripts/lint/__tests__/structured-clone.test.ts` to check
the actual repository configuration against rejected accesses, single-line
exceptions and unrelated local identifiers.

`copy/no-json-roundtrip` rejects direct `JSON.parse(JSON.stringify(value))`
calls in application, package and tooling code. Share immutable data, construct
the fields the caller owns, or encode once at the wire boundary. The rule has
no autofix. JSON normalization can drop fields and invoke `toJSON`.

The rule recognizes the global JSON methods, including static bracket and
qualified global access. A replacer or reviver can intentionally transform the
data. Standalone encoding and decoding, wire tests and the generated provider
compatibility validators remain valid. Aliases and calls split across
statements are outside this syntactic check. Existing boundaries that need the
round trip document the reason with a single-call suppression.

## UI rules

`scroll-area.mjs` is the Oxlint JavaScript plugin for the shared ScrollArea padding contract.
It reports padding in `className` and `viewportProps.className` on recognized imports from
`@cherrystudio/ui`, the shared scroll-area module, or `SettingsContentColumn` from
`@renderer/components/SettingsPrimitives`. Content spacing belongs in
`contentProps.className`; ancestors may still have padding for intentionally inset scroll regions.
The primitive's internal scrollbar track padding is outside this consumer rule.

The same rule checks `DynamicVirtualList`, `GroupedVirtualList`, and
`GroupedSortableVirtualList` from `@renderer/components/VirtualList` or their direct modules.
Their `className` and `scrollerStyle` target the viewport; `scrollAreaClassName` targets
the root. Content spacing uses `contentProps`, which also accounts for the list's offset
when navigating to an item. An explicit `externalScrollElement` delegates the scroll
boundary to its host and is exempt from the wrapper check.

The rule handles named aliases, namespace imports, same-file const values, conditional classes,
known class helpers, literal templates, and resolvable prop/object spreads. It recognizes standard
Tailwind variants, arbitrary padding values/properties, and explicit inline padding styles.
Arbitrary selector variants are skipped because those can style descendants. It does not resolve
re-export chains, imported class maps, unknown function results, or runtime mutations.
It cannot decide whether an ancestor's inset is intentional. It reports without an automatic fix:
class movement can affect nested layouts, virtual lists, and scroll anchoring.

Run the rule tests with `pnpm test:scripts scripts/lint/__tests__/scroll-area.test.ts`.
Use `pnpm exec oxlint --deny-warnings <changed-files>` for integration checks.

`ui-composition.mjs` is the Oxlint JavaScript plugin that prevents ad-hoc UI composition regressions:
- `cherry-ui/no-popover-menu` rejects `<MenuList>` / `<MenuItem>` nested inside `<PopoverContent>` from `@cherrystudio/ui`; use `<DropdownMenu>` (`<DropdownMenuItem>`, `<DropdownMenuRadioGroup>`, or `<DropdownMenuCheckboxItem>`) for native ARIA menu roles, keyboard navigation, and shared menu tokens.
- `cherry-ui/dropdown-consistent-inset` requires `inset` (or a leading icon child) on plain `<DropdownMenuSubTrigger>` / `<DropdownMenuItem>` siblings inside any `<DropdownMenuContent>` or `<DropdownMenuSubContent>` that also renders `<DropdownMenuCheckboxItem>` or `<DropdownMenuRadioItem>`, keeping text aligned on one left axis.
- `cherry-ui/no-header-in-setting-group` rejects `<SettingsPageHeader>` nested inside `<SettingGroup>`; render `<SettingsPageHeader>` directly inside `<SettingsContentColumn>` above the first card.
- `cherry-ui/no-dark-variant-shadowing` rejects bare `dark:<color>` utilities paired with un-darked interactive/state utilities on the same color property slot (`bg`, `text`, `border`, `ring`, `fill`, `stroke`) without a matching `dark:<state>` override, because `@custom-variant dark (&:is(.dark *))` shadows state variants in dark mode. Scope the dark base to the mutually exclusive state (e.g., `dark:data-[state=off]:...`), add a paired `dark:<state>` utility, or use a semantic token.

Run the rule tests with `pnpm test:scripts scripts/lint/__tests__/ui-composition.test.ts`.

The shadcn plugin is installed and enforces `shadcn/no-restyle` contracts on floating menu surfaces (`DropdownMenuContent`, `DropdownMenuSubContent`, `ContextMenuContent`, `ContextMenuSubContent`) and `Switch`, preventing consumers from overriding shared radius, shadow, border, background, padding, or switch dimensions via `className`. `no-raw-colors` and `no-unknown-classes` remain disabled while existing callers are audited incrementally. The ScrollArea padding and UI composition rules remain errors. Re-enabling shadcn warnings will block CI under `--deny-warnings`. Exact class exceptions retained in `.oxlintrc.json` cover existing global CSS and DOM hooks; they do not allow arbitrary Tailwind utilities. `outline-dot` and `outline-text` are descendant selector hooks, not raw outline colors. Undefined color utilities must use the semantic tokens in DESIGN.md.

## Import layout

Oxlint's `import/first` keeps imports before exports and other statements.
Test files (`*.test.*`, `*.spec.*`, and `__tests__/**`) are exempt so mock setup
can remain next to the tested import.

`import-layout/no-block-comments-between-imports` rejects block comments between
adjacent import declarations, including type imports. It also applies to tests.
Keep file documentation before the import group and API documentation on its
actual declaration. Line comments and comments inside import specifiers remain
allowed. The rule deliberately has no automatic fix: moving documentation or
lint directives requires checking their intended scope.

Run `pnpm test:scripts scripts/lint/__tests__/import-layout.test.ts` for rule and
repository configuration coverage.

## Main process conventions

`main-conventions.mjs` enforces main-process boundaries in `src/main/**`:
- `main-conventions/no-direct-app-get-path`: rejects Electron `app.getPath()` outside `src/main/core/paths/**`, `src/main/core/preboot/**`, and tests; use `application.getPath('namespace.key', filename?)`.
- `main-conventions/no-direct-homedir`: rejects `os.homedir()` / `homedir()` outside `src/main/core/paths/**`, `src/main/utils/legacyFile.ts`, and tests; use `application.getPath('sys.home')`.
- `main-conventions/no-singleton-get-instance`: rejects `static getInstance()` outside the lifecycle/API kernel (`ServiceContainer`, `LifecycleManager`, `Application`, `ApiServer`) and tests; extend `BaseService` or export a named singleton.
- `main-conventions/no-window-manager-create-destroy`: rejects `windowManager.create()` / `.destroy()` outside `src/main/core/window/**` and tests; use `open()` / `close()`.
- `main-conventions/no-async-with-write-tx`: rejects `async` callbacks passed to `withWriteTx(...)` (including tests), because `better-sqlite3` transactions must be synchronous.
- `main-conventions/no-application-mock-reset`: rejects `vi.mocked(application.*).mockReset()` in `src/main` tests because resetting shared `@application` mocks wipes the global `tests/main.setup.ts` defaults; use `MockApplicationUtils` or `vi.restoreAllMocks()`.

Run `pnpm test:scripts scripts/lint/__tests__/main-conventions.test.ts` to check rule behavior and exemptions.
