import { type ComponentType, lazy, Suspense } from 'react'

import { symbolAliases } from './icons'

type GlyphProps = { className?: string; size?: number; strokeWidth?: number; 'aria-hidden'?: boolean }
type IconProps = GlyphProps & { symbol?: string; fallback: ComponentType<GlyphProps> }

// Use the local module table only. An unavailable glyph must not hide the semantic icon.
const LocalIcon = lazy(async () => {
  const { DynamicIcon, dynamicIconImports } = await import('lucide-react/dynamic')
  function Local({ symbol, fallback: Fallback, ...props }: IconProps) {
    if (!symbol || !Object.hasOwn(dynamicIconImports, symbol)) return <Fallback {...props} />
    return (
      <DynamicIcon
        key={symbol}
        name={symbol as keyof typeof dynamicIconImports}
        {...props}
        fallback={() => <Fallback {...props} />}
      />
    )
  }
  return { default: Local }
})

export function GenUiIcon({ symbol, fallback: Fallback, ...props }: IconProps) {
  if (!symbol) return <Fallback {...props} />
  if (Object.hasOwn(symbolAliases, symbol)) {
    const Icon = symbolAliases[symbol as keyof typeof symbolAliases]
    return <Icon {...props} />
  }
  return (
    <Suspense fallback={<Fallback {...props} />}>
      <LocalIcon symbol={symbol} fallback={Fallback} {...props} />
    </Suspense>
  )
}
