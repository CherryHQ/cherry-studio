import { Image, View } from 'nsh'

import { CHERRY_ICON_URI } from './iconData'

export type ProgressTone = 'cherry' | 'error'

/**
 * Official Cherry Studio squircle icon embedded directly from `build/icon.png` (128x128 PNG)
 * so the window artwork is pixel-identical and optically centered alongside the taskbar icon.
 */
export function CherryBrandMark(props: { size?: 'sm' | 'md' | 'lg' }) {
  const dim = props.size === 'sm' ? 'size-9' : props.size === 'md' ? 'size-11' : 'size-16'
  return (
    <View class={`${dim} shrink-0 items-center justify-center`}>
      <Image src={CHERRY_ICON_URI} class="size-full" />
    </View>
  )
}

/**
 * Restrained flat progress bar in Cherry Coral (`#EA5E5D`), switching to destructive tint
 * only on error (never filling to 100% or flashing neon green on completion).
 */
export function CherryProgressBar(props: { percent: () => number; tone: () => ProgressTone }) {
  const trackClass = () =>
    props.tone() === 'error'
      ? 'h-1.5 w-full rounded-full overflow-hidden bg-destructive/15'
      : 'h-1.5 w-full rounded-full overflow-hidden bg-muted'

  const fillClass = () =>
    props.tone() === 'error' ? 'h-full rounded-full bg-destructive' : 'h-full rounded-full bg-[#EA5E5D]'

  const widthPct = () => `${Math.max(4, Math.min(100, props.percent()))}%`

  return (
    <View class={trackClass()}>
      <View class={fillClass()} style={{ width: widthPct() }} />
    </View>
  )
}
