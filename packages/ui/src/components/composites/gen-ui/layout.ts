import type { GenUiNodeProps } from '@cherrystudio/gen-ui-protocol'
import type { IconSize } from '@cherrystudio/ui/components/primitives/icon'
import { cn } from '@cherrystudio/ui/lib/utils'

const CLAMP = { 1: 'line-clamp-1', 2: 'line-clamp-2', 3: 'line-clamp-3' }
const JUSTIFY = {
  start: 'justify-start',
  center: 'justify-center',
  end: 'justify-end',
  between: 'justify-between'
} as const
const GEN_UI_ICON_SIZE: Record<GenUiNodeProps<'Icon'>['size'], IconSize> = { sm: 'sm', md: 'md', lg: 'xl' }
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

type Item = Pick<GenUiNodeProps<'Stack'>, 'grow' | 'shrink' | 'alignSelf' | 'basis'>
function itemClasses({ grow, shrink, alignSelf, basis }: Item) {
  return cn(
    basis === 'content' && 'basis-auto',
    basis === 'fill' && 'grow basis-0',
    grow !== undefined && (grow ? 'grow' : 'grow-0'),
    shrink !== undefined && (shrink ? 'shrink' : 'shrink-0'),
    alignSelf && SELF[alignSelf]
  )
}

export function boxClasses(props: GenUiNodeProps<'Stack' | 'Grid'>) {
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
    itemClasses(props)
  )
}

const BADGE_INTERACTIVE_TEXT =
  'group-hover/badge:underline group-hover/badge:underline-offset-2 group-focus-visible/badge:underline group-focus-visible/badge:underline-offset-2'
const BADGE_INTERACTIVE_FOREGROUND = 'group-hover/badge:text-foreground group-focus-visible/badge:text-foreground'

function layoutFor(mode: 'flow' | 'inline' | 'badge') {
  const badge = mode === 'badge'
  const inline = mode === 'inline'
  return {
    root: badge ? ('span' as const) : ('div' as const),
    rootClass: badge ? 'pointer-events-none w-auto' : 'w-full',
    tabIndex: badge ? undefined : -1,
    textTag: badge ? ('span' as const) : ('p' as const),
    badgeClass: badge ? 'h-4 min-w-0 shrink px-1 py-0' : 'w-fit max-w-full wrap-anywhere whitespace-normal',
    badgeLabel: badge ? cn('min-w-0 truncate', BADGE_INTERACTIVE_TEXT) : undefined,

    stack(props: GenUiNodeProps<'Stack'>) {
      const row = props.direction === 'horizontal'
      return cn(
        'flex',
        boxClasses(props),
        row ? 'flex-row' : 'flex-col',
        props.justify && JUSTIFY[props.justify],
        (props.wrap || (inline && row)) && 'flex-wrap',
        badge && 'flex-row flex-nowrap items-center',
        badge && props.gap !== 'none' && 'gap-1'
      )
    },
    text(props: GenUiNodeProps<'Text'>) {
      const truncate = badge || props.truncate
      return {
        title: truncate || props.lineClamp ? props.text : undefined,
        variant: badge && props.variant !== 'caption' ? ('label' as const) : props.variant,
        className: cn(
          truncate ? 'min-w-0 truncate' : 'min-w-0 wrap-anywhere whitespace-pre-wrap',
          props.truncate && !badge && 'flex-1',
          props.variant === 'label' && !truncate && 'max-w-full shrink-0',
          !truncate && props.lineClamp && CLAMP[props.lineClamp],
          !badge && itemClasses(props),
          badge && BADGE_INTERACTIVE_TEXT,
          badge && (!props.tone || props.tone === 'default' || props.tone === 'muted') && BADGE_INTERACTIVE_FOREGROUND,
          inline && props.shrink === false && 'max-w-full',
          inline && truncate && props.shrink !== false && 'grow basis-0'
        )
      }
    },
    icon(props: GenUiNodeProps<'Icon'>) {
      return {
        size: badge ? ('xs' as const) : GEN_UI_ICON_SIZE[props.size],
        className: props.symbol === 'dot' ? cn('fill-current', !badge && 'size-2') : undefined
      }
    },
    button(props: GenUiNodeProps<'Button'> & { composed: boolean }) {
      return cn(
        'max-w-full min-w-0 wrap-anywhere whitespace-normal',
        props.width === 'fill' ? 'w-full' : 'w-fit',
        props.width !== 'content' && 'shrink',
        props.align === 'start' && 'justify-start text-start',
        itemClasses(props),
        inline && 'flex-wrap',
        // A text action needs its label. A composed action can give space back inside its own row.
        inline && (!props.composed ? 'basis-auto' : 'min-w-[min(100%,2rem)]')
      )
    }
  }
}

export const genUiLayouts = { flow: layoutFor('flow'), inline: layoutFor('inline'), badge: layoutFor('badge') }
