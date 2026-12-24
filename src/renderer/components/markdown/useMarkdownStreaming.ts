import { createContext, type ReactNode, use } from 'react'

export const MarkdownStreamingContext = createContext(false)

export function useMarkdownStreaming() {
  return use(MarkdownStreamingContext)
}

export const BlockTailContext = createContext<{ text?: string; rows?: ReactNode }>({})

export function useBlockTail() {
  return use(BlockTailContext)
}
