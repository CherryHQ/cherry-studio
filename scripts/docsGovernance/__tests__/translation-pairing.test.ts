import { describe, expect, it } from 'vitest'

import {
  blobHash,
  corpusPairAnchors,
  isInScope,
  pairAnchor,
  pairAnchorsFromPaths,
  pairPaths,
  parseManifest,
  parsePairingArgs,
  parseRecord,
  renderRecord,
  validatePairContent
} from '../translation-pairing'

const normalPair = (description: string, switcher: string, title: string, body = 'Text.'): string =>
  `---\ndescription: ${description}\nsources:\n  - src/main/foo\n---\n\n# ${title}\n\n${switcher}\n\n## Section\n\n${body}\n`

describe('translation pairing helpers', () => {
  it('computes Git blob hashes and normalizes pair arguments', () => {
    expect(blobHash(Buffer.from(''))).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
    expect(pairAnchor('.\\docs\\foo.zh.md')).toBe('docs/foo.md')
    expect(pairAnchor('docs/foo.i18n.yaml')).toBe('docs/foo.md')
    expect(pairAnchorsFromPaths(['docs/foo.zh.md', 'docs/foo.i18n.yaml', 'src/foo.ts'])).toEqual(['docs/foo.md'])
    expect(corpusPairAnchors(['.agents/notes', 'CONTRIBUTING.md'], [])).toEqual(['CONTRIBUTING.md'])
  })

  it('round-trips canonical sidecars', () => {
    const paths = pairPaths('docs/foo.md')
    const record = { sourceHash: '1'.repeat(40), zhHash: '2'.repeat(40) }
    expect(parseRecord(renderRecord(paths, record), paths)).toEqual(record)
  })

  it('validates CLI write and cached boundaries', () => {
    expect(parsePairingArgs(['--write', 'docs/foo.zh.md'])).toEqual({
      input: 'worktree',
      mode: 'write',
      scope: 'pairs',
      anchors: ['docs/foo.md']
    })
    expect(parsePairingArgs(['--cached', 'docs/foo.i18n.yaml'])).toEqual({
      input: 'index',
      mode: 'check',
      scope: 'pairs',
      anchors: ['docs/foo.md']
    })
    expect(parsePairingArgs(['--cached'])).toEqual({
      input: 'index',
      mode: 'check',
      scope: 'staged',
      anchors: []
    })
    expect(() => parsePairingArgs(['--write'])).toThrow('requires confirmed pair paths')
    expect(() => parsePairingArgs(['--write', 'docs/../../outside.md'])).toThrow('repo-relative paths')
    expect(() => parsePairingArgs(['--cached', 'docs/../outside.md'])).toThrow('repo-relative paths')
    expect(() => parsePairingArgs(['--write', '/tmp/outside.md'])).toThrow('repo-relative paths')
    expect(() => parsePairingArgs(['--write', 'C:\\outside.md'])).toThrow('repo-relative paths')
  })

  it('accepts translated descriptions with identical sources and structure', () => {
    const paths = pairPaths('docs/dev/i18n/README.md')
    const source = normalPair('Pairing rules', 'English | [中文](README.zh.md)', 'Pairing', '- One\n- Two')
    const zh = normalPair('配对规则', '[English](README.md) | 中文', '配对', '- 一\n- 二')
    expect(validatePairContent(paths, Buffer.from(source), Buffer.from(zh))).toEqual([])
  })

  it('rejects source and structural drift', () => {
    const paths = pairPaths('docs/dev/i18n/README.md')
    const source = normalPair('Pairing rules', 'English | [中文](README.zh.md)', 'Pairing', '- One\n- Two')
    const zh = normalPair('配对规则', '[English](README.md) | 中文', '配对', '- 一').replace(
      'src/main/foo',
      'src/main/bar'
    )
    expect(validatePairContent(paths, Buffer.from(source), Buffer.from(zh))).toEqual([
      'frontmatter "sources" must match exactly',
      expect.stringContaining('list structure')
    ])
  })

  it('requires fenced code blocks to be byte-identical', () => {
    const paths = pairPaths('docs/dev/i18n/README.md')
    const sourceBody = ['```ts', '// Keep this comment.', 'run()', '```'].join('\n')
    const zhBody = ['~~~ts', '// Keep this comment.', 'run()', '~~~'].join('\n')
    const source = normalPair('Pairing rules', 'English | [中文](README.zh.md)', 'Pairing', sourceBody)
    const zh = normalPair('配对规则', '[English](README.md) | 中文', '配对', zhBody)

    expect(validatePairContent(paths, Buffer.from(source), Buffer.from(zh))).toContainEqual(
      expect.stringContaining('code block')
    )
  })

  it('rejects matching non-switcher links to Chinese documents', () => {
    const paths = pairPaths('docs/dev/i18n/README.md')
    const body = '[Guide](../guide.zh.md)'
    const source = normalPair('Pairing rules', 'English | [中文](README.zh.md)', 'Pairing', body)
    const zh = normalPair('配对规则', '[English](README.md) | 中文', '配对', body)

    expect(validatePairContent(paths, Buffer.from(source), Buffer.from(zh))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('docs/dev/i18n/README.md: non-switcher link'),
        expect.stringContaining('docs/dev/i18n/README.zh.md: non-switcher link')
      ])
    )
  })

  it('rejects divergent reference-style link targets', () => {
    const paths = pairPaths('docs/dev/i18n/README.md')
    const source = normalPair(
      'Pairing rules',
      'English | [中文](README.zh.md)',
      'Pairing',
      '[Details][doc]\n\n[doc]: ../first.md'
    )
    const zh = normalPair('配对规则', '[English](README.md) | 中文', '配对', '[Details][doc]\n\n[doc]: ../second.md')

    expect(validatePairContent(paths, Buffer.from(source), Buffer.from(zh))).toContainEqual(
      expect.stringContaining('link target')
    )
  })

  it('rejects reference-style links to Chinese documents', () => {
    const paths = pairPaths('docs/dev/i18n/README.md')
    const body = '[Guide][doc]\n\n[doc]: ../guide.zh.md'
    const source = normalPair('Pairing rules', 'English | [中文](README.zh.md)', 'Pairing', body)
    const zh = normalPair('配对规则', '[English](README.md) | 中文', '配对', body)

    expect(validatePairContent(paths, Buffer.from(source), Buffer.from(zh))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('docs/dev/i18n/README.md: non-switcher link'),
        expect.stringContaining('docs/dev/i18n/README.zh.md: non-switcher link')
      ])
    )
  })

  it('validates root-only rollout manifests', () => {
    expect(parseManifest('{"roots":[".agents/notes","CONTRIBUTING.md"],"excluded":[]}')).toEqual({
      roots: ['.agents/notes', 'CONTRIBUTING.md'],
      excluded: []
    })
  })

  it('keeps proposed, implemented, and rejected notes in scope while exempting frozen archived notes', () => {
    const manifest = parseManifest('{"roots":[".agents/notes"],"excluded":[".agents/notes/AGENTS.md"]}')
    expect(isInScope('.agents/notes/proposed/architecture/2026-12-25-spec.md', manifest)).toBe(true)
    expect(isInScope('.agents/notes/implemented/process/2026-08-18-docs.md', manifest)).toBe(true)
    expect(isInScope('.agents/notes/rejected/feature/2026-12-01-no.md', manifest)).toBe(true)
    expect(isInScope('.agents/notes/archived/bug-fix/2026-11-01-old.md', manifest)).toBe(false)
  })
})
