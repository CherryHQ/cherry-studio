import { Component, type ReactNode, useCallback, useMemo, useRef, useState } from 'react'

import { type GenUiDocument, type GenUiNode, readGenUi, resolveGenUiForm } from '@cherrystudio/gen-ui-protocol'
import { cn } from '@cherrystudio/ui/lib/utils'

import { type GenUiComponentProps, genUiComponents } from './components'
import { GenUiContext, type GenUiContextValue } from './context'
import type { GenUiImageComponent } from './image'

export interface GenUiRendererProps {
  /** A fence body or tool arguments as text, or a stored input; it is read leniently. */
  input: unknown
  /** Whether fields and Buttons accept input. Pass false while the UI streams or a reply is generating. */
  interactive: boolean
  /** Whether more input may follow. Text is then read as far as it has arrived, and the picture being written waits. */
  streaming?: boolean
  /** Explains how to reply when a Button needs a missing field. */
  missingFieldHint?: string
  /** Sends a Button's filled message as the user's next message. */
  onSend: (message: string) => void
  /** Field values to start from, such as an unsent draft. Read on mount only. */
  initialValues?: Readonly<Record<string, unknown>>
  /** Receives every field value after each change, for keeping the draft. */
  onValuesChange?: (values: Record<string, unknown>) => void
  /** Turns an Image's file path into a URL the page can load. Without one, such an Image shows its alt text. */
  resolveImagePath?: (path: string) => string | undefined
  /** Draws Images in place of a plain `img`. */
  imageComponent?: GenUiImageComponent
  /** Shown until some element can render. */
  fallback?: ReactNode
  className?: string
}

interface BoundaryProps {
  node: GenUiNode
  children: ReactNode
}

// One element that throws blanks only itself. A changed node, such as the next streamed version, tries again.
class ElementBoundary extends Component<BoundaryProps, { failed: boolean; node: GenUiNode }> {
  state = { failed: false, node: this.props.node }

  static getDerivedStateFromProps(props: BoundaryProps, state: { node: GenUiNode }) {
    return props.node === state.node ? null : { failed: false, node: props.node }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

function NodeView({ id, document }: { id: string; document: GenUiDocument }) {
  const node = Object.hasOwn(document.nodes, id) ? document.nodes[id] : undefined
  if (!node) return null
  const Draw = genUiComponents[node.type] as (props: GenUiComponentProps<GenUiNode['type']>) => ReactNode
  return (
    <ElementBoundary node={node}>
      <Draw id={node.id} props={node.props}>
        {node.children.length > 0
          ? node.children.map((child) => <NodeView key={child} id={child} document={document} />)
          : undefined}
      </Draw>
    </ElementBoundary>
  )
}

/** Renders a generative UI with Cherry Studio components that follow the current theme. */
export function GenUiRenderer({
  input,
  interactive,
  streaming = false,
  missingFieldHint,
  onSend,
  initialValues,
  onValuesChange,
  resolveImagePath,
  imageComponent,
  fallback = null,
  className
}: GenUiRendererProps) {
  const document = useMemo(() => readGenUi(input, { complete: !streaming }), [input, streaming])

  // A Map keeps model-chosen field names such as "constructor" from reading inherited properties.
  const [values, setValues] = useState(() => new Map(Object.entries(initialValues ?? {})))
  const valuesRef = useRef(values)
  const setValue = useCallback(
    (name: string, value: unknown) => {
      const next = new Map(valuesRef.current).set(name, value)
      valuesRef.current = next
      setValues(next)
      onValuesChange?.(Object.fromEntries(next))
    },
    [onValuesChange]
  )

  const context = useMemo<GenUiContextValue>(
    () => ({
      interactive,
      missingFieldHint,
      imageComponent,
      resolveImagePath,
      state: document ? resolveGenUiForm(document, values) : { values: new Map(), buttons: new Map() },
      setValue,
      send: onSend
    }),
    [interactive, missingFieldHint, imageComponent, resolveImagePath, document, values, setValue, onSend]
  )

  if (!document) return fallback
  return (
    <div className={cn('flex w-full min-w-0 flex-col', className)} data-slot="gen-ui">
      <GenUiContext value={context}>
        <NodeView id={document.root} document={document} />
      </GenUiContext>
    </div>
  )
}
