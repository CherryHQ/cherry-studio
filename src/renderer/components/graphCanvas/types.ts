import type { ReactNode } from 'react'

export interface GraphPoint {
  readonly x: number
  readonly y: number
}

export interface GraphRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface GraphViewport {
  readonly x: number
  readonly y: number
  readonly zoom: number
}

export type GraphEdgeKind = 'smoothstep' | 'bezier'

export interface GraphNode<TData = unknown> {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly data: TData
  readonly ariaLabel?: string
  readonly selected?: boolean
  readonly dataAttributes?: Readonly<Record<string, string | undefined>>
}

export interface GraphEdgeStyle {
  readonly stroke?: string
  readonly strokeWidth?: number
  readonly dashArray?: readonly number[]
  readonly opacity?: number
  readonly labelColor?: string
  readonly labelBgColor?: string
  readonly labelBorderColor?: string
}

export interface GraphEdgeMarker {
  readonly color: string
  readonly size: number
}

export interface GraphEdge<TData = unknown> {
  readonly id: string
  readonly source: string
  readonly target: string
  readonly kind?: GraphEdgeKind
  readonly animated?: boolean
  readonly selectable?: boolean
  readonly selected?: boolean
  readonly interactionWidth?: number
  readonly label?: string
  readonly style?: GraphEdgeStyle
  readonly markerEnd?: GraphEdgeMarker
  readonly data: TData
}

export interface GraphScene<TNode = unknown, TEdge = unknown> {
  readonly nodes: readonly GraphNode<TNode>[]
  readonly edges: readonly GraphEdge<TEdge>[]
}

export interface GraphThemePalette {
  readonly background: string
  readonly backgroundSubtle: string
  readonly card: string
  readonly cardForeground: string
  readonly muted: string
  readonly mutedForeground: string
  readonly foreground: string
  readonly foregroundTertiary: string
  readonly border: string
  readonly borderSubtle: string
  readonly borderStrong: string
  readonly borderSelected: string
  readonly primary: string
  readonly primaryForeground: string
  readonly ring: string
  readonly success: string
  readonly successSubtle: string
  readonly successBorder: string
  readonly info: string
  readonly infoSubtle: string
  readonly infoBorder: string
  readonly warning: string
  readonly warningSubtle: string
  readonly warningBorder: string
  readonly error: string
  readonly errorSubtle: string
  readonly errorBorder: string
  readonly fontSans: string
  readonly fontMono: string
  readonly resolveColor: (color: string) => string
}

export interface GraphNodePaintContext {
  readonly ctx: CanvasRenderingContext2D
  readonly theme: GraphThemePalette
  readonly zoom: number
  readonly hovered: boolean
  readonly focused: boolean
  readonly selected: boolean
}

export type GraphNodePainter<TNode = unknown> = (node: GraphNode<TNode>, context: GraphNodePaintContext) => void

export interface GraphFitViewOptions {
  readonly padding?: number
  readonly maxZoom?: number
  readonly duration?: number
}

export interface GraphViewportTransitionOptions {
  readonly duration?: number
}

export interface GraphCanvasHandle {
  setViewport: (viewport: GraphViewport, options?: GraphViewportTransitionOptions) => void
  fitView: (options?: GraphFitViewOptions) => void
  zoomIn: (options?: GraphViewportTransitionOptions) => void
  zoomOut: (options?: GraphViewportTransitionOptions) => void
  getViewport: () => GraphViewport
  getNodeScreenRect: (nodeId: string) => DOMRect | null
}

export interface GraphMiniMapConfig<TNode = unknown> {
  readonly visible?: boolean
  readonly getNodeColor?: (node: GraphNode<TNode>, theme: GraphThemePalette) => string
  readonly pannable?: boolean
  readonly zoomable?: boolean
  readonly className?: string
}

export interface GraphControlsConfig {
  readonly visible?: boolean
  readonly fitViewOptions?: GraphFitViewOptions
  readonly className?: string
}

export interface GraphCanvasProps<TNode = unknown, TEdge = unknown> {
  readonly scene: GraphScene<TNode, TEdge>
  readonly drawNode: GraphNodePainter<TNode>
  readonly className?: string
  readonly ariaLabel?: string
  readonly testId?: string
  readonly minZoom?: number
  readonly maxZoom?: number
  readonly initialViewport?: GraphViewport
  readonly fitViewOnInit?: boolean
  readonly fitViewOptions?: GraphFitViewOptions
  readonly panOnDrag?: boolean
  readonly panOnScroll?: boolean
  readonly zoomOnScroll?: boolean
  readonly zoomOnPinch?: boolean
  readonly zoomOnDoubleClick?: boolean
  readonly minimap?: GraphMiniMapConfig<TNode> | false
  readonly controls?: GraphControlsConfig | false
  readonly onInit?: (handle: GraphCanvasHandle) => void
  readonly onViewportChange?: (viewport: GraphViewport) => void
  readonly onNodeClick?: (node: GraphNode<TNode>) => void
  readonly onNodeDoubleClick?: (node: GraphNode<TNode>) => void
  readonly onNodeContextMenu?: (node: GraphNode<TNode>, event: MouseEvent | React.MouseEvent) => void
  readonly onNodeHoverChange?: (node: GraphNode<TNode> | null) => void
  readonly onEdgeClick?: (edge: GraphEdge<TEdge>) => void
  readonly onPaneClick?: () => void
  readonly renderNodeOverlay?: (params: {
    readonly hoveredNode: GraphNode<TNode> | null
    readonly getNodeScreenRect: (nodeId: string) => DOMRect | null
  }) => ReactNode
  readonly children?: ReactNode
}
