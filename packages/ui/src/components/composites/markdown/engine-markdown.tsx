import {
  advanceIncrementalParse,
  createRemendPreprocessor,
  type AdvanceOptions,
  type IncrementalParseState,
  type PipelineOptions
} from '@ai-markdown/engine'
import type { Root, RootContent } from 'hast'
import { toJsxRuntime } from 'hast-util-to-jsx-runtime'
import { urlAttributes } from 'html-url-attributes'
import { Fragment, memo, useMemo, useRef } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import {
  type Components,
  defaultComponents,
  type PluginConfig,
  StreamdownContext,
  type StreamdownContextType
} from 'streamdown'
import type { Pluggable } from 'unified'
import { visit } from 'unist-util-visit'

import { MarkdownCodeFenceContext } from './context'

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

const streamdownContext: StreamdownContextType = {
  codeBlockMaxHeight: 0,
  controls: true,
  isAnimating: true,
  lineNumbers: true,
  linkSafety: { enabled: true },
  mode: 'streaming',
  shikiTheme: ['github-light', 'github-dark'],
  tableMaxHeight: 0
}

const defaultComponentsMap = defaultComponents as unknown as Components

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
      return reuseHastNode(match, child)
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
    return reuseHastNode(match, child)
  })
  return { ...next, children }
}

const PLAIN_APPEND = /^[\p{L}\p{N} ，。！？、,.!?;:：；…]+$/u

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
  disallowedElements,
  urlTransform,
  parseIncompleteMarkdown = true
}: EngineMarkdownProps) {
  const cjk = plugins?.cjk
  const math = plugins?.math
  const repair = useMemo(
    () => (parseIncompleteMarkdown ? createRemendPreprocessor() : undefined),
    [parseIncompleteMarkdown]
  )
  const source = useMemo(() => (repair ? repair(children) : children), [children, repair])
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
    options: AdvanceOptions
    state: IncrementalParseState | null
    result: ReturnType<typeof advanceIncrementalParse>
  } | null>(null)
  const result = useMemo(() => {
    const previous = session.current
    if (
      previous &&
      previous.content === source &&
      previous.options.depsKey === advanceOptions.depsKey &&
      previous.options.mathFlow === advanceOptions.mathFlow &&
      previous.options.gfmTaskListItems === advanceOptions.gfmTaskListItems
    ) {
      return previous.result
    }
    const compatible =
      previous &&
      previous.options.depsKey === advanceOptions.depsKey &&
      previous.options.mathFlow === advanceOptions.mathFlow &&
      previous.options.gfmTaskListItems === advanceOptions.gfmTaskListItems
    if (compatible && parseIncompleteMarkdown) {
      const appended = appendPlainParagraph(previous.result, previous.content, source)
      if (appended) {
        session.current = { ...previous, content: source, result: appended }
        return appended
      }
    }
    const next = advanceIncrementalParse(previous?.state ?? null, source, advanceOptions)
    const reconciled = previous ? { ...next, hast: reuseHast(previous.result.hast, next.hast) } : next
    session.current = { content: source, options: advanceOptions, state: next.nextState, result: reconciled }
    return reconciled
  }, [advanceOptions, parseIncompleteMarkdown, source])
  const allComponents = useMemo(() => memoizeComponents({ ...defaultComponentsMap, ...components }), [components])
  const context = useMemo(
    () => ({ ...streamdownContext, isAnimating: Boolean(parseIncompleteMarkdown) }),
    [parseIncompleteMarkdown]
  )
  const openFenceTail = hasOpenFenceTail(source)
  return (
    <StreamdownContext value={context}>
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
    </StreamdownContext>
  )
}
