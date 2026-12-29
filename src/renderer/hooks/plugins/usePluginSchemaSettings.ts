import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { isValidPluginSettingKey } from '@cherrystudio/plugin-sdk'
import type { SettingsFieldSchema } from '@cherrystudio/plugin-sdk/ui'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { clearPluginUiCaches, type UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import type { OutputFor } from '@shared/ipc/types'

interface SchemaSection {
  readonly sectionKey: string
  readonly fields: readonly SettingsFieldSchema[]
}

function groupSchemaFields(schema: readonly SettingsFieldSchema[], defaultSectionKey = ''): readonly SchemaSection[] {
  const sections: { sectionKey: string; fields: SettingsFieldSchema[] }[] = []
  const byKey = new Map<string, { sectionKey: string; fields: SettingsFieldSchema[] }>()
  for (const field of schema) {
    const key = field.sectionKey ?? defaultSectionKey
    let section = byKey.get(key)
    if (!section) {
      section = { sectionKey: key, fields: [] }
      byKey.set(key, section)
      sections.push(section)
    }
    section.fields.push(field)
  }
  return sections
}

export interface UsePluginSchemaSettingsOptions {
  readonly registry?: UiPluginRegistry
  readonly pluginId: string
  readonly schema?: readonly SettingsFieldSchema[]
  readonly defaultSectionKey?: string
  readonly disabled?: boolean
  readonly onSettingSaved?: (key: string, value: unknown) => void
  readonly onStorageCleared?: () => void
}

interface LocalEditTracker {
  drafts: Set<string>
  saves: number
  revision: number
  keyRevisions: Map<string, number>
  needsReload: boolean
}

function createLocalEditTracker(): LocalEditTracker {
  return {
    drafts: new Set<string>(),
    saves: 0,
    revision: 0,
    keyRevisions: new Map<string, number>(),
    needsReload: false
  }
}

export function usePluginSchemaSettings({
  pluginId,
  registry,
  schema,
  defaultSectionKey = '',
  disabled = false,
  onSettingSaved,
  onStorageCleared
}: UsePluginSchemaSettingsOptions) {
  const { t } = useTranslation()
  const [settings, setSettings] = useState<OutputFor<'plugin.settings.get'> | null>(null)
  const currentSettings = useRef(settings)
  const [status, setStatus] = useState<'loading' | 'failed' | 'ready'>('loading')
  const settingsReadyRef = useRef(false)
  const activeSessionRef = useRef(0)
  const loadRequestIdRef = useRef(0)
  const localEdits = useRef<LocalEditTracker>(createLocalEditTracker())

  const currentPlugin = useRef(pluginId)
  // KeepAlive <Activity> retains state while disconnecting IPC listeners when hidden.
  useLayoutEffect(() => {
    if (currentPlugin.current !== pluginId) {
      currentPlugin.current = pluginId
      currentSettings.current = null
      setSettings(null)
      localEdits.current = createLocalEditTracker()
    }
    const session = activeSessionRef.current + 1
    activeSessionRef.current = session
    settingsReadyRef.current = false
    setStatus('loading')
    localEdits.current.drafts.clear()
    return () => {
      activeSessionRef.current = session + 1
      settingsReadyRef.current = false
    }
  }, [pluginId])

  const markSettingsReady = useCallback(() => {
    settingsReadyRef.current = true
    setStatus('ready')
  }, [])

  const updateSettings = useCallback((next: OutputFor<'plugin.settings.get'> | null) => {
    if (currentSettings.current?.generation !== next?.generation) {
      localEdits.current = createLocalEditTracker()
    }
    currentSettings.current = next
    setSettings(next)
  }, [])

  const reloadSettings = useCallback(async () => {
    const session = activeSessionRef.current
    if (!settingsReadyRef.current) setStatus('loading')
    const requestId = ++loadRequestIdRef.current
    const edits = localEdits.current
    const { revision } = edits
    const startedDuringEdit = edits.drafts.size > 0 || edits.saves > 0
    try {
      const loaded = await ipcApi.request('plugin.settings.get', { pluginId })
      if (activeSessionRef.current !== session || requestId !== loadRequestIdRef.current) return
      const current = currentSettings.current
      if (!loaded || (current && loaded.generation < current.generation)) {
        if (!settingsReadyRef.current) setStatus('failed')
        return
      }
      const latestEdits = localEdits.current
      // A read overlapping an edit can return the pre-edit snapshot after the save settles.
      const overlapsEdit =
        edits === latestEdits ? startedDuringEdit || latestEdits.revision !== revision : latestEdits.revision > 0
      if (loaded.generation !== current?.generation || !overlapsEdit) {
        updateSettings(loaded)
      }
      markSettingsReady()
    } catch {
      if (activeSessionRef.current === session && requestId === loadRequestIdRef.current && !settingsReadyRef.current) {
        setStatus('failed')
      }
    }
  }, [markSettingsReady, pluginId, updateSettings])

  useIpcOn('plugin.storage_cleared', (event) => {
    if (event.pluginId !== pluginId || event.scope !== 'data') return
    if (currentSettings.current && event.generation <= currentSettings.current.generation) return
    clearPluginUiCaches(pluginId, 'data', registry, event.cacheEpoch, {
      broadcast: false,
      clearToken:
        event.bootId !== undefined || event.cacheEpoch !== undefined
          ? { bootId: event.bootId, cacheEpoch: event.cacheEpoch }
          : undefined
    })
    updateSettings({ generation: event.generation, values: {} })
    markSettingsReady()
    onStorageCleared?.()
    void reloadSettings()
  })

  useEffect(() => {
    void reloadSettings()
  }, [reloadSettings])

  const handleSettingEdit = useCallback((key: string, generation: number, editing: boolean) => {
    if (!settingsReadyRef.current) return
    if (currentSettings.current?.generation !== generation) return
    const edits = localEdits.current
    if (editing) {
      edits.drafts.add(key)
      edits.revision += 1
    } else {
      edits.drafts.delete(key)
    }
  }, [])

  const handleSettingChange = useCallback(
    async (key: string, nextValue: unknown, expectedGeneration?: number) => {
      if (disabled || !settingsReadyRef.current) return
      if (!isValidPluginSettingKey(key)) {
        toast.error({ title: t('common.save_failed') })
        return
      }
      const current = currentSettings.current
      if (!current) return
      const generation = current.generation
      if (expectedGeneration !== undefined && generation !== expectedGeneration) return

      const session = activeSessionRef.current
      const edits = localEdits.current
      const writeRevision = ++edits.revision
      edits.keyRevisions.set(key, writeRevision)
      edits.saves += 1
      const hasPrevValue = Object.hasOwn(current.values, key)
      const prevValue = hasPrevValue ? current.values[key] : undefined
      updateSettings({ generation, values: { ...current.values, [key]: nextValue } })

      let shouldReload = false
      try {
        await ipcApi.request('plugin.settings.set', { pluginId, key, value: nextValue, generation })
        if (session === activeSessionRef.current && edits === localEdits.current) onSettingSaved?.(key, nextValue)
      } catch {
        const latest = currentSettings.current
        if (edits === localEdits.current && latest?.generation === generation) {
          const isLatestForKey = edits.keyRevisions.get(key) === writeRevision
          if (isLatestForKey) {
            shouldReload = true
            if (Object.is(latest.values[key], nextValue)) {
              const restored = { ...latest.values }
              if (hasPrevValue) restored[key] = prevValue
              else delete restored[key]
              updateSettings({ generation, values: restored })
            }
          } else if (edits.saves > 1) {
            edits.needsReload = true
          }
          toast.error({ title: t('common.save_failed') })
        }
      } finally {
        edits.saves = Math.max(0, edits.saves - 1)
        if (shouldReload && edits.saves > 0) edits.needsReload = true
        if (
          edits === localEdits.current &&
          edits.saves === 0 &&
          (shouldReload || edits.needsReload) &&
          settingsReadyRef.current
        ) {
          edits.needsReload = false
          void reloadSettings()
        }
      }
    },
    [disabled, onSettingSaved, pluginId, reloadSettings, t, updateSettings]
  )

  const schemaSections = useMemo(
    () => (schema && schema.length > 0 ? groupSchemaFields(schema, defaultSectionKey) : []),
    [defaultSectionKey, schema]
  )

  return {
    settings,
    status,
    pluginId,
    disabled,
    schemaSections,
    reloadSettings,
    handleSettingEdit,
    handleSettingChange
  }
}
