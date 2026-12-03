import { useReducedMotion } from 'motion/react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import mobileAgent from '@renderer/assets/images/deviceConnections/mobile-agent.png'
import mobileChat from '@renderer/assets/images/deviceConnections/mobile-chat.png'
import mobileImage from '@renderer/assets/images/deviceConnections/mobile-image.png'
import scanEn from '@renderer/assets/images/deviceConnections/scan-en.webp'
import scanZh from '@renderer/assets/images/deviceConnections/scan-zh.webp'
import { cn } from '@renderer/utils/style'

const SLIDES = [
  { image: mobileChat, title: 'deviceConnections.showcase.chat' },
  { image: mobileAgent, title: 'deviceConnections.showcase.agent' },
  { image: mobileImage, title: 'deviceConnections.showcase.image' }
] as const

export function MobileAppShowcase({ scanning, pairing }: { scanning: boolean; pairing: boolean }) {
  const { t, i18n } = useTranslation()
  const [selected, setSelected] = useState(0)
  const [isHovered, setIsHovered] = useState(false)
  const [isFocused, setIsFocused] = useState(false)
  const reducedMotion = useReducedMotion()

  useEffect(() => {
    if (pairing || reducedMotion || isHovered || isFocused) return
    const timer = setInterval(() => setSelected((current) => (current + 1) % SLIDES.length), 5000)
    return () => clearInterval(timer)
  }, [pairing, reducedMotion, isHovered, isFocused])

  if (pairing)
    return (
      <img
        className="mx-auto hidden w-full max-w-51 rounded-3xl border border-border @2xl:block"
        width={828}
        height={1800}
        src={scanning ? (i18n?.language?.startsWith('zh') ? scanZh : scanEn) : mobileChat}
        alt={t(scanning ? 'deviceConnections.setup.scan' : 'deviceConnections.showcase.chat')}
      />
    )

  return (
    <section
      aria-label={t('deviceConnections.showcase.title')}
      tabIndex={0}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onFocus={() => setIsFocused(true)}
      onBlur={() => setIsFocused(false)}
      className="relative mx-auto aspect-[828/1800] w-full max-w-[min(18rem,38svh)] min-w-0 rounded-xl outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset">
      <div className="absolute inset-0" aria-live="off">
        {SLIDES.map((slide, index) => (
          <img
            key={slide.title}
            src={slide.image}
            alt={t(slide.title)}
            aria-hidden={index !== selected}
            width={828}
            height={1800}
            className={cn(
              'absolute inset-0 m-auto h-full w-auto max-w-full rounded-3xl object-contain transition-opacity duration-500 motion-reduce:transition-none',
              index === selected ? 'opacity-100' : 'opacity-0'
            )}
          />
        ))}
      </div>
    </section>
  )
}
