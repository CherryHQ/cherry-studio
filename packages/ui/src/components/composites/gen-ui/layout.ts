import type { GenUiNodeProps } from '@cherrystudio/gen-ui-protocol'
import { cn } from '@cherrystudio/ui/lib/utils'

const GAP = { none: 'gap-0', xs: 'gap-1', sm: 'gap-2', md: 'gap-3', lg: 'gap-5' }
const ALIGN = { start: 'items-start', center: 'items-center', end: 'items-end', stretch: 'items-stretch' }
const SELF = { start: 'self-start', center: 'self-center', end: 'self-end', stretch: 'self-stretch' }
const PADDING = { none: 'p-0', xs: 'p-1', sm: 'p-2', md: 'p-3', lg: 'p-5' }
const MARGIN = { none: 'm-0', xs: 'm-1', sm: 'm-2', md: 'm-3', lg: 'm-5' }
const RADIUS = { none: 'rounded-none', sm: 'rounded-sm', md: 'rounded-md', lg: 'rounded-lg' }
const MIN_WIDTH = { sm: 'min-w-[min(100%,4rem)]', md: 'min-w-[min(100%,8rem)]', lg: 'min-w-[min(100%,12rem)]' }
const MAX_WIDTH = { sm: 'max-w-[min(100%,16rem)]', md: 'max-w-[min(100%,24rem)]', lg: 'max-w-[min(100%,32rem)]' }
const MIN_HEIGHT = { sm: 'min-h-6', md: 'min-h-8', lg: 'min-h-12' }
const HEIGHT = { sm: 'h-16', md: 'h-32', lg: 'h-48' }
export const SCROLL_LIMIT = { sm: 'max-h-32', md: 'max-h-56', lg: 'max-h-80' }

export type FlexAxis = 'horizontal' | 'vertical'

type Item = Pick<GenUiNodeProps<'Stack'>, 'grow' | 'shrink' | 'alignSelf' | 'basis'>
export function itemClasses({ grow, shrink, alignSelf, basis }: Item, axis: FlexAxis = 'vertical') {
  return cn(
    basis === 'content' && 'basis-auto',
    basis === 'fill' && (axis === 'horizontal' ? 'grow basis-0' : 'grow basis-auto'),
    grow !== undefined && (grow ? 'grow' : 'grow-0'),
    shrink !== undefined && (shrink ? 'shrink' : 'shrink-0'),
    alignSelf && SELF[alignSelf]
  )
}

export function boxClasses(props: GenUiNodeProps<'Stack' | 'Grid'>, axis: FlexAxis = 'vertical') {
  return cn(
    'max-w-full min-w-0',
    GAP[props.gap],
    props.align && ALIGN[props.align],
    props.width === 'fill' && (!props.margin || props.margin === 'none') && 'w-full',
    props.width === 'content' && 'w-fit',
    props.minWidth && MIN_WIDTH[props.minWidth],
    props.maxWidth && MAX_WIDTH[props.maxWidth],
    props.minHeight && MIN_HEIGHT[props.minHeight],
    props.height && [HEIGHT[props.height], 'scroll-p-[3px] overflow-y-auto p-[3px]'],
    props.padding && PADDING[props.padding],
    props.margin && MARGIN[props.margin],
    props.surface === 'muted' && 'bg-muted text-foreground',
    props.surface === 'default' && 'bg-background text-foreground',
    props.radius && RADIUS[props.radius],
    props.border && 'border border-border',
    itemClasses(props, axis)
  )
}
