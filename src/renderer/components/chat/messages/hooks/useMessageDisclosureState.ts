import {
  createContext,
  use,
  type Dispatch,
  type SetStateAction,
  useCallback,
  useState,
  useSyncExternalStore
} from 'react'

import {
  getCachedMessageUiState,
  subscribeCachedMessageUiState,
  updateCachedMessageUiState
} from '@renderer/services/messageUiStateCache'

import { useMessagePartsScopeId } from '../blocks/MessagePartsContext'

export const DisclosureScopeContext = createContext('')

// A tool may move between exploration folds or out of history altogether.
// The path pins ancestors, but the last component identifies the choice.
function choiceKey(choices: Record<string, boolean> | undefined, path: string): string {
  if (!choices || choices[path] !== undefined) return path
  const id = path.slice(path.lastIndexOf('\0') + 1)
  return Object.keys(choices).find((key) => key === id || key.endsWith('\0' + id)) ?? path
}

function readExpanded(
  messageId: string | undefined,
  disclosureId: string | undefined,
  defaultExpanded: boolean,
  containsTool?: (id: string) => boolean
): boolean {
  if (!messageId || !disclosureId) return defaultExpanded
  const choices = getCachedMessageUiState(messageId).disclosures
  const explicit = choices?.[choiceKey(choices, disclosureId)]
  if (explicit !== undefined || !choices || defaultExpanded) return explicit ?? defaultExpanded
  // Explicit descendants keep automatic parents open, even after the live projection is replaced.
  const prefix = disclosureId + '\0'
  return Object.keys(choices).some((key) => {
    if (!choices[key]) return false
    if (!containsTool) return key.startsWith(prefix)
    // A late failure can split or rename the fold. Check where the opened call belongs now.
    const leaf = key.slice(key.lastIndexOf('\0') + 1)
    return /^(search|agent-tool|mcp):/.test(leaf) && containsTool(leaf.slice(leaf.indexOf(':') + 1))
  })
}

/**
 * Retains disclosure state in the message's existing window-local UI cache.
 * The external-store snapshot follows message/disclosure key changes instead
 * of carrying a useState initializer across two different identities.
 */
export function useMessageDisclosureState(
  key: string | undefined,
  defaultExpanded = false,
  ownerMessageId?: string,
  containsTool?: (id: string) => boolean
): readonly [boolean, Dispatch<SetStateAction<boolean>>] {
  const scope = use(DisclosureScopeContext)
  const disclosureId = key && scope && !key.startsWith('reasoning-preference:') ? scope + '\0' + key : key
  const scopedMessageId = useMessagePartsScopeId()
  const messageId = ownerMessageId ?? scopedMessageId
  const [unscopedExpanded, setUnscopedExpanded] = useState<boolean>()

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!messageId || !disclosureId) return () => {}
      return subscribeCachedMessageUiState(messageId, listener)
    },
    [disclosureId, messageId]
  )
  const getSnapshot = useCallback(
    () =>
      messageId && disclosureId
        ? readExpanded(messageId, disclosureId, defaultExpanded, containsTool)
        : (unscopedExpanded ?? defaultExpanded),
    [containsTool, defaultExpanded, disclosureId, messageId, unscopedExpanded]
  )
  const isExpanded = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const setExpanded = useCallback<Dispatch<SetStateAction<boolean>>>(
    (update) => {
      if (!messageId || !disclosureId) {
        setUnscopedExpanded((value) => (typeof update === 'function' ? update(value ?? defaultExpanded) : update))
        return
      }

      updateCachedMessageUiState(messageId, (current) => {
        const disclosures = { ...current.disclosures }
        const previousKey = choiceKey(disclosures, disclosureId)
        const previous = disclosures[previousKey] ?? defaultExpanded
        if (previousKey !== disclosureId) delete disclosures[previousKey]
        disclosures[disclosureId] = typeof update === 'function' ? update(previous) : update
        return { ...current, disclosures }
      })
    },
    [defaultExpanded, disclosureId, messageId]
  )

  return [isExpanded, setExpanded]
}
