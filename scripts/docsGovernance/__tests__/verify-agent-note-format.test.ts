import { describe, expect, it } from 'vitest'

import { checkAgentNote } from '../verify-agent-note-format'

const proposed = `# Agent Note: A decision

Status: proposed

English | [中文](2026-08-20-decision.zh.md)

## Problem

Problem.

## Proposal

Proposal.

## Alternatives considered

Alternative.

## Acceptance criteria

- AC1 — A user observes the promised result.
- AC2 — The failure case is rejected.

## Risks

Risk.
`

const implemented = proposed
  .replace('Status: proposed', 'Status: implemented')
  .replace('## Proposal\n\nProposal.', '## Decision\n\nDecision.')
  .replace('## Acceptance criteria', '## Verification')
  .replace('- AC1 — A user observes the promised result.', '- AC1 — `pnpm test`: catches the regression.')
  .replace('- AC2 — The failure case is rejected.', '- AC2 — Electron scenario: observes the result.')
  .replace('## Risks\n\nRisk.', '## Consequences\n\nConsequence.')

describe('checkAgentNote', () => {
  it('accepts a proposed note with observable AC IDs', () => {
    expect(
      checkAgentNote(
        '.agents/notes/proposed/feature/2026-08-20-decision.md',
        proposed
          .replace(
            'A user observes the promised result.',
            'A user observes the promised result. (verification: renderer)'
          )
          .replace('The failure case is rejected.', 'The failure case is rejected. (verification: unit)')
      )
    ).toEqual([])
  })

  it('rejects implementation tasks in place of AC IDs', () => {
    expect(
      checkAgentNote(
        '.agents/notes/proposed/feature/2026-08-20-decision.md',
        proposed.replace(
          '- AC1 — A user observes the promised result.\n- AC2 — The failure case is rejected.',
          '- Add a file.'
        )
      )
    ).toContain('Acceptance criteria must contain `- AC1 — <observable outcome>` entries')
  })

  it('requires a verification owner on current proposed notes', () => {
    expect(checkAgentNote('.agents/notes/proposed/feature/2026-08-20-decision.md', proposed)).toContain(
      'Acceptance criteria entries must match `- AC1 — <observable outcome> (verification: <owner>)`'
    )
  })

  it('requires rejection rationale for a rejected proposal', () => {
    const rejected = proposed
      .replace('Status: proposed', 'Status: rejected — no legitimate consumer')
      .replace(
        '## Acceptance criteria\n\n- AC1 — A user observes the promised result.\n- AC2 — The failure case is rejected.\n\n## Risks\n\nRisk.\n',
        ''
      )
    expect(checkAgentNote('.agents/notes/rejected/feature/2026-08-20-decision.md', rejected)).toContain(
      'missing required section ## Rejection rationale'
    )
  })

  it('ignores headings and acceptance criteria inside tilde fences', () => {
    const fenced = `# Agent Note: A decision

Status: proposed

English | [中文](2026-08-20-decision.zh.md)

## Problem

Problem.

~~~md
## Proposal

Proposal.

## Alternatives considered

Alternative.

## Acceptance criteria

- AC1 — Fake outcome. (verification: unit)

## Risks

Risk.
~~~
`

    expect(checkAgentNote('.agents/notes/proposed/feature/2026-08-20-decision.md', fenced)).toEqual(
      expect.arrayContaining([
        'missing required section ## Proposal',
        'missing required section ## Alternatives considered',
        'missing required section ## Acceptance criteria',
        'missing required section ## Risks',
        'Acceptance criteria must contain `- AC1 — <observable outcome>` entries'
      ])
    )
  })

  it('ignores acceptance criteria inside fenced examples', () => {
    const fencedCriterion = proposed.replace(
      '- AC1 — A user observes the promised result.\n- AC2 — The failure case is rejected.',
      '```md\n- AC1 — Fake outcome. (verification: unit)\n```'
    )

    expect(checkAgentNote('.agents/notes/proposed/feature/2026-08-20-decision.md', fencedCriterion)).toContain(
      'Acceptance criteria must contain `- AC1 — <observable outcome>` entries'
    )
  })

  it('ignores verification evidence inside fenced examples', () => {
    const fencedVerification = implemented.replace(
      '- AC1 — `pnpm test`: catches the regression.\n- AC2 — Electron scenario: observes the result.',
      '~~~md\n- AC1 — fake evidence\n~~~'
    )

    expect(checkAgentNote('.agents/notes/implemented/feature/2026-08-20-decision.md', fencedVerification)).toContain(
      'Verification must map AC IDs or a direct bug regression to actual evidence'
    )
  })

  it('ignores required sections and acceptance criteria inside HTML comments', () => {
    const commented = `# Agent Note: A decision

Status: proposed

English | [中文](2026-08-20-decision.zh.md)

## Problem

Problem.

<!--
## Proposal

Proposal.

## Alternatives considered

Alternative.

## Acceptance criteria

- AC1 — Fake outcome. (verification: unit)

## Risks

Risk.
-->
`

    expect(checkAgentNote('.agents/notes/proposed/feature/2026-08-20-decision.md', commented)).toEqual(
      expect.arrayContaining([
        'missing required section ## Proposal',
        'missing required section ## Alternatives considered',
        'missing required section ## Acceptance criteria',
        'missing required section ## Risks',
        'Acceptance criteria must contain `- AC1 — <observable outcome>` entries'
      ])
    )
  })

  it('does not treat an HTML comment marker inside a fence as a real comment', () => {
    const fencedCommentMarker = proposed
      .replace(
        'Problem.',
        `Problem.

\`\`\`html
<!-- literal example
\`\`\``
      )
      .replace('A user observes the promised result.', 'A user observes the promised result. (verification: renderer)')
      .replace('The failure case is rejected.', 'The failure case is rejected. (verification: unit)')

    expect(checkAgentNote('.agents/notes/proposed/feature/2026-08-20-decision.md', fencedCommentMarker)).toEqual([])
  })

  it('rejects malformed acceptance-criterion entries instead of dropping them', () => {
    const malformedCriterion = proposed
      .replace('A user observes the promised result.', 'A user observes the promised result. (verification: renderer)')
      .replace('- AC2 — The failure case is rejected.', '- AC2: The failure case is rejected. (verification: unit)')

    expect(checkAgentNote('.agents/notes/proposed/feature/2026-08-20-decision.md', malformedCriterion)).toContain(
      'Acceptance criteria entries must match `- AC1 — <observable outcome> (verification: <owner>)`'
    )
  })

  it('validates criteria from every acceptance-criteria section', () => {
    const duplicateSection = proposed
      .replace('A user observes the promised result.', 'A user observes the promised result. (verification: renderer)')
      .replace(
        '- AC2 — The failure case is rejected.',
        '## Acceptance criteria\n\n* AC2 — The failure case is rejected. (verification: unit)'
      )

    expect(checkAgentNote('.agents/notes/proposed/feature/2026-08-20-decision.md', duplicateSection)).toContain(
      'Acceptance criteria entries must match `- AC1 — <observable outcome> (verification: <owner>)`'
    )
  })

  it.each([
    ['asterisk', '* AC2 — The failure case is rejected. (verification: unit)'],
    ['plus', '+ AC2 — The failure case is rejected. (verification: unit)'],
    ['indented', '  - AC2 — The failure case is rejected. (verification: unit)'],
    ['ordered', '1. AC2 — The failure case is rejected. (verification: unit)'],
    ['quoted', '> - AC2 — The failure case is rejected. (verification: unit)'],
    ['formatted', '- **AC2** — The failure case is rejected. (verification: unit)'],
    ['unchecked task', '- [ ] AC2 — The failure case is rejected. (verification: unit)'],
    ['checked task', '- [x] AC2 — The failure case is rejected. (verification: unit)'],
    ['multiline', '- AC2 — The failure case is rejected.\n  (verification: unit)']
  ])('rejects an AC entry using an unsupported %s syntax variant', (_name, entry) => {
    const unsupportedMarker = proposed
      .replace('A user observes the promised result.', 'A user observes the promised result. (verification: renderer)')
      .replace('- AC2 — The failure case is rejected.', entry)

    expect(checkAgentNote('.agents/notes/proposed/feature/2026-08-20-decision.md', unsupportedMarker)).toContain(
      'Acceptance criteria entries must match `- AC1 — <observable outcome> (verification: <owner>)`'
    )
  })

  it('allows supporting prose and bullets that do not claim an acceptance-criterion ID', () => {
    const supportingContent = proposed
      .replace('A user observes the promised result.', 'A user observes the promised result. (verification: renderer)')
      .replace(
        'The failure case is rejected.',
        'The failure case is rejected. (verification: unit)\n  - Nested supporting context.\n- Top-level supporting context.'
      )
      .replace('## Risks', 'Supporting paragraph.\n\n## Risks')

    expect(checkAgentNote('.agents/notes/proposed/feature/2026-08-20-decision.md', supportingContent)).toEqual([])
  })
})

const architectureSpecProposed = `# Agent Note: Compiler-verified docs architecture

Status: proposed

English | [中文](2026-12-25-docs-arch.zh.md)

## Problem

Docs drift silently.

## Current behavior and evidence

Measured baseline evidence.

## Bounded context and domain model

Four bounded contexts.

## Ownership and boundaries

One owner per fact.

## Invariants

- INV-DOC-01 — No broken references.

## Lifecycle, failure, and recovery

Failure falls back safely.

## Falsifiable assumptions and revisit conditions

Revisit if compiler overhead exceeds 3s.

## Alternatives considered

Regex lint rules were rejected.

## Proposal

Adopt TypeScript 7.1 content mappers.

## Compatibility and migration

Roll out in four layers.

## Acceptance criteria

- AC1 — Mapper rejects broken source references. (verification: unit)
- AC2 — Docs gate stays green. (verification: docs gate)

## Risks

Upstream protocol changes.
`

const architectureSpecImplemented = architectureSpecProposed
  .replace('Status: proposed', 'Status: implemented')
  .replace(
    '## Proposal\n\nAdopt TypeScript 7.1 content mappers.',
    '## Decision\n\nAdopt TypeScript 7.1 content mappers.'
  )
  .replace(
    '## Acceptance criteria\n\n- AC1 — Mapper rejects broken source references. (verification: unit)\n- AC2 — Docs gate stays green. (verification: docs gate)\n\n## Risks\n\nUpstream protocol changes.',
    '## Consequences\n\nCompiler-verified docs gate runs in CI.\n\n## Verification\n\n- AC1 — `pnpm test:scripts`: verifies mapper diagnostics.\n- AC2 — `pnpm docs:check`: verifies corpus compliance.'
  )

const architectureSpecRejected = architectureSpecProposed
  .replace('Status: proposed', 'Status: rejected — superseded by simpler native check')
  .replace(
    '## Acceptance criteria\n\n- AC1 — Mapper rejects broken source references. (verification: unit)\n- AC2 — Docs gate stays green. (verification: docs gate)\n\n## Risks\n\nUpstream protocol changes.',
    '## Rejection rationale\n\nMaintenance cost outweighed benefits.'
  )

describe('checkAgentNote Architecture Spec schema', () => {
  it('accepts a proposed Architecture Spec with all twelve domain-first sections in order', () => {
    expect(
      checkAgentNote('.agents/notes/proposed/architecture/2026-12-25-docs-arch.md', architectureSpecProposed)
    ).toEqual([])
  })

  it('accepts an implemented Architecture Spec with or without optional retained context sections', () => {
    expect(
      checkAgentNote('.agents/notes/implemented/architecture/2026-12-25-docs-arch.md', architectureSpecImplemented)
    ).toEqual([])

    const compactImplemented = architectureSpecImplemented
      .replace('## Current behavior and evidence\n\nMeasured baseline evidence.\n\n', '')
      .replace('## Compatibility and migration\n\nRoll out in four layers.\n\n', '')

    expect(
      checkAgentNote('.agents/notes/implemented/architecture/2026-12-25-docs-arch.md', compactImplemented)
    ).toEqual([])
  })

  it('accepts a rejected Architecture Spec with domain sections and rejection rationale', () => {
    expect(
      checkAgentNote('.agents/notes/rejected/architecture/2026-12-25-docs-arch.md', architectureSpecRejected)
    ).toEqual([])
  })

  it('rejects a proposed Architecture Spec that places Proposal before domain sections', () => {
    const proposalFirst = architectureSpecProposed
      .replace('## Proposal\n\nAdopt TypeScript 7.1 content mappers.\n\n', '')
      .replace(
        '## Current behavior and evidence',
        '## Proposal\n\nAdopt TypeScript 7.1 content mappers.\n\n## Current behavior and evidence'
      )

    expect(checkAgentNote('.agents/notes/proposed/architecture/2026-12-25-docs-arch.md', proposalFirst)).toEqual(
      expect.arrayContaining([
        'section ## Current behavior and evidence must appear before ## Proposal in an Architecture Spec',
        'section ## Bounded context and domain model must appear before ## Proposal in an Architecture Spec',
        'section ## Invariants must appear before ## Proposal in an Architecture Spec'
      ])
    )
  })

  it('rejects a partial Architecture Spec that adds one signature section without the rest', () => {
    const partial = proposed
      .replace('A user observes the promised result.', 'A user observes the promised result. (verification: renderer)')
      .replace('The failure case is rejected.', 'The failure case is rejected. (verification: unit)')
      .replace('## Proposal', '## Invariants\n\nInvariant.\n\n## Proposal')

    expect(checkAgentNote('.agents/notes/proposed/feature/2026-08-20-decision.md', partial)).toEqual(
      expect.arrayContaining([
        'missing required section ## Current behavior and evidence',
        'missing required section ## Bounded context and domain model',
        'missing required section ## Ownership and boundaries',
        'missing required section ## Lifecycle, failure, and recovery',
        'missing required section ## Falsifiable assumptions and revisit conditions',
        'missing required section ## Compatibility and migration'
      ])
    )
  })

  it('rejects duplicate or empty Architecture Spec sections', () => {
    const invalid = architectureSpecProposed
      .replace('## Invariants\n\n- INV-DOC-01 — No broken references.', '## Invariants')
      .replace(
        '## Risks\n\nUpstream protocol changes.',
        '## Risks\n\nUpstream protocol changes.\n\n## Risks\n\nDuplicate risk.'
      )

    expect(checkAgentNote('.agents/notes/proposed/architecture/2026-12-25-docs-arch.md', invalid)).toEqual(
      expect.arrayContaining([
        'section ## Invariants must not be empty',
        'duplicate section ## Risks is not allowed in an Architecture Spec'
      ])
    )
  })

  it('requires Architecture Spec format for proposed architecture notes from the cutoff date onward', () => {
    const legacyProposed = proposed
      .replace('A user observes the promised result.', 'A user observes the promised result. (verification: renderer)')
      .replace('The failure case is rejected.', 'The failure case is rejected. (verification: unit)')

    expect(checkAgentNote('.agents/notes/proposed/architecture/2026-12-25-legacy.md', legacyProposed)).toEqual([])
    expect(checkAgentNote('.agents/notes/proposed/architecture/2026-12-26-new.md', legacyProposed)).toEqual(
      expect.arrayContaining([
        'missing required section ## Current behavior and evidence',
        'missing required section ## Bounded context and domain model',
        'missing required section ## Invariants',
        'missing required section ## Falsifiable assumptions and revisit conditions',
        'missing required section ## Compatibility and migration'
      ])
    )
  })

  it('requires Domain-First format for all architecture and feature notes from 2026-12-29 onward', () => {
    const legacyProposed = proposed
      .replace('A user observes the promised result.', 'A user observes the promised result. (verification: renderer)')
      .replace('The failure case is rejected.', 'The failure case is rejected. (verification: unit)')
    const legacyRejected = proposed
      .replace('Status: proposed', 'Status: rejected — superseded')
      .replace(
        '## Acceptance criteria\n\n- AC1 — A user observes the promised result.\n- AC2 — The failure case is rejected.\n\n## Risks\n\nRisk.\n',
        '## Rejection rationale\n\nSuperseded.\n'
      )

    expect(checkAgentNote('.agents/notes/proposed/feature/2026-12-28-legacy.md', legacyProposed)).toEqual([])
    expect(checkAgentNote('.agents/notes/implemented/feature/2026-12-28-legacy.md', implemented)).toEqual([])
    expect(checkAgentNote('.agents/notes/implemented/architecture/2026-12-28-legacy.md', implemented)).toEqual([])

    for (const target of [
      '.agents/notes/proposed/feature/2026-12-29-new.md',
      '.agents/notes/proposed/architecture/2026-12-29-new.md'
    ]) {
      expect(checkAgentNote(target, legacyProposed)).toEqual(
        expect.arrayContaining([
          'missing required section ## Current behavior and evidence',
          'missing required section ## Bounded context and domain model',
          'missing required section ## Ownership and boundaries',
          'missing required section ## Invariants',
          'missing required section ## Lifecycle, failure, and recovery',
          'missing required section ## Falsifiable assumptions and revisit conditions',
          'missing required section ## Compatibility and migration'
        ])
      )
    }

    for (const target of [
      '.agents/notes/implemented/feature/2026-12-29-new.md',
      '.agents/notes/implemented/architecture/2026-12-29-new.md'
    ]) {
      expect(checkAgentNote(target, implemented)).toEqual(
        expect.arrayContaining([
          'missing required section ## Bounded context and domain model',
          'missing required section ## Ownership and boundaries',
          'missing required section ## Invariants',
          'missing required section ## Lifecycle, failure, and recovery',
          'missing required section ## Falsifiable assumptions and revisit conditions'
        ])
      )
      expect(checkAgentNote(target, architectureSpecImplemented)).toEqual([])
    }

    expect(checkAgentNote('.agents/notes/rejected/feature/2026-12-29-new.md', legacyRejected)).toEqual(
      expect.arrayContaining([
        'missing required section ## Bounded context and domain model',
        'missing required section ## Ownership and boundaries',
        'missing required section ## Invariants',
        'missing required section ## Lifecycle, failure, and recovery',
        'missing required section ## Falsifiable assumptions and revisit conditions'
      ])
    )
    expect(checkAgentNote('.agents/notes/rejected/feature/2026-12-29-new.md', architectureSpecRejected)).toEqual([])

    expect(checkAgentNote('.agents/notes/implemented/bug-fix/2026-12-29-fix.md', implemented)).toEqual([])
    expect(checkAgentNote('.agents/notes/implemented/process/2026-12-29-policy.md', implemented)).toEqual([])
    expect(checkAgentNote('.agents/notes/implemented/testing/2026-12-29-harness.md', implemented)).toEqual([])
    expect(checkAgentNote('.agents/notes/implemented/simplification/2026-12-29-cleanup.md', implemented)).toEqual([])
  })

  it('rejects out-of-order optional sections in an implemented Architecture Spec', () => {
    const misordered = architectureSpecImplemented
      .replace('## Compatibility and migration\n\nRoll out in four layers.\n\n', '')
      .replace(
        '## Verification',
        '## Verification\n\n- AC1 — `pnpm test:scripts`: verifies mapper diagnostics.\n- AC2 — `pnpm docs:check`: verifies corpus compliance.\n\n## Compatibility and migration\n\nRoll out in four layers.'
      )
      .replace(
        '## Verification\n\n- AC1 — `pnpm test:scripts`: verifies mapper diagnostics.\n- AC2 — `pnpm docs:check`: verifies corpus compliance.\n\n## Compatibility and migration\n\nRoll out in four layers.\n\n- AC1 — `pnpm test:scripts`: verifies mapper diagnostics.\n- AC2 — `pnpm docs:check`: verifies corpus compliance.',
        '## Verification\n\n- AC1 — `pnpm test:scripts`: verifies mapper diagnostics.\n- AC2 — `pnpm docs:check`: verifies corpus compliance.\n\n## Compatibility and migration\n\nRoll out in four layers.'
      )

    expect(checkAgentNote('.agents/notes/implemented/architecture/2026-12-25-docs-arch.md', misordered)).toContain(
      'section ## Compatibility and migration must appear before ## Verification in an Architecture Spec'
    )
  })
})
