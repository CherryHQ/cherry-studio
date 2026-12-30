import { collectGenUiIssues, formatGenUiIssue, type GenUiInput, genUiInputSchema } from '@cherrystudio/gen-ui-protocol'

import { createUi, layoutIds } from '../shared/genUi'
import type { Element, IntrinsicAttributes } from './genUiJsx'

export type * as JSX from './genUiJsx'

type Child = Element | false | null | undefined
type Children = Child | (Child | Child[])[]
type JsxMetadata = IntrinsicAttributes & { __self?: unknown; __source?: unknown }

/** Data constructors derived from the protocol, scoped to the author's JSX import source. */
export const ui = createUi<Children, Element, 'server'>((type, { id, children, ...props }) => {
  if (children === undefined) return { id, type, props }
  const nodes = Array.isArray(children) ? children.flat() : [children]
  return { id, type, props, children: nodes.filter((child): child is Element => child !== false && child != null) }
})

/** JSX helpers run in the producer. Only the resulting data is published. */
export function jsx<P extends object>(tag: (props: P) => Element, input: P & JsxMetadata): Element {
  if (!('key' in input || '__self' in input || '__source' in input)) return tag(input)
  const props = { ...input }
  delete props.key
  delete props.__self
  delete props.__source
  return tag(props)
}

export { jsx as jsxs, jsx as jsxDEV }

/** A key after a spread makes the JSX transform pass children as positional arguments. */
export function createElement<P extends object>(
  tag: (props: P) => Element,
  input: P & JsxMetadata,
  ...children: (Child | Child[] | string)[]
): Element {
  if (!children.length) return jsx(tag, input)
  return jsx(tag, { ...input, children: children.length === 1 ? children[0] : children })
}

/** Flatten a TSX tree in wire order, then apply the same schema and graph checks as render_ui. */
export function genUi(root: Element): GenUiInput {
  const elements: unknown[] = []
  const ids = layoutIds(
    [root],
    '$layout',
    (node) => node.id,
    (node) => node.children
  )
  for (const [{ type, props, children }, id] of ids) {
    const element = { id, type, props }
    elements.push(children ? { ...element, children: children.map((child) => ids.get(child)) } : element)
  }
  const doc = genUiInputSchema.parse({ elements })
  const [issue] = collectGenUiIssues(doc)
  if (issue) throw new Error(formatGenUiIssue(issue))
  return doc
}
