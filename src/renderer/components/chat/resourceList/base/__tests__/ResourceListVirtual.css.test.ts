// @vitest-environment node
import { fileURLToPath } from 'node:url'

import tailwindcss from '@tailwindcss/vite'
import { build } from 'vite'
import { expect, it } from 'vitest'

async function buildProductionCss() {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [tailwindcss()],
    build: {
      write: false,
      minify: 'oxc',
      target: 'esnext',
      rollupOptions: { input: fileURLToPath(new URL('../ResourceListVirtual.css', import.meta.url)) }
    }
  })

  if (!('output' in result)) throw new Error('Expected a single CSS build')
  const asset = result.output.find((item) => item.type === 'asset' && item.fileName.endsWith('.css'))
  if (asset?.type !== 'asset') throw new Error('Missing production CSS')
  return asset.source.toString()
}

it('keeps the scroll timeline separate from the animation shorthand in production CSS', async () => {
  const css = await buildProductionCss()

  expect(css).toContain('@property --resource-list-top-fade')
  expect(css).toContain('@keyframes resource-list-top-fade-in')
  expect(css).toMatch(/@supports\s*\(animation-timeline:\s*scroll\(self\)\)/)
  expect(css).not.toMatch(/\banimation\s*:[^;{}]*scroll\(/)

  const rule = css.match(/\.resource-list-top-fade\s*\{([^}]*)\}/)?.[1]
  expect(rule).toContain('mask-image:')
  expect(rule).toContain('scroll-padding-top:calc(1.5rem + 3px)')
  expect(rule).toContain('animation-timeline:scroll(self)')
  expect(rule).toContain('animation-name:resource-list-top-fade-in')
  expect(rule).toContain('animation-timing-function:linear')
  expect(rule).toContain('animation-fill-mode:both')
  expect(rule).toContain('animation-range:')
})

it('keeps the edge fade off focused text inputs in production CSS', async () => {
  const css = await buildProductionCss()

  // The viewport mask dims the entire focused rename field at the top edge (#29498).
  expect(css).toMatch(/\.resource-list-top-fade:has\(input:focus\)\s*\{[^}]*\bmask-image:\s*none\b/)
})
