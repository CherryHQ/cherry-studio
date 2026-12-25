import * as fs from 'node:fs'
import * as path from 'node:path'

import matter from 'gray-matter'
import type { Code, Definition, Image, InlineCode, Link, Paragraph } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import type { Node, Parent } from 'unist'
import { visit } from 'unist-util-visit'

import { checkWordBudget, DEFAULT_BUDGETS, type DocBudgetsConfig } from './budgets'
import {
  CherryDocsCode,
  DiagnosticDirectivePolicy,
  SpanMapKind,
  type SpanMapKindValue,
  type SpanMapSegment,
  type SupplementalOutput,
  type TransformResult
} from './protocol/types'

export interface TransformContext {
  repoRoot: string
  fileName: string
  content: string
  budgets?: DocBudgetsConfig
  invariantRegistryInterface?: string
  /** Optional override for filesystem existence checks in tests. */
  fileExists?: (absPath: string) => boolean
  /** Optional override for directory checks in tests. */
  isDirectory?: (absPath: string) => boolean
}

const TS_OR_JS_MODULE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json)$/u
const EXTERNAL_OR_ANCHOR = /^(?:https?:|mailto:|file:|sidecar:|#|\?)/iu
const REF_PATTERN = /^@ref\s+([^\s#<>]+)#([A-Za-z_$][A-Za-z0-9_$]*)(?:\.([A-Za-z_$][A-Za-z0-9_$]*))?$/u
const INV_ID_PATTERN = /^INV-[A-Z0-9]+(?:-[A-Z0-9]+)*-\d{2}$/u
const TYPE_EQUIV_FROM_RE = /\bfrom="([^"#]+)#([A-Za-z_$][A-Za-z0-9_$]*)"/u
const TYPE_EQUIV_AS_RE = /\bas="([A-Za-z_$][A-Za-z0-9_$]*)"/u

const normalizeSlashes = (value: string): string => value.replaceAll('\\', '/')

const isGovernedMarkdownRelPath = (repoRel: string): boolean => {
  const p = normalizeSlashes(repoRel)
  if (p.startsWith('.agents/notes/archived/') || p.startsWith('.agents/notes/proposed/')) return false
  if (p.startsWith('docs/website/')) return false
  return (
    p === 'docs/dev/glossary.md' ||
    p === 'docs/dev/glossary.zh.md' ||
    p.startsWith('docs/dev/references/') ||
    p.startsWith('docs/dev/guidelines/') ||
    p.startsWith('.agents/notes/implemented/') ||
    p.startsWith('.agents/notes/rejected/')
  )
}

const toRelativeModuleSpecifier = (fromDir: string, absTarget: string): string => {
  const rel = normalizeSlashes(path.relative(fromDir, absTarget))
  return rel.startsWith('.') ? rel : `./${rel}`
}

class VirtualBuilder {
  private chunks: string[] = []
  private length = 0
  private segments: SpanMapSegment[] = []
  private readonly originalLength: number
  private readonly originalText: string

  constructor(originalText: string) {
    this.originalText = originalText
    this.originalLength = originalText.length
  }

  append(text: string): void {
    this.chunks.push(text)
    this.length += text.length
  }

  appendMapped(virtualText: string, originalStart: number, originalLen: number, kind: SpanMapKindValue): void {
    const virtualStart = this.length
    this.chunks.push(virtualText)
    this.length += virtualText.length

    if (
      originalStart < 0 ||
      originalLen < 0 ||
      originalStart + originalLen > this.originalLength ||
      virtualText.length === 0
    ) {
      return
    }
    if (kind === SpanMapKind.Verbatim) {
      if (
        virtualText.length !== originalLen ||
        this.originalText.slice(originalStart, originalStart + originalLen) !== virtualText
      ) {
        return
      }
    }
    this.segments.push([virtualStart, virtualText.length, originalStart, originalLen, kind])
  }

  build(): { text: string; mappings: SpanMapSegment[] } {
    return { text: this.chunks.join(''), mappings: this.segments }
  }
}

/**
 * Creates a non-short-circuiting supplemental diagnostic via protocol-native DiagnosticDirectives (policy: 1).
 * Because TransformResult.diagnostics stays empty, TS 7.1.2 never short-circuits semantic checks (INV-CTX-02).
 */
function makeDirectiveDiagnosticSupplemental(
  originalStart: number,
  originalLength: number,
  code: number,
  messageText: string,
  contentLength: number
): SupplementalOutput {
  const safeStart = Math.max(0, Math.min(originalStart, Math.max(0, contentLength - 1)))
  const safeLen = Math.max(1, Math.min(originalLength, Math.max(1, contentLength - safeStart)))
  const text = 'export {}\n'
  return {
    text,
    extension: '.ts',
    mappings: [[0, 6, safeStart, safeLen, SpanMapKind.Atom]],
    diagnosticDirectives: {
      unusedExpectDirectiveDiagnostics: [{ code, messageText }],
      directives: [[safeStart, safeLen, 0, text.length, DiagnosticDirectivePolicy.Expect, 0]]
    }
  }
}

function findFrontmatterSourceOffset(
  frontmatterText: string,
  sourceEntry: string,
  searchFrom: number
): { start: number; length: number; nextFrom: number } {
  const candidates = [JSON.stringify(sourceEntry), `'${sourceEntry}'`, sourceEntry]
  for (const candidate of candidates) {
    const idx = frontmatterText.indexOf(candidate, searchFrom)
    if (idx >= 0) {
      return { start: idx, length: candidate.length, nextFrom: idx + candidate.length }
    }
  }
  return { start: 0, length: Math.min(1, frontmatterText.length), nextFrom: searchFrom }
}

function visibleText(node: Node): string {
  if (node.type === 'text' || node.type === 'inlineCode') {
    return 'value' in node && typeof node.value === 'string' ? node.value : ''
  }
  if (!('children' in node)) return ''
  return (node as Parent).children.map(visibleText).join('')
}

function inferSingleTopLevelTypeName(snippet: string): string | null {
  const matches: string[] = []
  const re = /^(?:export\s+)?(?:type|interface)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gmu
  let m: RegExpExecArray | null
  while ((m = re.exec(snippet)) !== null) {
    if (m[1]) matches.push(m[1])
  }
  return matches.length === 1 ? matches[0] : null
}

interface MappedCodeLine {
  text: string
  origStart: number
  origLen: number
}

interface MappedCodeFence {
  headerEnd: number
  lines: MappedCodeLine[]
  bodyOrigStart: number
  bodyOrigEnd: number
}

function mapCodeFenceLines(originalContent: string, node: Code, bodyOffset: number): MappedCodeFence | null {
  const rawStart = node.position?.start.offset
  const rawEnd = node.position?.end.offset
  if (rawStart === undefined || rawEnd === undefined) return null
  const absStart = bodyOffset + rawStart
  const absEnd = bodyOffset + rawEnd
  const slice = originalContent.slice(absStart, absEnd)
  const firstNewline = slice.indexOf('\n')
  if (firstNewline < 0) return null

  const headerEnd = absStart + firstNewline
  const rawBodyStart = headerEnd + 1

  // Split raw body lines while preserving exact UTF-16 offsets in originalContent
  const rawLines: Array<{ text: string; start: number; end: number }> = []
  let cursor = rawBodyStart
  while (cursor <= absEnd) {
    const nlIdx = originalContent.indexOf('\n', cursor)
    const lineEnd = nlIdx >= 0 && nlIdx < absEnd ? nlIdx : absEnd
    const rawLine = originalContent.slice(cursor, lineEnd).replace(/\r$/u, '')
    rawLines.push({ text: rawLine, start: cursor, end: cursor + rawLine.length })
    if (nlIdx < 0 || nlIdx >= absEnd) break
    cursor = nlIdx + 1
  }

  // Strip closing fence line if present (e.g. ``` or > ``` or   ```)
  if (rawLines.length > 0 && /^\s*(?:>\s*)*(?:`{3,}|~{3,})\s*$/u.test(rawLines[rawLines.length - 1].text)) {
    rawLines.pop()
  }

  const codeLines = node.value === '' ? [] : node.value.split('\n')
  if (rawLines.length < codeLines.length) return null

  const mapped: MappedCodeLine[] = []
  let bodyOrigStart = -1
  let bodyOrigEnd = -1

  for (let i = 0; i < codeLines.length; i += 1) {
    const codeLine = codeLines[i]
    const raw = rawLines[i]
    if (codeLine.length === 0) {
      mapped.push({ text: '', origStart: raw.end, origLen: 0 })
      if (bodyOrigStart < 0) bodyOrigStart = raw.start
      bodyOrigEnd = Math.max(bodyOrigEnd, raw.end)
      continue
    }

    // Match codeLine directly at the end of the raw line (handles blockquote `> ` and list indentation prefixes)
    let matchIdx = -1
    if (raw.text.endsWith(codeLine)) {
      matchIdx = raw.text.length - codeLine.length
    } else {
      const prefixStripped = /^[\t >]*/u.exec(raw.text)?.[0].length ?? 0
      const idxAfterPrefix = raw.text.indexOf(codeLine, prefixStripped)
      if (idxAfterPrefix >= 0) {
        matchIdx = idxAfterPrefix
      } else {
        const anyIdx = raw.text.indexOf(codeLine)
        if (anyIdx >= 0) matchIdx = anyIdx
      }
    }
    if (matchIdx < 0) return null

    const origStart = raw.start + matchIdx
    const origLen = codeLine.length
    mapped.push({ text: codeLine, origStart, origLen })
    if (bodyOrigStart < 0) bodyOrigStart = origStart
    bodyOrigEnd = Math.max(bodyOrigEnd, origStart + origLen)
  }

  if (bodyOrigStart < 0) {
    bodyOrigStart = rawBodyStart
    bodyOrigEnd = Math.min(absEnd, rawBodyStart + 1)
  }

  return { headerEnd, lines: mapped, bodyOrigStart, bodyOrigEnd }
}

function appendMappedCodeLines(builder: VirtualBuilder, lines: MappedCodeLine[]): number {
  let virtualLen = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.origLen > 0) {
      builder.appendMapped(line.text, line.origStart, line.origLen, SpanMapKind.Verbatim)
      virtualLen += line.text.length
    }
    if (i < lines.length - 1) {
      builder.append('\n')
      virtualLen += 1
    }
  }
  return virtualLen
}

export function transformMarkdown(ctx: TransformContext): TransformResult {
  const repoRoot = path.resolve(ctx.repoRoot)
  const absFile = path.resolve(ctx.fileName)
  const docDir = path.dirname(absFile)
  const repoRelPath = normalizeSlashes(path.relative(repoRoot, absFile))
  const isChineseCounterpart = repoRelPath.endsWith('.zh.md')
  const budgets = ctx.budgets ?? DEFAULT_BUDGETS
  const registryInterface = ctx.invariantRegistryInterface ?? 'CherryInvariantRegistry'
  const exists = ctx.fileExists ?? ((p: string) => fs.existsSync(p))

  const parsedMatter = matter(ctx.content)
  const body = parsedMatter.content
  const bodyOffset = ctx.content.endsWith(body) ? ctx.content.length - body.length : 0
  const frontmatterRaw = ctx.content.slice(0, bodyOffset)

  const builder = new VirtualBuilder(ctx.content)
  const supplemental: SupplementalOutput[] = []
  let importCounter = 0

  const emitModuleImport = (
    specifier: string,
    origStart: number,
    origLen: number,
    symbol?: { name: string; origStart: number; origLen: number },
    member?: { name: string; origStart: number; origLen: number }
  ): void => {
    const id = importCounter++
    const quoted = JSON.stringify(specifier)
    if (symbol) {
      builder.append('import type { ')
      builder.appendMapped(symbol.name, symbol.origStart, symbol.origLen, SpanMapKind.Verbatim)
      builder.append(` as __sym_${id} } from `)
      builder.appendMapped(quoted, origStart, origLen, SpanMapKind.Atom)
      builder.append('\n')
      if (member) {
        builder.append(`type __mem_${id} = __sym_${id}[`)
        builder.appendMapped(JSON.stringify(member.name), member.origStart, member.origLen, SpanMapKind.Atom)
        builder.append(']\n')
      }
    } else {
      builder.append('import type {} from ')
      builder.appendMapped(quoted, origStart, origLen, SpanMapKind.Atom)
      builder.append('\n')
    }
  }

  // 1. Frontmatter `sources:` bindings
  const frontmatterData = parsedMatter.data as Record<string, unknown>
  if (Array.isArray(frontmatterData.sources)) {
    let searchCursor = 0
    for (const rawEntry of frontmatterData.sources) {
      if (typeof rawEntry !== 'string' || rawEntry.trim() === '') continue
      const entry = rawEntry.trim()
      const loc = findFrontmatterSourceOffset(frontmatterRaw, entry, searchCursor)
      searchCursor = loc.nextFrom

      const normalized = normalizeSlashes(entry).replace(/\/$/u, '')
      const isUnsafe = path.isAbsolute(normalized) || normalized.split('/').includes('..')
      const absTarget = path.resolve(repoRoot, normalized)

      if (!isUnsafe && exists(absTarget)) {
        const id = importCounter++
        builder.append(`declare const __src_path_${id}: ${JSON.stringify(entry)}\nvoid __src_path_${id}\n`)
      } else {
        // Emit an explicit non-short-circuiting missing-path diagnostic instead of a virtual import,
        // so bundler extension fallback (e.g. `.js` -> `.ts`) can never mask a missing literal path.
        supplemental.push(
          makeDirectiveDiagnosticSupplemental(
            loc.start,
            loc.length,
            CherryDocsCode.MissingPath,
            isUnsafe
              ? `Frontmatter source path must be repo-relative without '..': ${JSON.stringify(entry)}`
              : `Frontmatter source path does not exist: ${JSON.stringify(entry)}`,
            ctx.content.length
          )
        )
      }
    }
  }

  const tree = unified().use(remarkParse).use(remarkGfm).parse(body)

  // 2. Inline `@ref path#Symbol[.member]` bindings
  visit(tree, 'inlineCode', (node: InlineCode) => {
    const val = node.value.trim()
    if (!val.startsWith('@ref ')) return
    if (val.includes('<') || val.includes('>')) return

    const nodeStart = node.position?.start.offset
    const nodeEnd = node.position?.end.offset
    if (nodeStart === undefined || nodeEnd === undefined) return
    const absNodeStart = bodyOffset + nodeStart
    const absNodeEnd = bodyOffset + nodeEnd
    const rawNode = ctx.content.slice(absNodeStart, absNodeEnd)

    const match = REF_PATTERN.exec(val)
    if (!match?.[1] || !match[2]) {
      supplemental.push(
        makeDirectiveDiagnosticSupplemental(
          absNodeStart,
          absNodeEnd - absNodeStart,
          CherryDocsCode.MalformedRef,
          `Malformed @ref syntax: ${JSON.stringify(val)}. Expected \`@ref <repo-relative-path>#<ExportedSymbol>[.<member>]\`.`,
          ctx.content.length
        )
      )
      return
    }

    const [, targetPath, symbolName, memberName] = match
    const normalizedTarget = normalizeSlashes(targetPath)
    const isUnsafeTarget = path.isAbsolute(normalizedTarget) || normalizedTarget.split('/').includes('..')
    const absTarget = path.resolve(repoRoot, normalizedTarget)
    const spec = toRelativeModuleSpecifier(docDir, absTarget)

    const pathOffsetInNode = rawNode.indexOf(targetPath)
    const symOffsetInNode = rawNode.indexOf(symbolName, Math.max(0, pathOffsetInNode + targetPath.length))
    const pathStart = pathOffsetInNode >= 0 ? absNodeStart + pathOffsetInNode : absNodeStart
    const symStart = symOffsetInNode >= 0 ? absNodeStart + symOffsetInNode : absNodeStart

    if (isUnsafeTarget || !exists(absTarget)) {
      supplemental.push(
        makeDirectiveDiagnosticSupplemental(
          pathStart,
          targetPath.length,
          CherryDocsCode.MissingPath,
          `@ref target path does not exist: ${JSON.stringify(targetPath)}`,
          ctx.content.length
        )
      )
      return
    }

    let memberInfo: { name: string; origStart: number; origLen: number } | undefined
    if (memberName) {
      const memOffset = rawNode.indexOf(memberName, Math.max(0, symOffsetInNode + symbolName.length))
      memberInfo = {
        name: memberName,
        origStart: memOffset >= 0 ? absNodeStart + memOffset : absNodeStart,
        origLen: memberName.length
      }
    }

    emitModuleImport(
      spec,
      pathStart,
      targetPath.length,
      { name: symbolName, origStart: symStart, origLen: symbolName.length },
      memberInfo
    )
  })

  // 3. Relative Markdown links (`link` and `definition` AST nodes)
  const checkLinkTarget = (rawUrl: string, absNodeStart: number, absNodeLen: number): void => {
    const trimmed = rawUrl.trim()
    if (!trimmed || EXTERNAL_OR_ANCHOR.test(trimmed)) return
    if (trimmed.includes('<') || trimmed.includes('>')) return
    const targetOnly = trimmed.split(/[?#]/u, 1)[0]
    if (!targetOnly) return

    const absTarget = path.resolve(docDir, targetOnly)
    const targetRepoRel = normalizeSlashes(path.relative(repoRoot, absTarget))
    const rawSlice = ctx.content.slice(absNodeStart, absNodeStart + absNodeLen)
    const urlIdx = rawSlice.indexOf(trimmed)
    const origStart = urlIdx >= 0 ? absNodeStart + urlIdx : absNodeStart
    const origLen = urlIdx >= 0 ? trimmed.length : absNodeLen

    if (!exists(absTarget)) {
      // Missing literal target: emit non-short-circuiting MissingPath diagnostic so bundler
      // extension fallback (e.g. `.js` -> `.ts`) never hides broken relative links or images.
      supplemental.push(
        makeDirectiveDiagnosticSupplemental(
          origStart,
          origLen,
          CherryDocsCode.MissingPath,
          `Relative link target does not exist: ${JSON.stringify(targetOnly)}`,
          ctx.content.length
        )
      )
      return
    }
    if (targetOnly.endsWith('.md') && isGovernedMarkdownRelPath(targetRepoRel)) {
      emitModuleImport(toRelativeModuleSpecifier(docDir, absTarget), origStart, origLen)
      return
    }
    const id = importCounter++
    builder.append(`declare const __link_ok_${id}: ${JSON.stringify(targetOnly)}\nvoid __link_ok_${id}\n`)
  }

  visit(tree, 'link', (node: Link) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) return
    checkLinkTarget(node.url, bodyOffset + start, end - start)
  })

  visit(tree, 'definition', (node: Definition) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) return
    checkLinkTarget(node.url, bodyOffset + start, end - start)
  })

  visit(tree, 'image', (node: Image) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) return
    checkLinkTarget(node.url, bodyOffset + start, end - start)
  })

  // 4. Domain Invariant Registry (`INV-<DOMAIN>-NN`) under `## Invariants` in domain READMEs
  const invariantDecls: Array<{ id: string; origStart: number; origLen: number }> = []
  const isDomainReadme = /^docs\/dev\/references\/[^/]+\/README(?:\.zh)?\.md$/u.test(repoRelPath)

  if (isDomainReadme) {
    for (let i = 0; i < tree.children.length; i += 1) {
      const node = tree.children[i]
      if (node.type !== 'heading' || node.depth !== 2) continue
      const headingText = visibleText(node).trim()
      if (headingText !== 'Invariants' && headingText !== '不变量') continue

      let j = i + 1
      while (j < tree.children.length) {
        const next = tree.children[j]
        if (next.type === 'heading' && next.depth === 2) break
        if (next.type === 'list') {
          for (const item of next.children) {
            const para = item.children.find((c): c is Paragraph => c.type === 'paragraph')
            if (!para) continue
            const pStart = para.position?.start.offset
            const pEnd = para.position?.end.offset
            if (pStart === undefined || pEnd === undefined) continue
            const absStart = bodyOffset + pStart
            const rawLine = ctx.content.slice(absStart, bodyOffset + pEnd)

            // Only treat items explicitly declaring an INV-* code token as formal invariants
            const invMatch = /^`?(INV-[^`\s—]+)`?\s*—/u.exec(rawLine.trimStart())
            if (!invMatch?.[1]) continue
            const invId = invMatch[1]
            const idRelIdx = rawLine.indexOf(invId)
            const idOrigStart = idRelIdx >= 0 ? absStart + idRelIdx : absStart

            if (!INV_ID_PATTERN.test(invId)) {
              supplemental.push(
                makeDirectiveDiagnosticSupplemental(
                  idOrigStart,
                  invId.length,
                  CherryDocsCode.MalformedInvariant,
                  `Invalid invariant ID ${JSON.stringify(invId)}. Expected \`INV-<DOMAIN>-NN\`.`,
                  ctx.content.length
                )
              )
              continue
            }

            const enforcedMatch = /[（(](?:Enforced by|执行保障)[:：]\s*([^)）]+)[)）]\s*$/u.exec(rawLine.trimEnd())
            if (!enforcedMatch?.[1]) {
              supplemental.push(
                makeDirectiveDiagnosticSupplemental(
                  absStart,
                  rawLine.length,
                  CherryDocsCode.MalformedInvariant,
                  `Invariant ${invId} must end with \`(Enforced by: \`<path>[#<Symbol>]\`)\`.`,
                  ctx.content.length
                )
              )
              continue
            }

            const backtickPaths = [...enforcedMatch[1].matchAll(/`([^`]+)`/gu)]
            if (backtickPaths.length === 0) {
              supplemental.push(
                makeDirectiveDiagnosticSupplemental(
                  absStart,
                  rawLine.length,
                  CherryDocsCode.MalformedInvariant,
                  `Invariant ${invId} \`Enforced by:\` must cite at least one backticked repo-relative path.`,
                  ctx.content.length
                )
              )
              continue
            }

            if (!isChineseCounterpart) {
              invariantDecls.push({ id: invId, origStart: idOrigStart, origLen: invId.length })
            }

            for (const bp of backtickPaths) {
              const rawRef = bp[1].trim()
              const hashIdx = rawRef.indexOf('#')
              const refPath = hashIdx >= 0 ? rawRef.slice(0, hashIdx) : rawRef
              const refSym = hashIdx >= 0 ? rawRef.slice(hashIdx + 1) : undefined
              const refPosInLine = rawLine.lastIndexOf(rawRef)
              const refOrigStart = refPosInLine >= 0 ? absStart + refPosInLine : absStart
              const absTarget = path.resolve(repoRoot, refPath)

              if (!exists(absTarget)) {
                supplemental.push(
                  makeDirectiveDiagnosticSupplemental(
                    refOrigStart,
                    refPath.length,
                    CherryDocsCode.MissingPath,
                    `Invariant ${invId} enforcement path does not exist: ${JSON.stringify(refPath)}`,
                    ctx.content.length
                  )
                )
              } else if (refSym && TS_OR_JS_MODULE_EXT.test(absTarget)) {
                const spec = toRelativeModuleSpecifier(docDir, absTarget)
                const symOrigStart = refOrigStart + refPath.length + 1
                emitModuleImport(spec, refOrigStart, refPath.length, {
                  name: refSym,
                  origStart: symOrigStart,
                  origLen: refSym.length
                })
              } else {
                const id = importCounter++
                builder.append(`declare const __inv_ref_${id}: ${JSON.stringify(refPath)}\nvoid __inv_ref_${id}\n`)
              }
            }
          }
        }
        j += 1
      }
    }
  }

  if (invariantDecls.length > 0) {
    builder.append(`declare global {\n  interface ${registryInterface} {\n`)
    for (const decl of invariantDecls) {
      builder.append('    ')
      builder.appendMapped(JSON.stringify(decl.id), decl.origStart, decl.origLen, SpanMapKind.Atom)
      builder.append(`: ${JSON.stringify(repoRelPath)}\n`)
    }
    builder.append('  }\n}\n')
  }

  // 5. Executable fenced code blocks: `ts type-equiv`, `ts check`, `ts bad`
  visit(tree, 'code', (node: Code) => {
    const lang = (node.lang ?? '').toLowerCase()
    if (lang !== 'ts' && lang !== 'typescript') return
    const meta = (node.meta ?? '').trim()
    if (!meta) return

    const mode = meta.split(/\s+/u, 1)[0]
    if (mode !== 'type-equiv' && mode !== 'check' && mode !== 'bad') return

    const fenceStart = bodyOffset + (node.position?.start.offset ?? 0)
    const fenceEnd = bodyOffset + (node.position?.end.offset ?? 0)
    const mappedFence = mapCodeFenceLines(ctx.content, node, bodyOffset)
    if (!mappedFence) {
      supplemental.push(
        makeDirectiveDiagnosticSupplemental(
          fenceStart,
          Math.max(1, fenceEnd - fenceStart),
          CherryDocsCode.UnmappableCodeFence,
          `Unable to map executable \`ts ${mode}\` code fence back to Markdown source lines.`,
          ctx.content.length
        )
      )
      return
    }

    if (mode === 'check') {
      const sub = new VirtualBuilder(ctx.content)
      appendMappedCodeLines(sub, mappedFence.lines)
      sub.append('\nexport {}\n')
      const built = sub.build()
      supplemental.push({ text: built.text, extension: '.ts', mappings: built.mappings })
      return
    }

    if (mode === 'bad') {
      const sub = new VirtualBuilder(ctx.content)
      const virtualBodyLen = appendMappedCodeLines(sub, mappedFence.lines)
      sub.append('\nexport {}\n')
      const built = sub.build()
      const origSpanLen = Math.max(1, mappedFence.bodyOrigEnd - mappedFence.bodyOrigStart)
      supplemental.push({
        text: built.text,
        extension: '.ts',
        mappings: built.mappings,
        diagnosticDirectives: {
          unusedExpectDirectiveDiagnostics: [
            {
              code: CherryDocsCode.UnusedBadExample,
              messageText:
                'Negative example (`ts bad`) produced no TypeScript diagnostic; the anti-pattern no longer fails type checking.'
            }
          ],
          directives: [
            [
              mappedFence.bodyOrigStart,
              origSpanLen,
              0,
              Math.max(1, virtualBodyLen),
              DiagnosticDirectivePolicy.Expect,
              0
            ]
          ]
        }
      })
      return
    }

    // mode === 'type-equiv'
    const fromMatch = TYPE_EQUIV_FROM_RE.exec(meta)
    if (!fromMatch?.[1] || !fromMatch[2]) {
      supplemental.push(
        makeDirectiveDiagnosticSupplemental(
          fenceStart,
          Math.max(1, fenceEnd - fenceStart),
          CherryDocsCode.MalformedTypeEquiv,
          'Malformed `ts type-equiv` fence: expected `from="<repo-relative-path>#<ExportedSymbol>"`.',
          ctx.content.length
        )
      )
      return
    }
    const [, fromPath, fromSymbol] = fromMatch
    const asMatch = TYPE_EQUIV_AS_RE.exec(meta)
    const localTypeName = asMatch?.[1] ?? inferSingleTopLevelTypeName(node.value)
    if (!localTypeName) {
      supplemental.push(
        makeDirectiveDiagnosticSupplemental(
          fenceStart,
          Math.max(1, fenceEnd - fenceStart),
          CherryDocsCode.MalformedTypeEquiv,
          'Malformed `ts type-equiv` fence: specify `as="<LocalType>"` or declare exactly one top-level `type`/`interface`.',
          ctx.content.length
        )
      )
      return
    }

    const absTarget = path.resolve(repoRoot, fromPath)
    const relSpec = toRelativeModuleSpecifier(docDir, absTarget)
    const fenceHeaderSlice = ctx.content.slice(fenceStart, mappedFence.headerEnd)
    const fromPosInHeader = fenceHeaderSlice.indexOf(fromPath)
    const symPosInHeader = fenceHeaderSlice.indexOf(fromSymbol, Math.max(0, fromPosInHeader + fromPath.length))
    if (!exists(absTarget)) {
      supplemental.push(
        makeDirectiveDiagnosticSupplemental(
          fromPosInHeader >= 0 ? fenceStart + fromPosInHeader : fenceStart,
          fromPath.length,
          CherryDocsCode.MissingPath,
          `\`ts type-equiv\` source path does not exist: ${JSON.stringify(fromPath)}`,
          ctx.content.length
        )
      )
      return
    }

    const sub = new VirtualBuilder(ctx.content)
    sub.append('import type { ')
    sub.appendMapped(
      fromSymbol,
      symPosInHeader >= 0 ? fenceStart + symPosInHeader : fenceStart,
      fromSymbol.length,
      SpanMapKind.Verbatim
    )
    sub.append(' as __Actual } from ')
    sub.appendMapped(
      JSON.stringify(relSpec),
      fromPosInHeader >= 0 ? fenceStart + fromPosInHeader : fenceStart,
      fromPath.length,
      SpanMapKind.Atom
    )
    sub.append(
      '\ntype __AssertExact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false\n'
    )
    const fenceHeaderLen = Math.max(1, mappedFence.headerEnd - fenceStart)
    appendMappedCodeLines(sub, mappedFence.lines)
    sub.append('\nconst ')
    sub.appendMapped(
      `__assertEquiv: __AssertExact<${localTypeName}, __Actual> = true`,
      fenceStart,
      fenceHeaderLen,
      SpanMapKind.Atom
    )
    sub.append('\nvoid __assertEquiv\nexport {}\n')
    const built = sub.build()
    supplemental.push({ text: built.text, extension: '.ts', mappings: built.mappings })
  })

  // 6. Domain README word budget check via non-short-circuiting supplemental directive (INV-CTX-02)
  const budgetResult = checkWordBudget(repoRelPath, ctx.content, budgets)
  if (budgetResult?.exceeded) {
    const firstLineEnd = ctx.content.indexOf('\n')
    const line1Len = firstLineEnd > 0 ? firstLineEnd : Math.max(1, ctx.content.length)
    const kindLabel = budgetResult.baselined ? 'baseline ratchet' : 'hard limit'
    supplemental.push(
      makeDirectiveDiagnosticSupplemental(
        0,
        line1Len,
        CherryDocsCode.WordBudgetExceeded,
        `Domain README word count (${budgetResult.words}) exceeds ${kindLabel} (${budgetResult.limit}). Move implementation details to sibling docs.`,
        ctx.content.length
      )
    )
  }

  builder.append('export {}\n')
  const primary = builder.build()

  return {
    text: primary.text,
    extension: '.ts',
    mappings: primary.mappings,
    ...(supplemental.length > 0 ? { supplemental } : {})
  }
}
