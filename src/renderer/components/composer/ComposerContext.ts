import type { ReactNode } from 'react'
import { createContext, use } from 'react'

export type ComposerOverrideRenderInput = {
  className?: string
}

export type ComposerOverride = {
  id: string
  priority?: number
  render: (input: ComposerOverrideRenderInput) => ReactNode
}

export type ComposerContextValue = {
  overrides?: readonly ComposerOverride[]
}

const ComposerContext = createContext<ComposerContextValue | null>(null)
const ComposerLayerActiveContext = createContext(true)

export const ComposerContextProvider = ComposerContext.Provider
export const ComposerLayerActiveProvider = ComposerLayerActiveContext.Provider

export function useComposerLayerActive(): boolean {
  return use(ComposerLayerActiveContext)
}

export function useComposerContext(): ComposerContextValue | null {
  return use(ComposerContext)
}

export function useActiveComposerOverride(): ComposerOverride | null {
  return selectActiveComposerOverride(useComposerContext()?.overrides)
}

export function selectActiveComposerOverride(
  overrides: readonly ComposerOverride[] | null | undefined
): ComposerOverride | null {
  if (!overrides?.length) return null

  let active: ComposerOverride | null = null
  for (const override of overrides) {
    if (!active || (override.priority ?? 0) > (active.priority ?? 0)) {
      active = override
    }
  }

  return active
}

// The primary editor stays mounted while a decision borrows its inactive tools.
export const DecisionToolbarTargetContext = createContext<HTMLDivElement | null>(null)
export const DecisionToolbarRefContext = createContext<((node: HTMLDivElement | null) => void) | undefined>(undefined)

// Height of the dock above a decision, so the decision leaves room for it inside the same stage.
export const ComposerDockHeightContext = createContext(0)
