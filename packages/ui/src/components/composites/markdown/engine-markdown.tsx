import {
  advanceIncrementalParse,
  createRemendPreprocessor,
  type AdvanceOptions,
  type IncrementalParseState,
  type PipelineOptions
} from '@ai-markdown/engine'
import type { Element, Root, RootContent } from 'hast'
import { toJsxRuntime } from 'hast-util-to-jsx-runtime'
import { urlAttributes } from 'html-url-attributes'
import { createElement, Fragment, memo, useMemo, useRef } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import type { Pluggable } from 'unified'
import { visit } from 'unist-util-visit'

import { MarkdownCodeFenceContext } from './context'
import { defaultMarkdownComponents, MarkdownLinkLabelsProvider, MarkdownPluginProvider } from './default-components'
import type { Components, MarkdownLinkLabels, PluginConfig } from './types'

interface HastPolicyOptions {
  disallowedElements?: readonly string[]
  unwrapDisallowed?: boolean
  urlTransform?: PipelineOptions['urlTransform']
}

// Streamdown applies element filtering and URL transformation after its rehype chain.
// Running the same policy as the final rehype step keeps the engine's cached tree equivalent.
function createHastPolicyPlugin({ disallowedElements, unwrapDisallowed, urlTransform }: HastPolicyOptions) {
  return function rehypeHastPolicy() {
    return (tree: Root) => {
      if (!urlTransform && !disallowedElements?.length) return
      const attributes = urlAttributes as Record<string, readonly string[] | null | undefined>
      visit(tree, 'element', (node, index, parent) => {
        if (urlTransform) {
          for (const key in attributes) {
            if (!node.properties || !Object.hasOwn(node.properties, key)) continue
            const allowedTags = attributes[key]
            if (allowedTags && !allowedTags.includes(node.tagName)) continue
            const value = urlTransform(String(node.properties[key] ?? ''), key, node)
            node.properties[key] = value ?? undefined
          }
        }
        if (index === undefined || !parent || !disallowedElements?.includes(node.tagName)) return
        if (unwrapDisallowed) parent.children.splice(index, 1, ...node.children)
        else parent.children.splice(index, 1)
        return index
      })
    }
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((value, index) => sameValue(value, b[index]))
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const left = a as Record<string, unknown>
    const right = b as Record<string, unknown>
    const keys = Object.keys(left)
    return keys.length === Object.keys(right).length && keys.every((key) => sameValue(left[key], right[key]))
  }
  return false
}

function nodeKey(node: RootContent, index: number): string {
  const start = node.position?.start?.offset
  return start === undefined
    ? `${index}:${node.type}:${'tagName' in node ? node.tagName : ''}`
    : `${start}:${node.type}`
}

function samePosition(previous: RootContent, next: RootContent): boolean {
  if (!previous.position && !next.position) return true
  if (!previous.position || !next.position) return false
  return sameValue(previous.position, next.position)
}

function reuseHastNode(previous: RootContent | undefined, next: RootContent): RootContent {
  if (previous === next) return next
  if (!previous || previous.type !== next.type) return next
  if (previous.type === 'text' && next.type === 'text') {
    return previous.value === next.value && samePosition(previous, next) ? previous : next
  }
  if (previous.type === 'element' && next.type === 'element') {
    if (previous.tagName !== next.tagName) return next
    const properties = sameValue(previous.properties, next.properties) ? previous.properties : next.properties
    const previousByKey = new Map<string, RootContent>()
    previous.children.forEach((child, childIndex) => {
      previousByKey.set(nodeKey(child, childIndex), child)
    })
    const children = next.children.map((child, childIndex) => {
      const match = previousByKey.get(nodeKey(child, childIndex)) ?? previous.children[childIndex]
      return match === child ? child : reuseHastNode(match, child)
    })
    const sameChildren =
      children.length === previous.children.length &&
      children.every((child, childIndex) => child === previous.children[childIndex])
    if (samePosition(previous, next) && properties === previous.properties && sameChildren) return previous
    return { ...next, properties, children } as RootContent
  }
  return next
}

function reuseHast(previous: Root, next: Root): Root {
  const previousByKey = new Map<string, RootContent>()
  previous.children.forEach((child, index) => previousByKey.set(nodeKey(child, index), child))
  const children = next.children.map((child, index) => {
    const match = previousByKey.get(nodeKey(child, index)) ?? previous.children[index]
    return match === child ? child : reuseHastNode(match, child)
  })
  return { ...next, children }
}

function routeInlineCodeComponents(components: Components): Components {
  const inlineCode = components.inlineCode
  if (!inlineCode) return components
  const code = components.code ?? defaultMarkdownComponents.code
  if (!code) return components
  const routed = (props: Record<string, unknown>) => {
    const className = typeof props.className === 'string' ? props.className : ''
    const isBlock = /language-[\w-]+/.test(className) || String(props.children ?? '').endsWith('\n')
    return createElement(isBlock ? (code as never) : (inlineCode as never), props as never)
  }
  return { ...components, code: routed as unknown as Components['code'] }
}

const TABLE_HEADER = /^\|.*\|$/
const TABLE_SEPARATOR = /^\|(?:\s*:?-+:?\s*\|)+$/
const TABLE_BATCH_ROWS = 8

interface TableCache {
  depsKey: readonly unknown[]
  header: string
  batches: Map<string, Element[]>
  template?: Element
  thead?: Element
  tbody?: Element
}

function parseTableChunk(
  markdown: string,
  options: AdvanceOptions
): { table: Element; thead?: Element; tbody?: Element; rows: Element[] } | null {
  const parsed = advanceIncrementalParse(null, markdown, options)
  const table = parsed.hast.children.find(
    (child): child is Element => child.type === 'element' && child.tagName === 'table'
  )
  if (!table) return null
  const thead = table.children.find((child): child is Element => child.type === 'element' && child.tagName === 'thead')
  const tbody = table.children.find((child): child is Element => child.type === 'element' && child.tagName === 'tbody')
  const rows = (tbody?.children ?? []).filter(
    (child): child is Element => child.type === 'element' && child.tagName === 'tr'
  )
  return { table, thead, tbody, rows }
}

function tryIncrementalTable(
  source: string,
  options: AdvanceOptions,
  cacheRef: { current: TableCache | null },
  repair?: (source: string) => string
): ReturnType<typeof advanceIncrementalParse> | null {
  if (!source.startsWith('|')) return null
  const trailingNewline = source.endsWith('\n')
  const lines = (trailingNewline ? source.slice(0, -1) : source).split('\n')
  if (lines.length < 3 || !TABLE_HEADER.test(lines[0]) || !TABLE_SEPARATOR.test(lines[1])) return null
  const rows = lines.slice(2)
  if (!rows.length || !rows.every((line) => line.startsWith('|'))) return null
  const stableRows = trailingNewline ? rows : rows.slice(0, -1)
  const activeRows = trailingNewline ? [] : [rows[rows.length - 1]]
  const header = `${lines[0]}\n${lines[1]}`
  const cache = cacheRef.current
  if (!cache || cache.depsKey !== options.depsKey || cache.header !== header) {
    cacheRef.current = { depsKey: options.depsKey, header, batches: new Map() }
  }
  const currentCache = cacheRef.current!
  const allRows: Element[] = []
  for (let offset = 0; offset < stableRows.length; offset += TABLE_BATCH_ROWS) {
    const batch = stableRows.slice(offset, offset + TABLE_BATCH_ROWS)
    const key = `${header}\n${batch.join('\n')}`
    let rowsForBatch = currentCache.batches.get(key)
    if (!rowsForBatch) {
      const parsed = parseTableChunk(`${key}\n`, options)
      if (!parsed) return null
      rowsForBatch = parsed.rows
      currentCache.batches.set(key, rowsForBatch)
      currentCache.template ??= parsed.table
      currentCache.thead ??= parsed.thead
      currentCache.tbody ??= parsed.tbody
      if (currentCache.batches.size > 128) {
        const oldest = currentCache.batches.keys().next().value
        if (oldest) currentCache.batches.delete(oldest)
      }
    }
    allRows.push(...rowsForBatch)
  }
  if (activeRows.length) {
    const active = `${header}\n${activeRows.join('\n')}`
    const parsed = parseTableChunk(repair ? repair(active) : active, options)
    if (!parsed) return null
    allRows.push(...parsed.rows)
    currentCache.template ??= parsed.table
    currentCache.thead ??= parsed.thead
    currentCache.tbody ??= parsed.tbody
  }
  const { template, thead, tbody } = currentCache
  if (!template || !thead || !tbody) return null
  const table: Element = {
    ...template,
    children: [thead, { ...tbody, children: allRows }],
    position: {
      start: { line: 1, column: 1, offset: 0 },
      end: {
        line: lines.length,
        column: (lines[lines.length - 1]?.length ?? 0) + 1,
        offset: source.length
      }
    }
  }
  return {
    mdast: { type: 'root', children: [] },
    hast: { type: 'root', children: [table] },
    usedIncremental: true,
    boundary: 0,
    nextState: null as unknown as IncrementalParseState
  }
}

const PLAIN_APPEND = /^[\p{L}\p{N} ，。！？、,.!?;:：；…]+$/u
const AUTOLINK_TAIL = /(?:https?:\/\/|www\.|mailto:)[^\s]*$/i
const EMAIL_TAIL = /(?:^|[\s(])[^\s@]+@[^\s@]+$/

function shallowEqualProps(previous: Record<string, unknown>, next: Record<string, unknown>) {
  const keys = Object.keys(previous)
  if (keys.length !== Object.keys(next).length) return false
  return keys.every((key) => Object.is(previous[key], next[key]))
}

function memoizeComponents(components: Components): Components {
  const memoized: Record<string, unknown> = {}
  for (const [key, component] of Object.entries(components)) {
    memoized[key] =
      typeof component === 'function'
        ? memo(
            component,
            (previous: Record<string, unknown>, next: Record<string, unknown>) =>
              Object.is(previous.node, next.node) && shallowEqualProps(previous, next)
          )
        : component
  }
  return memoized as Components
}

function hasTrailingAutolink(block: Element): boolean {
  const last = block.children.at(-1)
  if (last?.type === 'element' && last.tagName === 'a') return true
  let anchorIndex = -1
  for (let index = block.children.length - 1; index >= 0; index -= 1) {
    const child = block.children[index]
    if (child.type === 'element' && child.tagName === 'a') {
      anchorIndex = index
      break
    }
  }
  if (anchorIndex < 0) return false
  const trailing = block.children.slice(anchorIndex + 1)
  if (trailing.some((child) => child.type !== 'text' || /\s/.test(child.value))) return false
  return /^[.,!?;:)]*$/.test(trailing.map((child) => (child.type === 'text' ? child.value : '')).join(''))
}

function appendPlainParagraph(
  result: ReturnType<typeof advanceIncrementalParse>,
  previousSource: string,
  nextSource: string
): ReturnType<typeof advanceIncrementalParse> | null {
  if (!nextSource.startsWith(previousSource)) return null
  const delta = nextSource.slice(previousSource.length)
  if (!delta || !PLAIN_APPEND.test(delta)) return null
  if (result.hast.children.length !== 1) return null
  const block = result.hast.children[0]
  if (block.type !== 'element' || block.tagName !== 'p' || block.children.length === 0) return null
  const last = block.children.at(-1)
  if (hasTrailingAutolink(block)) return null
  if (last?.type === 'text') {
    const combined = last.value + delta
    if (AUTOLINK_TAIL.test(combined) || EMAIL_TAIL.test(combined)) return null
  }
  const children =
    last?.type === 'text'
      ? [...block.children.slice(0, -1), { ...last, value: last.value + delta }]
      : [...block.children, { type: 'text' as const, value: delta }]
  const hast = {
    ...result.hast,
    children: [{ ...block, children }]
  } as typeof result.hast
  return { ...result, hast, usedIncremental: true, nextState: result.nextState }
}

const FENCE_START = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_END = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

function hasOpenFenceTail(source: string): boolean {
  let marker: string | null = null
  let length = 0
  for (const line of source.split('\n')) {
    if (marker === null) {
      const match = FENCE_START.exec(line)
      if (match) {
        marker = match[1][0]
        length = match[1].length
      }
      continue
    }
    const close = FENCE_END.exec(line)
    if (close && close[1][0] === marker && close[1].length >= length) marker = null
  }
  return marker !== null
}

const EngineBlock = memo(function EngineBlock({
  node,
  components,
  codeFenceIncomplete
}: {
  node: RootContent
  components: Components
  codeFenceIncomplete: boolean
}) {
  const root = useMemo<Root>(() => ({ type: 'root', children: [node] }), [node])
  const rendered = toJsxRuntime(root, {
    Fragment,
    components,
    ignoreInvalidStyle: true,
    jsx,
    jsxs,
    passKeys: true,
    passNode: true
  })
  return <MarkdownCodeFenceContext value={codeFenceIncomplete}>{rendered}</MarkdownCodeFenceContext>
})

function blockKey(node: RootContent, index: number): string {
  const offset = node.position?.start?.offset
  if (offset !== undefined) return `${offset}:${node.type}:${'tagName' in node ? node.tagName : ''}`
  return `${index}:${node.type}:${'tagName' in node ? node.tagName : ''}`
}

export interface EngineMarkdownProps {
  children: string
  components: Partial<Components>
  remarkPlugins: Pluggable[]
  rehypePlugins: Pluggable[]
  remarkRehypeOptions: NonNullable<PipelineOptions['remarkRehypeOptions']>
  plugins?: PluginConfig
  linkLabels?: Partial<MarkdownLinkLabels>
  disallowedElements?: readonly string[]
  urlTransform: NonNullable<PipelineOptions['urlTransform']>
  parseIncompleteMarkdown?: boolean
}

export function EngineMarkdown({
  children,
  components,
  remarkPlugins,
  rehypePlugins,
  remarkRehypeOptions,
  plugins,
  linkLabels,
  disallowedElements,
  urlTransform,
  parseIncompleteMarkdown = false
}: EngineMarkdownProps) {
  const cjk = plugins?.cjk
  const math = plugins?.math
  const repair = useMemo(
    () => (parseIncompleteMarkdown ? createRemendPreprocessor() : undefined),
    [parseIncompleteMarkdown]
  )
  const engineRemarkPlugins = useMemo(() => {
    const list: Pluggable[] = []
    if (cjk?.remarkPluginsBefore) list.push(...cjk.remarkPluginsBefore)
    list.push(...remarkPlugins)
    if (cjk?.remarkPluginsAfter) list.push(...cjk.remarkPluginsAfter)
    if (math) list.push(math.remarkPlugin)
    return list
  }, [cjk, math, remarkPlugins])
  const policyPlugin = useMemo(
    () => createHastPolicyPlugin({ disallowedElements, urlTransform }),
    [disallowedElements, urlTransform]
  )
  const engineRehypePlugins = useMemo(() => {
    const list = [...rehypePlugins]
    if (math) list.push(math.rehypePlugin)
    list.push(policyPlugin)
    return list
  }, [math, policyPlugin, rehypePlugins])
  const engineRemarkRehypeOptions = useMemo(
    () => ({ allowDangerousHtml: true, ...remarkRehypeOptions }),
    [remarkRehypeOptions]
  )
  const depsKey = useMemo(
    () => [
      engineRemarkPlugins,
      engineRehypePlugins,
      engineRemarkRehypeOptions,
      urlTransform,
      disallowedElements,
      parseIncompleteMarkdown
    ],
    [
      engineRemarkPlugins,
      engineRehypePlugins,
      engineRemarkRehypeOptions,
      urlTransform,
      disallowedElements,
      parseIncompleteMarkdown
    ]
  )
  const advanceOptions = useMemo<AdvanceOptions>(
    () => ({
      remarkPlugins: engineRemarkPlugins,
      rehypePlugins: engineRehypePlugins,
      remarkRehypeOptions: engineRemarkRehypeOptions,
      depsKey,
      defListEnabled: true,
      gfmTaskListItems: true,
      mathFlow: Boolean(math)
    }),
    [depsKey, engineRehypePlugins, engineRemarkPlugins, engineRemarkRehypeOptions, math]
  )
  const session = useRef<{
    content: string
    source: string
    options: AdvanceOptions
    state: IncrementalParseState | null
    result: ReturnType<typeof advanceIncrementalParse>
  } | null>(null)
  const tableCache = useRef<TableCache | null>(null)
  const result = useMemo(() => {
    const previous = session.current
    const sameOptions =
      previous &&
      previous.options.depsKey === advanceOptions.depsKey &&
      previous.options.mathFlow === advanceOptions.mathFlow &&
      previous.options.gfmTaskListItems === advanceOptions.gfmTaskListItems
    if (previous && previous.content === children && sameOptions) return previous.result
    const tableResult = tryIncrementalTable(children, advanceOptions, tableCache, repair)
    if (tableResult) {
      session.current = {
        content: children,
        source: children,
        options: advanceOptions,
        state: null,
        result: tableResult
      }
      return tableResult
    }
    let source = children
    let phantomSuffix = ''
    if (repair) {
      const stable = previous && children.startsWith(previous.content) ? (previous.state?.stableBoundary ?? 0) : 0
      const prefixMatches =
        stable > 0 && stable <= children.length && previous?.source.slice(0, stable) === children.slice(0, stable)
      const tail = prefixMatches ? children.slice(stable) : children
      const repairedTail = repair(tail)
      if (repairedTail.startsWith(tail)) {
        phantomSuffix = repairedTail.slice(tail.length)
      } else {
        source = prefixMatches ? children.slice(0, stable) + repairedTail : repairedTail
      }
    }
    if (
      sameOptions &&
      parseIncompleteMarkdown &&
      previous &&
      previous.source === previous.content &&
      !previous.state?.phantomSuffix &&
      !phantomSuffix
    ) {
      const appended = appendPlainParagraph(previous.result, previous.source, source)
      if (appended) {
        session.current = { ...previous, content: children, source, result: appended }
        return appended
      }
    }
    const next = advanceIncrementalParse(
      previous?.state ?? null,
      source,
      phantomSuffix ? { ...advanceOptions, phantomSuffix } : advanceOptions
    )
    const reconciled = previous ? { ...next, hast: reuseHast(previous.result.hast, next.hast) } : next
    session.current = {
      content: children,
      source,
      options: advanceOptions,
      state: next.nextState,
      result: reconciled
    }
    return reconciled
  }, [advanceOptions, children, parseIncompleteMarkdown, repair])
  const allComponents = useMemo(
    () => memoizeComponents(routeInlineCodeComponents({ ...defaultMarkdownComponents, ...components })),
    [components]
  )
  const openFenceTail = parseIncompleteMarkdown && hasOpenFenceTail(children)
  return (
    <MarkdownLinkLabelsProvider labels={linkLabels}>
      <MarkdownPluginProvider plugins={plugins}>
        <div className="space-y-4 whitespace-normal [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
          {result.hast.children.map((node, index) => (
            <EngineBlock
              key={blockKey(node, index)}
              codeFenceIncomplete={
                openFenceTail &&
                index === result.hast.children.length - 1 &&
                node.type === 'element' &&
                node.tagName === 'pre'
              }
              components={allComponents}
              node={node}
            />
          ))}
        </div>
      </MarkdownPluginProvider>
    </MarkdownLinkLabelsProvider>
  )
}
