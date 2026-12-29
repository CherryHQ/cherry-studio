import { Image, Text, View } from 'nsh'
import { Badge, Button } from 'nsh-shadcn'

import type { Copy } from './i18n'

/**
 * Official Cherry Studio coral-red squircle brand icon derived from
 * `build/icon.png` and `src/renderer/assets/images/cherry-text-logo.svg`.
 * Vector SVG ensures crisp rendering across every Windows DPI scale.
 */
const CHERRY_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96">
  <defs>
    <linearGradient id="cg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#FF6767"/>
      <stop offset="100%" stop-color="#EA5455"/>
    </linearGradient>
  </defs>
  <rect width="96" height="96" rx="22" fill="url(#cg)"/>
  <g transform="translate(23.5, 14.5) scale(1.0)">
    <path fill="#FFFFFF" d="M16.72,51.21c-4.45,0-8.64-1.78-11.81-5.01-3.17-3.23-4.91-7.51-4.91-12.04s1.74-8.81,4.91-12.04,7.36-5.01,11.81-5.01,8.71,1.82,11.82,4.99c2.32,2.36,2.32,6.2,0,8.56-2.32,2.36-6.08,2.36-8.4,0-.9-.92-2.15-1.45-3.43-1.45-2.63,0-4.85,2.26-4.85,4.94s2.22,4.94,4.85,4.94c1.28,0,2.52-.53,3.43-1.45,2.32-2.36,6.08-2.36,8.4,0,2.32,2.36,2.32,6.2,0,8.56-3.11,3.17-7.42,4.99-11.82,4.99Z"/>
    <path fill="#FFFFFF" d="M32.05,66.73c-4.45,0-8.64-1.78-11.81-5.01s-4.91-7.51-4.91-12.04,1.79-8.88,4.9-12.06c2.32-2.36,6.08-2.36,8.4,0,2.32,2.36,2.32,6.2,0,8.56-.9.92-1.42,2.19-1.42,3.49,0,2.68,2.22,4.94,4.85,4.94s4.85-2.26,4.85-4.94c0-.95-.23-2.31-1.32-3.43-3.13-3.19-4.92-7.6-4.92-12.09s1.74-8.81,4.91-12.04,7.36-5.01,11.81-5.01,8.64,1.78,11.81,5.01,4.91,7.51,4.91,12.04-1.79,8.88-4.9,12.06c-2.32,2.36-6.08,2.36-8.4,0-2.32-2.36-2.32-6.2,0-8.56.9-.92,1.42-2.19,1.42-3.49,0-2.68-2.22-4.94-4.85-4.94s-4.85,2.26-4.85,4.94c0,1.31.53,2.6,1.45,3.53,3.1,3.16,4.8,7.42,4.8,11.99s-1.74,8.81-4.91,12.04c-3.17,3.23-7.36,5.01-11.81,5.01Z"/>
    <path fill="#FFFFFF" d="M32.05,19.09l-9.72-9.12c-1.5-1.4-1.57-3.75-.17-5.25,1.4-1.49,3.75-1.57,5.25-.17l3.89,3.65,5.53-6.83c1.29-1.59,3.63-1.84,5.22-.55,1.59,1.29,1.84,3.63.55,5.22l-10.56,13.05Z"/>
  </g>
</svg>`

export const CHERRY_ICON_URI = `data:image/svg+xml;utf8,${encodeURIComponent(CHERRY_ICON_SVG)}`

export type BrandAccent = 'cherry' | 'success' | 'error'

export function BrandAccentBar(props: { accent: () => BrandAccent }) {
  const barClass = () => {
    const a = props.accent()
    if (a === 'success') return 'h-1 w-full bg-[#16A34A]'
    if (a === 'error') return 'h-1 w-full bg-[#DC2626]'
    return 'h-1 w-full bg-[#EA5E5D]'
  }
  return <View class={barClass()} />
}

export function CherryProgressBar(props: { percent: () => number; accent: () => BrandAccent }) {
  const trackClass = () => {
    const a = props.accent()
    if (a === 'success') return 'h-2.5 w-full rounded-full overflow-hidden bg-[#16A34A]/15'
    if (a === 'error') return 'h-2.5 w-full rounded-full overflow-hidden bg-[#DC2626]/15'
    return 'h-2.5 w-full rounded-full overflow-hidden bg-[#EA5E5D]/15'
  }
  const fillClass = () => {
    const a = props.accent()
    if (a === 'success') return 'h-full rounded-full bg-[#16A34A]'
    if (a === 'error') return 'h-full rounded-full bg-[#DC2626]'
    return 'h-full rounded-full bg-[#EA5E5D]'
  }
  const widthPct = () => `${Math.max(4, Math.min(100, props.percent()))}%`
  return (
    <View class={trackClass()}>
      <View class={fillClass()} style={{ width: widthPct() }} />
    </View>
  )
}

export function CherryBrandMark(props: { size?: 'md' | 'lg' }) {
  const dim = props.size === 'lg' ? 'size-13 rounded-2xl' : 'size-11 rounded-xl'
  return (
    <View class={`${dim} overflow-hidden border border-black/10 shrink-0`}>
      <Image src={CHERRY_ICON_URI} class="size-full" />
    </View>
  )
}

export function CherryBrandHeader(props: {
  title: () => string
  subtitle: () => string
  version?: string
  copy: () => Copy
  onToggleLocale: () => void
}) {
  return (
    <View class="flex-row items-start justify-between gap-3">
      <View class="flex-row items-center gap-3.5 flex-1">
        <CherryBrandMark size="lg" />
        <View class="flex-1 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Text class="text-lg font-bold tracking-tight text-foreground">{props.title()}</Text>
            {props.version ? (
              <Badge
                label={`v${props.version}`}
                variant="secondary"
                class="bg-[#EA5E5D]/12 text-[#D94847] border border-[#EA5E5D]/20"
              />
            ) : null}
          </View>
          <Text class="text-xs text-muted-foreground leading-snug">{props.subtitle()}</Text>
        </View>
      </View>
      <Button label={props.copy().langToggle} variant="ghost" size="sm" icon="globe" onPress={props.onToggleLocale} />
    </View>
  )
}
