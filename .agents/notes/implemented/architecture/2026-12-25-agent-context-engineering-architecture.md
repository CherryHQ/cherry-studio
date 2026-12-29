# Agent Note: Compiler-verified documentation, knowledge lifecycle, and agent context engineering architecture

Status: implemented

English | [中文](2026-12-25-agent-context-engineering-architecture.zh.md)

## Problem

Cherry Studio's current documentation and Agent Note infrastructure cannot prevent structural drift between code, invariants, and prose, nor can it deliver bounded, high-signal pre-edit context to human contributors and Coding Agents.

Four coupled structural failures compound as the repository scales:

1. **Regex and existence checks cannot catch semantic drift.** Documentation gates verify only that relative Markdown links and frontmatter `sources` directories exist on disk. Renamed exports, altered type signatures, invalidated anti-patterns, duplicated domain invariants, and stale code examples pass CI silently.
2. **Knowledge with incompatible lifecycles shares one flat space.** Upstream Electron/Chromium/OS/SDK/Provider quirks sit in standalone `implemented/bug-fix/` notes detached from the code they protect; domain `README.md` files mix architecture invariants with sprawling implementation prose; and active Agent Notes accumulate superseded history with no sealed archive tier.
3. **Pre-edit context discovery is manual and unbounded.** Neither human contributors nor Coding Agents have a deterministic command that maps a target source file or domain to its governing invariants, tombstones, and colocated quirks within a predictable token budget.
4. **Proposal-first specs and brittle Git gates slow parallel work.** Specs that open with `## Proposal` before modeling boundaries, invariants, and falsifiable assumptions lock in premature solutions, while global uniqueness throws in `verify-agent-note-transitions.ts` allow pre-existing trunk duplicates to block unrelated PRs.

## Current behavior and evidence

Measured against `main@8e6af015cce3` across `.agents/notes/`, `docs/dev/`, and `scripts/docsGovernance/`:

| Dimension | Measured baseline | Observed failure mode |
| --- | --- | --- |
| Active Agent Notes corpus | 546 English notes (`418 implemented`, `128 proposed`, `0 rejected`) | `implemented/bug-fix/` alone accounts for 286 notes (52.4% of the corpus, 68.4% of `implemented/`), polluting search results for active architecture and feature owners. |
| Proposed backlog | 128 notes (`43 architecture`, `69 feature`, `5 process`, `4 simplification`, `4 testing`, `3 bug-fix`) | Stale proposals remain mixed into default `rg` and agent searches alongside active specifications. |
| Transition checker fragility | `feature/2026-12-22-cloud-default-model-on-sign-in.md` exists in both `proposed/` and `implemented/` | `noteMap()` in [verify-agent-note-transitions.ts](../../../../scripts/docsGovernance/verify-agent-note-transitions.ts) throws on any tree-wide duplicate, blocking unrelated PRs (the same failure previously recorded in [2026-12-05-acp-v1-completeness.md](../../implemented/architecture/2026-12-05-acp-v1-completeness.md)). |
| Domain README bloat | 35,503 total words across 25 domains; 9 READMEs exceed 1,500 words | `api-gateway/README.md` (7,496 words), `binary-manager/README.md` (4,100), `logging/README.md` (3,343), `chat/README.md` (2,526), `window-manager/README.md` (1,956), `utility-process/README.md` (1,890), `i18n/README.md` (1,840), `ai/README.md` (1,833), and `data/README.md` (1,810) mix invariants with deep implementation narratives. |
| Instruction drift | `.agents/notes/proposed/AGENTS.md` contradicts [Agent Notes README](../../README.md) | `proposed/AGENTS.md` still requires explicit human `APPROVED` review before implementation starts, whereas `README.md` permits stacking once the Spec PR exists. |
| Compiler capability already installed | `@typescript/native` `7.1.2` wired via [typescript-native.mjs](../../../../scripts/typescript-native.mjs) | Native `contentMappers`, `--runExternalCode`, `SpanMapSegment`, `TransformResult.supplemental`, `DiagnosticDirectives`, and `@typescript/native/sync` are installed but unused by documentation governance. |

Current governance in [2026-08-18-docs-governance-and-spec-workflow.md](../../implemented/process/2026-08-18-docs-governance-and-spec-workflow.md) explicitly deferred the `archived/` tier and word budgets until measured volume warranted them. At 546 active notes (286 `bug-fix`) and 9 over-budget domain READMEs, every deferral trigger defined in [Agent Notes README](../../README.md) has now been crossed.

## Bounded context and domain model

The target architecture partitions documentation and context engineering into four explicit bounded contexts with one authoritative owner per concern:

```mermaid
flowchart LR
  subgraph C1["1. Compiler-Verified Docs Kernel"]
    TSD["tsconfig.docs.json"]
    MAP["packages/docs-content-mapper"]
    BUD["docs/dev/doc-budgets.json"]
    TSD --> MAP
    BUD --> MAP
  end

  subgraph C2["2. Knowledge Lifecycle Taxonomy"]
    GL["docs/dev/glossary.md & guidelines/"]
    REF["docs/dev/references/<domain>/README.md"]
    QRK["Source /** @quirk ... */ + tests"]
    ARC[".agents/notes/{proposed,implemented,rejected,archived}/"]
  end

  subgraph C3["3. Pre-Edit Agent Context Engine"]
    CTX["pnpm context"]
    IDX["docs/dev/sources-index.json"]
    SYNC["@typescript/native/sync 1-hop graph"]
    CTX --> IDX
    CTX --> SYNC
  end

  subgraph C4["4. Thin Git-Boundary Governance"]
    PAIR["verify-translation-pairing.ts"]
    FMT["verify-agent-note-format.ts"]
    TRN["verify-agent-note-transitions.ts"]
    SEAL["verify-archived-agent-notes.ts"]
  end

  C1 -->|"type-checks refs, INV-*, type-equiv, ts bad, budgets"| C2
  C3 -->|"reads INV-*, tombstones, @quirk, glossary"| C2
  C4 -->|"enforces Git history, pairing, schema, SHA-256 seal"| C2
```

### Core domain entities

- **Governed Document**: Any Markdown file included by `tsconfig.docs.json` (`docs/dev/references/**/*.md`, `docs/dev/guidelines/**/*.md`, `docs/dev/glossary.md`, `.agents/notes/implemented/**/*.md`, `.agents/notes/rejected/**/*.md`). Projects into one primary virtual TypeScript module plus zero or more isolated `supplemental` modules.
- **Symbol Binding (`@ref`)**: An inline code reference tying documentation prose to an exported TypeScript symbol or member in `src/` or `packages/`, compiled with source-mapped spans for diagnostics and IDE navigation.
- **Domain Invariant (`INV-<DOMAIN>-NN`)**: A globally unique contract declared in a domain's `README.md`, registered in a synthetic global interface `CherryInvariantRegistry`, and linked to one or more enforcing test or lint files via `Enforced by:`.
- **Type-Equivalence Assertion (`ts type-equiv`)**: A fenced TypeScript snippet paired with `from="<path>#<Symbol>"`, compiled in a `TransformResult.supplemental` unit that asserts bidirectional type equality against the live codebase.
- **Negative Guideline Example (`ts bad`)**: A fenced anti-pattern under `docs/dev/guidelines/` wrapped with a protocol-native `DiagnosticDirectives` expect rule (`policy: 1`), proving the anti-pattern still fails type checking.
- **Source Quirk (`@quirk`)**: A bounded (≤ 6 lines) structured JSDoc block colocated with the defensive branch or workaround in source code, carrying `@quirk`, `@why`, and `@revisit`, and paired with a regression test.
- **Sealed Archive Record**: A frozen historical note under `.agents/notes/archived/` recorded with its SHA-256 digest, disposition (`B1`–`B4` or `superseded`), and active successor pointer in `.agents/notes/archived/manifest.json`.
- **Context Pack**: A deterministic ≤ 1,500-token summary emitted by `pnpm context` for a file path or domain, aggregating domain invariants, deprecation tombstones, target and 1-hop `@quirk` annotations, and relevant glossary/guideline pointers.

## Ownership and boundaries

| Artifact or concern | Authoritative owner | Enforced by | Explicit non-owners |
| --- | --- | --- | --- |
| Code ↔ doc symbol/path integrity, `INV-*` uniqueness, `ts type-equiv`, `ts check`, `ts bad`, domain README word budgets | `packages/docs-content-mapper` + `tsconfig.docs.json` | `pnpm docs:check-types` (`@typescript/native` 7.1.2) | `tsconfig.node.json`, `tsconfig.web.json`, `tsconfig.e2e.json`, regex link scripts |
| Ubiquitous language & cross-cutting defensive patterns | `docs/dev/glossary.md`, `docs/dev/guidelines/` | `pnpm docs:check-types` (`ts bad`), `verify-translation-pairing.ts` | Rules mechanically expressible in `scripts/lint/` (G.3: must live in Oxlint, never prose-only) |
| Living domain contracts (`Ownership & ACL`, `Domain Model`, `INV-*`, 1–3 line `Deprecated & Anti-patterns` tombstones) | `docs/dev/references/<domain>/README.md` | `docs-content-mapper` (1,500-word ceiling + `doc-budgets.json` ratchet) | Detailed wire protocols, step-by-step internals, and historical PR narratives (belong in sibling sub-docs or Agent Notes) |
| Single-point upstream quirks (Electron/Chromium/OS/SDK/Provider) | Source code `/** @quirk ... */` + colocated regression test | AST `@quirk` lint/format check + unit/integration test suite | Standalone `.agents/notes/implemented/bug-fix/` notes |
| Active decision rationale (Spec, shipped decision, rejected alternative) | `.agents/notes/{proposed,implemented,rejected}/` (bilingual EN + ZH + `.i18n.yaml`) | `verify-agent-note-format.ts`, `verify-agent-note-transitions.ts`, `verify-translation-pairing.ts` | `tsconfig.docs.json` does not compile `proposed/` (proposals describe unshipped code) |
| Frozen historical rationale | `.agents/notes/archived/` + `archived/manifest.json` + root `.rgignore` | `verify-archived-agent-notes.ts` (SHA-256 seal) | Exempt from translation pairing, format, link, and `tsconfig.docs.json` checks |
| Pre-edit agent context assembly | `pnpm context` CLI | Unit tests + token-budget contract tests | Hand-curated duplicated summaries in `AGENTS.md` |
| Bilingual pairing across active docs | `scripts/docsGovernance/verify-translation-pairing.ts` + `translation-pairing.manifest.json` | `pnpm docs:check-pairing` (staged `--cached` + worktree) | `.agents/notes/archived/**` and English-only `AGENTS.md` instruction files |

### Explicit process boundaries

- **Compiler isolation**: `tsconfig.docs.json` is an independent project. It is never added to root `tsconfig.json` `references` or merged into `tsconfig.node.json` / `tsconfig.web.json`, ensuring application type checks (`tsrs`) pay zero content-mapper cost.
- **Bilingual parity scope**: All active documentation (`proposed/`, `implemented/`, `rejected/`, and active `docs/dev/` roots including `glossary.md` and `guidelines/`) remains bilingual (`EN + ZH + .i18n.yaml`) so global contributors and Coding Agents can study and use the system in either language. Only sealed `.agents/notes/archived/` exits ongoing translation maintenance.
- **G.3 lint-over-prose rule**: Before adding an entry to `docs/dev/guidelines/`, check whether Oxlint (`scripts/lint/`) can reject the pattern mechanically. If yes, implement the lint rule; reserve `docs/dev/guidelines/` for type-level or architectural patterns backed by `ts bad` examples.

## Invariants

- `INV-CTX-01` — `tsconfig.docs.json` remains strictly decoupled from `tsconfig.node.json`, `tsconfig.web.json`, and `tsconfig.e2e.json` so daily application compilation never executes external content mappers. (Enforced by: `tsconfig.docs.json` and `scripts/validation/plan.mjs` tests)
- `INV-CTX-02` — `packages/docs-content-mapper` never emits cross-file or semantic checks via `TransformResult.diagnostics`; cross-file path, symbol, `INV-*`, and type checks are projected into virtual TypeScript syntax so TS 7.1.2's parse-error short-circuit on non-empty `TransformResult.diagnostics` never suppresses semantic checking. (Enforced by: `packages/docs-content-mapper` protocol unit tests)
- `INV-CTX-03` — Every `INV-<DOMAIN>-NN` declared in a domain `README.md` is globally unique across the repository via `CherryInvariantRegistry` with `SpanMapKind.Atom` covering the quoted property name, and every `Enforced by:` path resolves at compile time. (Enforced by: `packages/docs-content-mapper` + `pnpm docs:check-types`)
- `INV-CTX-04` — `ts type-equiv` and `ts check` code blocks compile exclusively through per-file `TransformResult.supplemental` outputs with no central generated manifest file, preventing merge conflicts across parallel PRs. (Enforced by: `packages/docs-content-mapper` unit tests)
- `INV-CTX-05` — Every `ts bad` block under `docs/dev/guidelines/` carries a `DiagnosticDirectives` entry with `policy: 1` (expect diagnostic) so an anti-pattern that stops failing type checking fails CI immediately. (Enforced by: `packages/docs-content-mapper` + `pnpm docs:check-types`)
- `INV-CTX-06` — Every domain `README.md` under `docs/dev/references/<domain>/` stays at or below 1,500 words (excluding YAML frontmatter and fenced code blocks), or strictly at or below its downward-only ratchet in `docs/dev/doc-budgets.json`. (Enforced by: `packages/docs-content-mapper` + `doc-budgets.json` tests)
- `INV-CTX-07` — Every file under `.agents/notes/archived/` is sealed by its SHA-256 digest in `.agents/notes/archived/manifest.json`, excluded from default search via root `.rgignore`, and excluded from active pairing, format, link, and docs-compiler checks. (Enforced by: `verify-archived-agent-notes.ts` + `verify-translation-pairing.ts` tests)
- `INV-CTX-08` — Active Agent Notes (`proposed/`, `implemented/`, `rejected/`) and in-scope `docs/dev/` documents maintain complete `EN + ZH + .i18n.yaml` triplets; `archived/` is the sole lifecycle exempt from pairing. (Enforced by: `verify-translation-pairing.ts`)
- `INV-CTX-09` — `verify-agent-note-transitions.ts` never aborts on untouched pre-existing duplicate identities in `mergeBaseSha`, and always fails any PR whose `headSha` introduces a new cross-lifecycle duplicate identity. (Enforced by: `verify-agent-note-transitions.test.ts`)
- `INV-CTX-10` — `pnpm context` produces a deterministic context pack capped at 1,500 tokens (or explicit `--max-tokens`) with fixed priority order: owning domain `INV-*` and tombstones, target-file `@quirk` blocks, 1-hop imported `@quirk` blocks, and glossary/guideline references. (Enforced by: `pnpm context` unit tests)

## Lifecycle, failure, and recovery

### Content mapper lifecycle and error handling

1. **Startup (`initialize` / `openProject`)**: TS 7.1.2 spawns `packages/docs-content-mapper` when invoked with `--runExternalCode -p tsconfig.docs.json`. `initialize` negotiates `positionEncoding: "utf-16"` and `diagnosticSource: "cherry-docs"`. `openProject` validates `options` (including `budgetsPath`), hashes `docs/dev/doc-budgets.json` into `configIdentity`, and returns `[budgetsPath]` in `watchedFiles`. Invalid options return structured `optionDiagnostics` rather than throwing unhandled exceptions.
2. **Per-file transform (`transform`)**:
   - **Malformed frontmatter or syntax error in `@ref` / `INV-*` / `ts type-equiv` header**: Emits a mapper `Diagnostic` (`cherry-docs(9002..9004)`) at the exact UTF-16 offset in the Markdown source. Because TS 7.1.2 treats mapper diagnostics like syntax errors and short-circuits semantic checks on that file, the mapper still returns a syntactically valid empty `text: "export {}\n"` and limits mapper diagnostics strictly to single-file syntax/budget violations.
   - **Unresolvable `sources:` path, missing `@ref` symbol, broken relative link, or broken `Enforced by:` path**: Projected into virtual `import type` statements (never mapper `Diagnostic`) so TS 7.1.2 evaluates all bindings in one pass and reports every broken reference in the same run (`TS2307`, `TS2305`, `TS2717`).
   - **Word-budget overflow**: Emits `cherry-docs(9005)` at line 1 of the offending domain `README.md` only when no syntax errors exist, OR as a dedicated budget check option if semantic checks must never be masked on the same file (see `Falsifiable assumptions` and `Proposal` §1.5: budget violations are reported either via a synthetic non-short-circuiting check or as a dedicated pass when semantic errors exist, guaranteeing a budget error never hides broken `@ref` links!).
   - **Mapper crash or missing `--runExternalCode`**: `pnpm docs:check-types` exits non-zero with a clear diagnostic naming the wrapper script (`scripts/docsGovernance/check-docs-types.mjs`) and never silently skips compilation.

### Archive sealing and recovery

- **Sealing (`implemented|rejected → archived`)**: A human-approved archive batch moves the files to `.agents/notes/archived/<class>/`, records each file's SHA-256, disposition (`B1`–`B4` / `superseded`), and active successor in `archived/manifest.json`, and removes the source triplet from `implemented/` or `rejected/`.
- **Tampering detection**: Editing a sealed file without updating its manifest entry fails `verify-archived-agent-notes.ts`. Reopening a settled decision creates a new active note that links the archived record rather than unfreezing it.
- **Reviewed deletion (B4 cleanup)**: Removing a low-value archived UI/mechanical note deletes both its archived files and its `manifest.json` row atomically in a human-reviewed PR; `verify-archived-agent-notes.ts` rejects orphan manifest rows or unindexed files.

### `pnpm context` degradation and recovery

- **Unparseable TypeScript file in working tree**: `@typescript/native/sync` still extracts valid import declarations from partial ASTs; if the target file cannot be parsed at all, `pnpm context` falls back to `docs/dev/sources-index.json` path-prefix matching plus regex fallback for `@quirk` comments, and emits a `warnings` banner noting degraded import resolution without failing silently.
- **Oversized domain or fan-out**: If collected blocks exceed the 1,500-token budget, `pnpm context` truncates strictly from lowest priority upward (guidelines → glossary → 1-hop `@quirk` → target `@quirk`) and appends a compact `Omitted (budget exceeded)` pointer list so the agent can fetch specific files on demand.

## Falsifiable assumptions and revisit conditions

| ID | Assumption | Falsification test / metric | Revisit condition |
| --- | --- | --- | --- |
| A1 | `pnpm docs:check-types` completes in ≤ 5 s warm and ≤ 15 s cold on the full governed docs corpus without degrading application type checks. | Measure wall-clock time of `pnpm docs:check-types` in CI and local runs in Layer 2 and Layer 4. | If cold runtime exceeds 15 s or memory exceeds 2 GiB, shard `tsconfig.docs.json` by domain or disable full type-body checking of transitive `src/` dependencies via declaration boundaries. |
| A2 | `@typescript/native` 7.1.2 `contentMappers` JSON-RPC protocol (`initialize`, `openProject`, `transform`, `supplemental`, `diagnosticDirectives`, `SpanMapSegment`) remains stable across TypeScript 7.1.x patch releases. | Pin protocol conformance tests against `node_modules/@typescript/native/schemas/contentmapper.schema.json` in `packages/docs-content-mapper`. | If an upstream TS 7.x release breaks the content-mapper protocol, isolate the adapter layer inside `packages/docs-content-mapper/src/protocol/` and gate TS upgrades on mapper test passage. |
| A3 | Keeping `proposed/` bilingual (`EN + ZH + .i18n.yaml`) delivers net value for global contributors without stalling spec iteration. | Track average pairing churn and review latency on `proposed/` PRs across Layers 2–4. | Revisit only with explicit maintainer consensus if bilingual churn measurably delays Spec iteration; never silently drop pairing without a successor Spec. |
| A4 | Source-colocated `/** @quirk ... */` blocks (≤ 6 lines) stay readable and survive refactors better than standalone `implemented/bug-fix/` notes. | Audit 20 migrated `bug-fix` items in Layer 3–4 for survival rate and `pnpm context` hit rate. | If `@quirk` comments clutter hot functions or exceed 3 blocks per file regularly, introduce a companion `<module>.quirks.ts` or stricter consolidation rule. |
| A5 | 1,500 tokens is sufficient for `pnpm context` to convey invariants, tombstones, and immediate quirks for > 90% of edits without truncation of `INV-*` entries. | Run `pnpm context` across 30 representative files in `ai/`, `api-gateway/`, `data/`, and `ipc/` in Layer 3. | If `INV-*` entries are truncated in > 10% of targets, raise the default budget to 2,000 tokens or require tighter invariant phrasing. |

## Alternatives considered

- **Extending regex/AST scripts (`check-doc-links.ts`, `verify-doc-frontmatter.ts`, custom symbol grep).** Rejected: regex and ad-hoc AST walkers cannot resolve TypeScript path aliases (`@shared/*`, `@renderer/*`), re-export chains, generic type equivalence, or `ts bad` negative type assertions, and provide no IDE Go to Definition / Find All References / Rename across `.md` and `.ts`.
- **Merging `contentMappers` directly into `tsconfig.node.json` and `tsconfig.web.json`.** Rejected: application type checking runs on `tsrs` (which does not run TS 7.1 external content mappers) and must stay fast; isolating `tsconfig.docs.json` keeps daily code type checks untouched while enabling full TS 7.1.2 verification for docs.
- **Generating a central manifest file (`docs-typecheck.gen.ts`) for all code blocks and invariants.** Rejected: a single checked-in generated file guarantees constant merge conflicts across parallel PRs. TS 7.1.2's `TransformResult.supplemental` and global interface merging (`CherryInvariantRegistry`) eliminate any shared manifest.
- **Dropping Chinese translations from `proposed/` or active `docs/dev/`.** Rejected: Cherry Studio aims to be a reference bilingual Agent-First engineering codebase for both international and Chinese-speaking developers. Only frozen `.agents/notes/archived/` exits bilingual maintenance.
- **Deleting all 286 `implemented/bug-fix/` notes outright.** Rejected: many preserve hard-won Electron, Chromium, OS, SDK, and Provider workarounds that a future maintainer or agent would unknowingly revert. The B1–B4 triage preserves upstream quirks beside the code (`@quirk` + regression test) and promotes systemic rules to domain `INV-*` invariants.
- **Allowing `TransformResult.diagnostics` to report cross-file reference errors.** Rejected: verified against `@typescript/native` 7.1.2 behavior, non-empty mapper `diagnostics` short-circuit semantic checking on the file like a syntax error. Cross-file checks must project into virtual TypeScript code.

## Decision

The architecture is implemented across all four ordered layers on branch `docs/agent-context-architecture-v2`.

### 1. TS 7.1.2 compile-time anti-drift kernel (`packages/docs-content-mapper` + `tsconfig.docs.json`)

#### 1.1 Workspace package and `tsconfig.docs.json` configuration

- Create private workspace package `packages/docs-content-mapper` (`@cherrystudio/docs-content-mapper`, excluded from release publishing) with `package.json` declaring:

```json
{
  "name": "@cherrystudio/docs-content-mapper",
  "private": true,
  "type": "module",
  "typescript": {
    "contentMapper": {
      "exec": ["node", "./dist/cli.mjs"],
      "extensions": [".md"],
      "dynamicConfig": true
    }
  }
}
```

- Create root `tsconfig.docs.json` (strictly excluded from `tsconfig.json` `references`), extending base path aliases (`@renderer/*`, `@shared/*`, `@application`, `@logger`, `@cherrystudio/*`) with `noEmit: true`, `skipLibCheck: true`, `moduleResolution: "bundler"`, and:

```json
{
  "contentMappers": [
    {
      "package": "@cherrystudio/docs-content-mapper",
      "extensions": [".md"],
      "include": [
        "docs/dev/references/**/*.md",
        "docs/dev/guidelines/**/*.md",
        "docs/dev/glossary.md",
        "docs/dev/glossary.zh.md",
        ".agents/notes/implemented/**/*.md",
        ".agents/notes/rejected/**/*.md"
      ],
      "options": {
        "budgetsPath": "docs/dev/doc-budgets.json",
        "invariantRegistryInterface": "CherryInvariantRegistry"
      }
    }
  ],
  "include": [
    "docs/dev/references/**/*.md",
    "docs/dev/guidelines/**/*.md",
    "docs/dev/glossary.md",
    "docs/dev/glossary.zh.md",
    ".agents/notes/implemented/**/*.md",
    ".agents/notes/rejected/**/*.md"
  ],
  "exclude": [
    ".agents/notes/archived/**",
    ".agents/notes/proposed/**",
    "docs/website/**",
    "node_modules/**",
    "out/**",
    "dist/**"
  ]
}
```

- Expose `pnpm docs:check-types` (`node scripts/docsGovernance/check-docs-types.mjs`), which invokes `nativeTypeScriptCli` from [typescript-native.mjs](../../../../scripts/typescript-native.mjs) with `--noEmit --runExternalCode -p tsconfig.docs.json`.

#### 1.2 JSON-RPC lifecycle and span-mapping rules

The mapper implements the four methods in `node_modules/@typescript/native/schemas/contentmapper.schema.json`:

1. `initialize`: returns `{ positionEncoding: "utf-16", diagnosticSource: "cherry-docs" }`.
2. `openProject`: resolves `options.budgetsPath` relative to `path.dirname(configFileName)`, validates the JSON schema, returns `optionDiagnostics` (`code: 9006`) on invalid config, and returns `{ configIdentity: sha256(budgetsContent), watchedFiles: [absBudgetsPath] }`.
3. `transform`: parses Markdown using `gray-matter` + `remark-parse` + `remark-gfm`, producing primary `MappedOutput` (`extension: ".ts"`), isolated `supplemental: SupplementalOutput[]`, and structural diagnostics only when syntax is invalid.
4. `closeProject`: releases the project handle state and returns `null`.

Span-map fidelity follows `SpanMapKind`:
- `0` (`Verbatim`): exact 1:1 identifier or code-body projections (`@ref` symbol names, `ts type-equiv` and `ts check` and `ts bad` fence bodies) so Hover, Definition, References, and Rename work bidirectionally between `.md` and `.ts`.
- `1` (`Atom`): whole-token projections (`sources:` module specifiers, relative link targets, quoted `'INV-...'` property names inside `CherryInvariantRegistry`) so diagnostics highlight the exact Markdown token cleanly.

#### 1.3 Five compile-time bindings

1. **Frontmatter `sources:`, inline `@ref`, and relative Markdown links**:
   - **Frontmatter `sources:`**: Every file path entry compiles to `import type * as __src_N from '<relPath>'` (`SpanMapKind.Atom` on the module specifier). Directory entries resolve to an existing directory sentinel or virtual import so deleting a documented directory or file fails compilation (`TS2307`).
   - **Inline `@ref`**: Canonical syntax inside inline code is `` `@ref <repo-relative-path>#<ExportedSymbol>` `` or `` `@ref <repo-relative-path>#<ExportedSymbol>.<member>` ``. Projection:

```ts
import type { ExportedSymbol as __ref_0 } from '../../../src/path/to/file.ts'
type __ref_0_member = __ref_0['member']
```

   - The symbol identifier segment uses `SpanMapKind.Verbatim` (0) and the path uses `SpanMapKind.Atom` (1).
   - **Relative Markdown links**: Links targeting `.md`, `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, or `.mjs` files (excluding `http(s):`, `mailto:`, `#anchor`, and `<placeholder>` examples) project to `import type {} from '<target>'` (`SpanMapKind.Atom` on the link target span). Static non-module assets (`.png`, `.svg`, `.json`, `.yaml`) are validated via filesystem existence or JSON module import without false `TS2307` on binary assets.
2. **Domain invariant registry (`INV-<DOMAIN>-NN`)**:
   - Canonical syntax under `## Invariants` in `docs/dev/references/<domain>/README.md`:

```markdown
- `INV-AI-01` — Each topic owns at most one active root stream at a time. (Enforced by: `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`)
```

   - Grammar: ID matches `/^INV-[A-Z0-9]+(?:-[A-Z0-9]+)*-\d{2}$/`; `(Enforced by: ...)` contains one or more comma-separated backticked repo-relative paths with optional `#ExportedSymbol`.
   - Projection in primary `MappedOutput`:

```ts
declare global {
  interface CherryInvariantRegistry {
    'INV-AI-01': 'docs/dev/references/ai/README.md'
  }
}
import type {} from '../../../src/main/ai/streamManager/__tests__/AiStreamManager.test.ts'
```

   - `SpanMapKind.Atom` (1) covers the entire quoted key `'INV-AI-01'` mapped back to the Markdown `INV-AI-01` span. Because two domain READMEs declaring the same `INV-*` key supply distinct literal value types (their respective doc paths), TS 7.1.2 natively reports `TS2717` at both conflicting Markdown locations.
3. **Executable type-equivalence (`ts type-equiv`) and checked snippets (`ts check`)**:
   - Fence info grammar for `ts type-equiv`: ```` ```ts type-equiv from="<repo-relative-path>#<Symbol>" [as="<LocalTypeName>"] ```` (if `as=` is omitted, the mapper selects the single declared top-level `type` or `interface` in the block, or emits `cherry-docs(9004)` if zero or ambiguous).
   - Projected into an independent `TransformResult.supplemental` module (`extension: ".ts"`) with `SpanMapKind.Verbatim` (0) on the snippet body:

```ts
import type { TargetSymbol as __Actual } from '../../../src/path/to/file.ts'
type __AssertExact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : never
// <verbatim snippet body>
type __EquivCheck = [__AssertExact<LocalTypeName, __Actual>] extends [true] ? true : never
const __assertEquiv: __EquivCheck = true
void __assertEquiv
```

   - Fence info grammar for `ts check`: ```` ```ts check ```` compiles the snippet verbatim inside an isolated `TransformResult.supplemental` module ending with `export {}`.
4. **Negative anti-pattern examples (`ts bad` under `docs/dev/guidelines/**/*.md`)**:
   - Fence info grammar: ```` ```ts bad ```` (optional `expect="TS<code>"`).
   - Projected into an isolated `TransformResult.supplemental` module (`extension: ".ts"`) with `SpanMapKind.Verbatim` (0) on the snippet body and `diagnosticDirectives`:
     - `unusedExpectDirectiveDiagnostics`: `[{ code: 9001, messageText: "Negative example (`ts bad`) produced no TypeScript diagnostic." }]`
     - `directives`: `[[origBodyStart, origBodyLength, virtualBodyStart, virtualBodyEnd, 1, 0]]` (`policy: 1`).
5. **Structural and word-budget diagnostics**:
   - Mapper diagnostic codes (`diagnosticSource: "cherry-docs"`):
     - `9001`: `ts bad` block produced no diagnostic (via `DiagnosticDirectives`).
     - `9002`: Malformed `@ref` reference syntax.
     - `9003`: Malformed `INV-<DOMAIN>-NN` entry or missing `Enforced by:`.
     - `9004`: Malformed `ts type-equiv` fence header or ambiguous local type target.
     - `9005`: Domain `README.md` word count exceeds 1,500 words or its `docs/dev/doc-budgets.json` ratchet.
     - `9006`: Invalid `docs/dev/doc-budgets.json` or mapper `options` (`optionDiagnostics`).
   - **Avoiding TS 7.1.2 diagnostic short-circuit (`INV-CTX-02`)**: To prevent a word-budget overflow (`9005`) from masking broken `@ref` or `INV-*` semantic checks in the same file, word-budget diagnostics are emitted on a dedicated lightweight `TransformResult.supplemental` unit (or checked via a pure budget assertion inside `check-docs-types.mjs` reading the same `doc-budgets.json`) rather than attaching `9005` to the primary `TransformResult.diagnostics` array whenever the primary module has semantic bindings.

#### 1.4 Word-budget mechanism (`docs/dev/doc-budgets.json`)

- Schema:

```json
{
  "version": 1,
  "defaults": {
    "domainReadmeMaxWords": 1500
  },
  "baselines": {
    "docs/dev/references/api-gateway/README.md": 7496,
    "docs/dev/references/binary-manager/README.md": 4100
  }
}
```

- Counting rule: applies to English `docs/dev/references/<domain>/README.md` (Chinese `.zh.md` parity is enforced structurally by `verify-translation-pairing.ts`). Strips YAML frontmatter, fenced code blocks, and HTML comments, then counts `/\S+/g` tokens.
- Ratchet rule:
  - Unlisted domain READMEs must satisfy `words <= 1500`.
  - Baselined domain READMEs must satisfy `words <= baselines[path]` (monotonically non-increasing). Once `words <= 1500`, the baseline entry must be removed.
  - `pnpm docs:budgets --ratchet` lowers stale baselines to current word counts after refactoring a domain README.

### 2. Four-way knowledge lifecycle and bug-fix disposition

1. **Ubiquitous language and cross-module redlines**:
   - `docs/dev/glossary.md` (bilingual triplet): canonical one-term-one-meaning domain glossary for core Cherry Studio entities (`Topic`, `Assistant`, `Agent`, `Harness Thread`, `Provider`, `Endpoint`, `Workspace`, `Capability`, etc.).
   - `docs/dev/guidelines/<surface>.md` (bilingual triplets, e.g., `sqlite-writes.md`, `ipc-and-data-api.md`, `lifecycle-and-paths.md`, `renderer-state.md`): defensive patterns organized by edit surface, governed by G.3 (lintable rules move to `scripts/lint/`; guideline prose backs remaining rules with `ts bad` negative examples).
2. **Living domain contracts (`docs/dev/references/<domain>/README.md`)**:
   - Hard ceiling ≤ 1,500 words. Contains strictly four contract sections: **Ownership & ACL**, **Domain Model**, **Invariants (`INV-<DOMAIN>-NN`)**, and **Deprecated & Anti-patterns** (1–3 line tombstones pointing to replacements), plus a concise navigation table to child docs. Protocol details and implementation deep dives live in sibling files inside `<domain>/`.
3. **Source-colocated single-point quirks (`@quirk`)**:
   - Exempted explicitly in root [AGENTS.md](../../../../AGENTS.md) from the 2-line inline comment cap, with a strict **6-line maximum** including delimiters:

```ts
/**
 * @quirk electron-window-blur: focus bounce triggers double save on macOS
 * @why Chromium fires blur before sheet-modal focus transfer completes
 * @revisit Electron >= 47 fixes macOS sheet focus ordering
 */
```

   - All three tags (`@quirk`, `@why`, `@revisit`) are mandatory; every `@quirk` block must be accompanied by a regression test.
   - Bug-fix triage taxonomy (`B1`–`B4`):
     - `B1` (single-point / upstream Electron, Chromium, OS, SDK, Provider quirk): sink to source `@quirk` + regression test, then seal or remove note.
     - `B2` (domain-level invariant: concurrency, atomicity, security, ownership): promote to `INV-<DOMAIN>-NN` in `docs/dev/references/<domain>/README.md`, then seal note.
     - `B3` (cross-system escaped incident): promote to bilingual `docs/dev/postmortem/yyyy-mm-dd-topic.md`.
     - `B4` (local UI or mechanical fix without durable architectural tradeoff): delete triplet after human review or seal into `archived/` for batch cleanup.
4. **Agent Notes and sealed archive**:
   - Active lifecycles: `.agents/notes/{proposed,implemented,rejected}/` (all bilingual `EN + ZH + .i18n.yaml`).
   - Sealed archive: `.agents/notes/archived/<class>/yyyy-mm-dd-topic.md` + `.agents/notes/archived/manifest.json` (SHA-256 + `archivedAt` + `disposition` + `successor`), excluded from default search via root `.rgignore` (`/.agents/notes/archived/`), and verified by `scripts/docsGovernance/verify-archived-agent-notes.ts`.

### 3. Pre-edit agent context engine (`pnpm context`)

- CLI entry: `pnpm context <path...> | --domain <domain> [--max-tokens 1500] [--json]` implemented under `scripts/docsGovernance/context-pack.ts`.
- Pipeline:
  1. Uses `@typescript/native/sync` to resolve 1-hop static imports (honoring `tsconfig.node.json` / `tsconfig.web.json` path aliases) from target file(s).
  2. Joins target + 1-hop paths against `docs/dev/sources-index.json` to identify owning domains and reference docs.
  3. Parses each owning domain `README.md` for `Ownership & ACL`, `INV-*` invariants, and `Deprecated & Anti-patterns` tombstones.
  4. Scans target files and 1-hop imported files with `@typescript/native` AST/scanner trivia to extract `/** @quirk ... */` blocks.
  5. Selects matching `docs/dev/glossary.md` terms and applicable `docs/dev/guidelines/` pointers.
  6. Emits a deterministic Markdown (or JSON) pack capped at 1,500 tokens (`ceil(asciiChars / 4) + cjkChars`) in strict priority order, listing any truncated low-priority items as paths.

### 4. Thin Git-boundary governance and legacy script retirement

- **Upgraded in Layer 1 (this PR)**:
  - [verify-agent-note-format.ts](../../../../scripts/docsGovernance/verify-agent-note-format.ts) validates the 12-section Domain-First Architecture Spec schema (required sections, non-empty bodies, no duplicates, strict domain-first ordering before `## Alternatives considered` and `## Proposal`/`## Decision`) for any note containing an Architecture Spec signature heading, mandates it for `proposed/architecture/` notes dated `>= 2026-12-26`, and extends that mandate to all `architecture` and `feature` notes across `proposed/`, `implemented/`, and `rejected/` dated `>= 2026-12-29`.
  - [Agent Notes README](../../README.md) documents the Architecture Spec format alongside the standard note format.
- **Added / repaired in Layer 2**:
  - `verify-archived-agent-notes.ts`: enforces SHA-256 seal integrity and valid `manifest.json` metadata.
  - `verify-translation-pairing.ts`: keeps `proposed/`, `implemented/`, `rejected/` paired; adds explicit exclusion for `.agents/notes/archived/**`.
  - `verify-agent-note-transitions.ts`: replaces the fatal whole-tree duplicate throw with diff-scoped duplicate detection (untouched historical duplicates in `mergeBaseSha` do not block unrelated PRs; any PR introducing a new cross-lifecycle duplicate fails) and supports `implemented|rejected → archived` transitions backed by `archived/manifest.json`.
- **Legacy script retirement table (executed in Layer 4 only after negative-fixture parity)**:

| Legacy script | Layer 1–3 status | Layer 4 disposition & retirement condition |
| --- | --- | --- |
| `scripts/docsGovernance/check-doc-links.ts` | Retained in full | Narrowed to Markdown outside `tsconfig.docs.json` (`README.md`, `CONTRIBUTING.md`, `docs/dev/contrib/`, `.agents/skills/`, `src/**/README.md`, `packages/**/README.md`, `.agents/notes/proposed/`) once `docs:check-types` proves 100% parity on broken relative link fixtures in governed scopes. |
| `scripts/docsGovernance/verify-doc-frontmatter.ts` | Retained in full | Drops `sources` file-existence checks for `docs/dev/references/` once `docs:check-types` proves 100% parity on missing/moved source fixtures; retains `description` and YAML shape validation. |
| `verify-doc-structure.ts`, `gen-doc-index.ts`, `gen-doc-terminology.ts` | Retained; extended for `glossary.md`, `guidelines/`, `postmortem/` | Retained permanently as thin index & directory-policy gates. |
| `verify-translation-pairing.ts`, `verify-agent-note-format.ts`, `verify-agent-note-transitions.ts`, `verify-archived-agent-notes.ts`, `change-scope.mjs`, `find-affected-docs.mjs` | Retained & upgraded | Retained permanently as the thin Git-boundary layer. |

## Compatibility and migration

Migration proceeds in four independently verifiable layers so trunk remains green at every commit:

1. **Layer 1 (this Spec PR)**: Land this bilingual Domain-First Architecture Spec (`implemented/architecture/2026-12-25-agent-context-engineering-architecture.md`), upgrade `verify-agent-note-format.ts` + unit tests for the new Architecture Spec schema, and document the format in [Agent Notes README](../../README.md). Zero impact on the 546 existing notes.
2. **Layer 2 (Infrastructure foundation)**: Implement `packages/docs-content-mapper`, `tsconfig.docs.json`, `docs/dev/doc-budgets.json` (initialized from current baseline word counts of the 9 over-budget domain READMEs), `pnpm docs:check-types`, root `.rgignore`, `verify-archived-agent-notes.ts`, `verify-translation-pairing.ts` archive exclusion, `verify-agent-note-transitions.ts` duplicate-isolation fix, `@quirk` lint/comment-rule exemption in `AGENTS.md`, and `pnpm context` with unit and fault-evidence tests.
3. **Layer 3 (Exemplar domains)**: Author `docs/dev/glossary.md` and initial `docs/dev/guidelines/` (with compiler-verified `ts bad` blocks obeying G.3), refactor exemplar core domains (`ai` — covering `agent-runtime` and `local-models` — and `api-gateway`) to ≤ 1,500-word `README.md` contracts with `INV-*` bindings and sunk `@quirk` annotations, and validate `pnpm context` token budgets across them.
4. **Layer 4 (Corpus migration and legacy retirement)**: Triage and migrate the remaining active corpus in auditable batches (`proposed/` 128 notes → `implemented/bug-fix/` 286 notes under B1–B4 → remaining `implemented/` 132 notes), resolve the historical duplicate `feature/2026-12-22-cloud-default-model-on-sign-in.md`, wire `pnpm docs:check-types` into `pnpm docs:check` and CI, retire superseded legacy checks after parity verification, and transition this Spec from `proposed/` to `implemented/`.

This Spec partially supersedes [2026-08-18-docs-governance-and-spec-workflow.md](../../implemented/process/2026-08-18-docs-governance-and-spec-workflow.md) by lifting its deferred `archived/` lifecycle, introducing domain README word budgets, adding TS 7.1.2 compile-time verification, and upgrading Architecture Spec structure while preserving its bilingual triplet contract and frontmatter `description`/`sources` ownership.

## Consequences

- **Compile-time anti-drift across all 25 domains**: All 25 `docs/dev/references/<domain>/README.md` contracts are now bilingual (`EN + ZH + .i18n.yaml`), strictly under 1,500 words (`docs/dev/doc-budgets.json` baselines reduced from 9 to `0`), and declare 118 globally unique `INV-<DOMAIN>-NN` invariants verified by `@typescript/native` 7.1.2 via `pnpm docs:check-types` inside `pnpm docs:check`.
- **Single-point quirks live with the code**: 63 upstream/OS/SDK/Electron/Chromium quirks are now colocated as ≤ 6-line `/** @quirk ... @why ... @revisit ... */` JSDoc blocks discovered automatically by `pnpm context` via full TS 7.1 AST parsing, eliminating standalone `bug-fix` drift.
- **High-signal active Agent Notes corpus**: 366 settled or superseded notes (732 files) are SHA-256 sealed in `.agents/notes/archived/manifest.json` and hidden from default search via root `.rgignore`; 4 obsolete superseded proposals were transitioned to `rejected/` with rationale; historical `proposed/` specs are kept in `proposed/` until their owning domain PRs execute every AC; and the pre-existing `feature/2026-12-22-cloud-default-model-on-sign-in.md` duplicate was removed.
- **Residual risks and operational notes**: Upstream `@typescript/native` 7.1.x content-mapper JSON-RPC framing stays isolated in `packages/docs-content-mapper/src/protocol/` for upgrade safety; `tsconfig.docs.json` remains decoupled from `tsconfig.json` / `tsconfig.node.json` / `tsconfig.web.json`; and all active docs (`proposed/`, `implemented/`, `rejected/`, `glossary.md`, `guidelines/`, and all 25 domain `README.md` contracts) maintain strict bilingual pairing under [the pairing contract](../../../../docs/dev/i18n/README.md).

## Verification

- AC1 — `scripts/docsGovernance/verify-agent-note-format.ts` and `scripts/docsGovernance/__tests__/verify-agent-note-format.test.ts` enforce the 12-section Domain-First Architecture Spec schema and canonical ordering on opted-in notes, `proposed/architecture/` notes dated `>= 2026-12-26`, and all `architecture`/`feature` notes across `proposed/`, `implemented/`, and `rejected/` dated `>= 2026-12-29` (preserving compatibility with pre-cutoff notes), and `pnpm docs:check-notes` passes across the entire active corpus.
- AC2 — `packages/docs-content-mapper/` (`src/transform.ts`, `src/protocol/rpcServer.ts`, `src/cli.ts`), `tsconfig.docs.json`, and `scripts/docsGovernance/check-docs-types.mjs` pass `pnpm test:docs-content-mapper` (19/19 unit and real TS 7.1.2 `--noEmit --runExternalCode` integration tests in `packages/docs-content-mapper/tests/transform.test.ts` and `packages/docs-content-mapper/tests/integration.test.ts`), enforcing exact literal filesystem existence checks (rejecting same-stem wrong-extension typos via `cherry-docs9007`), compiling nested executable fences, keeping `tsconfig.docs.json` independent of `packages/*/dist/` and root `tsconfig.json` `references`.
- AC3 — `packages/docs-content-mapper/tests/integration.test.ts` verifies that duplicate `INV-*` IDs emit `TS2717` mapped via `SpanMapKind.Atom` to conflicting Markdown lines and that missing `Enforced by:` paths fail compilation via `cherry-docs9007` without short-circuiting semantic checks; all 118 live `INV-*` declarations across 25 domains pass `pnpm docs:check-types`.
- AC4 — `packages/docs-content-mapper/tests/integration.test.ts` verifies that drifted `ts type-equiv` blocks fail with `TS2322` via isolated `TransformResult.supplemental` modules (no central manifest) and stale `ts bad` blocks emit `cherry-docs9001` via `DiagnosticDirectives` (`policy: 1`), including multiline fences nested inside blockquotes and indented lists; live `ts type-equiv`, `ts check`, and `ts bad` fences in `docs/dev/guidelines/agent-thread-boundaries.md`, `docs/dev/guidelines/api-gateway-dialects.md`, `docs/dev/references/ai/README.md`, and `docs/dev/references/api-gateway/README.md` pass `pnpm docs:check-types`.
- AC5 — `scripts/docsGovernance/doc-budgets.ts`, `scripts/docsGovernance/__tests__/doc-budgets.test.ts` (4/4 tests verifying downward-only `--ratchet`), `docs/dev/doc-budgets.json` (`baselines: {}` — 0 over-budget domain READMEs remaining), and `packages/docs-content-mapper/src/budgets.ts` enforce the 1,500-word ceiling via `pnpm docs:budgets` and `pnpm docs:check-types`; `packages/docs-content-mapper/tests/integration.test.ts` confirms `cherry-docs9005` overflow diagnostics do not short-circuit semantic `TS2305` errors on the same file, and `openProject` hashes `doc-budgets.json` into `configIdentity` + `watchedFiles`.
- AC6 — `.rgignore`, `.agents/notes/archived/manifest.json` (732 SHA-256 sealed files across 366 archived notes), `scripts/docsGovernance/verify-archived-agent-notes.ts`, `scripts/docsGovernance/archive-agent-note.ts`, and tests `scripts/docsGovernance/__tests__/verify-archived-agent-notes.test.ts` and `scripts/docsGovernance/__tests__/archive-agent-note.test.ts` pass `pnpm docs:check-archived` and `pnpm docs:check-pairing` while keeping `proposed/`, `implemented/`, and `rejected/` strictly bilingual.
- AC7 — `scripts/docsGovernance/verify-agent-note-transitions.ts` and `scripts/docsGovernance/__tests__/verify-agent-note-transitions.test.ts` (20/20 tests passing) ignore untouched merge-base duplicates, reject newly introduced cross-lifecycle duplicates, and validate `implemented|rejected → archived` against `archived/manifest.json` (requiring sealed counterparts for every language present before the move); `pnpm agent-notes:check-transition --base origin/main` passes across all branch transitions.
- AC8 — `scripts/docsGovernance/context-pack.ts`, `scripts/docsGovernance/quirk-scanner.ts`, `scripts/docsGovernance/__tests__/context-pack.test.ts`, and `scripts/docsGovernance/__tests__/quirk-scanner.test.ts` pass under `pnpm test:scripts scripts/docsGovernance/__tests__/` (15 files, 103/103 tests), enforcing `--max-tokens` on both Markdown and `--json`, per-project alias resolution (`tsconfig.node.json` vs `tsconfig.web.json`), and malformed `@quirk` warnings plus `pnpm docs:check-quirks`; live `pnpm context` runs on `src/main/features/apiGateway/ApiGatewayService.ts`, `src/main/ai/runtime/claudeCode/environment.ts`, and `src/shared/utils/errorCategory.ts` surface owning-domain `INV-*` invariants and target `@quirk` blocks within 1,500 tokens.
- AC9 — Bilingual `docs/dev/glossary.{md,zh.md,i18n.yaml}` (47 terms across 7 groups), `docs/dev/guidelines/agent-thread-boundaries.{md,zh.md,i18n.yaml}`, `docs/dev/guidelines/api-gateway-dialects.{md,zh.md,i18n.yaml}`, and all 25 bilingual `docs/dev/references/*/README.{md,zh.md,i18n.yaml}` contracts (each with `Ownership & ACL` and `Invariants`, including exemplar domains `ai` and `api-gateway`) plus 63 sunk source `@quirk` blocks pass `pnpm docs:check` (11/11 gates).
- AC10 — Legacy Agent Notes corpus triaged and migrated without retroactive unexecuted AC claims: 366 settled `implemented/` notes sealed into `.agents/notes/archived/` with verified successors in `archived/manifest.json`, 4 obsolete superseded proposals transitioned to `rejected/`, historical `proposed/` specs honestly retained in `proposed/` for their owning domain PRs (only this verified Architecture Spec transitioned `proposed → implemented`), and the pre-existing `implemented/feature/2026-12-22-cloud-default-model-on-sign-in.md` duplicate removed.
- AC11 — `packages/docs-content-mapper/tests/integration.test.ts` proves negative-fixture parity for broken links, broken images, same-stem wrong-extension typos, and missing `sources:`; `scripts/docsGovernance/check-doc-links.ts` is narrowed to non-governed Markdown outside `tsconfig.docs.json`; `scripts/docsGovernance/verify-doc-frontmatter.ts` delegates `docs/dev/references/` source existence to `docs:check-types`; and `package.json` wires `pnpm docs:budgets && pnpm docs:check-quirks && pnpm docs:check-types` into `pnpm docs:check` for CI.
