// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { PatchDiff } from './diff'

const patch =
  'diff --git a/src/sample.ts b/src/sample.ts\n--- a/src/sample.ts\n+++ b/src/sample.ts\n@@ -1 +1 @@\n-oldLine\n+newLine\n'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('renders and clears inline review notes in an isolated page without a host bridge', async () => {
  vi.stubGlobal('Worker', undefined)
  const replaceSync = CSSStyleSheet.prototype.replaceSync
  CSSStyleSheet.prototype.replaceSync = () => {}
  try {
    const review = (text?: string) => (
      <PatchDiff<string>
        patch={patch}
        diffStyle="unified"
        overflow="wrap"
        themeType="light"
        lineAnnotations={text ? [{ side: 'additions', lineNumber: 1, metadata: text }] : undefined}
        renderAnnotation={({ metadata }) => <span>{metadata}</span>}
      />
    )
    const { rerender } = render(review('Inline review note'))
    expect(await screen.findByText('Inline review note')).toBeDefined()
    rerender(review())
    expect(screen.queryByText('Inline review note')).toBeNull()
  } finally {
    CSSStyleSheet.prototype.replaceSync = replaceSync
  }
})

it('renders inline diff notes when WebAssembly is blocked by CSP', async () => {
  vi.stubGlobal('Worker', undefined)
  vi.stubGlobal('WebAssembly', undefined)
  const replaceSync = CSSStyleSheet.prototype.replaceSync
  CSSStyleSheet.prototype.replaceSync = () => {}
  try {
    render(
      <PatchDiff<string>
        patch={patch}
        diffStyle="unified"
        overflow="wrap"
        themeType="dark"
        lineAnnotations={[{ side: 'additions', lineNumber: 1, metadata: 'CSP fallback note' }]}
        renderAnnotation={({ metadata }) => <span>{metadata}</span>}
      />
    )
    expect(await screen.findByText('CSP fallback note')).toBeDefined()
  } finally {
    CSSStyleSheet.prototype.replaceSync = replaceSync
  }
})
