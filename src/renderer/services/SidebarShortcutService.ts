import { preferenceService } from '@renderer/data/PreferenceService'
import { ipcApi } from '@renderer/ipc'
import {
  addSidebarShortcut,
  isSidebarShortcutPinned,
  normalizeSidebarShortcutItems,
  removeSidebarShortcut,
  reorderSidebarShortcuts
} from '@renderer/utils/sidebar'
import type { SidebarShortcutItem, SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'
import { Sequencer } from '@shared/utils/async'

type SidebarPreferenceReader = Pick<typeof preferenceService, 'get'>
type SaveSidebarShortcuts = (
  expected: unknown,
  next: SidebarShortcutItem[],
  normalization?: true
) => Promise<{ applied: true } | { applied: false; current: unknown }>

export class SidebarShortcutService {
  private readonly mutationQueue = new Sequencer()

  constructor(
    private readonly preferences: SidebarPreferenceReader = preferenceService,
    private readonly save: SaveSidebarShortcuts = (expected, next, normalization) =>
      ipcApi.request('preference_sync.sidebar_shortcuts.compare_and_set', { expected, next, normalization })
  ) {}

  private enqueue(
    transform: (current: readonly unknown[]) => SidebarShortcutItem[],
    normalization?: true
  ): Promise<void> {
    return this.mutationQueue.queue(async () => {
      let stored: unknown = await this.preferences.get('ui.sidebar_shortcut')
      for (let attempt = 0; attempt < 5; attempt++) {
        const current = Array.isArray(stored) ? stored : []
        const next = transform(current)
        const result = await this.save(stored, next, normalization)
        if (result.applied) return
        stored = result.current
      }
      throw new Error('Sidebar shortcuts changed during save')
    })
  }

  normalize(): Promise<void> {
    return this.enqueue(normalizeSidebarShortcutItems, true)
  }

  setPinned(target: SidebarShortcutTarget, pinned: boolean, fallbackLabel?: string): Promise<void> {
    return this.enqueue((current) => {
      const isPinned = isSidebarShortcutPinned(current, target)
      if (isPinned === pinned) return normalizeSidebarShortcutItems(current)
      return pinned ? addSidebarShortcut(current, target, fallbackLabel) : removeSidebarShortcut(current, target)
    })
  }

  remove(target: SidebarShortcutTarget): Promise<void> {
    return this.enqueue((current) => removeSidebarShortcut(current, target))
  }

  reorder(orderedItems: readonly SidebarShortcutItem[]): Promise<void> {
    return this.enqueue((current) => reorderSidebarShortcuts(current, orderedItems))
  }
}

export const sidebarShortcutService = new SidebarShortcutService()
