import { defineCatalog, type Spec } from '@json-render/core'
import { defineRegistry } from '@json-render/react'
import { schema } from '@json-render/react/schema'
import { ArrowDown, ArrowUp, ArrowUpDown, Minus, TrendingDown, TrendingUp } from 'lucide-react'
import { Children, createContext, type ReactNode, use, useId, useState } from 'react'
import type * as z from 'zod'

import {
  genUiCatalog,
  type GenUiComponentName,
  type GenUiDocument,
  type GenUiNode,
  type GenUiNodeProps,
  type GenUiSort,
  genUiTableOrder
} from '@cherrystudio/gen-ui-protocol'
import { Alert } from '@cherrystudio/ui/components/primitives/alert'
import { Badge } from '@cherrystudio/ui/components/primitives/badge'
import { Button } from '@cherrystudio/ui/components/primitives/button'
import { Checkbox } from '@cherrystudio/ui/components/primitives/checkbox'
import { ControlRow } from '@cherrystudio/ui/components/primitives/control-row'
import { DropdownMenuItem } from '@cherrystudio/ui/components/primitives/dropdown-menu'
import { Input } from '@cherrystudio/ui/components/primitives/input'
import { Label } from '@cherrystudio/ui/components/primitives/label'
import { Progress } from '@cherrystudio/ui/components/primitives/progress'
import { RadioGroup, RadioGroupItem } from '@cherrystudio/ui/components/primitives/radio-group'
import { ScrollArea } from '@cherrystudio/ui/components/primitives/scroll-area'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui/components/primitives/select'
import { Separator } from '@cherrystudio/ui/components/primitives/separator'
import { Skeleton } from '@cherrystudio/ui/components/primitives/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@cherrystudio/ui/components/primitives/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@cherrystudio/ui/components/primitives/tabs'
import { Input as TextareaInput } from '@cherrystudio/ui/components/primitives/textarea'
import { NormalTooltip } from '@cherrystudio/ui/components/primitives/tooltip'
import { cn } from '@cherrystudio/ui/lib/utils'

import { Chart } from '../chart'
import { useGenUi } from './context'
import { GenUiIcon } from './gen-ui-icon'
import { genUiIcons } from './icons'
import { GenUiImage } from './image'
import { boxClasses, itemClasses, SCROLL_LIMIT } from './layout'
import { MenuContext, Overlay } from './overlay'

const DEFAULT_MISSING_FIELD_HINT =
  'A field this button needs is missing from the form. Reply in the chat input instead.'

type Cell = string | number | null

/**
 * Props the desktop components receive: each node's props as the protocol resolved them, plus what json-render
 * needs. Tabs get their Tab labels because json-render hands them already rendered children, and Table gets
 * cells ordered by column, so no model-written object reaches json-render's `$`-expression resolution. A Grid
 * gets the cells of its current row that hold a placeholder, and a Button gets its node ID, under which the form
 * keeps its state.
 */
type RenderProps = { [K in GenUiComponentName]: GenUiNodeProps<K> } & {
  Menu: { id: string }
  Popover: { id: string }
  Grid: { placeholders: number[] }
  List: { ids: string[] }
  Tabs: { id: string; ids: string[]; labels: string[] }
  Table: { id: string; cells?: Cell[][]; sort?: GenUiSort }
  Button: { id: string; composed: boolean }
}

// json-render reads catalog schemas only for prompts and types; elements arrive already read by the protocol.
const catalog = defineCatalog(schema, {
  components: Object.fromEntries(
    Object.entries(genUiCatalog).map(([name, { props, description }]) => [name, { props, description }])
  ) as unknown as { [K in GenUiComponentName]: { props: z.ZodType<RenderProps[K]>; description: string } },
  actions: {}
})

function renderProps(node: GenUiNode, nodes: GenUiDocument['nodes']): Record<string, unknown> {
  switch (node.type) {
    case 'Stack': {
      const { direction, wrap } = node.props
      const buttonRow =
        direction === 'horizontal' &&
        wrap === undefined &&
        node.children.length > 1 &&
        node.children.every((id) => Object.hasOwn(nodes, id) && nodes[id].type === 'Button')
      return buttonRow ? { ...node.props, wrap: true } : node.props
    }
    case 'Grid': {
      // Only the row being written: a growing card would push the placeholders of later rows down.
      const { columns, waiting } = node.props
      const shown = node.children.length
      const rowLeft = shown > 0 ? (columns - (shown % columns)) % columns : columns
      const count = Math.min(waiting, rowLeft)
      return { ...node.props, placeholders: Array.from({ length: count }, (_, index) => shown + index) }
    }
    case 'List':
      return { ...node.props, ids: node.children }
    case 'Tabs':
      return {
        id: node.id,
        ids: node.children,
        labels: node.children.map((id) => {
          const tab = Object.hasOwn(nodes, id) ? nodes[id] : undefined
          return tab?.type === 'Tab' ? tab.props.label : ''
        })
      }
    case 'TableRow':
      // Row data is for the protocol's local projection only. Never expose arbitrary keys to json-render.
      return {}
    case 'Popover':
    case 'Menu':
      return { ...node.props, id: node.id }
    case 'Button':
      return { ...node.props, id: node.id, composed: node.children.length > 0 }
    default:
      return node.props
  }
}

/** Maps a document onto the json-render spec the desktop registry renders. */
export function toRenderSpec(
  document: GenUiDocument,
  values: ReadonlyMap<string, unknown> = new Map(),
  sorts: ReadonlyMap<string, GenUiSort> = new Map()
): Spec {
  const elements: Spec['elements'] = Object.fromEntries(
    Object.values(document.nodes).map((node) => {
      if (node.type === 'Table') {
        const { rows, columns } = node.props
        const sort = sorts.get(node.id)
        const order = genUiTableOrder(node, document.nodes, values, sort)
        const cells =
          rows &&
          order.map((index) =>
            columns.map(({ key }) => (Object.hasOwn(rows[index], key) ? (rows[index][key] ?? null) : null))
          )
        const children = rows ? [] : order.map((index) => node.children[index])
        return [node.id, { type: node.type, props: { id: node.id, columns, cells, sort }, children }]
      }
      return [node.id, { type: node.type, props: renderProps(node, document.nodes), children: node.children }]
    })
  )
  return { root: document.root, elements }
}

const ButtonContentContext = createContext(false)
const TableColumnsContext = createContext<GenUiNodeProps<'Table'>['columns']>([])

function Cells({ columns, cells }: { columns: GenUiNodeProps<'Table'>['columns']; cells: ReactNode[] }) {
  return (
    <TableRow className="@max-md/gen-table:flex @max-md/gen-table:flex-wrap @max-md/gen-table:items-center @max-md/gen-table:gap-x-4 @max-md/gen-table:py-2">
      {columns.map((column, index) => (
        <TableCell
          key={column.key}
          className={cn(
            'wrap-anywhere whitespace-normal @max-md/gen-table:max-w-full @max-md/gen-table:px-0 @max-md/gen-table:py-1 @max-md/gen-table:first:w-full @max-md/gen-table:last:ml-auto',
            column.align === 'end' && 'text-end tabular-nums',
            column.width === 'content' &&
              'w-px @max-md/gen-table:w-auto [&>button]:w-max [&>button]:max-w-48 [&>button]:wrap-normal',
            column.width === 'fill' && 'w-full',
            column.overflow === 'truncate' && 'max-w-0 [&>p]:truncate'
          )}>
          {column.align === 'end' && (
            <span className="mr-1 hidden text-xs text-muted-foreground @max-md/gen-table:inline" aria-hidden>
              {column.label}
            </span>
          )}
          {cells[index] ?? ''}
        </TableCell>
      ))}
    </TableRow>
  )
}

const CLAMP = { 1: 'line-clamp-1', 2: 'line-clamp-2', 3: 'line-clamp-3' }
const JUSTIFY = {
  start: 'justify-start',
  center: 'justify-center',
  end: 'justify-end',
  between: 'justify-between'
} as const
const COLUMNS = { 1: 'grid-cols-1', 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-4' } as const
const PADDING = { sm: 'p-3', md: 'p-4', lg: 'p-6' } as const
const BADGE_TONE = {
  neutral: '',
  info: 'border-info-border bg-info-subtle text-info-subtle-foreground',
  success: 'border-success-border bg-success-subtle text-success-subtle-foreground',
  warning: 'border-warning-border bg-warning-subtle text-warning-subtle-foreground',
  error: 'border-error-border bg-error-subtle text-error-subtle-foreground'
} as const
const TEXT_VARIANT = {
  title: 'text-lg font-semibold',
  heading: 'text-base font-semibold',
  body: 'text-sm',
  caption: 'text-xs text-muted-foreground',
  label: 'text-xs',
  code: 'w-fit rounded bg-muted px-1.5 py-0.5 font-mono text-xs'
} as const
const TEXT_TONE = {
  default: '',
  muted: 'text-muted-foreground',
  info: 'text-info',
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-error'
} as const
const WEIGHT = { regular: 'font-normal', medium: 'font-medium', semibold: 'font-semibold', bold: 'font-bold' } as const
const TEXT_ALIGN = { start: 'text-start', center: 'text-center', end: 'text-end' } as const
const CHART_HEIGHT = { sm: 'h-48', md: 'h-64', lg: 'h-80' } as const
const ICON_SIZE = { sm: 14, md: 16, lg: 24 } as const
const TREND_ICON = { up: TrendingUp, down: TrendingDown, flat: Minus } as const
const METRIC_TONE = {
  neutral: 'text-muted-foreground',
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-error'
} as const
const BUTTON_VARIANT = { primary: 'default', secondary: 'secondary', outline: 'outline', ghost: 'ghost' } as const

function useField<T>(field: { name: string }) {
  const form = useGenUi()
  const value = form.state.values.get(field.name) as T | undefined
  return [
    value,
    (next: T) => form.setValue(field.name, next),
    form.interactive || form.localFields.has(field.name)
  ] as const
}

interface FieldShellProps {
  label?: string
  required?: boolean
  /** Single control: the label points at it. Groups pass `labelId` and reference it instead. */
  htmlFor?: string
  labelId?: string
  children: ReactNode
}

function FieldShell({ label, required, htmlFor, labelId, children }: FieldShellProps) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {label && (
        <Label id={labelId} htmlFor={htmlFor} required={required} className="wrap-anywhere">
          {label}
        </Label>
      )}
      {children}
    </div>
  )
}

export const { registry: genUiRegistry } = defineRegistry(catalog, {
  components: {
    Stack: ({ props, children }) => {
      const Tag = use(ButtonContentContext) ? 'span' : 'div'
      const { singleLine } = useGenUi()
      return (
        <Tag
          className={cn(
            'flex',
            boxClasses(props),
            props.direction === 'horizontal' ? 'flex-row' : 'flex-col',
            props.justify && JUSTIFY[props.justify],
            props.wrap && 'flex-wrap',
            singleLine && 'flex-row flex-nowrap items-center',
            singleLine && props.gap !== 'none' && 'gap-1'
          )}>
          {children}
        </Tag>
      )
    },
    Grid: ({ props, children }) => {
      const Tag = use(ButtonContentContext) ? 'span' : 'div'
      return (
        <Tag
          className={cn('grid', COLUMNS[props.columns as keyof typeof COLUMNS], boxClasses(props))}
          style={
            props.widths?.length === props.columns
              ? {
                  gridTemplateColumns: props.widths
                    .map((width) => (width === 'fill' ? 'minmax(0, 1fr)' : 'fit-content(100%)'))
                    .join(' ')
                }
              : undefined
          }>
          {children}
          {props.placeholders.map((cell) => (
            <Skeleton key={cell} className="min-h-16 rounded-lg" />
          ))}
        </Tag>
      )
    },
    Scroll: ({ props, children }) => (
      <ScrollArea
        className={SCROLL_LIMIT[props.maxHeight]}
        viewportProps={{ className: 'overscroll-contain' }}
        contentProps={{ className: 'flex min-w-0 flex-col gap-2 p-[3px]' }}>
        {children}
      </ScrollArea>
    ),
    Popover: ({ props, children }) => (
      <Overlay id={props.id} label={props.label}>
        {children}
      </Overlay>
    ),
    Menu: ({ props, children }) => (
      <Overlay id={props.id} label={props.label} menu compact={props.compact}>
        {children}
      </Overlay>
    ),
    Card: ({ props, children }) => (
      <section
        className={cn(
          'flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card text-card-foreground',
          PADDING[props.padding]
        )}>
        {(props.title || props.description) && (
          <header className="flex flex-col gap-1 wrap-anywhere">
            {props.title && <h3 className="text-sm font-semibold">{props.title}</h3>}
            {props.description && <p className="text-xs text-muted-foreground">{props.description}</p>}
          </header>
        )}
        {children}
      </section>
    ),
    Tabs: ({ props, children }) => {
      const form = useGenUi()
      const panels = Children.toArray(children)
      const selected = form.selected.get(props.id) ?? props.ids[0]
      return (
        <Tabs
          value={props.ids.includes(selected) ? selected : (props.ids[0] ?? '')}
          onValueChange={(tab) => form.select(props.id, tab)}
          className="max-w-full min-w-0">
          <div className="overflow-x-auto">
            <TabsList className="flex">
              {props.labels.map((label, index) => (
                <TabsTrigger key={props.ids[index]} value={props.ids[index]}>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          {props.labels.map((_, index) => (
            <TabsContent key={props.ids[index]} value={props.ids[index]}>
              {panels[index]}
            </TabsContent>
          ))}
        </Tabs>
      )
    },
    Tab: ({ children }) => <div className="flex min-w-0 flex-col gap-3">{children}</div>,
    Text: ({ props }) => {
      const Tag = use(ButtonContentContext) ? 'span' : 'p'
      const { singleLine } = useGenUi()
      const truncate = singleLine || props.truncate
      return (
        <Tag
          title={truncate || props.lineClamp ? props.text : undefined}
          className={cn(
            truncate ? 'min-w-0 truncate' : 'min-w-0 wrap-anywhere whitespace-pre-wrap',
            props.truncate && !singleLine && 'flex-1',
            props.variant === 'label' && !truncate && 'max-w-full shrink-0',
            TEXT_VARIANT[singleLine && props.variant !== 'caption' ? 'label' : props.variant],
            TEXT_TONE[props.tone],
            props.weight && WEIGHT[props.weight],
            props.align && TEXT_ALIGN[props.align],
            !truncate && props.lineClamp && CLAMP[props.lineClamp],
            !singleLine && itemClasses(props)
          )}>
          {props.text}
        </Tag>
      )
    },
    Icon: ({ props }) => {
      const { singleLine } = useGenUi()
      return (
        <GenUiIcon
          symbol={props.symbol}
          fallback={genUiIcons[props.name]}
          aria-hidden
          size={ICON_SIZE[props.size]}
          className={cn(
            'shrink-0',
            TEXT_TONE[props.tone],
            props.size === 'sm' && 'size-3.5',
            props.symbol === 'dot' && 'size-2 fill-current',
            singleLine && 'size-3',
            props.tone !== 'default' && 'lucide-custom'
          )}
        />
      )
    },
    Image: ({ props }) => <GenUiImage {...props} />,
    Metric: ({ props }) => {
      const Icon = props.trend && TREND_ICON[props.trend]
      return (
        <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
          <span className="text-xs text-muted-foreground">{props.label}</span>
          <span className="text-2xl font-semibold tabular-nums">{props.value}</span>
          {props.delta && (
            <span className={cn('flex items-center gap-1 text-xs', METRIC_TONE[props.tone])}>
              {Icon && <Icon size={14} aria-hidden className="shrink-0" />}
              {props.delta}
            </span>
          )}
        </div>
      )
    },
    Badge: ({ props }) => {
      const { singleLine } = useGenUi()
      return (
        <Badge
          className={cn(
            singleLine ? 'h-4 min-w-0 shrink px-1 py-0' : 'w-fit max-w-full wrap-anywhere whitespace-normal',
            BADGE_TONE[props.tone]
          )}>
          {singleLine ? <span className="truncate">{props.label}</span> : props.label}
        </Badge>
      )
    },
    Progress: ({ props }) => (
      <div className="flex min-w-0 flex-col gap-1.5">
        {props.label && (
          <div className="flex justify-between text-xs">
            <span className="min-w-0 wrap-anywhere">{props.label}</span>
            <span className="shrink-0 text-muted-foreground tabular-nums">{Math.round(props.value)}%</span>
          </div>
        )}
        <Progress value={props.value} aria-label={props.label} />
      </div>
    ),
    Alert: ({ props }) => (
      <Alert
        className="min-w-0 wrap-anywhere"
        type={props.tone}
        showIcon
        message={props.title ?? props.text}
        description={props.title ? props.text : undefined}
      />
    ),
    Table: ({ props, children }) => {
      const form = useGenUi()
      return (
        <div className={props.cells ? 'min-w-0' : '@container/gen-table min-w-0'}>
          <Table className="@max-md/gen-table:block">
            <TableHeader className="@max-md/gen-table:block">
              <TableRow className="@max-md/gen-table:flex @max-md/gen-table:flex-wrap @max-md/gen-table:items-center @max-md/gen-table:gap-x-3">
                {props.columns.map((column) => {
                  const direction = column.key === props.sort?.key ? props.sort.direction : undefined
                  const Icon =
                    direction === 'ascending' ? ArrowUp : direction === 'descending' ? ArrowDown : ArrowUpDown
                  return (
                    <TableHead
                      key={column.key}
                      aria-sort={direction}
                      className={cn(
                        '@max-md/gen-table:h-auto @max-md/gen-table:px-0',
                        !column.sort && '@max-md/gen-table:sr-only',
                        column.align === 'end' && 'text-end',
                        column.width === 'content' && 'w-px whitespace-nowrap'
                      )}>
                      {column.sort ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="-mx-2"
                          onClick={() =>
                            form.sort(
                              props.id,
                              direction === 'descending'
                                ? undefined
                                : { key: column.key, direction: direction ? 'descending' : 'ascending' }
                            )
                          }>
                          {column.label}
                          <Icon aria-hidden className="size-3" />
                        </Button>
                      ) : (
                        column.label
                      )}
                    </TableHead>
                  )
                })}
              </TableRow>
            </TableHeader>
            <TableBody className="@max-md/gen-table:block">
              <TableColumnsContext value={props.columns}>
                {props.cells?.map((cells, index) => <Cells key={index} columns={props.columns} cells={cells} />) ??
                  children}
              </TableColumnsContext>
            </TableBody>
          </Table>
        </div>
      )
    },
    TableRow: ({ children }) => <Cells columns={use(TableColumnsContext)} cells={Children.toArray(children)} />,
    List: ({ props, children }) => {
      const [expanded, setExpanded] = useState(false)
      const ListTag = props.ordered ? 'ol' : 'ul'
      const items = props.items ?? Children.toArray(children)
      const preview = props.preview && props.preview.count < items.length ? props.preview : null
      const visible = preview && !expanded ? items.slice(0, preview.count) : items
      const list = (
        <ListTag
          className={cn(
            'flex min-w-0 flex-col text-sm wrap-anywhere',
            props.plain ? 'list-none gap-0.5' : ['gap-1 pl-5', props.ordered ? 'list-decimal!' : 'list-disc!']
          )}>
          {visible.map((item, index) => (
            <li key={props.ids[index] ?? index}>{item}</li>
          ))}
        </ListTag>
      )
      if (!preview) return list
      return (
        <div className="min-w-0">
          {list}
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="mt-1 py-0.5 text-xs text-muted-foreground hover:text-foreground focus-visible:underline">
            {expanded ? preview.less : preview.more}
          </button>
        </div>
      )
    },
    Divider: () => <Separator />,
    Chart: ({ props }) => {
      const className = cn('w-full', CHART_HEIGHT[props.height])
      const ariaLabel = props.title ?? props.type
      let chart: ReactNode
      if (props.pending) {
        chart = <Skeleton className={cn(className, 'rounded-lg')} />
      } else if (props.type === 'pie') {
        const values = props.series[0]?.values
        chart =
          values !== undefined && values.length === props.categories.length && values.every((v) => v === 0) ? (
            <dl className={cn(className, 'min-w-0 space-y-1 overflow-y-auto text-sm')}>
              {props.categories.map((category, index) => (
                <div key={index} className="flex min-w-0 justify-between gap-2">
                  <dt className="min-w-0 wrap-anywhere">{category}</dt>
                  <dd className="shrink-0 tabular-nums">{values[index]}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <Chart
              type="pie"
              ariaLabel={ariaLabel}
              className={className}
              data={props.categories.map((name, index) => ({ name, value: props.series[0]?.values[index] ?? 0 }))}
            />
          )
      } else {
        chart = (
          <Chart
            type={props.type}
            ariaLabel={ariaLabel}
            className={className}
            categories={props.categories}
            series={props.series.map((series) => ({ name: series.name, values: series.values }))}
            horizontal={props.horizontal}
            stack={props.stacked ? 'total' : undefined}
          />
        )
      }
      return (
        <figure className="flex min-w-0 flex-col gap-2">
          {props.title && <figcaption className="text-sm font-medium wrap-anywhere">{props.title}</figcaption>}
          {chart}
        </figure>
      )
    },
    Input: ({ props }) => {
      const { embedded } = useGenUi()
      const id = useId()
      const [value = '', setValue, interactive] = useField<string>(props)
      return (
        <FieldShell label={props.label} required={props.required} htmlFor={id}>
          {props.multiline ? (
            <TextareaInput
              id={id}
              rows={embedded ? 2 : 3}
              className={embedded ? 'text-xs' : undefined}
              aria-label={props.label ? undefined : props.placeholder}
              value={value}
              onValueChange={setValue}
              placeholder={props.placeholder}
              disabled={!interactive}
            />
          ) : (
            <Input
              id={id}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder={props.placeholder}
              disabled={!interactive}
            />
          )}
        </FieldShell>
      )
    },
    Select: ({ props }) => {
      const id = useId()
      const [value = '', setValue, interactive] = useField<string>(props)
      return (
        <FieldShell label={props.label} required={props.required} htmlFor={id}>
          <Select value={value} onValueChange={setValue} disabled={!interactive}>
            <SelectTrigger id={id} className="w-full">
              <SelectValue placeholder={props.placeholder} />
            </SelectTrigger>
            <SelectContent>
              {props.options.map((option) => (
                <SelectItem key={option} value={option}>
                  {option}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FieldShell>
      )
    },
    RadioGroup: ({ props }) => {
      const id = useId()
      const [value = '', setValue, interactive] = useField<string>(props)
      return (
        <FieldShell label={props.label} required={props.required} labelId={`${id}-label`}>
          <RadioGroup
            value={value}
            onValueChange={setValue}
            disabled={!interactive}
            aria-labelledby={props.label ? `${id}-label` : undefined}
            className={props.direction === 'horizontal' ? 'flex flex-wrap gap-4' : 'grid gap-2'}>
            {props.options.map((option, index) => (
              <ControlRow key={option} as="div" control={<RadioGroupItem id={`${id}-${index}`} value={option} />}>
                <Label htmlFor={`${id}-${index}`} className="font-normal wrap-anywhere">
                  {option}
                </Label>
              </ControlRow>
            ))}
          </RadioGroup>
        </FieldShell>
      )
    },
    CheckboxGroup: ({ props }) => {
      const id = useId()
      const [value = [], setValue, interactive] = useField<string[]>(props)
      if (props.hideLabel && props.options.length === 1 && props.label?.trim()) {
        const [option] = props.options
        return (
          <Checkbox
            aria-label={props.label}
            checked={value.includes(option)}
            disabled={!interactive}
            onCheckedChange={(checked) => setValue(checked === true ? [option] : [])}
          />
        )
      }
      return (
        <FieldShell label={props.label} required={props.required} labelId={`${id}-label`}>
          <div role="group" aria-labelledby={props.label ? `${id}-label` : undefined} className="grid gap-2">
            {props.options.map((option, index) => (
              <ControlRow
                key={option}
                as="div"
                control={
                  <Checkbox
                    id={`${id}-${index}`}
                    checked={value.includes(option)}
                    disabled={!interactive}
                    onCheckedChange={(checked) =>
                      setValue(
                        props.options.filter((item) => (item === option ? checked === true : value.includes(item)))
                      )
                    }
                  />
                }>
                <Label htmlFor={`${id}-${index}`} className="font-normal wrap-anywhere">
                  {option}
                </Label>
              </ControlRow>
            ))}
          </div>
        </FieldShell>
      )
    },
    Button: ({ props, children }) => {
      const hintId = useId()
      const form = useGenUi()
      const state = form.state.buttons.get(props.id)
      const message = state?.message
      const run = props.actionRef
        ? form.actions?.get(props.actionRef)
        : message !== undefined && form.send
          ? () => form.send?.(message)
          : undefined
      const showMissingFieldHint = !form.streaming && state?.missingField === true
      const content = props.composed ? (
        <ButtonContentContext value={true}>{children}</ButtonContentContext>
      ) : (
        props.label
      )
      const disabled = !form.interactive || !run
      if (use(MenuContext))
        return (
          <DropdownMenuItem
            aria-label={props.label}
            textValue={props.label}
            className="min-w-0 wrap-anywhere whitespace-normal"
            disabled={disabled}
            onSelect={run}>
            {content}
          </DropdownMenuItem>
        )
      const hint = props.actionRef && form.actionHint?.actionRef === props.actionRef ? form.actionHint : undefined
      const button = (
        <Button
          type="button"
          className={cn(
            'max-w-full min-w-0 wrap-anywhere whitespace-normal',
            props.width === 'fill' ? 'w-full' : 'w-fit',
            props.width !== 'content' && 'shrink',
            props.align === 'start' && 'justify-start text-start',
            itemClasses(props),
            props.variant === 'ghost' &&
              props.size === 'sm' &&
              'min-h-6 px-0 py-1 hover:bg-resource-list-row-hover focus-visible:bg-resource-list-row-hover'
          )}
          aria-label={props.composed ? props.label : undefined}
          title={!hint && props.composed && props.align === 'start' ? props.label : undefined}
          size={props.size === 'sm' ? 'sm' : 'default'}
          variant={BUTTON_VARIANT[props.variant]}
          disabled={disabled}
          {...(showMissingFieldHint && { 'aria-describedby': hintId })}
          onClick={run ? () => run() : undefined}>
          {content}
        </Button>
      )
      if (hint && !disabled)
        return (
          <NormalTooltip disableHoverableContent content={hint.content}>
            {button}
          </NormalTooltip>
        )
      if (!showMissingFieldHint) return button

      return (
        <div className="flex min-w-min flex-col gap-1">
          {button}
          <p id={hintId} className="text-sm wrap-anywhere text-muted-foreground">
            {form.missingFieldHint ?? DEFAULT_MISSING_FIELD_HINT}
          </p>
        </div>
      )
    }
  }
})
