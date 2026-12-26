import { defineCatalog, type Spec } from '@json-render/core'
import { defineRegistry } from '@json-render/react'
import { schema } from '@json-render/react/schema'
import { Minus, TrendingDown, TrendingUp } from 'lucide-react'
import { Children, type ReactNode, useId, useMemo } from 'react'
import type * as z from 'zod'

import {
  genUiCatalog,
  type GenUiComponentName,
  type GenUiDocument,
  type GenUiNode,
  type GenUiNodeProps
} from '@cherrystudio/gen-ui-protocol'
import { Alert } from '@cherrystudio/ui/components/primitives/alert'
import { Badge } from '@cherrystudio/ui/components/primitives/badge'
import { Button } from '@cherrystudio/ui/components/primitives/button'
import { Checkbox } from '@cherrystudio/ui/components/primitives/checkbox'
import { ControlRow } from '@cherrystudio/ui/components/primitives/control-row'
import { Input } from '@cherrystudio/ui/components/primitives/input'
import { Label } from '@cherrystudio/ui/components/primitives/label'
import { Progress } from '@cherrystudio/ui/components/primitives/progress'
import { RadioGroup, RadioGroupItem } from '@cherrystudio/ui/components/primitives/radio-group'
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
import { cn } from '@cherrystudio/ui/lib/utils'

import { Chart } from '../chart'
import { useGenUi } from './context'
import { genUiIcons } from './icons'
import { GenUiImage } from './image'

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
  Grid: { placeholders: number[] }
  Tabs: { labels: string[] }
  Table: Omit<GenUiNodeProps<'Table'>, 'rows'> & { cells: Cell[][] }
  Button: { id: string }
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
    case 'Tabs':
      return {
        labels: node.children.map((id) => {
          const tab = Object.hasOwn(nodes, id) ? nodes[id] : undefined
          return tab?.type === 'Tab' ? tab.props.label : ''
        })
      }
    case 'Table': {
      const { rows, ...rest } = node.props
      return {
        ...rest,
        cells: rows.map((row) =>
          rest.columns.map((column) => (Object.hasOwn(row, column.key) ? (row[column.key] ?? null) : null))
        )
      }
    }
    case 'Button':
      return { ...node.props, id: node.id }
    default:
      return node.props
  }
}

/** Maps a document onto the json-render spec the desktop registry renders. */
export function toRenderSpec(document: GenUiDocument): Spec {
  const elements: Spec['elements'] = Object.fromEntries(
    Object.values(document.nodes).map((node) => [
      node.id,
      { type: node.type, props: renderProps(node, document.nodes), children: node.children }
    ])
  )
  return { root: document.root, elements }
}

const GAP = { none: 'gap-0', xs: 'gap-1', sm: 'gap-2', md: 'gap-3', lg: 'gap-5' } as const
const ALIGN = { start: 'items-start', center: 'items-center', end: 'items-end', stretch: 'items-stretch' } as const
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
const BUTTON_VARIANT = { primary: 'default', secondary: 'secondary', outline: 'outline' } as const

function useField<T>(field: { name: string }) {
  const form = useGenUi()
  const value = form.state.values.get(field.name) as T | undefined
  return [value, (next: T) => form.setValue(field.name, next), form.interactive] as const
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
    Stack: ({ props, children }) => (
      <div
        className={cn(
          'flex min-w-0',
          props.direction === 'horizontal' ? 'flex-row' : 'flex-col',
          GAP[props.gap],
          props.align && ALIGN[props.align],
          props.justify && JUSTIFY[props.justify],
          props.wrap && 'flex-wrap'
        )}>
        {children}
      </div>
    ),
    Grid: ({ props, children }) => (
      <div className={cn('grid min-w-0', COLUMNS[props.columns as keyof typeof COLUMNS], GAP[props.gap])}>
        {children}
        {props.placeholders.map((cell) => (
          <Skeleton key={cell} className="min-h-16 rounded-lg" />
        ))}
      </div>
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
      const panels = Children.toArray(children)
      return (
        <Tabs defaultValue="0" className="max-w-full min-w-0">
          <div className="overflow-x-auto">
            <TabsList className="flex">
              {props.labels.map((label, index) => (
                <TabsTrigger key={index} value={String(index)}>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          {props.labels.map((_, index) => (
            <TabsContent key={index} value={String(index)}>
              {panels[index]}
            </TabsContent>
          ))}
        </Tabs>
      )
    },
    Tab: ({ children }) => <div className="flex min-w-0 flex-col gap-3">{children}</div>,
    Text: ({ props }) => (
      <p
        className={cn(
          'min-w-0 wrap-anywhere whitespace-pre-wrap',
          TEXT_VARIANT[props.variant],
          TEXT_TONE[props.tone],
          props.weight && WEIGHT[props.weight],
          props.align && TEXT_ALIGN[props.align]
        )}>
        {props.text}
      </p>
    ),
    Icon: ({ props }) => {
      const Glyph = genUiIcons[props.name]
      return <Glyph aria-hidden size={ICON_SIZE[props.size]} className={cn('shrink-0', TEXT_TONE[props.tone])} />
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
    Badge: ({ props }) => <Badge className={cn('w-fit', BADGE_TONE[props.tone])}>{props.label}</Badge>,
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
    Table: ({ props }) => (
      <Table>
        <TableHeader>
          <TableRow>
            {props.columns.map((column) => (
              <TableHead key={column.key} className={column.align === 'end' ? 'text-end' : undefined}>
                {column.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {props.cells.map((row, rowIndex) => (
            <TableRow key={rowIndex}>
              {props.columns.map((column, columnIndex) => (
                <TableCell
                  key={column.key}
                  className={cn('whitespace-normal', column.align === 'end' && 'text-end tabular-nums')}>
                  {row[columnIndex] ?? ''}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    ),
    List: ({ props }) => {
      const ListTag = props.ordered ? 'ol' : 'ul'
      return (
        <ListTag
          className={cn(
            'flex flex-col gap-1 pl-5 text-sm wrap-anywhere',
            props.ordered ? 'list-decimal!' : 'list-disc!'
          )}>
          {props.items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ListTag>
      )
    },
    Divider: () => <Separator />,
    Chart: ({ props }) => {
      const { chartLegendLabel, chartUnnamedCategoryLabel } = useGenUi()
      // Memoized so unrelated form edits reuse the chart element: a rebuilt option replaces the legend and restores hidden sectors.
      const chart = useMemo(() => {
        const className = cn('w-full', CHART_HEIGHT[props.height])
        const ariaLabel = props.title ?? props.type
        if (props.pending) return <Skeleton className={cn(className, 'rounded-lg')} />
        if (props.type === 'pie') {
          const values = props.series[0]?.values
          if (values !== undefined && values.length === props.categories.length && values.every((v) => v === 0)) {
            return (
              <dl className={cn(className, 'min-w-0 space-y-1 overflow-y-auto text-sm')}>
                {props.categories.map((category, index) => (
                  <div key={index} className="flex min-w-0 justify-between gap-2">
                    <dt className="min-w-0 wrap-anywhere">{category}</dt>
                    <dd className="shrink-0 tabular-nums">{values[index]}</dd>
                  </div>
                ))}
              </dl>
            )
          }
          return (
            <Chart
              type="pie"
              ariaLabel={ariaLabel}
              className={className}
              data={props.categories.map((name, index) => ({ name, value: props.series[0]?.values[index] ?? 0 }))}
              legendLabel={props.legendLabel ?? chartLegendLabel}
              unnamedCategoryLabel={chartUnnamedCategoryLabel}
            />
          )
        }
        return (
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
      }, [props, chartLegendLabel, chartUnnamedCategoryLabel])
      return (
        <figure className="flex min-w-0 flex-col gap-2">
          {props.title && <figcaption className="text-sm font-medium wrap-anywhere">{props.title}</figcaption>}
          {chart}
        </figure>
      )
    },
    Input: ({ props }) => {
      const id = useId()
      const [value = '', setValue, interactive] = useField<string>(props)
      return (
        <FieldShell label={props.label} required={props.required} htmlFor={id}>
          {props.multiline ? (
            <TextareaInput
              id={id}
              rows={3}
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
    Button: ({ props }) => {
      const hintId = useId()
      const form = useGenUi()
      const state = form.state.buttons.get(props.id)
      const message = state?.message
      const showMissingFieldHint = !form.streaming && state?.missingField === true
      const button = (
        <Button
          className="w-fit max-w-full min-w-0 shrink wrap-anywhere whitespace-normal"
          variant={BUTTON_VARIANT[props.variant]}
          disabled={!form.interactive || message === undefined}
          aria-describedby={showMissingFieldHint ? hintId : undefined}
          onClick={() => message !== undefined && form.send(message)}>
          {props.label}
        </Button>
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
