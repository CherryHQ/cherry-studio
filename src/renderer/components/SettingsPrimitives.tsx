import React from 'react'

import { HelpTooltip, PageHeader, ScrollArea } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import type { ThemeMode } from '@shared/data/preference/preferenceTypes'

export function MetricSparkline({
  values,
  minRange = 0,
  className
}: {
  values: number[]
  minRange?: number
  className?: string
}) {
  const recentValues = values.slice(-64)
  const maxValue = Math.max(...recentValues, 0)
  const minValue = Math.min(...recentValues, maxValue)
  const range = Math.max(maxValue - minValue, minRange)
  const center = (maxValue + minValue) / 2
  const width = 48
  const height = 32
  const xStep = recentValues.length > 1 ? width / (recentValues.length - 1) : width

  const points = recentValues
    .map((value, index) => {
      const ratio = range === 0 ? 0.5 : 0.5 + (value - center) / range
      const x = index * xStep
      const y = height - ratio * (height - 4) - 2

      return `${x},${y}`
    })
    .join(' ')

  return (
    <div className={cn('flex h-8 w-12 shrink-0 items-center text-primary', className)} aria-hidden>
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="h-full w-full">
        <polyline
          points={points}
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  )
}

export const SettingDivider = ({
  className,
  orientation = 'horizontal',
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { orientation?: 'horizontal' | 'vertical' }) => (
  <div
    role="separator"
    aria-orientation={orientation}
    className={cn(
      'shrink-0',
      orientation === 'horizontal' ? 'my-3 h-px w-full bg-border-subtle' : 'mx-2.5 h-full w-px bg-border-subtle',
      className
    )}
    {...props}
  />
)

export const SettingsPageHeader = ({
  title,
  description,
  help,
  leading,
  tabs,
  action,
  actionLayout,
  inset = true,
  className
}: {
  title: React.ReactNode
  description?: React.ReactNode
  help?: React.ReactNode
  leading?: React.ReactNode
  tabs?: React.ReactNode
  action?: React.ReactNode
  actionLayout?: 'toolbar'
  inset?: boolean
  className?: string
}) => (
  <div
    className={cn(
      'mb-5 flex min-h-8 items-start justify-between gap-x-4 gap-y-2 @2xl/settings:mb-6',
      tabs ? 'flex-nowrap' : 'flex-wrap',
      inset && 'px-4',
      actionLayout === 'toolbar' && 'items-center',
      className
    )}>
    <div className={cn('min-w-0', Boolean(tabs) && 'flex-1')}>
      <div className={cn('flex min-w-0 items-center', tabs ? 'gap-4' : 'gap-1.5')}>
        {leading}
        <PageHeader
          title={title}
          className={cn('m-0 min-w-0 p-0', tabs ? 'shrink-0' : 'shrink')}
          titleClassName="flex items-center gap-2 text-xl leading-7 font-semibold tracking-tight text-foreground"
        />
        {help && <HelpTooltip content={help} />}
        {tabs}
      </div>
      {description && <p className="mt-1.5 text-[13px] leading-5 text-muted-foreground">{description}</p>}
    </div>
    {action && (
      <div
        className={cn(
          'flex min-w-0 items-center gap-2',
          tabs ? 'max-w-[65%] flex-nowrap' : 'max-w-full flex-wrap',
          actionLayout === 'toolbar' && 'ml-auto'
        )}>
        {action}
      </div>
    )}
  </div>
)

export const SettingContainer = ({
  className,
  theme,
  ...props
}: React.ComponentPropsWithoutRef<'div'> & { theme?: ThemeMode }) => (
  <div
    data-theme-mode={theme}
    className={cn('flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-4 [&::-webkit-scrollbar]:hidden', className)}
    {...props}
  />
)

export type SettingsContentWidth = 'form' | 'wide'

const settingsContentPaddingClassName =
  'px-2 py-4 @lg/settings:px-4 @lg/settings:py-5 @2xl/settings:px-6 @2xl/settings:py-6'

const settingsContentWidthClassName: Record<SettingsContentWidth, string> = {
  form: 'max-w-[var(--settings-content-max-width,var(--container-3xl))]',
  wide: 'max-w-[var(--settings-content-max-width,var(--container-5xl))]'
}

// Shared settings content column; pages with internal split layouts own their containers.
export const SettingsContentColumn = ({
  className,
  innerClassName,
  theme,
  width = 'form',
  children,
  viewportProps,
  contentProps,
  ...rest
}: React.ComponentPropsWithoutRef<typeof ScrollArea> & {
  theme?: ThemeMode
  width?: SettingsContentWidth
  innerClassName?: string
}) => (
  <ScrollArea
    className={cn('@container/settings min-h-0 min-w-0 flex-1', className)}
    viewportProps={{ ...viewportProps, 'data-theme-mode': theme }}
    contentProps={{
      ...contentProps,
      className: cn(settingsContentPaddingClassName, contentProps?.className)
    }}
    {...rest}>
    <div className={cn('mx-auto w-full shrink-0', settingsContentWidthClassName[width], innerClassName)}>
      {children}
    </div>
  </ScrollArea>
)

// Non-scrolling counterpart for pages that own their scroll boundary.
export const SettingsContentBody = ({
  className,
  innerClassName,
  width = 'form',
  children,
  ...rest
}: React.ComponentPropsWithoutRef<'div'> & { width?: SettingsContentWidth; innerClassName?: string }) => (
  <div className={cn('flex min-h-full w-full min-w-0 flex-col', settingsContentPaddingClassName, className)} {...rest}>
    <div className={cn('mx-auto w-full', settingsContentWidthClassName[width], innerClassName)}>{children}</div>
  </div>
)

export const SettingTitle = ({ className, ...props }: React.ComponentPropsWithRef<'div'>) => (
  <div
    className={cn(
      'flex items-center justify-between text-sm leading-5 font-semibold text-foreground select-none',
      className
    )}
    {...props}
  />
)

export const SettingSubtitle = ({
  ref,
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { ref?: React.RefObject<HTMLDivElement | null> }) => (
  <div ref={ref} className={cn('text-sm font-semibold text-foreground select-none', className)} {...props} />
)

export const SettingDescription = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('mt-2.5 text-xs text-muted-foreground', className)} {...props} />
)

export const SettingRow = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div
    className={cn(
      'flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 @xl/settings:gap-x-6',
      className
    )}
    {...props}
  />
)

export const SettingRowTitle = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div
    className={cn('flex min-w-0 flex-wrap items-center gap-1.5 text-[13px] leading-5 text-foreground', className)}
    {...props}
  />
)

export const SettingHelpTextRow = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex items-center py-1.25', className)} {...props} />
)

export const SettingHelpText = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('text-[11px] text-muted-foreground', className)} {...props} />
)

export const SettingHelpLink = ({ className, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
  <a
    className={cn(
      'cursor-pointer text-[11px] text-link hover:underline focus-visible:underline focus-visible:outline-hidden',
      className
    )}
    {...props}
  />
)

export const SettingTitleExternalLink = ({
  className,
  target = '_blank',
  rel = 'noreferrer',
  ...props
}: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
  <a
    target={target}
    rel={rel}
    className={cn('inline-flex items-center text-link hover:underline', className)}
    {...props}
  />
)

const flattenLeadingFragments = (nodes: React.ReactNode): React.ReactNode[] => {
  if (nodes === null || nodes === undefined || typeof nodes === 'boolean') return []
  if (Array.isArray(nodes)) {
    return nodes.flatMap(flattenLeadingFragments)
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(nodes) && nodes.type === React.Fragment) {
    return flattenLeadingFragments(nodes.props.children)
  }
  return [nodes]
}

const extractCardHeader = (children: React.ReactNode): { header: React.ReactNode | null; body: React.ReactNode } => {
  const flat = flattenLeadingFragments(children)
  if (flat.length < 2) return { header: null, body: children }
  const [first, ...rest] = flat
  if (!React.isValidElement(first) || first.type !== SettingTitle) {
    return { header: null, body: children }
  }
  const body =
    rest.length > 0 && React.isValidElement(rest[0]) && rest[0].type === SettingDivider ? rest.slice(1) : rest
  if (body.length === 0) return { header: null, body: children }
  return { header: first, body }
}

export const SettingGroup = ({
  className,
  style,
  theme,
  variant = 'card',
  children,
  ...props
}: React.ComponentPropsWithoutRef<'div'> & { theme?: ThemeMode; variant?: 'card' | 'plain' }) => {
  if (variant === 'card') {
    const { header, body } = extractCardHeader(children)
    if (header) {
      return (
        <section data-theme-mode={theme} className="mt-7 first:mt-0" {...props}>
          <div className="mb-2.5 px-4">{header}</div>
          <div
            style={{
              backgroundColor: 'var(--settings-group-background, var(--card))',
              ...style
            }}
            className={cn('rounded-xl border border-border/60 bg-card px-4 py-3.5 dark:border-border/80', className)}>
            {body}
          </div>
        </section>
      )
    }
  }

  return (
    <div
      data-theme-mode={theme}
      style={{
        backgroundColor: variant === 'card' ? 'var(--settings-group-background, var(--card))' : undefined,
        ...style
      }}
      className={cn(
        variant === 'card'
          ? 'mt-7 rounded-xl border border-border/60 bg-card px-4 py-3.5 first:mt-0 dark:border-border/80'
          : 'mt-2 border-t border-border-subtle pt-3 first:mt-0 first:border-t-0 first:pt-0',
        className
      )}
      {...props}>
      {children}
    </div>
  )
}
