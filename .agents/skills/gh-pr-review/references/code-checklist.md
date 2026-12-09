# Code Review Checklist

Review in priority order: A (highest impact) → B → C. The reviewer prompt specifies
which levels to check. Test code: only check for obvious implementation errors.

Project rules loaded in context override this checklist.

## React & Performance Deep Reference

For React component and performance reviews, also consult
`vercel-react-best-practices` skill (`../../vercel-react-best-practices/SKILL.md`).
It provides 62 detailed rules covering re-render optimization, bundle size,
async patterns, rendering performance, and advanced React patterns. The checklist
items below (B1, B8, A5, A6) are high-level checks — the Vercel rules provide
specific patterns and code examples for deeper analysis.

## Cherry Studio Deep Reference

For Cherry Studio modules, also apply `cherry-review-guidance.md`. It contains
project-specific rules for DataApi scope, handler/service boundaries, service
ownership, cross-table access, renderer data hooks, React Hooks, UI conventions,
and type contracts. Treat it as project rules loaded in context.

---

## A. Correctness & Safety

Issues that directly affect runtime behavior.

### A1. Code Correctness
- Return values / out-parameters set correctly in all branches (including error paths)
- Implementation matches behavior described by function name / comments
- Conditional logic free of && / || mix-ups, missing negation, precedence errors
- switch/case covers all branches with no unintended fall-through

### A2. Boundary Conditions
> For internal (non-public-API) functions: if callers provably guarantee a
> precondition (e.g., non-null, non-empty, within range), the guard is
> unnecessary — do not flag. Verify the guarantee by reading actual callers.
- Division-by-zero protected (both float and integer)
- Empty container checked before indexing (array[0], .at(0), etc.)
- Null / undefined dereference guarded (especially optional chaining gaps)
- Integer overflow / underflow handled (especially unsigned subtraction)
- Array / string bounds checked

### A3. Error Handling
- I/O operation results checked for errors
- Parse results validated before use (JSON.parse, parseInt, etc.)
- External input validated for legality
- Failed calls have reasonable fallback / safe return
- Promises / async calls properly awaited with error handling (try/catch or .catch)
- IPC calls validated in main process handlers
- DataApi handlers delegate errors through services and `DataApiErrorFactory`
  rather than exposing raw database or IPC failures

### A4. Injection & Sensitive Data
- User input sanitized before DOM insertion (innerHTML, dangerouslySetInnerHTML,
  v-html, document.write, etc.)
- URL parameters, localStorage, postMessage data validated before use
- No hard-coded API keys, tokens, or credentials in client-side code
- Node.js APIs not exposed directly to renderer; use contextBridge in preload
- SQL inputs parameterized (Drizzle ORM prepared statements)

### A5. Resource Management
- Event listeners, timers, subscriptions, observers cleaned up on unmount / scope
  exit (useEffect cleanup)
- File handles / system resources properly closed
- Database connections / network sockets released in finally blocks
- AbortController used and cleaned up for cancellable async operations
- IPC listeners removed when no longer needed

### A6. Memory Safety
- No stale closure captures in useEffect / useCallback / useMemo
- No dangling references to unmounted component state (setState after unmount)
- WeakRef / WeakMap used where appropriate to avoid memory leaks
- Large objects not inadvertently retained in closures

### A7. Thread Safety & Concurrency
> Only flag when the access pattern is clearly unsafe.
- Shared mutable state in main process accessed safely across IPC handlers
- Race conditions in async operations (concurrent state mutations)
- Web Worker message handling with proper serialization
- Electron main/renderer process boundary respected

---

## B. Refactoring & Optimization

Improvements to code quality, performance, and maintainability.

### B1. Performance
- Container space pre-allocated when size is predictable
- No unnecessary deep copies (only flag when semantic equivalence is certain)
- Loop-invariant expressions hoisted outside loops
- Frequent string concatenation inside loops optimized
- No unnecessary temporary object construction
- No unnecessary re-renders from missing memoization, unstable references, or inline
  object/function creation in props (React.memo, useMemo, useCallback)
- No full imports of large dependencies when only a small part is used (tree-shaking)

### B2. Code Simplification
- Added or materially changed logic checked against existing repository modules
  before accepting duplication (see cherry-review-guidance.md § Existing Module Reuse)
- Clearly duplicated or similar logic extracted (judge by complexity and maintenance
  cost, not count threshold)
- Deep nested if/else simplified with early return
- Redundant conditional checks merged or eliminated
- Overly long functions split into single-responsibility sub-methods

### B3. Module Architecture
> Only flag when the diff introduces a new dependency or moves code across module
> boundaries.
- Module responsibilities clear with no boundary violations
- Main, renderer, and shared placement and dependency direction follow their
  authoritative architecture references
- No circular dependencies
- New command-style cross-process calls use IpcApi; legacy `IpcChannel` entries
  are migration residue, not precedent
- DataApi endpoints are only used for SQLite-backed business data, not pure
  commands or side effects
- Handlers stay thin; business rules, validation, transactions, and row/entity
  mapping live in services
- Services do not reimplement another domain's business logic or bypass the
  owning service's invariants
- Generic pipelines, dispatchers, registries, permission gates, and shared
  contracts stay free of concrete-instance knowledge: no branching on specific
  tool/server/feature ids, no name-list side tables or string-prefix
  classification, no domain-only parameters threaded through generic
  signatures (see cherry-review-guidance.md § Entity Leakage)
- A field carrying several distinct meanings uses a discriminated union, not
  an overloaded primitive decoded downstream by regex or convention

### B4. Interface Usage
- Called APIs used according to their design intent and documentation
- No use of deprecated interfaces
- Vercel AI SDK v5 patterns followed correctly

### B5. Interface Changes
> Flag only — describe the change and its scope for the coordinator to assess.
- Public API signature or class interface changes identified and described
- IPC channel contract changes identified

### B6. Test Coverage
> Flag only — report for awareness, do not auto-fix.
- Changed logic paths have corresponding test cases
- Boundary conditions have test coverage
- Error paths have test coverage
- New or materially changed business tests name the concrete contract violation they guard against: a plausible faulty implementation that still passes the old suite and fails the new assertion (fault evidence per the [testing reference](../../../../docs/dev/references/testing/README.md#fault-evidence-for-new-or-materially-changed-business-tests))
- High-risk persistence, permission, and race scenarios have that evidence independently verified; a second opinion of "looks covered" without re-running the fault or inspecting the distinguishing assertion is not sufficient

### B7. Regression Risk
> Flag only — report for awareness, do not auto-fix.
- Modification impact on other callers assessed
- Behavior changes consistent across all target platforms (macOS, Windows, Linux)

### B8. Rendering Correctness
- List items rendered with stable, unique key (not array index)
- Side effects correctly placed in useEffect with proper dependency arrays
- Component state derived correctly (no stale closures, no out-of-sync derived state)
- Renderer data hooks use stable SWR keys, precise refresh targets, safe
  optimistic updates, and stable external-store snapshots
- No new Redux, Dexie, or ElectronStore dependency is introduced on `main`;
  v1 maintenance belongs on the `v1` branch

### B9. Scope Alignment (Out-of-Scope)
> Flag only — report for splitting, reverting, or documenting; do not auto-fix.
> Applies when PR title/description or declared change intent is available (see
> `pr-review.md` § PR scope alignment).
- Every logical changed hunk traces to the PR title, `Before`/`After`
  description, `Out of scope` exclusions, or linked issues (`drive-by-refactor`,
  `undocumented-behavior-change`, `unrelated-fix`, `extra-feature`,
  `conflict-drift`)
- Supporting edits strictly required by callers, types, imports, or tests are
  verified before flagging to avoid false positives
- On `release/v*` backport PRs, compare against the referenced source PR
  (`<!-- release-backport-source-pr: N -->`) and flag any `conflict-drift` or
  unattributed extra change as High risk

---

## C. Conventions & Documentation

Coding standards and documentation consistency.

### C1. Project Conventions
- Naming follows `docs/dev/references/architecture/naming-conventions.md`, based on path zone and
  primary export role rather than nearby legacy precedent
- Variable names semantically clear, no unnecessary abbreviations
- Names in new code consistent with style in the same file
- Logging uses `loggerService` with proper context — no `console.log`
- All user-visible strings use i18next — no hardcoded UI strings

### C2. File Organization
- Renderer business components use `PascalCase.tsx`; class-primary files use
  `PascalCase.ts`; hooks/functions use `camelCase.ts`; `packages/ui` and route
  files follow their documented kebab-case rules
- Test files use `*.test.ts(x)`, never `.spec.*`, alongside source or in
  `__tests__/`
- Import order follows simple-import-sort conventions

### C3. Type Safety
- No implicit narrowing conversions
- No `any` types where a proper type exists
- Magic numbers extracted as named constants (unless context already makes meaning
  clear)
- TypeScript strict mode respected

### C4. Const Correctness
- Unmodified variables declared with const
- Objects/arrays that should not be reassigned use const
- Readonly types used for function parameters where appropriate

### C5. Documentation Consistency
- Type names in code consistent with project documentation
- Value ranges in comments consistent with implementation

### C6. Public API Comments
- Public API comments accurately describe current behavior, parameters, return values
- Comments updated when corresponding API behavior changes
- JSDoc present on exported functions/classes where non-obvious

### C7. Accessibility
- Images have meaningful alt text (empty alt for decorative images)
- Form inputs have associated labels
- Interactive elements keyboard-navigable with semantic HTML
- ARIA attributes used correctly with the current component primitives

---

## Exclusion List

> Project rules override this exclusion list. If project rules have explicit requirements
> for an excluded issue type, that type is **not excluded** — review per project rules.

1. Pure style preferences within formatting tool scope (not required by project rules)
2. Formatting already handled by Oxfmt (indentation, whitespace, trailing commas, etc.)
3. Suggestions based on assumed future requirements, not current code
4. Code following project's existing style but not matching some external standard
5. Priority C issues in test code (unless project rules require otherwise)
6. "Better alternative" suggestions for existing stable, bug-free code
7. Missing guards in internal functions when callers provably guarantee the precondition
   (only applies to non-public-API code; verify by reading actual call sites)
