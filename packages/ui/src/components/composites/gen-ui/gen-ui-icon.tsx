import { lazy, Suspense } from 'react'

import {
  DEFAULT_ICON_STROKE_WIDTH,
  Icon,
  type IconGlyphComponent,
  type IconSize,
  type IconTone,
  ICON_SIZES,
  iconVariants
} from '@cherrystudio/ui/components/primitives/icon'
import { cn } from '@cherrystudio/ui/lib/utils'

import { symbolAliases } from './icons'

export interface GenUiIconProps {
  symbol?: string
  fallback: IconGlyphComponent
  size?: IconSize | number
  tone?: IconTone
  strokeWidth?: number
  className?: string
  'aria-hidden'?: boolean | 'true' | 'false'
  'aria-label'?: string
  role?: string
}

// Use the local module table only. An unavailable glyph must not hide the semantic icon.
const LocalIcon = lazy(async () => {
  const { DynamicIcon, dynamicIconImports } = await import('lucide-react/dynamic')
  function Local({
    symbol,
    fallback,
    size,
    tone = 'default',
    strokeWidth = DEFAULT_ICON_STROKE_WIDTH,
    className,
    'aria-hidden': ariaHidden,
    'aria-label': ariaLabel,
    role
  }: GenUiIconProps) {
    const fallbackElement = (
      <Icon
        icon={fallback}
        size={size}
        tone={tone}
        strokeWidth={strokeWidth}
        className={className}
        aria-hidden={ariaHidden}
        aria-label={ariaLabel}
        role={role}
      />
    )
    if (!symbol || !Object.hasOwn(dynamicIconImports, symbol)) return fallbackElement
    const sizeVariant: IconSize | undefined = typeof size === 'number' ? undefined : (size ?? 'md')
    const pixelSize = typeof size === 'number' ? size : typeof size === 'string' ? ICON_SIZES[size] : undefined
    return (
      <DynamicIcon
        key={symbol}
        name={symbol as keyof typeof dynamicIconImports}
        size={pixelSize}
        strokeWidth={strokeWidth}
        aria-hidden={ariaHidden ?? (ariaLabel ? undefined : true)}
        aria-label={ariaLabel}
        role={role ?? (ariaLabel ? 'img' : undefined)}
        className={cn(iconVariants({ size: sizeVariant, tone }), className)}
        fallback={() => fallbackElement}
      />
    )
  }
  return { default: Local }
})

export function GenUiIcon({ symbol, fallback, ...props }: GenUiIconProps) {
  if (!symbol) return <Icon icon={fallback} {...props} />
  if (Object.hasOwn(symbolAliases, symbol)) {
    return <Icon icon={symbolAliases[symbol as keyof typeof symbolAliases]} {...props} />
  }
  return (
    <Suspense fallback={<Icon icon={fallback} {...props} />}>
      <LocalIcon symbol={symbol} fallback={fallback} {...props} />
    </Suspense>
  )
}
