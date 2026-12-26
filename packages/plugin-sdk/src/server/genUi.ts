import {
  collectGenUiIssues,
  formatGenUiIssue,
  type GenUiCatalog,
  genUiCatalog,
  type GenUiComponentName,
  type GenUiInput,
  type GenUiInputProps,
  genUiInputSchema
} from '@cherrystudio/gen-ui-protocol'

import type { Element } from './genUiJsx'

export type * as JSX from './genUiJsx'

type Child = Element | false | null | undefined
type Children = Child | (Child | Child[])[]
type Props<T extends GenUiComponentName> = { id: string } & GenUiInputProps<T> &
  (GenUiCatalog[T]['container'] extends true ? { children?: Children } : unknown)

function component(type: GenUiComponentName) {
  return ({ id, children, ...props }: { id: string; children?: Children }): Element => {
    if (children === undefined) return { id, type, props }
    const nodes = Array.isArray(children) ? children.flat() : [children]
    return { id, type, props, children: nodes.filter((child): child is Element => child !== false && child != null) }
  }
}

const components = {} as { [T in GenUiComponentName]: (props: Props<T>) => Element }
for (const type of Object.keys(genUiCatalog) as GenUiComponentName[]) components[type] = component(type)

/** Data constructors derived from the protocol, scoped to the author's JSX import source. */
export const ui = Object.freeze(components)

/** JSX helpers run in the producer. Only the resulting data is published. */
export function jsx<P>(tag: (props: P) => Element, input: P): Element {
  return tag(input)
}

export { jsx as jsxs, jsx as jsxDEV }

/** Flatten a TSX tree in wire order, then apply the same schema and graph checks as render_ui. */
export function genUi(root: Element): GenUiInput {
  const elements: unknown[] = []
  const pending = [root]
  const visited = new Set<Element>()
  while (pending.length) {
    const node = pending.pop()!
    if (visited.has(node)) throw new Error('Duplicate element ID: ' + node.id)
    visited.add(node)
    const { children, ...element } = node
    elements.push(children ? { ...element, children: children.map((child) => child.id) } : element)
    if (children) for (let i = children.length - 1; i >= 0; i--) pending.push(children[i])
  }
  const doc = genUiInputSchema.parse({ elements })
  const [issue] = collectGenUiIssues(doc)
  if (issue) throw new Error(formatGenUiIssue(issue))
  return doc
}
