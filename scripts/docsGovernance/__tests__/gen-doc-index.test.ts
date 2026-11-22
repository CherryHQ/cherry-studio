import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { afterEach, describe, expect, it } from 'vitest'

import { generateIndex, generateSourcesIndex, writeGeneratedIndexes } from '../gen-doc-index'

const tempDirs: string[] = []
const makeRepo = (files: Record<string, string>): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-index-'))
  tempDirs.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  return root
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('generateIndex', () => {
  it('uses the ordinary title fallback for a domain matching an inherited object member', () => {
    const root = makeRepo({
      'docs/dev/contrib/dev.md': '---\ndescription: Setup\n---\n\n# Setup\n',
      'docs/dev/i18n/README.md': '---\ndescription: Translation\n---\n\n# Translation\n',
      'docs/dev/references/constructor/README.md': '---\ndescription: Constructor contracts\n---\n\n# Constructor\n'
    })

    expect(generateIndex(root)).toContain('\n### Constructor\n')
  })

  it('lists every doc under its domain with title from H1 and description from frontmatter', () => {
    const root = makeRepo({
      'docs/dev/contrib/dev.md': '---\ndescription: Set up the environment\n---\n\n# Development Setup\n',
      'docs/dev/contrib/faq.md': '---\ndescription: Search by URL | title\n---\n\n# FAQ | Troubleshooting\n',
      'docs/dev/i18n/README.md':
        '---\ndescription: Documentation translation rules\n---\n\n# Bilingual Documentation\n',
      'docs/dev/references/ai/README.md':
        '---\ndescription: The AI pipeline\nsources:\n  - src\n---\n\n# AI Reference\n',
      'docs/dev/references/ai/tools.md': '---\ndescription: Tool registry\nsources:\n  - src\n---\n\n# Tool Registry\n',
      'docs/website/content/README.md': '# Public user guide\n',
      src: ''
    })
    const index = generateIndex(root)
    expect(index).toContain('[Contributing](../../CONTRIBUTING.md)')
    expect(index).not.toContain('Public user guide')
    expect(index).toContain('| [Development Setup](./contrib/dev.md) | Set up the environment |')
    expect(index).toContain('| [FAQ \\| Troubleshooting](./contrib/faq.md) | Search by URL \\| title |')
    expect(index).toContain('## Documentation Governance')
    expect(index).toContain('| [Bilingual Documentation](./i18n/README.md) | Documentation translation rules |')
    expect(index).toContain('### AI')
    expect(index).toContain('| [AI Reference](./references/ai/README.md) | The AI pipeline |')
    expect(index.indexOf('AI Reference')).toBeLessThan(index.indexOf('Tool Registry'))
  })

  it('generates a stable machine index of source prefixes', () => {
    const root = makeRepo({
      'docs/dev/contrib/process.md': '---\ndescription: Process\n---\n\n# Process\n',
      'docs/dev/references/data/README.md':
        '---\ndescription: Data\nsources:\n  - src/shared/data\n  - src/main/data\n---\n\n# Data\n',
      'src/main/data/file.ts': '',
      'src/shared/data/file.ts': ''
    })
    expect(JSON.parse(generateSourcesIndex(root))).toEqual({
      version: 1,
      documents: [
        {
          path: 'docs/dev/references/data/README.md',
          sources: ['src/main/data', 'src/shared/data']
        }
      ]
    })
  })

  it('is deterministic for the same tree', () => {
    const files = {
      'docs/dev/contrib/a.md': '---\ndescription: A\n---\n\n# A\n',
      'docs/dev/references/data/README.md': '---\ndescription: Data\n---\n\n# Data\n'
    }
    expect(generateIndex(makeRepo(files))).toBe(generateIndex(makeRepo(files)))
  })

  it('restores the human index when the machine index cannot be replaced', () => {
    const root = makeRepo({
      'docs/dev/README.md': 'original index\n',
      'docs/dev/contrib/dev.md': '---\ndescription: Setup\n---\n\n# Setup\n',
      'docs/dev/i18n/README.md': '---\ndescription: Translation\n---\n\n# Translation\n',
      'docs/dev/references/data/README.md': '---\ndescription: Data\n---\n\n# Data\n'
    })
    fs.mkdirSync(path.join(root, 'docs/dev/sources-index.json'))

    expect(() => writeGeneratedIndexes(root)).toThrow()
    expect(fs.readFileSync(path.join(root, 'docs/dev/README.md'), 'utf8')).toBe('original index\n')
    expect(fs.statSync(path.join(root, 'docs/dev/sources-index.json')).isDirectory()).toBe(true)
  })
})
