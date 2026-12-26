import * as fs from 'fs'
import * as path from 'path'

/**
 * Checks internal markdown links in Markdown files outside `tsconfig.docs.json`
 * (governed references, guidelines, glossary, implemented/rejected Agent Notes are
 * compile-checked by `pnpm docs:check-types`; pass `--all` to scan every file).
 */

const ROOT = path.resolve(__dirname, '../..')

export function isGovernedByDocsTypecheck(repoRelPath: string): boolean {
  const p = repoRelPath.replaceAll('\\', '/')
  return (
    p === 'docs/dev/glossary.md' ||
    p === 'docs/dev/glossary.zh.md' ||
    p.startsWith('docs/dev/references/') ||
    p.startsWith('docs/dev/guidelines/') ||
    p.startsWith('.agents/notes/implemented/') ||
    p.startsWith('.agents/notes/rejected/')
  )
}

// Markdown link pattern: [text](url) — exclude external URLs and anchors-only
const LINK_RE = /\[(?:[^\]]*)\]\(([^)]+)\)/g

interface BrokenLink {
  file: string
  line: number
  link: string
  resolvedPath: string
}

function findMarkdownFiles(dir: string): string[] {
  const results: string[] = []
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      // The website renderer validates its GitBook content separately.
      if (fullPath === path.join(ROOT, 'docs/website/content')) continue
      // Frozen sealed Agent Notes are immutable and exempt from active link maintenance.
      if (fullPath === path.join(ROOT, '.agents/notes/archived')) continue
      // Skip node_modules, .git, out, dist
      if (['node_modules', '.git', 'out', 'dist'].includes(entry.name)) continue
      results.push(...findMarkdownFiles(fullPath))
    } else if (entry.name.endsWith('.md')) {
      results.push(fullPath)
    }
  }
  return results
}

function isExternalLink(link: string): boolean {
  return link.startsWith('http://') || link.startsWith('https://') || link.startsWith('mailto:')
}

function isAnchorOnly(link: string): boolean {
  return link.startsWith('#')
}

function checkFile(filePath: string): BrokenLink[] {
  const broken: BrokenLink[] = []
  const content = fs.readFileSync(filePath, 'utf-8')
  const lines = content.split('\n')
  const dir = path.dirname(filePath)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let match: RegExpExecArray | null

    LINK_RE.lastIndex = 0
    while ((match = LINK_RE.exec(line)) !== null) {
      const rawLink = match[1]

      // Skip external links, anchors, special protocols, and placeholder links
      if (isExternalLink(rawLink) || isAnchorOnly(rawLink)) continue
      if (rawLink.includes('<') || rawLink.includes('>')) continue

      // Strip anchor fragment from link
      const linkPath = rawLink.split('#')[0]
      if (!linkPath) continue // Was just an anchor

      const resolved = path.resolve(dir, linkPath)

      if (!fs.existsSync(resolved)) {
        broken.push({
          file: path.relative(ROOT, filePath),
          line: i + 1,
          link: rawLink,
          resolvedPath: path.relative(ROOT, resolved)
        })
      }
    }
  }

  return broken
}

function main() {
  const includeGoverned = process.argv.includes('--all')
  const scanDirs = ['docs', 'src', 'packages', '.agents'].map((d) => path.join(ROOT, d)).filter((d) => fs.existsSync(d))

  let allFiles: string[] = []
  for (const dir of scanDirs) {
    allFiles.push(...findMarkdownFiles(dir))
  }

  // Also check root-level markdown files
  const rootMdFiles = fs.readdirSync(ROOT).filter((f) => f.endsWith('.md') && fs.statSync(path.join(ROOT, f)).isFile())
  allFiles.push(...rootMdFiles.map((f) => path.join(ROOT, f)))

  // Deduplicate and skip files already compile-checked by `pnpm docs:check-types` unless `--all` is passed.
  allFiles = [...new Set(allFiles)].filter(
    (file) => includeGoverned || !isGovernedByDocsTypecheck(path.relative(ROOT, file))
  )

  console.log(`Checking ${allFiles.length} markdown files for broken links...`)

  const allBroken: BrokenLink[] = []
  for (const file of allFiles) {
    allBroken.push(...checkFile(file))
  }

  if (allBroken.length === 0) {
    console.log('All links are valid.')
    process.exit(0)
  }

  console.error(`\nFound ${allBroken.length} broken link(s):\n`)
  for (const b of allBroken) {
    console.error(`  ${b.file}:${b.line}`)
    console.error(`    Link: ${b.link}`)
    console.error(`    Resolved to: ${b.resolvedPath}\n`)
  }

  process.exit(1)
}

main()
