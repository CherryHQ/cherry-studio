import '@data/services/ProviderService'
import '@data/services/AgentGlobalSkillService'
import { setupTestDatabase } from '@test-helpers/db'
import { asc, eq, isNull } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { groupHandlers } from '@data/api/handlers/groups'
import { modelHandlers } from '@data/api/handlers/models'
import { providerHandlers } from '@data/api/handlers/providers'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { assistantTable } from '@data/db/schemas/assistant'
import { fileEntryTable } from '@data/db/schemas/file'
import { providerLogoFileRefTable } from '@data/db/schemas/fileRelations'
import { groupTable } from '@data/db/schemas/group'
import { pinTable } from '@data/db/schemas/pin'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginEntityStateTable } from '@data/db/schemas/pluginStorage'
import { preferenceTable } from '@data/db/schemas/preference'
import { promptBindingTable, promptTable } from '@data/db/schemas/prompt'
import { topicTable } from '@data/db/schemas/topic'
import { translateHistoryTable } from '@data/db/schemas/translateHistory'
import { translateLanguageTable } from '@data/db/schemas/translateLanguage'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { CherryAiDefaultModelSeeder } from '@data/db/seeding/seeders/cherryaiDefaultModelSeeder'
import { PreferenceSeeder } from '@data/db/seeding/seeders/preferenceSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { agentService } from '@data/services/AgentService'
import { assistantDataService } from '@data/services/AssistantService'
import { groupService } from '@data/services/GroupService'
import { modelService } from '@data/services/ModelService'
import { promptService } from '@data/services/PromptService'
import { isProviderCallable, providerService } from '@data/services/ProviderService'
import { translateLanguageService } from '@data/services/TranslateLanguageService'
import { generateOrderKeySequence } from '@data/services/utils/orderKey'
import { BaseService } from '@main/core/lifecycle'
import type {
  ApplyProviderEndpointReviewDto,
  ProviderEndpointReview,
  ProviderSettingReview
} from '@shared/data/api/schemas/providers'
import { createSidebarShortcutId, parsePersistedLangCode, ThemeMode } from '@shared/data/preference/preferenceTypes'
import type { SidebarSyncAppId } from '@shared/data/preference/sidebarShortcutSync'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID } from '@shared/data/presets/cherryai'
import { BUILTIN_LANGUAGE } from '@shared/data/presets/translateLanguages'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'

import { PreferenceService } from '../PreferenceService'
import {
  getPreferenceSyncWorkCounts,
  type PreferenceSyncChange,
  readPreferenceSyncState,
  reviewPreferenceSyncConflict,
  syncPresetModel,
  writePreferenceSyncState
} from '../preferenceSyncState'

vi.unmock('@main/data/PreferenceService')

describe('Desktop preference sync', () => {
  const database = setupTestDatabase()
  const binding = 'device-a:space-a'
  let preferences: PreferenceService
  let unbindAgentSync: () => void
  let unbindAssistantSync: () => void
  let unbindGroupSync: () => void
  let unbindPromptSync: () => void
  const definitions = {
    agents: agentService,
    assistants: assistantDataService,
    groups: groupService,
    prompts: promptService
  }

  beforeEach(async () => {
    BaseService.resetInstances()
    database.db.insert(preferenceTable).values({ key: 'ui.theme_mode', value: ThemeMode.system }).run()
    preferences = new PreferenceService()
    await preferences._doInit()
    preferences.bindPreferenceSync(binding, definitions)
    unbindAgentSync = agentService.bindAgentSync(binding)
    unbindAssistantSync = assistantDataService.bindAssistantSync(binding)
    unbindGroupSync = groupService.bindGroupSync(binding)
    unbindPromptSync = promptService.bindPromptSync(binding)
  })

  afterEach(() => {
    unbindAgentSync()
    unbindAssistantSync()
    unbindGroupSync()
    unbindPromptSync()
  })

  const syncedGroupId = '58212de8-6ee1-4872-8acf-0d9a6a6bef4b'
  const localGroupId = 'bcf9470d-47fd-4438-aaf3-57a8d7bffc64'
  const groupedAssistantId = 'e189d2ac-7731-4a6b-b3a1-5a19c819b2a4'
  const groupRecord = {
    key: `group/${syncedGroupId}` as const,
    value: { entityType: 'assistant', name: 'Research' } as const
  }
  const groupedAssistantRecord = {
    key: `assistant/${groupedAssistantId}` as const,
    value: { name: 'Planner', description: '', prompt: '', modelId: null, groupId: syncedGroupId }
  }

  function shortcut(providerId: string, resourceId: string, activationId?: string) {
    const target = {
      kind: 'resource' as const,
      locator: { providerId, resourceId },
      ...(activationId ? { activationId } : {})
    }
    return { type: 'shortcut' as const, id: createSidebarShortcutId(target), target }
  }

  it('reviews an existing interface language conflict and restores the default on request', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'app.language'
    await preferences.set(key, 'fr-FR')
    await preferences.applyPreferenceSyncPage(binding, 0, 'language-reset', [
      { operationId: 'remote-language-reset', revision: 1, preference: { key, value: null } }
    ])
    expect(preferences.get(key)).toBe('fr-FR')
    const review = reviewPreferenceSyncConflict(readPreferenceSyncState(database.db, binding), key)
    expect(review).toMatchObject({ key, local: 'fr-FR', remote: null })
    await preferences.resolvePreferenceSyncConflict({ key, version: review!.version, choice: 'remote' })

    expect(preferences.get(key)).toBeNull()
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({ pending: {}, conflicts: {} })
    const recovery = database.db
      .select({ value: appStateTable.value })
      .from(appStateTable)
      .where(eq(appStateTable.key, `sync.preference-conflict-recovery.v1.${review!.version}`))
      .get()
    expect(recovery?.value).toMatchObject({ local: 'fr-FR', remote: null })
  })

  it('syncs sidebar app order while preserving private shortcuts and using an explicit conflict choice', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'ui.sidebar_shortcut'
    const agent = { ...shortcut('core.agent', 'local-agent'), fallbackLabel: 'Local agent' }
    const action = shortcut('core.app', 'assistants', 'local-conversation')
    const miniApp = shortcut('core.mini-app', 'local-mini-app')
    const unknown = shortcut('core.app', 'future-entry')
    const record = (value: SidebarSyncAppId[]) => ({ key, value }) as const
    await preferences.set(key, [...preferences.get(key), agent, action, miniApp, unknown])
    const stale = preferences.get(key)
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})

    await preferences.applyPreferenceSyncPage(binding, 0, 'sidebar-first', [
      {
        operationId: 'remote-order-1',
        revision: 1,
        preference: record(['translate', 'archive', 'assistants', 'agents'])
      }
    ])
    expect(preferences.get(key)).toEqual([
      shortcut('core.app', 'translate'),
      shortcut('core.app', 'archive'),
      shortcut('core.app', 'assistants'),
      shortcut('core.app', 'agents'),
      agent,
      action,
      miniApp,
      unknown
    ])
    expect(await preferences.compareAndSetSidebarShortcuts(stale, [agent]), 'stale sidebar write after sync').toEqual({
      applied: false,
      current: preferences.get(key)
    })

    await preferences.set(key, [shortcut('core.app', 'knowledge'), agent, action, miniApp, unknown])
    expect(readPreferenceSyncState(database.db, binding).pending).toMatchObject({
      [key]: { baseRevision: 1, preference: record(['knowledge']) }
    })
    await preferences.applyPreferenceSyncPage(binding, 1, 'sidebar-conflict', [
      { operationId: 'remote-order-2', revision: 2, preference: record(['paintings']) }
    ])
    const review = reviewPreferenceSyncConflict(readPreferenceSyncState(database.db, binding), key)
    expect(review).toMatchObject({ local: ['knowledge'], remote: ['paintings'] })
    const additional = shortcut('core.assistant', 'local-assistant')
    await preferences.set(key, [...preferences.get(key), additional])
    await preferences.resolvePreferenceSyncConflict({ key, version: review!.version, choice: 'remote' })
    expect(preferences.get(key), 'the reviewed order preserves device shortcuts').toEqual([
      shortcut('core.app', 'paintings'),
      agent,
      action,
      miniApp,
      unknown,
      additional
    ])
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
    const recovery = database.db
      .select({ value: appStateTable.value })
      .from(appStateTable)
      .where(eq(appStateTable.key, `sync.preference-conflict-recovery.v1.${review!.version}`))
      .get()
    expect(recovery?.value).toMatchObject({ local: ['knowledge'], remote: ['paintings'] })

    await preferences.applyPreferenceSyncPage(binding, 2, 'sidebar-unpinned', [
      { operationId: 'remote-unpin', revision: 3, preference: record([]) }
    ])
    expect(preferences.get(key)).toEqual([agent, action, miniApp, unknown, additional])
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
  })

  it('keeps sidebar storage normalization out of the sync queue', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'ui.sidebar_shortcut'
    const next = [shortcut('core.app', 'paintings'), shortcut('core.agent', 'local-agent')]
    expect(await preferences.compareAndSetSidebarShortcuts(preferences.get(key), next, false)).toEqual({
      applied: true
    })
    expect(preferences.get(key)).toEqual(next)
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
  })

  it('captures a new custom language and the preference that refers to it', async () => {
    const unbind = translateLanguageService.bindTranslateLanguageSync(binding)
    try {
      const langCode = parsePersistedLangCode('fr-ca')
      const key = 'feature.translate.page.target_language'
      new PreferenceSeeder().run(database.db)
      translateLanguageService.create({ langCode, value: 'Canadian French', emoji: '🇨🇦' })
      await preferences.set(key, langCode)
      expect(readPreferenceSyncState(database.db, binding).pending).toMatchObject({
        'translate_language/fr-ca': { preference: { value: { value: 'Canadian French', emoji: '🇨🇦' } } },
        [key]: { preference: { value: langCode } }
      })
    } finally {
      unbind()
    }
  })

  it('keeps distinct definitions with the same locale code and defers references to the remote definition', async () => {
    const key = 'feature.translate.page.target_language'
    const langCode = parsePersistedLangCode('fr-ca')
    new PreferenceSeeder().run(database.db)
    translateLanguageService.create({ langCode, value: 'Local French', emoji: '🇫🇷' })
    const definition = { key: 'translate_language/fr-ca', value: { value: 'Canadian French', emoji: '🇨🇦' } } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'translation-collision', [
      { operationId: 'language-definition', revision: 1, preference: definition, schemaVersion: 10 },
      { operationId: 'language-selection', revision: 1, preference: { key, value: langCode }, schemaVersion: 10 }
    ])
    expect(translateLanguageService.getByLangCode(langCode)).toMatchObject({ value: 'Local French', emoji: '🇫🇷' })
    expect(preferences.get(key)).toBe('zh-cn')
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 2,
      heldTranslateLanguages: { [definition.key]: definition },
      deferredReferences: { [key]: { key, value: langCode } }
    })
  })

  it('removes an unused synced language but preserves a locally referenced language and translation history', async () => {
    new PreferenceSeeder().run(database.db)
    await preferences.applyPreferenceSyncPage(binding, 0, 'language-catalog', [
      {
        operationId: 'language-fr-ca',
        revision: 1,
        preference: { key: 'translate_language/fr-ca', value: { value: 'Canadian French', emoji: '🇨🇦' } }
      },
      {
        operationId: 'language-eo',
        revision: 1,
        preference: { key: 'translate_language/eo', value: { value: 'Esperanto', emoji: '🌐' } }
      }
    ])
    database.db
      .insert(translateHistoryTable)
      .values({
        sourceText: 'Bonjour',
        targetText: 'Hello',
        sourceLanguage: 'fr-ca'
      })
      .run()
    await preferences.applyPreferenceSyncPage(binding, 2, 'language-removal', [
      { operationId: 'remove-fr-ca', revision: 2, preference: { key: 'translate_language/fr-ca', value: null } },
      { operationId: 'remove-eo', revision: 2, preference: { key: 'translate_language/eo', value: null } }
    ])
    expect(database.db.select().from(translateHistoryTable).get()).toMatchObject({
      sourceText: 'Bonjour',
      targetText: 'Hello',
      sourceLanguage: 'fr-ca'
    })
    expect(translateLanguageService.getByLangCode('fr-ca').value).toBe('Canadian French')
    expect(translateLanguageService.list().map(({ langCode }) => langCode)).not.toContain('eo')
    expect(readPreferenceSyncState(database.db, binding).translateLanguages).toMatchObject({
      'translate_language/fr-ca': 'removed',
      'translate_language/eo': 'removed'
    })
  })

  it('allows a later remote selection after locally repairing a removed custom language', async () => {
    const unbind = translateLanguageService.bindTranslateLanguageSync(binding)
    try {
      const key = 'feature.translate.page.target_language'
      const langCode = parsePersistedLangCode('fr-ca')
      const builtin = BUILTIN_LANGUAGE.deDE
      new PreferenceSeeder().run(database.db)
      database.db.insert(translateLanguageTable).values(builtin).run()
      translateLanguageService.create({ langCode, value: 'Canadian French', emoji: '🇨🇦' })
      await preferences.set(key, langCode)
      await preferences.repairTranslateLanguagePreferences(langCode)
      translateLanguageService.delete(langCode)
      expect(preferences.get(key)).toBe('zh-cn')
      expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeUndefined()
      await preferences.applyPreferenceSyncPage(binding, 0, 'later-language', [
        { operationId: 'later-language', revision: 1, preference: { key, value: builtin.langCode }, schemaVersion: 10 }
      ])
      expect(preferences.get(key)).toBe(builtin.langCode)
    } finally {
      unbind()
    }
  })

  it('publishes composer bindings together and retains both complete choices when another device edits them', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'chat.input.composer_shortcuts'
    const local = {
      'chat.input.send_message_shortcut': ['Alt', 'Enter'] as const,
      'chat.input.newline_shortcut': ['Shift', 'Enter'] as const,
      'chat.input.steer_shortcut': null
    }
    await preferences.setMultiple(local)
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({
      [key]: { preference: { key, value: local }, baseRevision: 0 }
    })
    const remote = {
      'chat.input.send_message_shortcut': ['Enter'] as const,
      'chat.input.newline_shortcut': ['Alt', 'Enter'] as const,
      'chat.input.steer_shortcut': null
    }
    await preferences.applyPreferenceSyncPage(binding, 0, 'remote-shortcuts', [
      { operationId: 'remote-shortcuts', revision: 1, preference: { key, value: remote } }
    ])
    expect(preferences.get('chat.input.send_message_shortcut')).toEqual(['Alt', 'Enter'])
    expect(preferences.get('chat.input.newline_shortcut')).toEqual(['Shift', 'Enter'])
    expect(readPreferenceSyncState(database.db, binding).conflicts[key]).toEqual({
      local: { key, value: local },
      remote: { key, value: remote }
    })
  })

  it('keeps a platform-specific composer binding intact when receiving a portable group', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'chat.input.composer_shortcuts'
    await preferences.set('chat.input.send_message_shortcut', ['Ctrl', 'Enter'])
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeUndefined()
    const remote = {
      'chat.input.send_message_shortcut': ['Alt', 'Enter'] as const,
      'chat.input.newline_shortcut': ['Enter'] as const,
      'chat.input.steer_shortcut': ['Shift', 'Enter'] as const
    }
    await preferences.applyPreferenceSyncPage(binding, 0, 'portable-shortcuts', [
      { operationId: 'portable-shortcuts', revision: 1, preference: { key, value: remote } }
    ])
    expect(preferences.get('chat.input.send_message_shortcut')).toEqual(['Ctrl', 'Enter'])
    expect(preferences.get('chat.input.newline_shortcut')).toBeNull()
    expect(readPreferenceSyncState(database.db, binding).localOnlyChoices[key]?.remote).toEqual({ key, value: remote })
  })

  it('does not publish an ambiguous shortcut group or reuse its older queued version', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'chat.input.composer_shortcuts'
    await preferences.set('chat.input.send_message_shortcut', ['Alt', 'Enter'])
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeDefined()
    await preferences.set('chat.input.newline_shortcut', ['Alt', 'Enter'])
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.pending[key]).toBeUndefined()
    expect(state.localOnlyChoices[key]).toBeDefined()
  })

  it('delays a quick-assistant selection until its synchronized definition is present', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'feature.quick_assistant.assistant_id'
    const id = groupedAssistantRecord.key.slice('assistant/'.length)
    await preferences.applyPreferenceSyncPage(binding, 0, 'quick-assistant-selection', [
      { operationId: 'quick-assistant-selection', revision: 1, preference: { key, value: id } }
    ])
    expect(preferences.get(key)).toBe('')
    await preferences.applyPreferenceSyncPage(binding, 1, 'quick-assistant-added', [
      { operationId: 'quick-assistant-added', revision: 1, preference: groupedAssistantRecord }
    ])
    expect(preferences.get(key)).toBe(id)
    await preferences.set(key, '')
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toMatchObject({ preference: { value: '' } })
  })

  it('restores a builtin translation pair only when both catalog languages are present', async () => {
    new PreferenceSeeder().run(database.db)
    preferences.bindPreferenceSync(binding, definitions, 'self-hosted')
    const key = 'feature.translate.page.bidirectional_pair'
    await preferences.applyPreferenceSyncPage(binding, 0, 'language-pair', [
      {
        operationId: 'language-pair',
        revision: 1,
        preference: { key, value: [BUILTIN_LANGUAGE.frFR.langCode, BUILTIN_LANGUAGE.deDE.langCode] }
      }
    ])
    expect(preferences.get(key)).toEqual(['zh-cn', 'en-us'])
    database.db.insert(translateLanguageTable).values(BUILTIN_LANGUAGE.frFR).run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'language-pair', [])
    expect(preferences.get(key)).toEqual(['zh-cn', 'en-us'])
    database.db.insert(translateLanguageTable).values(BUILTIN_LANGUAGE.deDE).run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'language-pair', [])
    expect(preferences.get(key)).toEqual(['fr-fr', 'de-de'])
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
  })

  it('syncs a selection translation pair only when both languages are available', async () => {
    const key = 'feature.translate.action.language_pair'
    const preferred = 'feature.translate.action.preferred_lang'
    const alternate = 'feature.translate.action.alter_lang'
    const fr = BUILTIN_LANGUAGE.frFR
    const de = BUILTIN_LANGUAGE.deDE
    new PreferenceSeeder().run(database.db)
    database.db.insert(translateLanguageTable).values(fr).run()
    await preferences.applyPreferenceSyncPage(binding, 0, 'selection-languages', [
      { operationId: 'selection-languages', revision: 1, preference: { key, value: [fr.langCode, de.langCode] } }
    ])
    expect(preferences.get(preferred)).toBe('zh-cn')
    expect(preferences.get(alternate)).toBe('en-us')

    database.db.insert(translateLanguageTable).values(de).run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'selection-languages', [])
    expect(preferences.get(preferred)).toBe(fr.langCode)
    expect(preferences.get(alternate)).toBe(de.langCode)

    await preferences.setMultiple({ [preferred]: de.langCode, [alternate]: fr.langCode })
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({
      [key]: { preference: { key, value: [de.langCode, fr.langCode] }, baseRevision: 1 }
    })
  })

  it('keeps a custom selection translation language on its device and preserves the remote pair', async () => {
    const key = 'feature.translate.action.language_pair'
    const preferred = 'feature.translate.action.preferred_lang'
    const alternate = 'feature.translate.action.alter_lang'
    const custom = parsePersistedLangCode('fr-ca')
    const fr = BUILTIN_LANGUAGE.frFR
    const de = BUILTIN_LANGUAGE.deDE
    new PreferenceSeeder().run(database.db)
    database.db
      .insert(translateLanguageTable)
      .values([fr, de, BUILTIN_LANGUAGE.enUS, { langCode: custom, value: 'Canadian French', emoji: '🇨🇦' }])
      .run()
    await preferences.set(preferred, fr.langCode)
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeDefined()
    await preferences.set(preferred, custom)
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeUndefined()
    await preferences.applyPreferenceSyncPage(binding, 0, 'selection-local-language', [
      { operationId: 'selection-local-language', revision: 1, preference: { key, value: [fr.langCode, de.langCode] } }
    ])
    expect(preferences.get(preferred)).toBe(custom)
    expect(preferences.get(alternate)).toBe('en-us')
    expect(readPreferenceSyncState(database.db, binding).localOnlyChoices[key]?.remote).toEqual({
      key,
      value: [fr.langCode, de.langCode]
    })
  })

  it('applies each synchronized search choice only when that local capability is ready', async () => {
    new PreferenceSeeder().run(database.db)
    const search = 'chat.web_search.default_search_keywords_provider'
    const fetch = 'chat.web_search.default_fetch_urls_provider'
    const auth = 'chat.web_search.provider_overrides'
    await preferences.set(auth, { exa: { apiKeys: ['example-key'] } })
    await preferences.applyPreferenceSyncPage(binding, 0, 'web-search-choices', [
      { operationId: 'keyword-provider', revision: 1, preference: { key: search, value: 'tavily' } },
      { operationId: 'fetch-provider', revision: 1, preference: { key: fetch, value: 'exa' } }
    ])
    expect(preferences.get(search)).toBe('exa-mcp')
    expect(preferences.get(fetch)).toBe('exa')
    expect(preferences.get(auth)).toEqual({ exa: { apiKeys: ['example-key'] } })
    expect(readPreferenceSyncState(database.db, binding).deferredReferences[search]?.value).toBe('tavily')

    const localConfig = { exa: { apiKeys: ['example-key'] }, tavily: { apiKeys: ['second-example-key'] } }
    await preferences.set(auth, localConfig)
    await preferences.applyPreferenceSyncPage(binding, 2, 'web-search-choices', [])
    expect(preferences.get(search)).toBe('tavily')
    expect(preferences.get(auth)).toEqual(localConfig)
    expect(readPreferenceSyncState(database.db, binding).deferredReferences).toEqual({})
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
  })

  it('does not activate the preset loopback search address without a device-local endpoint', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'chat.web_search.default_search_keywords_provider'
    await preferences.applyPreferenceSyncPage(binding, 0, 'local-search-endpoint', [
      { operationId: 'local-search-endpoint', revision: 1, preference: { key, value: 'searxng' } }
    ])
    expect(preferences.get(key)).toBe('exa-mcp')

    await preferences.set('chat.web_search.provider_overrides', {
      searxng: { capabilities: { searchKeywords: { apiHost: 'http://127.0.0.1:8080' } } }
    })
    await preferences.applyPreferenceSyncPage(binding, 1, 'local-search-endpoint', [])
    expect(preferences.get(key)).toBe('searxng')
  })

  it('preserves a future search provider while applying other preferences in the same batch', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'chat.web_search.default_search_keywords_provider'
    await preferences.applyPreferenceSyncPage(binding, 0, 'future-search-provider', [
      { operationId: 'future-search-provider', revision: 1, preference: { key, value: 'future-engine' } },
      { operationId: 'theme-mode', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } }
    ])
    expect(preferences.get(key)).toBe('exa-mcp')
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 2,
      deferredReferences: { [key]: { key, value: 'future-engine' } }
    })
  })

  it('does not publish a recognition language reset caused by changing the local voice model', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'feature.voice.recognition.language'
    await preferences.set(key, 'fr-FR')
    expect(readPreferenceSyncState(database.db, binding).pending[key]?.preference.value).toBe('fr-FR')

    await preferences.setMultiple({
      'feature.voice.recognition.model_id': 'local-voice::qwen3-asr-1.7b',
      [key]: ''
    })
    expect(preferences.get(key)).toBe('')
    expect(readPreferenceSyncState(database.db, binding).pending[key]?.preference.value).toBe('fr-FR')

    await preferences.set(key, 'de-DE')
    await preferences.set(key, '')
    expect(readPreferenceSyncState(database.db, binding).pending[key]?.preference.value).toBe('')
  })

  it('keeps a synchronized speech language deferred if its ready voice changed before apply', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'feature.voice.speech.language'
    await preferences.set('feature.voice.speech.voice_id', 'local-voice-a')
    const settings = preferences.readVoiceSyncSettings(database.db)
    const ready = { settings, languages: { [key]: 'de-DE' } }
    await preferences.set('feature.voice.speech.voice_id', 'local-voice-b')
    await preferences.applyPreferenceSyncPage(
      binding,
      0,
      'speech-language',
      [{ operationId: 'speech-language', revision: 1, preference: { key, value: 'de-DE' } }],
      ready
    )
    expect(preferences.get(key)).toBe('')
    expect(preferences.get('feature.voice.speech.voice_id')).toBe('local-voice-b')
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 1,
      deferredReferences: { [key]: { key, value: 'de-DE' } }
    })

    await preferences.applyPreferenceSyncPage(binding, 1, 'speech-language', [], {
      settings: preferences.readVoiceSyncSettings(database.db),
      languages: { [key]: 'de-DE' }
    })
    expect(preferences.get(key)).toBe('de-DE')
    expect(readPreferenceSyncState(database.db, binding).deferredReferences).toEqual({})
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
  })

  it('does not publish a translation fallback caused by removing a local custom language', async () => {
    new PreferenceSeeder().run(database.db)
    database.db
      .insert(translateLanguageTable)
      .values([BUILTIN_LANGUAGE.zhCN, { langCode: 'eo', value: 'Esperanto', emoji: '🌐' }])
      .run()
    const key = 'feature.translate.page.target_language'
    await preferences.set(key, 'eo')
    await preferences.repairTranslateLanguagePreferences('eo')
    expect(preferences.get(key)).toBe('zh-cn')
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeUndefined()
  })

  it('records explicit language and display edits, including reset, without publishing unsupported spell-check locales', async () => {
    new PreferenceSeeder().run(database.db)
    await preferences.setMultiple({
      'app.language': 'fr-FR',
      'chat.code.wrappable': true,
      'app.spell_check.languages': ['fr-FR']
    })
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({
      'app.language': { preference: { key: 'app.language', value: 'fr-FR' }, baseRevision: 0 },
      'chat.code.wrappable': { preference: { key: 'chat.code.wrappable', value: true }, baseRevision: 0 }
    })
    await preferences.set('app.language', null)
    expect(readPreferenceSyncState(database.db, binding).pending['app.language']).toMatchObject({
      preference: { value: null }
    })
    expect(preferences.get('app.spell_check.languages')).toEqual(['fr-FR'])
  })

  it('captures bounded portable choices and preserves explicit empty lists and text', async () => {
    new PreferenceSeeder().run(database.db)
    await preferences.setMultiple({
      'app.spell_check.languages': ['de'],
      'chat.message.font_size': 20,
      'chat.topics.sort': { by: 'name', direction: 'desc' },
      'feature.translate.temperature': 0,
      'topic.naming_prompt': 'Summarize the subject'
    })
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.pending).toMatchObject({
      'app.spell_check.languages': { preference: { value: ['de'] } },
      'chat.message.font_size': { preference: { value: 20 } },
      'chat.topics.sort': { preference: { value: { by: 'name', direction: 'desc' } } },
      'feature.translate.temperature': { preference: { value: 0 } },
      'topic.naming_prompt': { preference: { value: 'Summarize the subject' } }
    })
    await preferences.setMultiple({ 'app.spell_check.languages': [], 'topic.naming_prompt': '' })
    expect(readPreferenceSyncState(database.db, binding).pending).toMatchObject({
      'app.spell_check.languages': { preference: { value: [] } },
      'topic.naming_prompt': { preference: { value: '' } }
    })
  })

  it('retains an oversized local template and saves the latest remote copy without reusing a stale edit', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'topic.naming_prompt'
    const local = '长'.repeat(6_000)
    await preferences.set(key, 'Previously queued text')
    await preferences.set(key, local)
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeUndefined()

    await preferences.applyPreferenceSyncPage(binding, 0, 'remote-template', [
      { operationId: 'remote-template', revision: 1, preference: { key, value: 'Remote text' } }
    ])
    expect(preferences.get(key)).toBe(local)
    expect(readPreferenceSyncState(database.db, binding).cursor).toBe(1)

    await preferences.set(key, 'Revised local text')
    expect(readPreferenceSyncState(database.db, binding).conflicts[key]).toMatchObject({
      local: { value: 'Revised local text' },
      remote: { value: 'Remote text' }
    })
  })

  it('publishes assistant groups and their membership without capturing groups from other domains', () => {
    const topic = groupService.create({ entityType: 'topic', name: 'Research' })
    const group = groupService.create({ entityType: 'assistant', name: 'Research' })
    const assistant = assistantDataService.create({ name: 'Planner', modelId: null })
    assistantDataService.update(assistant.id, { groupId: group.id })
    groupService.update(group.id, { name: 'Lab research' })
    const { pending } = readPreferenceSyncState(database.db, binding)
    expect(pending[`group/${topic.id}`]).toBeUndefined()
    expect(pending[`group/${group.id}`]).toMatchObject({
      preference: { value: { entityType: 'assistant', name: 'Lab research' } }
    })
    expect(pending[`assistant/${assistant.id}`]).toMatchObject({ preference: { value: { groupId: group.id } } })
  })

  it('waits for the exact group id and leaves a same-named local group distinct', async () => {
    database.db
      .insert(groupTable)
      .values({ id: localGroupId, entityType: 'assistant', name: 'Research', orderKey: 'a0' })
      .run()
    await preferences.applyPreferenceSyncPage(binding, 0, 'group-reference-early', [
      { operationId: 'assistant-early', revision: 1, preference: groupedAssistantRecord },
      { operationId: 'theme-early', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } }
    ])
    expect(assistantDataService.getById(groupedAssistantId).groupId).toBeNull()
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 2,
      deferredAssistantGroups: { [groupedAssistantRecord.key]: syncedGroupId }
    })
    await preferences.applyPreferenceSyncPage(binding, 2, 'group-arrived', [
      { operationId: 'group-v1', revision: 1, preference: groupRecord }
    ])
    expect(assistantDataService.getById(groupedAssistantId).groupId).toBe(syncedGroupId)
    expect(
      database.db.select().from(preferenceTable).where(eq(preferenceTable.key, groupRecord.key)).get()
    ).toBeUndefined()
    expect(groupService.listByEntityType('assistant').map(({ id, name }) => ({ id, name }))).toEqual([
      { id: localGroupId, name: 'Research' },
      { id: syncedGroupId, name: 'Research' }
    ])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 3,
      pending: {},
      deferredAssistantGroups: {}
    })
    await preferences.applyPreferenceSyncPage(binding, 3, 'old-assistant-definition', [
      {
        operationId: 'old-assistant-rename',
        revision: 2,
        preference: {
          key: groupedAssistantRecord.key,
          value: { name: 'Planner renamed', description: '', prompt: '', modelId: null }
        }
      }
    ])
    expect(assistantDataService.getById(groupedAssistantId)).toMatchObject({
      name: 'Planner renamed',
      groupId: syncedGroupId
    })
    expect(
      readPreferenceSyncState(database.db, binding).assistantDefinitions[groupedAssistantRecord.key]?.value.groupId
    ).toBe(syncedGroupId)
    await preferences.applyPreferenceSyncPage(binding, 4, 'group-reference-cleared', [
      {
        operationId: 'assistant-clear-group',
        revision: 3,
        preference: { ...groupedAssistantRecord, value: { ...groupedAssistantRecord.value, groupId: null } }
      }
    ])
    expect(assistantDataService.getById(groupedAssistantId).groupId).toBeNull()
  })

  it('keeps a newer local-only group choice when an earlier referenced group arrives', async () => {
    database.db
      .insert(groupTable)
      .values({ id: localGroupId, entityType: 'assistant', name: 'Local', orderKey: 'a0' })
      .run()
    await preferences.applyPreferenceSyncPage(binding, 0, 'waiting-for-group', [
      { operationId: 'assistant-early', revision: 1, preference: groupedAssistantRecord }
    ])
    assistantDataService.update(groupedAssistantId, { groupId: localGroupId })
    await preferences.applyPreferenceSyncPage(binding, 1, 'group-arrived-late', [
      { operationId: 'group-v1', revision: 1, preference: groupRecord }
    ])
    await preferences.applyPreferenceSyncPage(binding, 2, 'assistant-republished', [
      { operationId: 'assistant-v2', revision: 2, preference: groupedAssistantRecord }
    ])
    expect(assistantDataService.getById(groupedAssistantId).groupId).toBe(localGroupId)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({ pending: {}, deferredAssistantGroups: {} })
  })

  it('preserves a group id used locally by a different domain and does not attach to it', async () => {
    database.db
      .insert(groupTable)
      .values({ id: syncedGroupId, entityType: 'topic', name: 'Local topics', orderKey: 'a0' })
      .run()
    await preferences.applyPreferenceSyncPage(binding, 0, 'group-collision', [
      { operationId: 'group-conflicts', revision: 1, preference: groupRecord },
      { operationId: 'assistant-early', revision: 1, preference: groupedAssistantRecord }
    ])
    expect(groupService.getById(syncedGroupId)).toMatchObject({ entityType: 'topic', name: 'Local topics' })
    expect(assistantDataService.getById(groupedAssistantId).groupId).toBeNull()
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 2,
      assistantGroups: { [groupRecord.key]: { status: 'blocked' } }
    })
  })

  it('requires deletion confirmation again if a group was renamed while the deletion was offline', async () => {
    await preferences.applyPreferenceSyncPage(binding, 0, 'with-group', [
      { operationId: 'group-created', revision: 1, preference: groupRecord },
      { operationId: 'assistant-created', revision: 1, preference: groupedAssistantRecord }
    ])
    groupService.delete(syncedGroupId)
    await preferences.applyPreferenceSyncPage(binding, 2, 'group-renamed-late', [
      {
        operationId: 'group-renamed',
        revision: 2,
        preference: { ...groupRecord, value: { ...groupRecord.value, name: 'Remote rename' } }
      },
      { operationId: 'assistant-group-ref', revision: 2, preference: groupedAssistantRecord }
    ])
    expect(groupService.listByEntityType('assistant')).toMatchObject([{ id: syncedGroupId, name: 'Remote rename' }])
    expect(assistantDataService.getById(groupedAssistantId).groupId).toBe(syncedGroupId)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 4,
      pending: {},
      conflicts: { [groupRecord.key]: { local: { value: { deleted: true } } } }
    })
    groupService.delete(syncedGroupId)
    expect(readPreferenceSyncState(database.db, binding).pending[groupRecord.key]).toMatchObject({
      baseRevision: 2,
      preference: { value: { deleted: true, name: 'Remote rename' } }
    })
  })

  it('drops the queued membership when deleting its group before the group has been published', () => {
    const group = groupService.create({ entityType: 'assistant', name: 'Temporary research' })
    const assistant = assistantDataService.create({ name: 'Planner', modelId: null, groupId: group.id })
    const groupKey = `group/${group.id}` as const
    const assistantKey = `assistant/${assistant.id}` as const
    expect(readPreferenceSyncState(database.db, binding).pending[assistantKey]?.preference.value).toMatchObject({
      groupId: group.id
    })
    groupService.delete(group.id)
    expect(assistantDataService.getById(assistant.id).groupId).toBeNull()
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.pending[groupKey]).toBeUndefined()
    expect(state.pending[assistantKey]?.preference.value).not.toHaveProperty('groupId')
    assistantDataService.update(assistant.id, { name: 'Planner without a group' })
    expect(readPreferenceSyncState(database.db, binding).pending[assistantKey]?.preference.value).not.toHaveProperty(
      'groupId'
    )
  })

  it('queues one revision-bound tombstone when deleting a linked group and keeps its assistants', async () => {
    await preferences.applyPreferenceSyncPage(binding, 0, 'group-with-member', [
      { operationId: 'group-created', revision: 1, preference: groupRecord },
      { operationId: 'member-created', revision: 1, preference: groupedAssistantRecord }
    ])
    await groupHandlers['/groups/:id'].DELETE({ params: { id: syncedGroupId } })

    expect(groupService.listByEntityType('assistant')).toEqual([])
    expect(assistantDataService.getById(groupedAssistantId)).toMatchObject({ name: 'Planner', groupId: null })
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.pending).toEqual({
      [groupRecord.key]: {
        baseRevision: 1,
        preference: { ...groupRecord, value: { ...groupRecord.value, deleted: true } }
      }
    })
    expect(state.deferredAssistantGroups).toEqual({ [groupedAssistantRecord.key]: syncedGroupId })
  })

  it('preserves an offline rename and restores only unchanged memberships after a confirmed group restore', async () => {
    const secondAssistantId = '65613820-288b-4a40-bf40-e56603208bdd'
    await preferences.applyPreferenceSyncPage(binding, 0, 'group-with-members', [
      { operationId: 'group-created', revision: 1, preference: groupRecord },
      { operationId: 'member-created', revision: 1, preference: groupedAssistantRecord },
      {
        operationId: 'second-member-created',
        revision: 1,
        preference: { ...groupedAssistantRecord, key: `assistant/${secondAssistantId}` }
      }
    ])
    groupService.update(syncedGroupId, { name: 'Offline research title' })
    const deleted = { ...groupRecord, value: { ...groupRecord.value, deleted: true as const } }
    await preferences.applyPreferenceSyncPage(binding, 3, 'group-deleted-elsewhere', [
      { operationId: 'group-deleted', revision: 2, preference: deleted }
    ])
    const restore = groupHandlers['/groups/:id/recovery']
    const recoveries = groupHandlers['/groups/recovery']
    const params = { id: syncedGroupId }
    expect(groupService.listByEntityType('assistant')).toEqual([])
    expect(assistantDataService.getById(groupedAssistantId).groupId).toBeNull()
    expect(assistantDataService.getById(secondAssistantId).groupId).toBeNull()
    await expect(restore.GET({ params })).resolves.toEqual({
      name: 'Research',
      alternateName: 'Offline research title',
      deletedRevision: 2
    })
    await expect(recoveries.GET({})).resolves.toEqual([
      {
        id: syncedGroupId,
        name: 'Research',
        alternateName: 'Offline research title',
        deletedRevision: 2,
        pending: false
      }
    ])
    assistantDataService.update(secondAssistantId, { groupId: null })
    await expect(restore.POST({ params, body: { deletedRevision: 1 } })).rejects.toHaveProperty('code', 'CONFLICT')
    await restore.POST({ params, body: { deletedRevision: 2, name: 'Offline research title' } })
    await expect(recoveries.GET({})).resolves.toMatchObject([{ id: syncedGroupId, deletedRevision: 2, pending: true }])
    await expect(restore.POST({ params, body: { deletedRevision: 2 } })).rejects.toHaveProperty('code', 'CONFLICT')
    expect(groupService.listByEntityType('assistant')).toEqual([])
    const state = readPreferenceSyncState(database.db, binding)
    const pending = state.pending[groupRecord.key]
    expect(pending).toMatchObject({ baseRevision: 2, preference: { value: { restoreRevision: 2 } } })
    await preferences.applyPreferenceSyncPage(binding, 4, 'restored-group', [
      { operationId: 'group-restored', revision: 3, preference: pending!.preference }
    ])
    expect(groupService.getById(syncedGroupId).name).toBe('Offline research title')
    expect(assistantDataService.getById(groupedAssistantId).groupId).toBe(syncedGroupId)
    expect(assistantDataService.getById(secondAssistantId).groupId).toBeNull()
    await expect(recoveries.GET({})).resolves.toEqual([])
  })

  it('rejects a restored payload tied to an older deletion after a group is deleted again', async () => {
    const deleted = { ...groupRecord, value: { ...groupRecord.value, deleted: true as const } }
    const restored = { ...groupRecord, value: { ...groupRecord.value, restoreRevision: 2 } }
    await preferences.applyPreferenceSyncPage(binding, 0, 'original-group', [
      { operationId: 'created', revision: 1, preference: groupRecord }
    ])
    await preferences.applyPreferenceSyncPage(binding, 1, 'first-tombstone', [
      { operationId: 'deleted', revision: 2, preference: deleted }
    ])
    await preferences.applyPreferenceSyncPage(binding, 2, 'first-restore', [
      { operationId: 'restored', revision: 3, preference: restored }
    ])
    await preferences.applyPreferenceSyncPage(binding, 3, 'second-tombstone', [
      { operationId: 'deleted-again', revision: 4, preference: deleted }
    ])
    await expect(
      preferences.applyPreferenceSyncPage(binding, 4, 'stale-restore', [
        { operationId: 'stale-restore', revision: 5, preference: restored }
      ])
    ).rejects.toThrow('restore does not match the current group deletion')
    expect(groupService.listByEntityType('assistant')).toEqual([])
    expect(groupService.getGroupRecovery(syncedGroupId).deletedRevision).toBe(4)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({ cursor: 4, checkpoint: 'second-tombstone' })
  })

  it('queues the final batch order of linked assistant groups without disclosing local-only groups', () => {
    const first = groupService.create({ entityType: 'assistant', name: 'First' })
    const second = groupService.create({ entityType: 'assistant', name: 'Second' })
    const third = groupService.create({ entityType: 'assistant', name: 'Third' })
    database.db
      .insert(groupTable)
      .values({ id: localGroupId, entityType: 'assistant', name: 'Local only', orderKey: 'a3' })
      .run()
    const orderKey = 'group_order/assistant'

    groupService.reorder(localGroupId, { after: second.id })
    expect(readPreferenceSyncState(database.db, binding).pending[orderKey]).toBeUndefined()

    groupService.reorderBatch([
      { id: third.id, anchor: { position: 'first' } },
      { id: first.id, anchor: { after: second.id } }
    ])
    const linkedIds = groupService
      .listByEntityType('assistant')
      .map(({ id }) => id)
      .filter((id) => id !== localGroupId)
    expect(linkedIds).toEqual([third.id, second.id, first.id])
    expect(readPreferenceSyncState(database.db, binding).pending[orderKey]).toEqual({
      baseRevision: 0,
      preference: { key: orderKey, value: linkedIds }
    })

    groupService.delete(third.id)
    expect(readPreferenceSyncState(database.db, binding).pending[orderKey]?.preference.value).toEqual([
      second.id,
      first.id
    ])
  })

  it('projects a saved order when its group arrives late while preserving the local-only slot', async () => {
    const otherId = '7fd02dc2-aa5d-40b8-afad-ef0cbf8023c9'
    const order = { key: 'group_order/assistant', value: [otherId, localGroupId, syncedGroupId] } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'first-group', [
      { operationId: 'group-created', revision: 1, preference: groupRecord }
    ])
    database.db
      .insert(groupTable)
      .values({ id: localGroupId, entityType: 'assistant', name: 'Local only', orderKey: 'a1' })
      .run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'early-order', [
      { operationId: 'group-order', revision: 1, preference: { ...order, value: [...order.value] } }
    ])
    await preferences.applyPreferenceSyncPage(binding, 2, 'second-group', [
      {
        operationId: 'other-group',
        revision: 1,
        preference: { ...groupRecord, key: `group/${otherId}`, value: { ...groupRecord.value, name: 'Second' } }
      }
    ])
    expect(groupService.listByEntityType('assistant').map(({ id }) => id)).toEqual([
      otherId,
      localGroupId,
      syncedGroupId
    ])
    expect(groupService.getById(localGroupId)).toMatchObject({ name: 'Local only', orderKey: 'a1' })
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({ cursor: 3, pending: {} })
    expect(database.db.select().from(preferenceTable).where(eq(preferenceTable.key, order.key)).get()).toBeUndefined()
  })

  it('converges on the published group order after competing offline moves and keeps the local order for recovery', async () => {
    const secondId = '7fd02dc2-aa5d-40b8-afad-ef0cbf8023c9'
    const thirdId = 'e0ce69dc-b2e2-4767-9335-6383009bbf47'
    await preferences.applyPreferenceSyncPage(
      binding,
      0,
      'initial-groups',
      [syncedGroupId, secondId, thirdId].map((id) => ({
        operationId: id,
        revision: 1,
        preference: { ...groupRecord, key: `group/${id}` }
      }))
    )

    groupService.reorder(thirdId, { position: 'first' })
    const key = 'group_order/assistant'
    const local = { key, value: [thirdId, syncedGroupId, secondId] } as const
    const remote = { key, value: [syncedGroupId, thirdId, secondId] } as const
    await preferences.applyPreferenceSyncPage(binding, 3, 'other-device-order', [
      { operationId: 'other-order', revision: 1, preference: { ...remote, value: [...remote.value] } }
    ])
    expect(groupService.listByEntityType('assistant').map(({ id }) => id)).toEqual(remote.value)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 4,
      pending: {},
      conflicts: { [key]: { local, remote } }
    })

    groupService.reorder(thirdId, { position: 'first' })
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      conflicts: {},
      pending: { [key]: { preference: local, baseRevision: 1 } }
    })
  })

  it('queues an imported restricted prompt and its binding as separate records', () => {
    const assistant = assistantDataService.createFromImport({
      name: 'Planner',
      regularPhrases: [{ title: 'Train itinerary', content: 'List stops and transfer times.' }]
    })
    const target = { type: 'assistant', id: assistant.id } as const
    const [prompt] = promptService.listBoundToTarget(target)
    expect(promptService.listBindings(prompt.id)).toEqual([target])
    const key = `prompt/${prompt.id}` as const
    const { pending } = readPreferenceSyncState(database.db, binding)
    expect(pending[key]).toEqual({
      baseRevision: 0,
      preference: {
        key,
        value: { title: 'Train itinerary', content: 'List stops and transfer times.', visibility: 'restricted' }
      }
    })
    const relationKey = `prompt_binding/${prompt.id}/assistant/${assistant.id}` as const
    expect(pending[relationKey]).toEqual({
      baseRevision: 0,
      preference: {
        key: relationKey,
        value: {
          prompt_id: prompt.id,
          target_type: 'assistant',
          target_id: assistant.id,
          order_key: expect.any(String)
        }
      }
    })
  })

  const bindingPromptId = '194fa390-c27c-45b6-b485-adb26c1cdb33'
  const bindingAssistantId = '863d3938-b75c-42ee-81cd-e3d1c2efab4b'
  const bindingTarget = { type: 'assistant', id: bindingAssistantId } as const
  const bindingKey = `prompt_binding/${bindingPromptId}/assistant/${bindingAssistantId}` as const
  const bindingValue = {
    prompt_id: bindingPromptId,
    target_type: 'assistant',
    target_id: bindingAssistantId,
    order_key: 'a0'
  } as const
  const bindingRecord = { key: bindingKey, value: bindingValue }
  const boundPrompt = {
    key: `prompt/${bindingPromptId}` as const,
    value: { title: 'Rail planner', content: 'Compare routes.', visibility: 'restricted' } as const
  }
  const boundAssistant = {
    key: `assistant/${bindingAssistantId}` as const,
    value: { name: 'Planner', description: '', prompt: '', modelId: null }
  }

  async function createPromptReview(changes: { content: string; visibility?: 'global' | 'restricted' }) {
    await preferences.applyPreferenceSyncPage(binding, 0, 'linked-prompts', [
      { operationId: 'assistant', revision: 1, preference: boundAssistant },
      { operationId: 'prompt', revision: 1, preference: boundPrompt },
      { operationId: 'prompt-binding', revision: 1, preference: bindingRecord }
    ])
    promptService.update(bindingPromptId, { content: 'Local offline edit' })
    await preferences.applyPreferenceSyncPage(binding, 3, 'other-device-edit', [
      {
        operationId: 'remote-edit',
        revision: 2,
        preference: { ...boundPrompt, value: { ...boundPrompt.value, ...changes } }
      }
    ])
  }

  it('can replace a conflicted prompt with the synced global version while preserving the local draft and links', async () => {
    await createPromptReview({ content: 'Synced edit', visibility: 'global' })
    const review = promptService.getSyncConflict(bindingPromptId)
    expect(review).toMatchObject({
      local: { content: 'Local offline edit', visibility: 'restricted' },
      remote: { content: 'Synced edit', visibility: 'global' },
      clearsBindings: true
    })
    promptService.resolveSyncConflict({ id: bindingPromptId, version: review!.version, choice: 'remote' })

    expect(promptService.getById(bindingPromptId)).toMatchObject({ content: 'Synced edit', visibility: 'global' })
    expect(promptService.listBindings(bindingPromptId)).toEqual([])
    const [archived] = promptService.listArchived()
    expect(archived.id).not.toBe(bindingPromptId)
    expect(promptService.restore(archived.id, archived.archiveId)).toMatchObject({
      content: 'Local offline edit',
      visibility: 'restricted'
    })
    expect(promptService.listBindings(archived.id)).toEqual([bindingTarget])
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.conflicts[boundPrompt.key]).toBeUndefined()
    expect(state.pending[boundPrompt.key]).toBeUndefined()
    expect(state.pending[bindingKey]).toBeUndefined()
    expect(state.pending[`prompt/${archived.id}`]).toBeUndefined()
  })

  it('requires a new review after a newer revision and publishes the selected local prompt against that revision', async () => {
    await createPromptReview({ content: 'Other device edit' })
    const original = promptService.getSyncConflict(bindingPromptId)!
    await preferences.applyPreferenceSyncPage(binding, 4, 'remote-revised-again', [
      {
        operationId: 'remote-revised-again',
        revision: 3,
        preference: { ...boundPrompt, value: { ...boundPrompt.value, content: 'Latest synced edit' } }
      }
    ])
    expect(() =>
      promptService.resolveSyncConflict({ id: bindingPromptId, version: original.version, choice: 'local' })
    ).toThrow('The reviewed prompt has changed')
    expect(promptService.listArchived()).toEqual([])
    expect(promptService.getById(bindingPromptId).content).toBe('Local offline edit')

    const latest = promptService.getSyncConflict(bindingPromptId)!
    expect(latest.remote.content).toBe('Latest synced edit')
    promptService.resolveSyncConflict({ id: bindingPromptId, version: latest.version, choice: 'local' })
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      pending: { [boundPrompt.key]: { baseRevision: 3, preference: { value: { content: 'Local offline edit' } } } }
    })
    expect(promptService.listBindings(bindingPromptId)).toEqual([bindingTarget])
    const [archived] = promptService.listArchived()
    expect(promptService.restore(archived.id, archived.archiveId).content).toBe('Latest synced edit')
  })

  it('reviews a recovered edit even when the active prompt already projects the remote revision', async () => {
    await preferences.applyPreferenceSyncPage(binding, 0, 'linked-prompts', [
      { operationId: 'assistant', revision: 1, preference: boundAssistant },
      { operationId: 'prompt', revision: 1, preference: boundPrompt },
      { operationId: 'prompt-binding', revision: 1, preference: bindingRecord }
    ])
    promptService.update(bindingPromptId, {
      content: 'Recovered global edit',
      visibility: 'global',
      expectedBindings: [bindingTarget]
    })
    const state = readPreferenceSyncState(database.db, binding)
    const recovered = state.pending[boundPrompt.key]!
    recovered.recovered = true
    delete state.pending[bindingKey]
    writePreferenceSyncState(database.db, state)
    await preferences.applyPreferenceSyncPage(binding, 3, 'remote-won-projection', [
      {
        operationId: 'remote-edit',
        revision: 2,
        preference: { ...boundPrompt, value: { ...boundPrompt.value, content: 'New synced text' } }
      },
      { operationId: 'remote-binding', revision: 2, preference: bindingRecord }
    ])
    expect(promptService.getById(bindingPromptId)).toMatchObject({
      content: 'New synced text',
      visibility: 'restricted'
    })
    expect(promptService.listBindings(bindingPromptId)).toEqual([bindingTarget])
    const review = promptService.getSyncConflict(bindingPromptId)
    expect(review).toMatchObject({
      local: { content: 'Recovered global edit', visibility: 'global' },
      remote: { content: 'New synced text', visibility: 'restricted' },
      clearsBindings: true
    })
    promptService.resolveSyncConflict({ id: bindingPromptId, version: review!.version, choice: 'local' })

    expect(promptService.getById(bindingPromptId)).toMatchObject({
      content: 'Recovered global edit',
      visibility: 'global'
    })
    expect(promptService.listBindings(bindingPromptId)).toEqual([])
    expect(readPreferenceSyncState(database.db, binding).pending).toMatchObject({
      [bindingKey]: { baseRevision: 2, preference: { value: null } },
      [boundPrompt.key]: { baseRevision: 2, preference: { value: { content: 'Recovered global edit' } } }
    })
    const [archived] = promptService.listArchived()
    expect(promptService.restore(archived.id, archived.archiveId).content).toBe('New synced text')
    expect(promptService.listBindings(archived.id)).toEqual([bindingTarget])
  })

  it('splits a first-import collision without uploading the draft or inheriting either version’s bindings', async () => {
    const remoteAssistantId = '8455473d-99db-4651-b0f8-d3384e484028'
    const remoteTarget = { type: 'assistant', id: remoteAssistantId } as const
    const remoteBindingKey = `prompt_binding/${bindingPromptId}/assistant/${remoteAssistantId}` as const
    const remoteBinding = { key: remoteBindingKey, value: { ...bindingValue, target_id: remoteAssistantId } }
    await preferences.applyPreferenceSyncPage(binding, 0, 'targets', [
      { operationId: 'assistant-local-target', revision: 1, preference: boundAssistant },
      {
        operationId: 'assistant-remote-target',
        revision: 1,
        preference: { ...boundAssistant, key: `assistant/${remoteAssistantId}` }
      }
    ])
    database.db
      .insert(promptTable)
      .values({
        id: bindingPromptId,
        title: 'Local first import',
        content: 'Private copy',
        visibility: 'restricted',
        orderKey: 'a0'
      })
      .run()
    database.db
      .insert(promptBindingTable)
      .values({
        promptId: bindingPromptId,
        targetType: bindingTarget.type,
        targetId: bindingTarget.id,
        orderKey: 'a0'
      })
      .run()
    preferences.enqueueLocalConfigurationImport(binding)
    expect(readPreferenceSyncState(database.db, binding).pending[boundPrompt.key]).toBeDefined()
    await preferences.applyPreferenceSyncPage(binding, 2, 'peer-wins-import', [
      { operationId: 'early-overlapping-peer-binding', revision: 1, preference: bindingRecord },
      { operationId: 'peer-prompt', revision: 1, preference: boundPrompt },
      { operationId: 'other-peer-binding', revision: 1, preference: remoteBinding }
    ])
    expect(promptService.getById(bindingPromptId).content).toBe('Private copy')
    expect(promptService.listBindings(bindingPromptId)).toEqual([bindingTarget])
    const initial = promptService.getSyncConflict(bindingPromptId)!
    expect(initial).toMatchObject({ collision: true, canPublishLocal: false })
    expect(() =>
      promptService.resolveSyncConflict({ id: bindingPromptId, version: initial.version, choice: 'remote' })
    ).toThrow()

    promptService.update(bindingPromptId, { content: 'Edited private copy' })
    const edited = promptService.getSyncConflict(bindingPromptId)!
    expect(edited.version).not.toBe(initial.version)
    await preferences.applyPreferenceSyncPage(binding, 5, 'detach-while-reviewing', [
      { operationId: 'detach-overlapping-peer-binding', revision: 2, preference: { key: bindingKey, value: null } }
    ])
    expect(promptService.listBindings(bindingPromptId)).toEqual([bindingTarget])
    expect(() =>
      promptService.resolveSyncConflict({ id: bindingPromptId, version: edited.version, choice: 'both' })
    ).toThrow('The reviewed prompt has changed')
    const updated = promptService.getSyncConflict(bindingPromptId)!
    expect(updated.local.content).toBe('Edited private copy')
    promptService.resolveSyncConflict({ id: bindingPromptId, version: updated.version, choice: 'both' })

    expect(promptService.getById(bindingPromptId).content).toBe(boundPrompt.value.content)
    expect(promptService.listBindings(bindingPromptId)).toEqual([remoteTarget])
    const [copy] = promptService.list({ search: 'Edited private copy' })
    expect(copy.id).not.toBe(bindingPromptId)
    expect(copy.orderKey).toBe('a0')
    expect(promptService.listBindings(copy.id)).toEqual([bindingTarget])
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.pending).toEqual({})
    expect(state.prompts[boundPrompt.key]).toBe('linked')
    expect(state.prompts[`prompt/${copy.id}`]).toBeUndefined()
    expect(state.deferredPromptBindings).toEqual({})
  })

  it('keeps a private archive untouched when first receiving the peer prompt and its restore in one page', async () => {
    database.db
      .insert(promptTable)
      .values({
        id: bindingPromptId,
        title: 'Archived local draft',
        content: 'My prior content',
        visibility: 'global',
        orderKey: 'a0'
      })
      .run()
    promptService.delete(bindingPromptId)
    await preferences.applyPreferenceSyncPage(binding, 0, 'peer-restore-page', [
      { operationId: 'peer-prompt', revision: 1, preference: boundPrompt },
      {
        operationId: 'peer-archive',
        revision: 2,
        schemaVersion: 18,
        preference: { key: boundPrompt.key, action: 'delete', value: null }
      },
      {
        operationId: 'peer-restore',
        revision: 3,
        schemaVersion: 18,
        preference: { key: boundPrompt.key, action: 'restore', restoreRevision: 2, value: boundPrompt.value }
      }
    ])
    expect(promptService.listArchived()).toEqual([
      expect.objectContaining({ id: bindingPromptId, title: 'Archived local draft' })
    ])
    expect(promptService.getSyncConflict(bindingPromptId)).toMatchObject({
      collision: true,
      local: { content: 'My prior content' },
      remote: boundPrompt.value
    })
  })

  it('does not expose an erased peer prompt when receiving its entire history in one page', async () => {
    await preferences.applyPreferenceSyncPage(binding, 0, 'peer-purge-page', [
      { operationId: 'peer-prompt', revision: 1, preference: boundPrompt },
      {
        operationId: 'peer-archive',
        revision: 2,
        schemaVersion: 18,
        preference: { key: boundPrompt.key, action: 'delete', value: null }
      },
      {
        operationId: 'peer-purge',
        revision: 3,
        schemaVersion: 18,
        preference: { key: boundPrompt.key, action: 'purge', value: null }
      }
    ])
    expect(promptService.list()).toEqual([])
    expect(promptService.listArchived()).toEqual([])
    expect(promptService.getSyncConflict(bindingPromptId)).toBeNull()
  })

  it('retains an archived local collision and updates the reviewed peer copy after a remote restore', async () => {
    database.db
      .insert(promptTable)
      .values({
        id: bindingPromptId,
        title: 'Archived local draft',
        content: 'My older draft',
        visibility: 'global',
        orderKey: 'a0'
      })
      .run()
    promptService.delete(bindingPromptId)
    await preferences.applyPreferenceSyncPage(binding, 0, 'peer-prompt', [
      { operationId: 'peer-prompt', revision: 1, preference: boundPrompt }
    ])
    const first = promptService.getSyncConflict(bindingPromptId)
    expect(first).toMatchObject({ collision: true, local: { content: 'My older draft' } })
    await preferences.applyPreferenceSyncPage(binding, 1, 'matching-peer-edit', [
      {
        operationId: 'matching-peer-edit',
        revision: 2,
        preference: {
          key: boundPrompt.key,
          value: { title: 'Archived local draft', content: 'My older draft', visibility: 'global' }
        }
      }
    ])
    const matching = promptService.getSyncConflict(bindingPromptId)!
    expect(matching).toMatchObject({ collision: true, remote: matching.local })
    expect(matching.version).not.toBe(first!.version)
    await preferences.applyPreferenceSyncPage(binding, 2, 'peer-archived', [
      {
        operationId: 'peer-archive',
        revision: 3,
        schemaVersion: 18,
        preference: { key: boundPrompt.key, action: 'delete', value: null }
      }
    ])
    expect(promptService.getSyncConflict(bindingPromptId)).toBeNull()
    await preferences.applyPreferenceSyncPage(binding, 3, 'peer-restored', [
      {
        operationId: 'peer-restore',
        revision: 4,
        schemaVersion: 18,
        preference: {
          ...boundPrompt,
          value: { ...boundPrompt.value, content: 'Peer restored a newer copy' },
          action: 'restore',
          restoreRevision: 3
        }
      }
    ])
    const fresh = promptService.getSyncConflict(bindingPromptId)!
    expect(fresh.remote.content).toBe('Peer restored a newer copy')
    expect(fresh.version).not.toBe(matching.version)
    promptService.resolveSyncConflict({ id: bindingPromptId, version: fresh.version, choice: 'both' })
    expect(promptService.getById(bindingPromptId).content).toBe('Peer restored a newer copy')
    const [archived] = promptService.listArchived()
    expect(archived.id).not.toBe(bindingPromptId)
    expect(promptService.restore(archived.id, archived.archiveId).content).toBe('My older draft')
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
  })

  it('queues independent catalog and target orders through the prompt reorder APIs', async () => {
    const otherId = '14d88c36-2090-41f8-9e3a-9bd67ee11e09'
    await preferences.applyPreferenceSyncPage(binding, 0, 'linked-prompts', [
      { operationId: 'target', revision: 1, preference: boundAssistant },
      { operationId: 'first', revision: 1, preference: boundPrompt },
      { operationId: 'first-binding', revision: 1, preference: bindingRecord },
      { operationId: 'second', revision: 1, preference: { ...boundPrompt, key: `prompt/${otherId}` } },
      {
        operationId: 'second-binding',
        revision: 1,
        preference: {
          key: `prompt_binding/${otherId}/assistant/${bindingAssistantId}`,
          value: { ...bindingValue, prompt_id: otherId }
        }
      }
    ])
    promptService.create({ title: 'Local-only long prompt', content: 'x'.repeat(70_000), visibility: 'global' })
    promptService.reorderBatch([{ id: otherId, anchor: { position: 'first' } }])
    promptService.reorderBinding(bindingTarget, otherId, { position: 'first' })

    const catalog = 'prompt_order/catalog'
    const target = `prompt_order/assistant/${bindingAssistantId}`
    expect(readPreferenceSyncState(database.db, binding).pending).toMatchObject({
      [catalog]: { baseRevision: 0, preference: { key: catalog, value: [otherId, bindingPromptId] } },
      [target]: { baseRevision: 0, preference: { key: target, value: [otherId, bindingPromptId] } }
    })
    const journal = database.db.select().from(appStateTable).where(eq(appStateTable.key, 'sync.preferences.v1')).get()
    expect(journal?.value).toMatchObject({ pending: {} })
    expect(JSON.stringify(journal?.value)).not.toContain('prompt_order/')
  })

  it('applies late prompt orders to shared slots without moving local rows or recreating detached bindings', async () => {
    const otherId = '14d88c36-2090-41f8-9e3a-9bd67ee11e09'
    const catalog = 'prompt_order/catalog'
    const target = `prompt_order/assistant/${bindingAssistantId}` as const
    const otherBindingKey = `prompt_binding/${otherId}/assistant/${bindingAssistantId}` as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'first-prompt', [
      { operationId: 'target', revision: 1, preference: boundAssistant },
      { operationId: 'first', revision: 1, preference: boundPrompt },
      { operationId: 'first-binding', revision: 1, preference: bindingRecord }
    ])
    const [local] = database.db
      .insert(promptTable)
      .values({
        title: 'Local draft',
        content: 'Local content',
        visibility: 'restricted',
        orderKey: 'a1'
      })
      .returning()
      .all()
    database.db
      .insert(promptBindingTable)
      .values({
        promptId: local.id,
        targetType: 'assistant',
        targetId: bindingAssistantId,
        orderKey: 'a1'
      })
      .run()
    await preferences.applyPreferenceSyncPage(binding, 3, 'early-orders', [
      { operationId: 'catalog-order', revision: 1, preference: { key: catalog, value: [otherId, bindingPromptId] } },
      { operationId: 'target-order', revision: 1, preference: { key: target, value: [otherId, bindingPromptId] } }
    ])
    await preferences.applyPreferenceSyncPage(binding, 5, 'late-prompt', [
      { operationId: 'second', revision: 1, preference: { ...boundPrompt, key: `prompt/${otherId}` } },
      {
        operationId: 'second-binding',
        revision: 1,
        preference: { key: otherBindingKey, value: { ...bindingValue, prompt_id: otherId } }
      }
    ])
    expect(promptService.list().map(({ id }) => id)).toEqual([otherId, local.id, bindingPromptId])
    expect(promptService.listBoundToTarget(bindingTarget).map(({ id }) => id)).toEqual([
      otherId,
      local.id,
      bindingPromptId
    ])
    expect(promptService.getById(local.id).orderKey).toBe('a1')

    await preferences.applyPreferenceSyncPage(binding, 7, 'detach-then-order', [
      { operationId: 'detach', revision: 2, preference: { key: otherBindingKey, value: null } },
      { operationId: 'old-target-order', revision: 2, preference: { key: target, value: [bindingPromptId, otherId] } }
    ])
    expect(promptService.listBoundToTarget(bindingTarget).map(({ id }) => id)).toEqual([local.id, bindingPromptId])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({ cursor: 9, pending: {} })
  })

  it('reviews catalog and target orders independently, rejecting a stale target review after detach', async () => {
    const [first, second, third] = [
      bindingPromptId,
      '14d88c36-2090-41f8-9e3a-9bd67ee11e09',
      '18d35880-451d-40d6-b79b-fd60dbfe7a14'
    ]
    const catalog = 'prompt_order/catalog'
    const target = `prompt_order/assistant/${bindingAssistantId}` as const
    const bindingFor = (id: string) => `prompt_binding/${id}/assistant/${bindingAssistantId}` as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'items', [
      { operationId: 'assistant', revision: 1, preference: boundAssistant },
      ...[first, second, third].flatMap((id, index) => [
        {
          operationId: `create-${index}`,
          revision: 1,
          preference: { key: `prompt/${id}` as const, value: { ...boundPrompt.value, title: `Prompt ${index + 1}` } }
        },
        {
          operationId: `bind-${index}`,
          revision: 1,
          preference: { key: bindingFor(id), value: { ...bindingValue, prompt_id: id } }
        }
      ])
    ])
    const [draft] = database.db
      .insert(promptTable)
      .values({ title: 'Private draft', content: 'Private content', visibility: 'restricted', orderKey: 'a3' })
      .returning()
      .all()
    database.db
      .insert(promptBindingTable)
      .values({
        promptId: draft.id,
        targetType: 'assistant',
        targetId: bindingAssistantId,
        orderKey: 'a3'
      })
      .run()
    promptService.reorderBatch([{ id: draft.id, anchor: { after: first } }])
    promptService.reorderBinding(bindingTarget, draft.id, { after: first })
    const privateOrderKey = promptService.getById(draft.id).orderKey
    const privateBindingOrderKey = database.db
      .select()
      .from(promptBindingTable)
      .where(eq(promptBindingTable.promptId, draft.id))
      .get()?.orderKey

    promptService.reorderBatch([{ id: third, anchor: { position: 'first' } }])
    promptService.reorderBinding(bindingTarget, third, { position: 'first' })
    await preferences.applyPreferenceSyncPage(binding, 7, 'concurrent-orders', [
      { operationId: 'peer-catalog', revision: 1, preference: { key: catalog, value: [second, first, third] } },
      { operationId: 'peer-target', revision: 1, preference: { key: target, value: [second, first, third] } }
    ])

    expect(readPreferenceSyncState(database.db, binding).conflicts).toMatchObject({
      [catalog]: { local: { value: [third, first, second] }, remote: { value: [second, first, third] } },
      [target]: { local: { value: [third, first, second] }, remote: { value: [second, first, third] } }
    })
    const catalogReview = promptService.getSyncOrderConflict(catalog)!
    const targetReview = promptService.getSyncOrderConflict(target)!
    expect(catalogReview.local.map(({ id }) => id)).toEqual([third, first, second])
    expect(targetReview.remote.map(({ id }) => id)).toEqual([second, first, third])
    expect(targetReview.targetName).toBe('Planner')

    await preferences.applyPreferenceSyncPage(binding, 9, 'peer-detached', [
      { operationId: 'detach-second', revision: 2, preference: { key: bindingFor(second), value: null } }
    ])
    expect(() =>
      promptService.resolveSyncOrderConflict({ key: target, version: targetReview.version, choice: 'local' })
    ).toThrow('The reviewed prompt order has changed')
    const updated = promptService.getSyncOrderConflict(target)!
    expect(updated.local.map(({ id }) => id)).toEqual([third, first])
    expect(updated.remote.map(({ id }) => id)).toEqual([first, third])
    const targetBefore = promptService.listBoundToTarget(bindingTarget).map(({ id }) => id)
    promptService.resolveSyncOrderConflict({ key: target, version: updated.version, choice: 'local' })
    const targetAfter = promptService.listBoundToTarget(bindingTarget).map(({ id }) => id)
    expect(targetAfter.filter((id) => id !== draft.id)).toEqual([third, first])
    expect(targetAfter.indexOf(draft.id)).toBe(targetBefore.indexOf(draft.id))
    expect(promptService.listBindings(second)).toEqual([])

    const catalogBefore = promptService.list().map(({ id }) => id)
    promptService.resolveSyncOrderConflict({ key: catalog, version: catalogReview.version, choice: 'remote' })
    expect(promptService.list().map(({ id }) => id)).toEqual(catalogBefore)
    expect(catalogBefore.filter((id) => id !== draft.id)).toEqual([second, first, third])
    expect(promptService.getById(draft.id).orderKey).toBe(privateOrderKey)
    expect(
      database.db.select().from(promptBindingTable).where(eq(promptBindingTable.promptId, draft.id)).get()?.orderKey
    ).toBe(privateBindingOrderKey)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      conflicts: {},
      pending: { [target]: { baseRevision: 1, preference: { key: target, value: [third, first] } } }
    })
    const saved = database.db
      .select()
      .from(appStateTable)
      .where(eq(appStateTable.key, `sync.prompt-order-conflict-recovery.v1.${updated.version}`))
      .get()
    expect(saved?.value).toMatchObject({ local: [third, first, second], remote: [second, first, third] })
  })

  it('holds earlier binding references until both synced definitions are present', async () => {
    await preferences.applyPreferenceSyncPage(binding, 0, 'binding-before-definitions', [
      { operationId: 'early-association', revision: 1, preference: bindingRecord },
      { operationId: 'existing-prompt', revision: 1, preference: boundPrompt }
    ])
    expect(promptService.listBindings(bindingPromptId)).toEqual([])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 2,
      deferredPromptBindings: { [bindingKey]: bindingRecord }
    })
    await preferences.applyPreferenceSyncPage(binding, 2, 'binding-target', [
      { operationId: 'target-created', revision: 1, preference: boundAssistant }
    ])
    expect(promptService.listBindings(bindingPromptId)).toEqual([bindingTarget])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 3,
      pending: {},
      deferredPromptBindings: {}
    })
  })

  it('cancels an unapplied early binding when its tombstone arrives before the target', async () => {
    await preferences.applyPreferenceSyncPage(binding, 0, 'early-attach', [
      { operationId: 'early-association', revision: 1, preference: bindingRecord }
    ])
    await preferences.applyPreferenceSyncPage(binding, 1, 'early-detach', [
      { operationId: 'early-association-detached', revision: 2, preference: { key: bindingKey, value: null } },
      { operationId: 'referenced-prompt', revision: 1, preference: boundPrompt },
      { operationId: 'referenced-assistant', revision: 1, preference: boundAssistant }
    ])
    expect(promptService.listBoundToTarget(bindingTarget)).toEqual([])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 4,
      deferredPromptBindings: {},
      confirmedPromptBindings: { [bindingKey]: false }
    })
    await preferences.applyPreferenceSyncPage(binding, 4, 'restore-association', [
      { operationId: 'explicit-restore', revision: 3, preference: bindingRecord }
    ])
    expect(promptService.listBindings(bindingPromptId)).toEqual([bindingTarget])
  })

  it('keeps a local detach pending against the latest revision when a peer edits the binding', async () => {
    await preferences.applyPreferenceSyncPage(binding, 0, 'binding-created', [
      { operationId: 'referenced-prompt', revision: 1, preference: boundPrompt },
      { operationId: 'referenced-assistant', revision: 1, preference: boundAssistant },
      { operationId: 'association-created', revision: 1, preference: bindingRecord }
    ])
    promptService.unbindFromTarget(bindingPromptId, bindingTarget)
    await preferences.applyPreferenceSyncPage(binding, 3, 'binding-peer-edit', [
      {
        operationId: 'peer-binding-edit',
        revision: 2,
        preference: { key: bindingKey, value: { ...bindingValue, order_key: 'a1' } }
      }
    ])
    expect(promptService.listBindings(bindingPromptId)).toEqual([])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 4,
      pending: { [bindingKey]: { baseRevision: 2, preference: { key: bindingKey, value: null } } },
      conflicts: {}
    })
  })

  it('does not adopt a preexisting local association or recreate it after a local detach', async () => {
    await preferences.applyPreferenceSyncPage(binding, 0, 'definitions-created', [
      { operationId: 'referenced-prompt', revision: 1, preference: boundPrompt },
      { operationId: 'referenced-assistant', revision: 1, preference: boundAssistant }
    ])
    database.db
      .insert(promptBindingTable)
      .values({
        promptId: bindingPromptId,
        targetType: bindingTarget.type,
        targetId: bindingTarget.id,
        orderKey: 'a0'
      })
      .run()
    await preferences.applyPreferenceSyncPage(binding, 2, 'same-binding-remotely', [
      { operationId: 'remote-attach', revision: 1, preference: bindingRecord }
    ])
    await preferences.applyPreferenceSyncPage(binding, 3, 'remote-detach', [
      { operationId: 'remote-detach', revision: 2, preference: { key: bindingKey, value: null } }
    ])
    expect(promptService.listBindings(bindingPromptId)).toEqual([bindingTarget])
    promptService.unbindFromTarget(bindingPromptId, bindingTarget)
    await preferences.applyPreferenceSyncPage(binding, 4, 'remote-rebind', [
      { operationId: 'remote-restore', revision: 3, preference: bindingRecord }
    ])
    expect(promptService.listBindings(bindingPromptId)).toEqual([])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({ cursor: 5, pending: {} })
  })

  it('applies a same-page detach before widening prompt visibility', async () => {
    await preferences.applyPreferenceSyncPage(binding, 0, 'binding-created', [
      { operationId: 'referenced-prompt', revision: 1, preference: boundPrompt },
      { operationId: 'referenced-assistant', revision: 1, preference: boundAssistant },
      { operationId: 'association-created', revision: 1, preference: bindingRecord }
    ])
    await preferences.applyPreferenceSyncPage(binding, 3, 'prompt-widened', [
      { operationId: 'association-detached', revision: 2, preference: { key: bindingKey, value: null } },
      {
        operationId: 'prompt-globally-visible',
        revision: 2,
        preference: { key: boundPrompt.key, value: { ...boundPrompt.value, visibility: 'global' } }
      }
    ])
    expect(promptService.getById(bindingPromptId).visibility).toBe('global')
    expect(promptService.listBindings(bindingPromptId)).toEqual([])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({ cursor: 5, conflicts: {}, pending: {} })
  })

  it('keeps the prompt and outbox atomic when the durable write fails', () => {
    database.sqlite.exec(`
      CREATE TEMP TRIGGER fail_prompt_outbox BEFORE UPDATE ON app_state
      WHEN new.key='sync.preferences.v1' BEGIN SELECT RAISE(ABORT, 'outbox write failed'); END;
    `)
    try {
      expect(() =>
        promptService.create({ title: 'Durability check', content: 'Keep both writes atomic.', visibility: 'global' })
      ).toThrow(/outbox write failed/)
      expect(promptService.list({ search: 'Durability check' })).toEqual([])
      expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
    } finally {
      database.sqlite.exec('DROP TRIGGER fail_prompt_outbox')
    }
  })

  it('holds a visibility change that would discard local target bindings and keeps applying the page', async () => {
    const id = '65d64346-6bd6-46e6-98dd-28df01117cab'
    const key = `prompt/${id}` as const
    const value = { title: 'Train itinerary', content: 'List stops.', visibility: 'restricted' } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'prompt-restricted', [
      { operationId: 'prompt-v1', revision: 1, preference: { key, value } }
    ])
    expect(promptService.getById(id)).toMatchObject(value)
    expect(promptService.listBindings(id)).toEqual([])
    const assistant = assistantDataService.create({ name: 'Private planner', modelId: null })
    const target = { type: 'assistant', id: assistant.id } as const
    promptService.bindToTarget(id, target)
    const remote = { ...value, visibility: 'global' } as const
    await preferences.applyPreferenceSyncPage(binding, 1, 'prompt-global', [
      { operationId: 'prompt-v2', revision: 2, preference: { key, value: remote } },
      { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } }
    ])
    expect(promptService.getById(id).visibility).toBe('restricted')
    expect(promptService.listBindings(id)).toEqual([target])
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 3,
      conflicts: { [key]: { local: { key, value }, remote: { key, value: remote } } }
    })
    promptService.update(id, { visibility: 'global', expectedBindings: [target] })
    expect(promptService.getById(id).visibility).toBe('global')
    expect(promptService.listBindings(id)).toEqual([])
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.conflicts[key]).toBeUndefined()
    expect(state.pending[key]).toBeUndefined()
  })

  it('preserves an oversized local edit and records the competing remote value without transmitting it', async () => {
    const id = 'f74871f7-db83-4ba6-b7e7-e54ba3b204a8'
    const key = `prompt/${id}` as const
    const value = { title: 'Report template', content: 'Draft a report.', visibility: 'global' } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'prompt-short', [
      { operationId: 'prompt-v1', revision: 1, preference: { key, value } }
    ])
    promptService.update(id, { content: 'This edit is uploadable.' })
    const oversized = '字'.repeat(23_000)
    promptService.update(id, { content: oversized })
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeUndefined()
    const remote = { ...value, content: 'Use the new outline.' }
    await preferences.applyPreferenceSyncPage(binding, 1, 'prompt-competing', [
      { operationId: 'prompt-v2', revision: 2, preference: { key, value: remote } }
    ])
    expect(promptService.getById(id).content).toBe(oversized)
    expect(readPreferenceSyncState(database.db, binding).conflicts[key]).toEqual({
      local: { key, value: { ...value, content: oversized } },
      remote: { key, value: remote }
    })
    const review = promptService.getSyncConflict(id)!
    expect(review.canPublishLocal).toBe(false)
    expect(() => promptService.resolveSyncConflict({ id, version: review.version, choice: 'local' })).toThrow(
      'The reviewed prompt has changed'
    )
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeUndefined()

    promptService.resolveSyncConflict({ id, version: review.version, choice: 'remote' })
    expect(promptService.getById(id).content).toBe(remote.content)
    const [archived] = promptService.listArchived()
    expect(promptService.restore(archived.id, archived.archiveId).content).toBe(oversized)
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeUndefined()
  })

  it('does not resurrect a linked prompt deleted locally while another device was editing it', async () => {
    const id = '3cfb96ef-3290-4112-abb3-69c55c741cb5'
    const key = `prompt/${id}` as const
    const value = { title: 'Report template', content: 'Draft a report.', visibility: 'global' } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'prompt-create', [
      { operationId: 'prompt-v1', revision: 1, preference: { key, value } }
    ])
    promptService.update(id, { title: 'Local rename' })
    promptService.delete(id)
    await preferences.applyPreferenceSyncPage(binding, 1, 'prompt-edit', [
      { operationId: 'prompt-v2', revision: 2, preference: { key, value: { ...value, title: 'Remote rename' } } }
    ])
    expect(promptService.list()).toEqual([])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 2,
      pending: { [key]: { baseRevision: 2, preference: { key, action: 'delete', value: null } } },
      prompts: { [key]: 'linked' }
    })
    expect(promptService.listArchived()).toEqual([expect.objectContaining({ id, title: 'Local rename' })])
    await preferences.applyPreferenceSyncPage(binding, 2, 'prompt-archived', [
      { operationId: 'prompt-v3', revision: 3, preference: { key, value: null, action: 'delete' }, schemaVersion: 18 }
    ])
    promptService.restore(id, promptService.listArchived()[0].archiveId)
    expect(promptService.getById(id).title).toBe('Local rename')
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toEqual({
      baseRevision: 3,
      preference: { key, value: { ...value, title: 'Remote rename' }, action: 'restore', restoreRevision: 3 }
    })
  })

  it('projects a remote prompt archive and protects local draft content when that archive is restored', async () => {
    const id = 'f07c2d65-0202-489b-81fc-eee715314d31'
    const key = `prompt/${id}` as const
    const value = { title: 'Report template', content: 'Original', visibility: 'global' } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'prompt-create', [
      { operationId: 'prompt-v1', revision: 1, preference: { key, value }, schemaVersion: 1 }
    ])
    promptService.update(id, { content: 'Offline draft' })
    await preferences.applyPreferenceSyncPage(binding, 1, 'prompt-archive', [
      { operationId: 'prompt-v2', revision: 2, preference: { key, value: null, action: 'delete' }, schemaVersion: 18 }
    ])
    expect(promptService.list()).toEqual([])
    expect(promptService.listArchived()).toEqual([expect.objectContaining({ id })])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 2,
      pending: {},
      deletedPrompts: { [key]: 2 }
    })
    await expect(
      preferences.applyPreferenceSyncPage(binding, 2, 'prompt-stale-restore', [
        {
          operationId: 'prompt-v3',
          revision: 3,
          preference: { key, value, action: 'restore', restoreRevision: 1 },
          schemaVersion: 18
        }
      ])
    ).rejects.toThrow('restore does not match')
    expect(promptService.list()).toEqual([])
    expect(readPreferenceSyncState(database.db, binding).cursor).toBe(2)

    await preferences.applyPreferenceSyncPage(binding, 2, 'prompt-current-restore', [
      {
        operationId: 'prompt-v3',
        revision: 3,
        preference: { key, value, action: 'restore', restoreRevision: 2 },
        schemaVersion: 18
      }
    ])
    expect(promptService.getById(id).content).toBe('Offline draft')
    expect(promptService.listArchived()).toEqual([])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 3,
      pending: {},
      deletedPrompts: {},
      conflicts: {
        [key]: { local: { key, value: { ...value, content: 'Offline draft' } }, remote: { key, value } }
      }
    })
  })

  it('detaches the local copy when a permanent deletion wins over an offline restore', async () => {
    const id = '1a12919f-226a-4011-a3e1-12ecd04de97a'
    const key = `prompt/${id}` as const
    const value = { title: 'Saved prompt', content: 'Keep locally', visibility: 'global' } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'create-shared-prompt', [
      { operationId: 'create-prompt', revision: 1, preference: { key, value }, schemaVersion: 1 }
    ])
    await preferences.applyPreferenceSyncPage(binding, 1, 'archive-shared-prompt', [
      {
        operationId: 'archive-prompt',
        revision: 2,
        preference: { key, value: null, action: 'delete' },
        schemaVersion: 18
      }
    ])
    promptService.restore(id, promptService.listArchived()[0].archiveId)
    await preferences.applyPreferenceSyncPage(binding, 2, 'purge-shared-prompt', [
      { operationId: 'purge-prompt', revision: 3, preference: { key, value: null, action: 'purge' }, schemaVersion: 19 }
    ])

    expect(promptService.list()).toEqual([])
    const archived = promptService.listArchived()
    expect(archived).toHaveLength(1)
    const [draft] = archived
    expect(draft.id).not.toBe(id)
    expect(promptService.restore(draft.id, draft.archiveId).content).toBe(value.content)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 3,
      pending: {},
      purgedPrompts: { [key]: 3 },
      localOnlyPrompts: {}
    })
  })

  it('creates and edits a portable assistant definition without including local context settings', () => {
    const assistant = assistantDataService.create({
      name: 'Rail planner',
      prompt: 'Suggest train routes.',
      modelId: null,
      emoji: '🚆',
      settings: { ...DEFAULT_ASSISTANT_SETTINGS, enableWebSearch: true }
    })
    assistantDataService.update(assistant.id, { description: 'Compiles timetables' })
    const key = `assistant/${assistant.id}` as const
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toEqual({
      baseRevision: 0,
      preference: {
        key,
        value: {
          name: 'Rail planner',
          description: 'Compiles timetables',
          emoji: '🚆',
          prompt: 'Suggest train routes.',
          modelId: null
        }
      }
    })
  })

  it('queues portable assistant generation changes separately from its definition and local permissions', () => {
    const assistant = assistantDataService.create({
      name: 'Rail planner',
      modelId: null,
      settings: { ...DEFAULT_ASSISTANT_SETTINGS, temperature: 0.3, enableTemperature: true, enableBrowser: true }
    })
    const key = `assistant_generation/${assistant.id}`
    const journal = () =>
      database.db.select().from(appStateTable).where(eq(appStateTable.key, 'sync.assistant-generation.v1')).get()
    expect(journal()?.value).toMatchObject({
      pending: { [key]: { preference: { key, value: { temperature: 0.3, enableTemperature: true } }, baseRevision: 0 } }
    })
    expect(JSON.stringify(journal()?.value)).not.toContain('enableBrowser')
    assistantDataService.update(assistant.id, { settings: { temperature: 1, enableTemperature: false } })
    expect(journal()?.value).toMatchObject({
      pending: { [key]: { preference: { key, value: { temperature: 1, enableTemperature: false } } } }
    })
    const oldJournal = database.db
      .select()
      .from(appStateTable)
      .where(eq(appStateTable.key, 'sync.preferences.v1'))
      .get()
    expect(JSON.stringify(oldJournal?.value)).not.toContain('assistant_generation/')
  })

  it.each(['local', 'remote'] as const)(
    'resolves assistant generation in favor of %s without discarding independent changes',
    async (choice) => {
      const id = '4a395e76-93b3-4b22-8579-9ff1156dec07'
      const key = `assistant_generation/${id}` as const
      const applyGeneration = (revision: number, temperature: number, topP: number) =>
        preferences.applyPreferenceSyncPage(binding, revision, String(revision + 1), [
          {
            operationId: `generation-${revision}`,
            revision,
            preference: { key, value: { temperature, topP } }
          }
        ])
      await preferences.applyPreferenceSyncPage(binding, 0, '1', [
        {
          operationId: 'assistant',
          revision: 1,
          preference: { key: `assistant/${id}`, value: { name: 'Planner', description: '', prompt: '', modelId: null } }
        }
      ])
      await applyGeneration(1, 0.2, 0.5)
      assistantDataService.update(id, { settings: { temperature: 0.4, enableBrowser: true } })
      await applyGeneration(2, 0.2, 0.8)
      expect(assistantDataService.getById(id).settings).toMatchObject({
        temperature: 0.4,
        topP: 0.8,
        enableBrowser: true
      })
      expect(readPreferenceSyncState(database.db, binding).pending[key]).toMatchObject({
        baseRevision: 2,
        preference: { value: { temperature: 0.4, topP: 0.8 } }
      })

      assistantDataService.update(id, { settings: { streamOutput: false } })
      await applyGeneration(3, 0.6, 0.9)
      expect(assistantDataService.getById(id).settings.temperature).toBe(0.4)
      expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
        cursor: 4,
        pending: {},
        conflicts: { [key]: { local: { value: { temperature: 0.4 } }, remote: { value: { temperature: 0.6 } } } }
      })
      const first = assistantDataService.getGenerationConflict(id)!
      expect(first.local).toMatchObject({ temperature: 0.4, topP: 0.9, streamOutput: false })
      expect(first.remote).toMatchObject({ temperature: 0.6, topP: 0.9, streamOutput: false })

      await applyGeneration(4, 0.7, 0.95)
      expect(() => assistantDataService.resolveGenerationConflict(id, first.version, choice)).toThrow(
        /reviewed assistant generation/
      )
      expect(assistantDataService.getById(id).settings.temperature).toBe(0.4)
      const latest = assistantDataService.getGenerationConflict(id)!
      const result = assistantDataService.resolveGenerationConflict(id, latest.version, choice)
      expect(result).toEqual({ temperature: choice === 'local' ? 0.4 : 0.7, topP: 0.95, streamOutput: false })
      expect(assistantDataService.getById(id).settings).toMatchObject({ ...result, enableBrowser: true })
      expect(assistantDataService.getGenerationConflict(id)).toBeNull()
      expect(readPreferenceSyncState(database.db, binding).pending[key]).toEqual({
        baseRevision: 4,
        preference: { key, value: result }
      })
      const backup = database.db
        .select()
        .from(appStateTable)
        .where(eq(appStateTable.key, `sync.assistant-generation-recovery.v1.${latest.version}`))
        .get()
      expect(backup?.value).toMatchObject({
        local: { value: { temperature: 0.4 } },
        remote: { value: { temperature: 0.7 } }
      })
    }
  )

  it('applies reviewed assistant instructions locally and refuses a superseded revision without an upload', async () => {
    const id = 'eeb533f1-e9a7-4b9d-aec9-060c7c403eb7'
    const key = `assistant/${id}` as const
    const value = {
      name: 'Rail planner',
      description: 'Compiles timetables',
      emoji: '🚆',
      prompt: 'Suggest train routes.',
      modelId: null
    }
    await preferences.applyPreferenceSyncPage(binding, 0, 'assistant-1', [
      { operationId: 'assistant-v1', revision: 1, preference: { key, value } }
    ])
    expect(assistantDataService.getById(id)).toMatchObject({
      name: value.name,
      emoji: value.emoji,
      prompt: '',
      modelId: null
    })
    assistantDataService.update(id, { settings: { enableWebSearch: true } })
    const stale = assistantDataService.getAssistantSyncReview(id)!
    expect(stale).toMatchObject({ revision: 1, instructions: value.prompt })
    await preferences.applyPreferenceSyncPage(binding, 1, 'assistant-2', [
      {
        operationId: 'assistant-v2',
        revision: 2,
        preference: { key, value: { ...value, modelId: createUniqueModelId('missing', 'model') } }
      }
    ])
    expect(() => assistantDataService.applyAssistantSyncReview(id, stale, { instructions: value.prompt })).toThrow(
      /reviewed definition/
    )
    expect(assistantDataService.getById(id).prompt).toBe('')
    const current = assistantDataService.getAssistantSyncReview(id)!
    expect(current).toMatchObject({ revision: 2, updatedAt: stale.updatedAt, model: { available: false } })
    expect(assistantDataService.applyAssistantSyncReview(id, current, { instructions: value.prompt })).toMatchObject({
      prompt: value.prompt,
      modelId: null,
      settings: { enableWebSearch: true }
    })
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({ cursor: 2, pending: {} })
  })

  it('preserves an unlinked assistant sharing the same ID and advances the rest of the page', async () => {
    const id = 'dfa1aed0-a702-4197-9058-0c8afc5406bb'
    const key = `assistant/${id}` as const
    database.db
      .insert(assistantTable)
      .values({
        id,
        name: 'Private',
        prompt: 'Local prompt',
        emoji: '🌟',
        settings: DEFAULT_ASSISTANT_SETTINGS,
        orderKey: 'a0'
      })
      .run()
    database.db.insert(topicTable).values({ name: 'Local conversation', assistantId: id, orderKey: 'a0' }).run()
    const value = { name: 'Remote', description: '', prompt: 'Remote prompt', modelId: null }
    const edge = {
      key: `prompt_binding/${bindingPromptId}/assistant/${id}` as const,
      value: { ...bindingValue, target_id: id }
    }
    await preferences.applyPreferenceSyncPage(binding, 0, 'assistant-conflict', [
      { operationId: 'assistant-v1', revision: 1, preference: { key, value } },
      {
        operationId: 'remote-generation',
        revision: 1,
        preference: { key: `assistant_generation/${id}`, value: { temperature: 0.2 } }
      },
      { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } },
      { operationId: 'remote-prompt', revision: 1, preference: boundPrompt },
      { operationId: 'remote-edge', revision: 1, preference: edge }
    ])
    expect(assistantDataService.getById(id)).toMatchObject({ name: 'Private', prompt: 'Local prompt' })
    expect(assistantDataService.getById(id).settings.temperature).toBe(DEFAULT_ASSISTANT_SETTINGS.temperature)
    expect(database.db.select().from(topicTable).where(eq(topicTable.assistantId, id)).all()).toHaveLength(1)
    expect(promptService.listBindings(bindingPromptId)).toEqual([])
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    const state = readPreferenceSyncState(database.db, binding)
    expect(state).toMatchObject({
      cursor: 5,
      assistantDefinitions: { [key]: { status: 'blocked', value } },
      assistantGeneration: { [`assistant_generation/${id}`]: { temperature: 0.2 } },
      deferredPromptBindings: { [edge.key]: edge },
      pending: {}
    })
    expect(getPreferenceSyncWorkCounts(state).retainedConflictCount).toBe(1)
    const review = assistantDataService.getAssistantSyncReview(id)!
    expect(review).toMatchObject({
      identityConflict: {
        local: { name: 'Private', instructions: 'Local prompt' },
        remote: { name: 'Remote', instructions: 'Remote prompt' }
      }
    })
    expect(() => assistantDataService.applyAssistantSyncReview(id, review, { instructions: value.prompt })).toThrow(
      /reviewed definition/
    )

    const scope = { type: 'assistant', id } as const
    promptService.bindToTarget(bindingPromptId, scope)
    await preferences.applyPreferenceSyncPage(binding, 5, 'assistant-edge-detached', [
      { operationId: 'remote-detach', revision: 2, preference: { key: edge.key, value: null } }
    ])
    expect(promptService.listBindings(bindingPromptId)).toEqual([scope])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({ deferredPromptBindings: {}, pending: {} })
  })

  it('keeps both assistant definitions while syncing only the new shared copy and its references', async () => {
    const id = bindingAssistantId
    const wireKey = boundAssistant.key
    const quick = 'feature.quick_assistant.assistant_id'
    new PreferenceSeeder().run(database.db)
    database.db
      .insert(assistantTable)
      .values({
        id,
        name: 'Private',
        prompt: 'Private instructions',
        emoji: '🌟',
        settings: DEFAULT_ASSISTANT_SETTINGS,
        orderKey: 'a0'
      })
      .run()
    database.db.insert(topicTable).values({ name: 'Existing conversation', assistantId: id, orderKey: 'a0' }).run()

    await preferences.applyPreferenceSyncPage(binding, 0, 'assistant-collision-with-references', [
      { operationId: 'assistant', revision: 1, preference: boundAssistant },
      { operationId: 'group', revision: 1, preference: groupRecord },
      {
        operationId: 'group-assistant',
        revision: 2,
        preference: { ...boundAssistant, value: { ...boundAssistant.value, groupId: syncedGroupId } }
      },
      {
        operationId: 'generation',
        revision: 1,
        preference: { key: `assistant_generation/${id}`, value: { temperature: 0.2 } }
      },
      { operationId: 'prompt', revision: 1, preference: boundPrompt },
      { operationId: 'link', revision: 1, preference: bindingRecord },
      { operationId: 'quick', revision: 1, preference: { key: quick, value: id } }
    ])
    const readToken = () => {
      const review = assistantDataService.getAssistantSyncReview(id)
      if (!review || !('identityConflict' in review)) throw new Error('Expected an assistant identity conflict')
      return review.identityConflict.keepBothToken!
    }
    const stale = readToken()
    assistantDataService.update(id, { prompt: 'Latest private instructions' })
    expect(() => preferences.keepBothSyncDefinitions(binding, 'assistant', id, stale)).toThrow(/reviewed assistant/)
    promptService.bindToTarget(bindingPromptId, bindingTarget)

    // Older builds kept the confirmed membership even when dropping the deferred payload.
    const older = readPreferenceSyncState(database.db, binding)
    delete older.deferredPromptBindings[bindingKey]
    writePreferenceSyncState(database.db, older)

    const token = readToken()
    database.sqlite.exec(`
      CREATE TEMP TRIGGER stop_definition_adoption BEFORE INSERT ON app_state
      WHEN new.key='sync.preferences.with-definition-aliases.v1' BEGIN SELECT RAISE(ABORT, 'disk write failed'); END;
    `)
    try {
      expect(() => preferences.keepBothSyncDefinitions(binding, 'assistant', id, token)).toThrow()
      expect(database.db.select().from(assistantTable).all()).toHaveLength(1)
      expect(readPreferenceSyncState(database.db, binding).definitionAliases).toEqual({})
      expect(promptService.listBindings(bindingPromptId)).toEqual([bindingTarget])
    } finally {
      database.sqlite.exec('DROP TRIGGER stop_definition_adoption')
    }
    const copy = preferences.keepBothSyncDefinitions(binding, 'assistant', id, token)
    expect(copy).not.toBe(id)
    expect(assistantDataService.getById(copy)).toMatchObject({
      name: boundAssistant.value.name,
      groupId: syncedGroupId,
      settings: { temperature: 0.2 }
    })
    expect(assistantDataService.getById(id)).toMatchObject({ prompt: 'Latest private instructions', groupId: null })
    expect(database.db.select().from(topicTable).where(eq(topicTable.assistantId, id)).all()).toHaveLength(1)
    expect(promptService.listBindings(bindingPromptId)).toEqual(
      expect.arrayContaining([bindingTarget, { type: 'assistant', id: copy }])
    )
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      definitionAliases: { [wireKey]: copy },
      cursor: 7,
      pending: {}
    })
    expect(
      database.db.select().from(appStateTable).where(eq(appStateTable.key, 'sync.preferences.v1')).get()?.value
    ).toMatchObject({ backupRestore: {}, cursor: 0, frozen: null, pending: {} })

    await preferences.applyPreferenceSyncPage(binding, 7, 'assistant-detach', [
      { operationId: 'detached', revision: 2, preference: { key: bindingKey, value: null } }
    ])
    expect(preferences.get(quick)).toBe(copy)
    expect(promptService.listBindings(bindingPromptId)).toEqual([bindingTarget])
    await preferences.applyPreferenceSyncPage(binding, 8, 'clear-quick-assistant', [
      { operationId: 'clear-quick', revision: 2, preference: { key: quick, value: '' } }
    ])
    assistantDataService.update(id, { name: 'Still private' })
    await preferences.set(quick, id)
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
    await preferences.set(quick, copy)
    assistantDataService.update(copy, { name: 'From shared copy', settings: { temperature: 0.3 } })
    promptService.bindToTarget(bindingPromptId, { type: 'assistant', id: copy })
    expect(readPreferenceSyncState(database.db, binding).pending).toMatchObject({
      [wireKey]: { baseRevision: 2, preference: { key: wireKey, value: { name: 'From shared copy' } } },
      [`assistant_generation/${id}`]: { baseRevision: 1, preference: { value: { temperature: 0.3 } } },
      [bindingKey]: { baseRevision: 2, preference: { key: bindingKey, value: { target_id: id } } }
    })
    expect(readPreferenceSyncState(database.db, binding).pending[quick]).toMatchObject({
      baseRevision: 2,
      preference: { key: quick, value: id }
    })
  })

  it('applies only the reviewed revision and preserves independent local agent permissions', async () => {
    const id = 'ebc1a890-6369-47ff-b1bd-1b078faf31b6'
    const key = `agent/${id}` as const
    const value = {
      type: 'pi-durable',
      name: 'Travel planner',
      description: '',
      instructions: 'Plan trains.',
      model: null
    } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'agent-review-1', [
      { operationId: 'agent-v1', revision: 1, preference: { key, value } }
    ])
    const local = { permission_mode: 'default', env_vars: { LOCAL_ONLY: 'device-value' } } as const
    agentService.updateAgent(id, { configuration: local })
    const review = agentService.getAgentSyncReview(id)!
    expect(review).toMatchObject({ revision: 1, instructions: value.instructions })
    await preferences.applyPreferenceSyncPage(binding, 1, 'agent-review-2', [
      {
        operationId: 'agent-v2',
        revision: 2,
        preference: { key, value: { ...value, model: createUniqueModelId('unconfigured-provider', 'model') } }
      }
    ])
    expect(() => agentService.applyAgentSyncReview(id, review, { instructions: value.instructions })).toThrow(
      /reviewed definition/
    )
    expect(agentService.getAgent(id)?.instructions).toBe('')
    const current = agentService.getAgentSyncReview(id)!
    expect(current).toMatchObject({ revision: 2, updatedAt: review.updatedAt, model: { available: false } })
    const changedLocal = { ...local, env_vars: { LOCAL_ONLY: 'new-device-value' } }
    agentService.updateAgent(id, { configuration: changedLocal })
    expect(() => agentService.applyAgentSyncReview(id, current, { instructions: value.instructions })).toThrow(
      /reviewed definition/
    )
    expect(agentService.getAgent(id)?.instructions).toBe('')
    const latest = agentService.getAgentSyncReview(id)!
    const updated = agentService.applyAgentSyncReview(id, latest, { instructions: value.instructions })
    expect(updated).toMatchObject({ instructions: value.instructions, model: null, configuration: changedLocal })
    expect(agentService.getAgentSyncReview(id)).toMatchObject({ model: { available: false } })
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
  })

  it('rechecks the reviewed model at apply time and waits for its provider to be locally usable', async () => {
    const id = 'f8808a61-aa77-4782-8608-dbb7e232ab4f'
    const providerId = 'e6e7ae7e-5d32-44a8-baa8-2fee21778d51'
    const modelId = 'travel/model'
    const model = createUniqueModelId(providerId, modelId)
    const key = `agent/${id}` as const
    const value = { type: 'pi-durable', name: 'Travel planner', description: '', instructions: '', model } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'agent-model-review', [
      { operationId: 'agent-v1', revision: 1, preference: { key, value } }
    ])
    providerService.create({ providerId, name: 'Local provider' })
    modelService.create([{ dto: { providerId, modelId, name: 'Travel' } }])
    const endpointConfigs = { 'openai-chat-completions': { baseUrl: 'https://example.invalid' } }
    providerService.update(providerId, { isEnabled: true, endpointConfigs })
    modelService.update(providerId, modelId, { isEnabled: true })
    const review = agentService.getAgentSyncReview(id)!
    expect(review).toMatchObject({ model: { id: model, available: true } })
    providerService.update(providerId, { isEnabled: false })
    expect(() => agentService.applyAgentSyncReview(id, review, { model })).toThrow(/reviewed definition/)
    expect(agentService.getAgent(id)?.model).toBeNull()
    providerService.update(providerId, { isEnabled: true })
    expect(agentService.applyAgentSyncReview(id, review, { model })?.model).toBe(model)
    expect(agentService.getAgentSyncReview(id)).toBeNull()
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeUndefined()
  })

  it('lists a synced agent while keeping its instructions and preferred model separate from runtime configuration', async () => {
    const id = '3ea9e7a7-7fb8-46bc-9fa1-ce1189901b5d'
    const key = `agent/${id}` as const
    const value = {
      type: 'pi-durable',
      name: 'Travel planner',
      description: 'Plans trips',
      instructions: 'Suggest train routes.',
      model: createUniqueModelId('anthropic', 'claude-sonnet-4-6')
    } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'agent-1', [
      { operationId: 'remote-agent', revision: 1, preference: { key, value } }
    ])

    expect(agentService.getAgent(id)).toMatchObject({
      id,
      name: value.name,
      description: value.description,
      instructions: '',
      model: null,
      configuration: {},
      mcps: [],
      knowledgeBaseIds: []
    })
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 1,
      pending: {},
      agentDefinitions: { [key]: { status: 'linked', value } }
    })

    agentService.updateAgent(id, { name: 'Rail travel planner' })
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toEqual({
      baseRevision: 1,
      preference: { key, value: { ...value, name: 'Rail travel planner' } }
    })
  })

  it('publishes agent definitions without changing destination instructions or authority when newer definitions arrive', async () => {
    const id = '7b495890-d182-45d1-9ef7-7aed63ba2dff'
    const key = `agent/${id}` as const
    const model = createUniqueModelId('anthropic', 'claude-sonnet-4-6')
    database.db.insert(userProviderTable).values({ providerId: 'anthropic', name: 'Anthropic', orderKey: 'a0' }).run()
    modelService.create([{ dto: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6', name: 'Sonnet' } }])
    const local = {
      type: 'claude-code',
      name: 'Reviewer',
      description: 'Reviews parcels',
      instructions: 'Use local rules.',
      model
    } as const
    agentService.createAgentWithId(id, {
      ...local,
      configuration: { permission_mode: 'default', env_vars: { LOCAL_ONLY: 'device-value' } }
    })
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.pending[key]?.preference).toEqual({ key, value: local })
    state.frozen = { ...state.pending[key]!, operationId: id, body: 'saved-request' }
    delete state.pending[key]
    writePreferenceSyncState(database.db, state)
    const remote = {
      ...local,
      name: 'Parcel reviewer',
      instructions: 'Review the new checklist.',
      model: createUniqueModelId('another-provider', 'alternate')
    }
    await preferences.applyPreferenceSyncPage(binding, 0, 'agent-2', [
      { operationId: id, revision: 1, preference: { key, value: local } },
      { operationId: 'remote-agent-update', revision: 2, preference: { key, value: remote } }
    ])
    expect(agentService.getAgent(id)).toMatchObject({
      name: remote.name,
      instructions: local.instructions,
      model,
      configuration: { permission_mode: 'default', env_vars: { LOCAL_ONLY: 'device-value' } }
    })
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 2,
      pending: {},
      agentDefinitions: { [key]: { status: 'linked', value: remote } }
    })
  })

  it('preserves an unlinked agent sharing the same ID and keeps applying the rest of the page', async () => {
    const id = 'ceb25f15-617b-4746-9773-cb2e7234f14b'
    const key = `agent/${id}` as const
    database.db
      .insert(agentTable)
      .values({
        id,
        type: 'pi-durable',
        name: 'Private',
        instructions: 'Local',
        configuration: { permission_mode: 'default', env_vars: { LOCAL_ONLY: 'device-value' } },
        orderKey: 'a0'
      })
      .run()
    const workspaceId = 'local-agent-collision-workspace'
    database.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Local project', path: '/fixture/project', orderKey: 'a0' })
      .run()
    database.db
      .insert(agentSessionTable)
      .values({ agentId: id, workspaceId, name: 'Local session', orderKey: 'a0' })
      .run()
    const value = { type: 'pi-durable', name: 'Remote', description: '', instructions: 'Remote', model: null } as const
    const edge = {
      key: `prompt_binding/${bindingPromptId}/agent/${id}` as const,
      value: { ...bindingValue, target_type: 'agent', target_id: id } as const
    }
    await preferences.applyPreferenceSyncPage(binding, 0, 'agent-collision', [
      { operationId: 'remote-agent-conflict', revision: 1, preference: { key, value } },
      { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } },
      { operationId: 'remote-prompt', revision: 1, preference: boundPrompt },
      { operationId: 'remote-edge', revision: 1, preference: edge }
    ])
    expect(agentService.getAgent(id)).toMatchObject({
      name: 'Private',
      instructions: 'Local',
      configuration: { permission_mode: 'default', env_vars: { LOCAL_ONLY: 'device-value' } }
    })
    expect(database.db.select().from(agentSessionTable).where(eq(agentSessionTable.agentId, id)).all()).toHaveLength(1)
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(promptService.listBindings(bindingPromptId)).toEqual([])
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 4,
      agentDefinitions: { [key]: { status: 'blocked', value } },
      deferredPromptBindings: { [edge.key]: edge },
      pending: {}
    })
    const review = agentService.getAgentSyncReview(id)!
    expect(review).toMatchObject({
      identityConflict: {
        local: { name: 'Private', instructions: 'Local' },
        remote: { name: 'Remote', instructions: 'Remote' }
      }
    })
    expect(JSON.stringify(review)).not.toContain('device-value')
    expect(() => agentService.applyAgentSyncReview(id, review, { instructions: value.instructions })).toThrow(
      /reviewed definition/
    )
  })

  it('keeps both agent definitions without copying local execution permissions or changing session ownership', async () => {
    const id = '27c9575a-b7fa-44d6-9725-1bc24d8966c1'
    const key = `agent/${id}` as const
    const workspaceId = 'private-agent-project'
    database.db
      .insert(agentTable)
      .values({
        id,
        name: 'Private',
        type: 'pi-durable',
        instructions: 'Local first',
        configuration: { permission_mode: 'default', env_vars: { PRIVATE_ONLY: 'example' } },
        orderKey: 'a0'
      })
      .run()
    database.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Project', path: '/fixture/project', orderKey: 'a0' })
      .run()
    database.db
      .insert(agentSessionTable)
      .values({ agentId: id, workspaceId, name: 'Existing agent session', orderKey: 'a0' })
      .run()

    const remote = {
      type: 'pi-durable',
      name: 'Shared',
      description: '',
      instructions: 'Remote instructions',
      model: null
    } as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'agent-same-id', [
      { operationId: 'agent-1', revision: 1, preference: { key, value: remote } }
    ])
    const review = agentService.getAgentSyncReview(id)
    if (!review || !('identityConflict' in review)) throw new Error('Expected an agent identity conflict')
    const copy = preferences.keepBothSyncDefinitions(binding, 'agent', id, review.identityConflict.keepBothToken!)
    expect(copy).not.toBe(id)
    expect(agentService.getAgent(copy)).toMatchObject({ name: 'Shared', instructions: '', model: null })
    expect(agentService.getAgent(copy)?.configuration?.env_vars).toBeUndefined()
    expect(agentService.getAgent(id)).toMatchObject({ configuration: { env_vars: { PRIVATE_ONLY: 'example' } } })
    expect(database.db.select().from(agentSessionTable).where(eq(agentSessionTable.agentId, id)).all()).toHaveLength(1)
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})

    await preferences.applyPreferenceSyncPage(binding, 1, 'agent-next-edit', [
      { operationId: 'agent-2', revision: 2, preference: { key, value: { ...remote, name: 'Shared renamed' } } }
    ])
    expect(agentService.getAgent(copy)?.name).toBe('Shared renamed')
    expect(agentService.getAgent(id)?.name).toBe('Private')
    const copyReview = agentService.getAgentSyncReview(copy)!
    agentService.applyAgentSyncReview(copy, copyReview, { instructions: remote.instructions })
    expect(agentService.getAgent(copy)?.instructions).toBe(remote.instructions)
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
    agentService.updateAgent(copy, { name: 'Shared locally edited' })
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toMatchObject({
      baseRevision: 2,
      preference: { key, value: { name: 'Shared locally edited' } }
    })
  })

  it('rolls back the visible edit if the durable queue cannot be written', async () => {
    database.sqlite.exec(`
      CREATE TEMP TRIGGER stop_preference_sync BEFORE UPDATE ON app_state
      WHEN new.key='sync.preferences.v1' BEGIN SELECT RAISE(ABORT, 'disk write failed'); END;
    `)
    try {
      await expect(preferences.set('ui.theme_mode', ThemeMode.dark)).rejects.toThrow()
      expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.system)
      expect(
        database.db.select().from(preferenceTable).where(eq(preferenceTable.key, 'ui.theme_mode')).get()?.value
      ).toBe(ThemeMode.system)
      expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
    } finally {
      database.sqlite.exec('DROP TRIGGER stop_preference_sync')
    }
  })

  it('keeps both values of an offline conflict and applies an independent setting without echoing it', async () => {
    await preferences.set('ui.theme_mode', ThemeMode.dark)
    await preferences.applyPreferenceSyncPage(binding, 0, 'batch-2', [
      { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.light } },
      { operationId: 'remote-nav', revision: 1, preference: { key: 'ui.navbar.position', value: 'top' } }
    ])
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(preferences.get('ui.navbar.position')).toBe('top')
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 2,
      checkpoint: 'batch-2',
      pending: {},
      conflicts: {
        'ui.theme_mode': {
          local: { key: 'ui.theme_mode', value: ThemeMode.dark },
          remote: { key: 'ui.theme_mode', value: ThemeMode.light }
        }
      }
    })
    expect(() => preferences.bindPreferenceSync('device-b:space-b', definitions)).toThrow(/bound/)
  })

  it('converges when two desktops independently select the same value', async () => {
    await preferences.set('ui.theme_mode', ThemeMode.dark)
    await preferences.applyPreferenceSyncPage(binding, 0, 'batch-1', [
      { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } }
    ])

    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.cursor).toBe(1)
    expect(state.pending).toEqual({})
    expect(state.conflicts).toEqual({})
    await preferences.set('ui.theme_mode', ThemeMode.light)
    expect(readPreferenceSyncState(database.db, binding).pending['ui.theme_mode']).toMatchObject({ baseRevision: 1 })
  })

  it('preserves a newer edit when replay acknowledges an earlier frozen batch', async () => {
    const frozenId = '2f1e66a5-73a0-452e-abb0-6a3cbbb23248'
    await preferences.set('ui.theme_mode', ThemeMode.dark)
    const state = readPreferenceSyncState(database.db, binding)
    state.frozen = { ...state.pending['ui.theme_mode']!, operationId: frozenId, body: 'persisted-batch' }
    delete state.pending['ui.theme_mode']
    writePreferenceSyncState(database.db, state)
    await preferences.set('ui.theme_mode', ThemeMode.light)

    await preferences.applyPreferenceSyncPage(binding, 0, 'batch-1', [
      { operationId: frozenId, revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } }
    ])

    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.light)
    const recovered = readPreferenceSyncState(database.db, binding)
    expect(recovered.frozen).toBeNull()
    expect(recovered.pending['ui.theme_mode']).toEqual({
      preference: { key: 'ui.theme_mode', value: ThemeMode.light },
      baseRevision: 1
    })
  })

  it('retries a failed remote batch from the same cursor', async () => {
    const page = [
      { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } },
      { operationId: 'remote-search', revision: 1, preference: { key: 'chat.web_search.max_results', value: 12 } }
    ] as const
    database.sqlite.exec(`
      CREATE TEMP TRIGGER stop_search_preference BEFORE INSERT ON preference
      WHEN new.key='chat.web_search.max_results' BEGIN SELECT RAISE(ABORT, 'disk write failed'); END;
    `)
    try {
      await expect(preferences.applyPreferenceSyncPage(binding, 0, 'batch-2', page)).rejects.toThrow()
      expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.system)
      expect(
        database.db.select().from(preferenceTable).where(eq(preferenceTable.key, 'ui.theme_mode')).get()?.value
      ).toBe(ThemeMode.system)
      expect(readPreferenceSyncState(database.db, binding).cursor).toBe(0)
    } finally {
      database.sqlite.exec('DROP TRIGGER stop_search_preference')
    }
    await preferences.applyPreferenceSyncPage(binding, 0, 'batch-2', page)
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(preferences.get('chat.web_search.max_results')).toBe(12)
    expect(readPreferenceSyncState(database.db, binding).cursor).toBe(2)
  })

  it('projects an incoming Provider without touching its local connection or API keys on rename', async () => {
    const id = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const key = `provider/${id}` as const
    const provider = () =>
      database.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, id)).get()
    await preferences.applyPreferenceSyncPage(binding, 0, 'batch-1', [
      { operationId: 'provider-create', revision: 1, preference: { key, value: { name: 'Portable' } } }
    ])
    expect(provider()).toMatchObject({ name: 'Portable', isEnabled: false, apiKeys: [], endpointConfigs: null })
    const local = {
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://example.invalid' } },
      apiKeys: [{ id: 'local-key', key: 'synthetic-key', label: 'Local', isEnabled: true }],
      isEnabled: true
    }
    database.db.update(userProviderTable).set(local).where(eq(userProviderTable.providerId, id)).run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'batch-2', [
      { operationId: 'provider-rename', revision: 2, preference: { key, value: { name: 'Renamed' } } }
    ])

    expect(provider()).toMatchObject({ name: 'Renamed', ...local })
    expect(readPreferenceSyncState(database.db, binding).cursor).toBe(2)
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
  })

  describe('portable Provider URLs', () => {
    const id = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const endpoint = 'openai-chat-completions'
    const key = `provider_endpoint/${id}/${endpoint}` as const
    const params = { providerId: id }
    const review = providerHandlers['/providers/:providerId/endpoint-review']
    const readReviews = async () => (await review.GET({ params })) as ProviderEndpointReview[]
    const rawProvider = () =>
      database.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, id)).get()
    let unbindProvider: () => void

    beforeEach(() => {
      unbindProvider = providerService.bindProviderSync(binding)
    })

    afterEach(() => unbindProvider())

    it('queues only portable addresses when saving a custom Provider and preserves the literal URL marker', () => {
      providerService.create({
        providerId: id,
        name: 'Custom relay',
        endpointConfigs: {
          [endpoint]: { baseUrl: 'https://api.example.invalid/v2#' },
          'anthropic-messages': { baseUrl: 'https://demo:sample@example.invalid' },
          'openai-responses': { baseUrl: 'https://example.invalid?token=sample' }
        },
        apiKeys: [{ id: 'local-only', key: 'local-only', isEnabled: true }]
      })
      const state = readPreferenceSyncState(database.db, binding)
      expect(Object.keys(state.pending).sort()).toEqual([`provider/${id}`, key])
      expect(state.pending[key]?.preference.value).toBe('https://api.example.invalid/v2#')
      expect(rawProvider()?.apiKeys?.[0].key).toBe('local-only')
      providerService.update(id, { endpointConfigs: { [endpoint]: { baseUrl: 'https://new.example.invalid' } } })
      expect(readPreferenceSyncState(database.db, binding).pending[key]?.preference.value).toBe(
        'https://new.example.invalid'
      )
    })

    it('stages an early URL until the Provider exists and requires the exact reviewed revision before applying it', async () => {
      await preferences.applyPreferenceSyncPage(binding, 0, 'early-endpoint', [
        { operationId: 'endpoint-1', revision: 1, preference: { key, value: 'https://first.example.invalid' } }
      ])
      await expect(review.GET({ params })).resolves.toEqual([])
      await preferences.applyPreferenceSyncPage(binding, 1, 'provider-arrives', [
        { operationId: 'provider-create', revision: 1, preference: { key: `provider/${id}`, value: { name: 'Relay' } } }
      ])
      const [first] = await readReviews()
      expect(first).toMatchObject({ endpoint, baseUrl: 'https://first.example.invalid', revision: 1, canApply: true })
      expect(rawProvider()?.endpointConfigs).toBeNull()
      await preferences.applyPreferenceSyncPage(binding, 2, 'changed-endpoint', [
        { operationId: 'endpoint-2', revision: 2, preference: { key, value: 'https://latest.example.invalid/v2#' } }
      ])
      const confirm: ApplyProviderEndpointReviewDto = {
        endpoint,
        revision: first.revision,
        localUpdatedAt: first.localUpdatedAt
      }
      await expect(review.POST({ params, body: confirm })).rejects.toHaveProperty('code', 'CONFLICT')
      const [current] = await readReviews()
      const localOnlyEndpoint = { baseUrl: 'https://separate.example.invalid?mode=local' }
      providerService.update(id, {
        isEnabled: true,
        endpointConfigs: { 'anthropic-messages': localOnlyEndpoint }
      })
      await expect(
        review.POST({
          params,
          body: { ...confirm, revision: current.revision, localUpdatedAt: current.localUpdatedAt }
        })
      ).rejects.toHaveProperty('code', 'CONFLICT')
      const [latest] = await readReviews()
      await review.POST({
        params,
        body: { endpoint, revision: latest.revision, localUpdatedAt: latest.localUpdatedAt }
      })
      expect(rawProvider()).toMatchObject({
        isEnabled: false,
        endpointConfigs: {
          [endpoint]: { baseUrl: 'https://latest.example.invalid/v2#' },
          'anthropic-messages': localOnlyEndpoint
        }
      })
      await expect(review.GET({ params })).resolves.toEqual([])
      const activationKey = `provider_setting/${id}/enabled` as const
      expect(readPreferenceSyncState(database.db, binding).pending).toEqual({
        [activationKey]: { baseRevision: 0, preference: { key: activationKey, value: true } }
      })
    })

    it('blocks approval even for a disabled local API key added after the address was reviewed', async () => {
      await preferences.applyPreferenceSyncPage(binding, 0, 'provider-and-endpoint', [
        {
          operationId: 'provider-create',
          revision: 1,
          preference: { key: `provider/${id}`, value: { name: 'Relay' } }
        },
        { operationId: 'endpoint-1', revision: 1, preference: { key, value: 'https://review.example.invalid' } }
      ])
      const [initial] = await readReviews()
      expect(initial.canApply).toBe(true)
      const local = { id: 'manual', key: 'local-only', isEnabled: false }
      providerService.replaceApiKeys(id, [local])
      const [current] = await readReviews()
      expect(current).toMatchObject({ canApply: false, baseUrl: 'https://review.example.invalid' })
      await expect(
        review.POST({ params, body: { endpoint, revision: current.revision, localUpdatedAt: current.localUpdatedAt } })
      ).rejects.toHaveProperty('code', 'CONFLICT')
      expect(rawProvider()).toMatchObject({ endpointConfigs: null, apiKeys: [local], isEnabled: false })

      providerService.replaceApiKeys(id, [])
      providerService.update(id, { providerSettings: { extraHeaders: { 'X-Local-Secret': 'local-value' } } })
      const [headerReview] = await readReviews()
      expect(headerReview.canApply).toBe(false)
    })

    it('captures the default protocol and activation intent as separate edits without credentials', () => {
      providerService.create({
        providerId: id,
        name: 'Custom routing',
        defaultChatEndpoint: 'anthropic-messages',
        authConfig: { type: 'api-key' },
        apiKeys: [{ id: 'local-only', key: 'local-only', isEnabled: true }]
      })
      providerService.update(id, { isEnabled: true })
      expect(readPreferenceSyncState(database.db, binding).pending).toEqual({
        [`provider/${id}`]: {
          baseRevision: 0,
          preference: { key: `provider/${id}`, value: { name: 'Custom routing' } }
        },
        [`provider_setting/${id}/default-endpoint`]: {
          baseRevision: 0,
          preference: { key: `provider_setting/${id}/default-endpoint`, value: 'anthropic-messages' }
        },
        [`provider_setting/${id}/enabled`]: {
          baseRevision: 0,
          preference: { key: `provider_setting/${id}/enabled`, value: true }
        }
      })
      providerService.update(id, { defaultChatEndpoint: null })
      const { pending } = readPreferenceSyncState(database.db, binding)
      expect(pending[`provider_setting/${id}/default-endpoint`]?.preference.value).toBeNull()
      expect(pending[`provider_setting/${id}/enabled`]?.preference.value).toBe(true)
    })

    it('waits for a local address and credentials before applying the reviewed Provider activation', async () => {
      const route = providerHandlers['/providers/:providerId/settings-review']
      const read = async () => (await route.GET({ params })) as ProviderSettingReview[]
      const nameKey = `provider/${id}` as const
      const enabledKey = `provider_setting/${id}/enabled` as const
      const routeKey = `provider_setting/${id}/default-endpoint` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'new-provider-settings', [
        { operationId: 'provider', revision: 1, preference: { key: nameKey, value: { name: 'Custom' } } },
        { operationId: 'enabled', revision: 1, preference: { key: enabledKey, value: true } },
        { operationId: 'protocol', revision: 1, preference: { key: routeKey, value: 'anthropic-messages' } }
      ])
      expect(rawProvider()).toMatchObject({ isEnabled: false, defaultChatEndpoint: null })
      expect(await read()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ setting: 'enabled', value: true, canApply: false }),
          expect.objectContaining({ setting: 'default-endpoint', value: 'anthropic-messages', canApply: false })
        ])
      )

      database.db
        .update(userProviderTable)
        .set({ endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://local.example.invalid' } } })
        .where(eq(userProviderTable.providerId, id))
        .run()
      const protocol = (await read()).find(({ setting }) => setting === 'default-endpoint')!
      expect(protocol.canApply).toBe(true)
      await route.POST({
        params,
        body: { setting: protocol.setting, revision: protocol.revision, localUpdatedAt: protocol.localUpdatedAt }
      })
      expect(rawProvider()).toMatchObject({ defaultChatEndpoint: 'anthropic-messages', isEnabled: false })
      const [blocked] = await read()
      expect(blocked).toMatchObject({ setting: 'enabled', canApply: false })
      await expect(
        route.POST({
          params,
          body: { setting: blocked.setting, revision: blocked.revision, localUpdatedAt: blocked.localUpdatedAt }
        })
      ).rejects.toHaveProperty('code', 'CONFLICT')
      const local = { id: 'local', key: 'only-on-this-device', isEnabled: true }
      providerService.replaceApiKeys(id, [local])
      const [enabled] = await read()
      expect(enabled.canApply).toBe(true)
      await route.POST({
        params,
        body: { setting: enabled.setting, revision: enabled.revision, localUpdatedAt: enabled.localUpdatedAt }
      })
      expect(rawProvider()).toMatchObject({ isEnabled: true, apiKeys: [local] })
      expect(await read()).toEqual([])
      expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
    })

    it('blocks a synced protocol from routing local credentials to a different address', async () => {
      const route = providerHandlers['/providers/:providerId/settings-review']
      await preferences.applyPreferenceSyncPage(binding, 0, 'different-protocol', [
        { operationId: 'provider', revision: 1, preference: { key: `provider/${id}`, value: { name: 'Custom' } } },
        {
          operationId: 'protocol',
          revision: 1,
          preference: { key: `provider_setting/${id}/default-endpoint`, value: 'anthropic-messages' }
        }
      ])
      const credentials = [{ id: 'local', key: 'local-key', isEnabled: true }]
      database.db
        .update(userProviderTable)
        .set({
          defaultChatEndpoint: 'openai-chat-completions' as const,
          isEnabled: true,
          endpointConfigs: {
            'openai-chat-completions': { baseUrl: 'https://one.example.invalid' },
            'anthropic-messages': { baseUrl: 'https://two.example.invalid' }
          },
          apiKeys: credentials
        })
        .where(eq(userProviderTable.providerId, id))
        .run()
      const [candidate] = (await route.GET({ params })) as ProviderSettingReview[]
      expect(candidate).toMatchObject({ setting: 'default-endpoint', canApply: false })
      await expect(
        route.POST({
          params,
          body: { setting: candidate.setting, revision: candidate.revision, localUpdatedAt: candidate.localUpdatedAt }
        })
      ).rejects.toHaveProperty('code', 'CONFLICT')
      expect(rawProvider()).toMatchObject({
        defaultChatEndpoint: 'openai-chat-completions',
        isEnabled: true,
        apiKeys: credentials
      })
    })
  })

  it('queues only the relative order of shared Providers through the regular reorder endpoint', async () => {
    const first = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const second = '8059d8d4-6bda-4d49-9e09-0a2397fd9991'
    const local = '07cd90d7-49fc-4a20-9b2b-c48991abda1c'
    providerService.create({ providerId: local, name: 'Local provider' })
    const move = (id: string, after: string) =>
      providerHandlers['/providers/:id/order'].PATCH({ params: { id }, body: { after } })
    const order = () =>
      database.db
        .select({ providerId: userProviderTable.providerId })
        .from(userProviderTable)
        .orderBy(asc(userProviderTable.orderKey))
        .all()
        .map(({ providerId }) => providerId)

    await preferences.applyPreferenceSyncPage(binding, 0, 'providers', [
      {
        operationId: 'provider-first',
        revision: 1,
        preference: { key: `provider/${second}`, value: { name: 'Second' } }
      },
      {
        operationId: 'provider-second',
        revision: 1,
        preference: { key: `provider/${first}`, value: { name: 'First' } }
      }
    ])
    const release = providerService.bindProviderSync(binding)
    try {
      await move(local, first)
      expect(order()).toEqual([first, local, second])
      expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
      await move(first, second)
      expect(order()).toEqual([local, second, first])
      expect(readPreferenceSyncState(database.db, binding).pending).toEqual({
        'provider_order/custom': {
          baseRevision: 0,
          preference: { key: 'provider_order/custom', value: [second, first] }
        }
      })
    } finally {
      release()
    }
  })

  describe('Provider ordering boundaries', () => {
    const orderKey = 'provider_order/custom' as const
    const order = () =>
      database.db
        .select({ providerId: userProviderTable.providerId })
        .from(userProviderTable)
        .where(isNull(userProviderTable.deletedAt))
        .orderBy(asc(userProviderTable.orderKey), asc(userProviderTable.providerId))
        .all()
        .map(({ providerId }) => providerId)
    const providerRow = (id: string) =>
      database.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, id)).get()
    let orderKeys: string[] | undefined
    const orderKeyAt = (index: number) => (orderKeys ??= generateOrderKeySequence(1001))[index]
    const insertProvider = (
      id: string,
      index: number,
      overrides: Partial<typeof userProviderTable.$inferInsert> = {}
    ) => {
      database.db
        .insert(userProviderTable)
        .values({ providerId: id, name: id, orderKey: orderKeyAt(index), ...overrides })
        .run()
    }
    const linkProviders = (...ids: string[]) => {
      const state = readPreferenceSyncState(database.db, binding)
      for (const id of ids) state.providers[`provider/${id}` as const] = 'linked'
      writePreferenceSyncState(database.db, state)
    }
    const move = (id: string, anchor: { before: string } | { after: string } | { position: 'first' | 'last' }) =>
      providerHandlers['/providers/:id/order'].PATCH({ params: { id }, body: anchor })

    it('keeps an existing cloud Provider order and captures a missing initial order', () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      const third = '33333333-3333-4333-8333-333333333333'
      insertProvider(first, 0, { name: 'First' })
      insertProvider(second, 1, { name: 'Second' })
      insertProvider(third, 2, { name: 'Third' })
      const existing = readPreferenceSyncState(database.db, binding)
      existing.revisions[orderKey] = 4
      existing.providerOrder = [third, first, second]
      writePreferenceSyncState(database.db, existing)

      preferences.enqueueLocalConfigurationImport(binding)

      const state = readPreferenceSyncState(database.db, binding)
      expect(state.pending[orderKey]).toBeUndefined()
      expect(state.providerOrder).toEqual([third, first, second])
      expect(state.revisions[orderKey]).toBe(4)
      expect(state.providers[`provider/${first}` as const]).toBe('importing')
    })

    it('captures the initial local order when the space has no cloud Provider order', () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      const third = '33333333-3333-4333-8333-333333333333'
      insertProvider(first, 0, { name: 'First' })
      insertProvider(second, 1, { name: 'Second' })
      insertProvider(third, 2, { name: 'Third' })

      preferences.enqueueLocalConfigurationImport(binding)

      const state = readPreferenceSyncState(database.db, binding)
      expect(state.pending[orderKey]).toEqual({
        baseRevision: 0,
        preference: { key: orderKey, value: [first, second, third] }
      })
      expect(state.providerOrder).toEqual([first, second, third])
    })

    it('does not queue an order change when only local-only or preset Providers move', async () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      const localOnly = '44444444-4444-4444-8444-444444444444'
      insertProvider(first, 0)
      insertProvider(localOnly, 1, { name: 'Local only' })
      insertProvider(second, 2)
      insertProvider('preset-provider', 3, { name: 'Preset', presetProviderId: 'openai' })
      linkProviders(first, second)
      const release = providerService.bindProviderSync(binding)
      try {
        await move(localOnly, { after: second })
        await move('preset-provider', { before: first })
        expect(order()).toEqual(['preset-provider', first, second, localOnly])
        const state = readPreferenceSyncState(database.db, binding)
        expect(state.pending[orderKey]).toBeUndefined()
        expect(state.providerOrder).toEqual([])
      } finally {
        release()
      }
    })

    it('skips missing, unbound, and locally deleted Providers without reviving them or blocking capture', async () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      const third = '33333333-3333-4333-8333-333333333333'
      const colliding = '44444444-4444-4444-8444-444444444444'
      const missing = '99999999-9999-4999-8999-999999999999'
      insertProvider(first, 0)
      insertProvider(second, 1)
      insertProvider(third, 2)
      linkProviders(first, second, third)
      const release = providerService.bindProviderSync(binding)
      try {
        await preferences.applyPreferenceSyncPage(binding, 0, 'missing-order', [
          {
            operationId: 'order-missing',
            revision: 1,
            preference: { key: orderKey, value: [second, missing, first] }
          }
        ])
        expect(order()).toEqual([second, first, third])
        expect(providerRow(missing)).toBeUndefined()
        expect(readPreferenceSyncState(database.db, binding).providerOrder).toEqual([second, missing, first])

        insertProvider(colliding, 3, {
          name: 'Local collision',
          apiKeys: [{ id: 'local-key', key: 'local-secret', isEnabled: true }],
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://local.example.invalid' } },
          isEnabled: true
        })
        const localCollision = providerRow(colliding)
        await preferences.applyPreferenceSyncPage(binding, 1, 'unbound-order', [
          {
            operationId: 'provider-collision',
            revision: 1,
            preference: { key: `provider/${colliding}`, value: { name: 'Remote collision' } }
          },
          {
            operationId: 'order-unbound',
            revision: 2,
            preference: { key: orderKey, value: [colliding, third, second] }
          }
        ])
        expect(order()).toEqual([third, first, second, colliding])
        expect(providerRow(colliding)).toEqual(localCollision)
        expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
          providers: {},
          heldProviders: {
            [`provider/${colliding}`]: { key: `provider/${colliding}`, value: { name: 'Remote collision' } }
          },
          providerOrder: [colliding, third, second]
        })

        providerService.delete(third)
        expect(providerRow(third)?.deletedAt).toEqual(expect.any(Number))
        expect(readPreferenceSyncState(database.db, binding).providers[`provider/${third}` as const]).toBe('removed')

        await preferences.applyPreferenceSyncPage(binding, 3, 'deleted-order', [
          {
            operationId: 'order-deleted',
            revision: 3,
            preference: { key: orderKey, value: [third, first, colliding] }
          }
        ])
        expect(order()).toEqual([first, second, colliding])
        expect(providerRow(third)?.deletedAt).toEqual(expect.any(Number))
        expect(providerRow(colliding)).toEqual(localCollision)

        await move(second, { before: first })
        const state = readPreferenceSyncState(database.db, binding)
        expect(state.pending[orderKey]?.preference.value).toEqual([third, second, colliding, first])
        expect(state.conflicts[orderKey]).toBeUndefined()
      } finally {
        release()
      }
    })

    it('keeps an unbound colliding Provider out of initial import capture and leaves the order queue usable', async () => {
      const colliding = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      const third = '33333333-3333-4333-8333-333333333333'
      insertProvider(colliding, 0, {
        name: 'Local collision',
        apiKeys: [{ id: 'local-key', key: 'local-secret', isEnabled: true }],
        isEnabled: true
      })
      insertProvider(second, 1, { name: 'Second' })
      insertProvider(third, 2, { name: 'Third' })
      await preferences.applyPreferenceSyncPage(binding, 0, 'provider-collision', [
        {
          operationId: 'provider-collision',
          revision: 1,
          preference: { key: `provider/${colliding}`, value: { name: 'Remote collision' } }
        }
      ])

      preferences.enqueueLocalConfigurationImport(binding)

      const state = readPreferenceSyncState(database.db, binding)
      expect(state.providers[`provider/${colliding}` as const]).toBeUndefined()
      expect(state.heldProviders[`provider/${colliding}` as const]?.value.name).toBe('Remote collision')
      expect(state.providers[`provider/${second}` as const]).toBe('importing')
      expect(state.pending[orderKey]?.preference.value).toEqual([second, third])
      expect(providerRow(colliding)).toMatchObject({
        name: 'Local collision',
        apiKeys: [{ id: 'local-key', key: 'local-secret', isEnabled: true }],
        isEnabled: true
      })
    })

    it('clears an older pending order when the local shared list drops below two items', async () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      const third = '33333333-3333-4333-8333-333333333333'
      const fourth = '44444444-4444-4444-8444-444444444444'
      insertProvider(first, 0)
      insertProvider(second, 1)
      linkProviders(first, second)
      const release = providerService.bindProviderSync(binding)
      try {
        await move(second, { before: first })
        expect(readPreferenceSyncState(database.db, binding).pending[orderKey]?.preference.value).toEqual([
          second,
          first
        ])

        providerService.delete(second)

        let state = readPreferenceSyncState(database.db, binding)
        expect(state.pending[orderKey]).toBeUndefined()
        expect(state.providerOrder).toEqual([])

        providerService.create({ providerId: third, name: 'Third' })
        providerService.create({ providerId: fourth, name: 'Fourth' })
        await move(fourth, { after: first })
        expect(order()).toEqual([third, first, fourth])
        state = readPreferenceSyncState(database.db, binding)
        expect(state.pending[orderKey]?.preference.value).toEqual([third, first, fourth])
        expect(state.providerOrder).toEqual([third, first, fourth])
        expect(state.pending[orderKey]?.preference.value).not.toContain(second)
      } finally {
        release()
      }
    })

    it('drops an older pending order when the local list exceeds the sync capacity', () => {
      const ids = Array.from(
        { length: 1001 },
        (_, index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
      )
      database.db
        .insert(userProviderTable)
        .values(ids.map((id, index) => ({ providerId: id, name: `Provider ${index}`, orderKey: orderKeyAt(index) })))
        .run()
      const release = providerService.bindProviderSync(binding)
      try {
        const state = readPreferenceSyncState(database.db, binding)
        for (const id of ids) state.providers[`provider/${id}` as const] = 'linked'
        state.providerOrder = [ids[0], ids[1]]
        state.pending[orderKey] = {
          baseRevision: 0,
          preference: { key: orderKey, value: [ids[0], ids[1]] }
        }
        writePreferenceSyncState(database.db, state)

        providerService.move(ids[1000], { before: ids[0] })

        expect(order()[0]).toBe(ids[1000])
        const next = readPreferenceSyncState(database.db, binding)
        expect(next.pending[orderKey]).toBeUndefined()
        expect(next.providerOrder).toEqual([])
      } finally {
        release()
      }
    }, 10_000)

    it('refreshes a Provider order conflict when a member is deleted before confirmation', async () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      const third = '33333333-3333-4333-8333-333333333333'
      await preferences.applyPreferenceSyncPage(binding, 0, 'providers', [
        { operationId: 'first', revision: 1, preference: { key: `provider/${first}`, value: { name: 'First' } } },
        { operationId: 'second', revision: 1, preference: { key: `provider/${second}`, value: { name: 'Second' } } },
        { operationId: 'third', revision: 1, preference: { key: `provider/${third}`, value: { name: 'Third' } } }
      ])
      const release = providerService.bindProviderSync(binding)
      try {
        await move(first, { before: third })
        await preferences.applyPreferenceSyncPage(binding, 3, 'remote-order', [
          {
            operationId: 'remote-order',
            revision: 1,
            preference: { key: orderKey, value: [third, second, first] }
          }
        ])
        const original = reviewPreferenceSyncConflict(readPreferenceSyncState(database.db, binding), orderKey)
        expect(original).toMatchObject({ local: [first, third, second], remote: [third, second, first] })

        providerService.delete(third)

        await expect(
          preferences.resolvePreferenceSyncConflict({ key: orderKey, version: original!.version, choice: 'remote' })
        ).rejects.toHaveProperty('code', 'PREFERENCE_SYNC_CONFLICT_CHANGED')
        const refreshed = reviewPreferenceSyncConflict(readPreferenceSyncState(database.db, binding), orderKey)
        expect(refreshed?.version).not.toBe(original!.version)
        expect(refreshed).toMatchObject({ local: [first, second], remote: [third, second, first] })
        expect(
          database.db
            .select()
            .from(appStateTable)
            .where(eq(appStateTable.key, `sync.preference-conflict-recovery.v1.${original!.version}`))
            .get()
        ).toBeUndefined()

        await preferences.resolvePreferenceSyncConflict({
          key: orderKey,
          version: refreshed!.version,
          choice: 'remote'
        })
        expect(order()).toEqual([second, first])
        expect(providerRow(third)?.deletedAt).toEqual(expect.any(Number))
        const next = readPreferenceSyncState(database.db, binding)
        expect(next.providers[`provider/${third}` as const]).toBe('linked')
        expect(next.pending[`provider/${third}` as const]).toMatchObject({
          baseRevision: 1,
          preference: { key: `provider/${third}`, value: null, action: 'delete' }
        })
      } finally {
        release()
      }
    })

    it('adds a Provider created during conflict review to the refreshed local choice', async () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      const added = '33333333-3333-4333-8333-333333333333'
      await preferences.applyPreferenceSyncPage(binding, 0, 'providers', [
        { operationId: 'first', revision: 1, preference: { key: `provider/${first}`, value: { name: 'First' } } },
        { operationId: 'second', revision: 1, preference: { key: `provider/${second}`, value: { name: 'Second' } } }
      ])
      const release = providerService.bindProviderSync(binding)
      try {
        await move(first, { before: second })
        await preferences.applyPreferenceSyncPage(binding, 2, 'remote-order', [
          {
            operationId: 'remote-order',
            revision: 1,
            preference: { key: orderKey, value: [second, first] }
          }
        ])
        const original = reviewPreferenceSyncConflict(readPreferenceSyncState(database.db, binding), orderKey)
        expect(original).toMatchObject({ local: [first, second], remote: [second, first] })

        providerService.create({ providerId: added, name: 'Added' })
        expect(order()).toEqual([added, first, second])

        await expect(
          preferences.resolvePreferenceSyncConflict({ key: orderKey, version: original!.version, choice: 'local' })
        ).rejects.toHaveProperty('code', 'PREFERENCE_SYNC_CONFLICT_CHANGED')
        const refreshed = reviewPreferenceSyncConflict(readPreferenceSyncState(database.db, binding), orderKey)
        expect(refreshed?.version).not.toBe(original!.version)
        expect(refreshed?.local).toEqual([added, first, second])

        await preferences.resolvePreferenceSyncConflict({
          key: orderKey,
          version: refreshed!.version,
          choice: 'local'
        })
        expect(readPreferenceSyncState(database.db, binding).pending[orderKey]?.preference.value).toEqual([
          added,
          first,
          second
        ])
        expect(order()).toEqual([added, first, second])
      } finally {
        release()
      }
    })

    it('preserves local-only positions, credentials, endpoints, models, and execution state without calling models', async () => {
      const localFirst = '11111111-1111-4111-8111-111111111111'
      const first = '22222222-2222-4222-8222-222222222222'
      const localSecond = '33333333-3333-4333-8333-333333333333'
      const second = '44444444-4444-4444-8444-444444444444'
      const apiKeys = [{ id: 'local-key', key: 'local-secret', label: 'Local', isEnabled: true }]
      const endpointConfigs = { 'openai-chat-completions': { baseUrl: 'https://api.example.invalid/v1' } }
      insertProvider(localFirst, 0, { name: 'Local first' })
      insertProvider(first, 1, {
        name: 'First',
        endpointConfigs,
        defaultChatEndpoint: 'openai-chat-completions',
        apiKeys,
        authConfig: { type: 'api-key' },
        providerSettings: { extraHeaders: { 'X-Local-Header': 'local-value' } },
        isEnabled: true
      })
      insertProvider(localSecond, 2, { name: 'Local second' })
      insertProvider(second, 3, {
        name: 'Second',
        endpointConfigs,
        defaultChatEndpoint: 'openai-chat-completions',
        apiKeys,
        authConfig: { type: 'api-key' },
        providerSettings: { extraHeaders: { 'X-Local-Header': 'second-value' } },
        isEnabled: false
      })
      insertProvider('preset-provider', 4, { name: 'Preset', presetProviderId: 'openai' })
      const modelId = createUniqueModelId(first, 'model')
      database.db
        .insert(userModelTable)
        .values({
          id: modelId,
          providerId: first,
          modelId: 'model',
          name: 'Model',
          capabilities: [],
          supportsStreaming: true,
          isEnabled: true,
          parameters: { temperature: { supported: true } },
          orderKey: 'a0'
        })
        .run()
      linkProviders(first, second)
      const before = {
        localFirst: providerRow(localFirst)!,
        first: providerRow(first)!,
        localSecond: providerRow(localSecond)!,
        second: providerRow(second)!,
        preset: providerRow('preset-provider')!,
        model: database.db.select().from(userModelTable).where(eq(userModelTable.id, modelId)).get()!
      }
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      try {
        await preferences.applyPreferenceSyncPage(binding, 0, 'remote-order', [
          {
            operationId: 'remote-order',
            revision: 1,
            preference: { key: orderKey, value: [second, first] }
          }
        ])
        expect(order()).toEqual([localFirst, second, localSecond, first, 'preset-provider'])
        expect(providerRow(localFirst)).toEqual(before.localFirst)
        expect(providerRow(first)).toEqual({ ...before.first, orderKey: before.second.orderKey })
        expect(providerRow(localSecond)).toEqual(before.localSecond)
        expect(providerRow(second)).toEqual({ ...before.second, orderKey: before.first.orderKey })
        expect(providerRow('preset-provider')).toEqual(before.preset)
        expect(database.db.select().from(userModelTable).where(eq(userModelTable.id, modelId)).get()).toEqual(
          before.model
        )
        expect(fetchSpy).not.toHaveBeenCalled()
      } finally {
        fetchSpy.mockRestore()
      }
    })

    it('converges on the shared Provider subsequence across different local lists', async () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      const third = '33333333-3333-4333-8333-333333333333'
      const localA1 = '44444444-4444-4444-8444-444444444444'
      const localA2 = '55555555-5555-4555-8555-555555555555'
      const localB1 = '66666666-6666-4666-8666-666666666666'
      const localB2 = '77777777-7777-4777-8777-777777777777'
      insertProvider(first, 0)
      insertProvider(localA1, 1, { name: 'Local A1' })
      insertProvider(second, 2)
      insertProvider(localA2, 3, { name: 'Local A2' })
      insertProvider(third, 4)
      linkProviders(first, second, third)

      await preferences.applyPreferenceSyncPage(binding, 0, 'order-a', [
        { operationId: 'order-a', revision: 1, preference: { key: orderKey, value: [third, first, second] } }
      ])
      expect(order()).toEqual([third, localA1, first, localA2, second])

      database.db.delete(userProviderTable).where(eq(userProviderTable.providerId, localA1)).run()
      database.db.delete(userProviderTable).where(eq(userProviderTable.providerId, localA2)).run()
      insertProvider(localB1, 1, { name: 'Local B1' })
      insertProvider(localB2, 3, { name: 'Local B2' })
      for (const [index, id] of [second, localB1, third, localB2, first].entries()) {
        database.db
          .update(userProviderTable)
          .set({ orderKey: orderKeyAt(index) })
          .where(eq(userProviderTable.providerId, id))
          .run()
      }

      await preferences.applyPreferenceSyncPage(binding, 1, 'order-b', [
        { operationId: 'order-b', revision: 2, preference: { key: orderKey, value: [third, first, second] } }
      ])
      expect(order()).toEqual([third, localB1, first, localB2, second])
    })

    it('keeps a pending Provider order recoverable when an older client rewrites the main sync journal', async () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      insertProvider(first, 0)
      insertProvider(second, 1)
      linkProviders(first, second)
      const release = providerService.bindProviderSync(binding)
      try {
        await move(second, { before: first })
      } finally {
        release()
      }
      expect(readPreferenceSyncState(database.db, binding).pending[orderKey]).toEqual({
        baseRevision: 0,
        preference: { key: orderKey, value: [second, first] }
      })

      const row = (key: string) =>
        database.sqlite.prepare('select value from app_state where key = ?').get(key) as { value: string } | undefined
      const main = JSON.parse(row('sync.preferences.v1')!.value)
      expect(main.revisions).not.toHaveProperty([orderKey])
      expect(main.pending).not.toHaveProperty([orderKey])
      expect(main.conflicts).not.toHaveProperty([orderKey])
      expect(main.frozen).toBeNull()
      expect(main.deferredBatches?.[orderKey]).toBeUndefined()
      expect(JSON.parse(row('sync.provider-order.v1')!.value)).toMatchObject({
        binding,
        pending: { preference: { key: orderKey, value: [second, first] } },
        providerOrder: [second, first]
      })

      // Simulate an older client accepting a newer legacy edit and rewriting the journal it understands.
      main.revisions['ui.theme_mode'] = 1
      main.pending['app.language'] = { baseRevision: 0, preference: { key: 'app.language', value: 'en-US' } }
      database.sqlite
        .prepare("UPDATE app_state SET value = ? WHERE key = 'sync.preferences.v1'")
        .run(JSON.stringify(main))
      expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
        revisions: { 'ui.theme_mode': 1 },
        pending: {
          'app.language': { preference: { key: 'app.language', value: 'en-US' } },
          [orderKey]: { preference: { key: orderKey, value: [second, first] } }
        },
        providerOrder: [second, first]
      })
    })

    it('keeps a frozen Provider order and a legacy frozen edit recoverable after an older client rewrites the main journal', () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      insertProvider(first, 0)
      insertProvider(second, 1)
      linkProviders(first, second)
      const orderFrozen = {
        baseRevision: 0,
        preference: { key: orderKey, value: [second, first] },
        operationId: '11111111-1111-4111-8111-333333333333',
        body: JSON.stringify({ ops: [{ kind: 'preference', schemaVersion: 13 }] })
      }
      const state = readPreferenceSyncState(database.db, binding)
      state.providerOrder = [second, first]
      state.frozen = orderFrozen
      writePreferenceSyncState(database.db, state)

      const row = (key: string) =>
        database.sqlite.prepare('select value from app_state where key = ?').get(key) as { value: string } | undefined
      const main = JSON.parse(row('sync.preferences.v1')!.value)
      expect(main.frozen).toBeNull()
      expect(JSON.parse(row('sync.provider-order.v1')!.value).frozen).toEqual(orderFrozen)

      // An older client can freeze a legacy edit in the main journal while format 13 waits.
      const legacyFrozen = {
        baseRevision: 1,
        preference: { key: 'ui.theme_mode', value: ThemeMode.dark },
        operationId: '11111111-1111-4111-8111-444444444444',
        body: JSON.stringify({ ops: [{ kind: 'preference', schemaVersion: 1 }] })
      }
      main.revisions['ui.theme_mode'] = 1
      main.pending = {}
      main.frozen = legacyFrozen
      database.sqlite
        .prepare("UPDATE app_state SET value = ? WHERE key = 'sync.preferences.v1'")
        .run(JSON.stringify(main))

      const merged = readPreferenceSyncState(database.db, binding)
      expect(merged.frozen).toEqual(orderFrozen)
      expect(merged.deferredBatches['ui.theme_mode']).toEqual(legacyFrozen)
      writePreferenceSyncState(database.db, merged)
      expect(JSON.parse(row('sync.preferences.v1')!.value).frozen).toBeNull()
      expect(JSON.parse(row('sync.preference-deferred-batches.v1')!.value).deferredBatches).toEqual({
        'ui.theme_mode': legacyFrozen
      })
      expect(JSON.parse(row('sync.provider-order.v1')!.value).frozen).toEqual(orderFrozen)
      expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
        frozen: orderFrozen,
        deferredBatches: { 'ui.theme_mode': legacyFrozen }
      })
    })

    it('keeps a frozen Provider order intact after deletion and queues the next reorder without the deleted member', async () => {
      const first = '11111111-1111-4111-8111-111111111111'
      const second = '22222222-2222-4222-8222-222222222222'
      const third = '33333333-3333-4333-8333-333333333333'
      insertProvider(first, 0)
      insertProvider(second, 1)
      insertProvider(third, 2)
      linkProviders(first, second, third)
      const frozen = {
        baseRevision: 0,
        preference: { key: orderKey, value: [second, third, first] },
        operationId: '11111111-1111-4111-8111-222222222222',
        body: '{}'
      }
      const state = readPreferenceSyncState(database.db, binding)
      state.frozen = frozen
      state.providerOrder = [second, third, first]
      writePreferenceSyncState(database.db, state)
      const release = providerService.bindProviderSync(binding)
      try {
        providerService.delete(second)
        expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
          frozen,
          providers: { [`provider/${second}`]: 'removed' }
        })
        await move(third, { before: first })
        const next = readPreferenceSyncState(database.db, binding)
        expect(next.frozen).toEqual(frozen)
        expect(order()).toEqual([third, first])
        expect(next.pending[orderKey]?.preference.value).toEqual([third, first])
        await preferences.applyPreferenceSyncPage(binding, 0, 'remote-frozen-order', [
          {
            operationId: 'remote-order',
            revision: 1,
            preference: { key: orderKey, value: [second, first, third] }
          }
        ])
        expect(providerRow(second)?.deletedAt).toEqual(expect.any(Number))
        expect(providerRow(first)).toBeDefined()
        expect(providerRow(third)).toBeDefined()
      } finally {
        release()
      }
    })
  })

  it('retains both Provider definitions and applies unrelated changes when the ID is already used locally', async () => {
    const id = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const providerKey = `provider/${id}` as const
    const baseUrl = 'https://local.example.invalid/v1'
    const endpoint = 'openai-chat-completions'
    const apiKeys = [{ id: 'local-key', key: 'local-only-token', isEnabled: true }]
    const modelId = `${id}::remote-model`
    const model = {
      key: `model/${modelId}`,
      value: {
        name: 'Remote model',
        capabilities: [],
        supportsStreaming: true,
        contextWindow: 32000,
        maxInputTokens: null,
        maxOutputTokens: 4096
      }
    } as const
    database.db
      .insert(userProviderTable)
      .values({
        providerId: id,
        name: 'Local only',
        orderKey: 'a0',
        endpointConfigs: { [endpoint]: { baseUrl } },
        apiKeys
      })
      .run()

    await preferences.applyPreferenceSyncPage(binding, 0, 'batch-4', [
      { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } },
      { operationId: 'provider-create', revision: 1, preference: { key: providerKey, value: { name: 'Portable' } } },
      {
        operationId: 'provider-endpoint',
        revision: 1,
        preference: { key: `provider_endpoint/${id}/${endpoint}`, value: 'https://remote.example.invalid' }
      },
      {
        operationId: 'model-create',
        revision: 1,
        preference: { key: model.key, value: { ...model.value, capabilities: [] } }
      }
    ])
    await preferences.applyPreferenceSyncPage(binding, 4, 'batch-5', [
      { operationId: 'provider-rename', revision: 2, preference: { key: providerKey, value: { name: 'Updated' } } }
    ])

    expect(database.db.select().from(userProviderTable).get()).toMatchObject({
      name: 'Local only',
      endpointConfigs: { [endpoint]: { baseUrl } },
      apiKeys
    })
    expect(database.db.select().from(userModelTable).get()).toBeUndefined()
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 5,
      providers: {},
      heldProviders: { [providerKey]: { key: providerKey, value: { name: 'Updated' } } },
      deferredModels: { [model.key]: model }
    })

    // Older desktop builds rewrite the sync journal without fields they do not know.
    database.sqlite
      .prepare("UPDATE app_state SET value = json_remove(value, '$.heldProviders') WHERE key = 'sync.preferences.v1'")
      .run()
    expect(readPreferenceSyncState(database.db, binding).heldProviders[providerKey]?.value.name).toBe('Updated')
  })

  it('holds remote model patches without replacing a model created locally under a synced Provider', async () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const id = createUniqueModelId(providerId, 'same-model')
    const key = `model/${id}` as const
    const value = {
      name: 'Remote model',
      capabilities: [],
      supportsStreaming: true,
      contextWindow: 32000,
      maxInputTokens: null,
      maxOutputTokens: 4096
    }
    await preferences.applyPreferenceSyncPage(binding, 0, 'provider', [
      {
        operationId: 'provider-create',
        revision: 1,
        preference: { key: `provider/${providerId}`, value: { name: 'Shared' } }
      }
    ])
    modelService.create([{ dto: { providerId, modelId: 'same-model', name: 'Local model' } }])

    await preferences.applyPreferenceSyncPage(binding, 1, 'model-create', [
      {
        operationId: 'model-bootstrap',
        revision: 1,
        preference: { key, value: { ...value, configuration: { description: 'One' } } }
      }
    ])
    await preferences.applyPreferenceSyncPage(binding, 2, 'model-patch', [
      {
        operationId: 'model-updated',
        revision: 2,
        preference: { key, value: { ...value, configuration: { group: 'Research' } } }
      },
      { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } }
    ])
    expect(database.db.select().from(userModelTable).get()).toMatchObject({
      name: 'Local model',
      description: null,
      group: null
    })
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 4,
      models: {},
      heldModels: { [key]: { key, value: { ...value, configuration: { description: 'One', group: 'Research' } } } }
    })
  })

  it('retries a collision page without advancing the cursor if saving its held record fails', async () => {
    const id = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const key = `provider/${id}` as const
    const changes = [
      { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } },
      { operationId: 'remote-provider', revision: 1, preference: { key, value: { name: 'Remote' } } }
    ] as const
    database.db.insert(userProviderTable).values({ providerId: id, name: 'Original', orderKey: 'a0' }).run()
    database.sqlite.exec(`
      CREATE TEMP TRIGGER fail_hold BEFORE INSERT ON app_state WHEN NEW.key = 'sync.provider-model-holds.v1'
      BEGIN SELECT RAISE(ABORT, 'cannot save hold'); END
    `)
    try {
      await expect(preferences.applyPreferenceSyncPage(binding, 0, 'received', changes)).rejects.toThrow(
        'cannot save hold'
      )
      expect(readPreferenceSyncState(database.db, binding).cursor).toBe(0)
      expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.system)
      expect(
        database.db.select().from(preferenceTable).where(eq(preferenceTable.key, 'ui.theme_mode')).get()?.value
      ).toBe(ThemeMode.system)
    } finally {
      database.sqlite.exec('DROP TRIGGER fail_hold')
    }

    await preferences.applyPreferenceSyncPage(binding, 0, 'received', changes)
    expect(readPreferenceSyncState(database.db, binding)).toMatchObject({
      cursor: 2,
      heldProviders: { [key]: { key, value: { name: 'Remote' } } }
    })
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
  })

  it('retains a model until its Provider arrives while applying unrelated preferences', async () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const id = `${providerId}::example/model`
    const key = `model/${id}` as const
    const value = {
      name: 'Deferred',
      capabilities: [],
      supportsStreaming: true,
      contextWindow: 32000,
      maxInputTokens: null,
      maxOutputTokens: 4096
    }
    await preferences.applyPreferenceSyncPage(binding, 0, 'batch-2', [
      { operationId: 'model-create', revision: 1, preference: { key, value } },
      { operationId: 'theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } }
    ])
    expect(database.db.select().from(userModelTable).get()).toBeUndefined()
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    const deferred = readPreferenceSyncState(database.db, binding)
    expect(deferred.cursor).toBe(2)
    expect(deferred.deferredModels[key]).toEqual({ key, value })

    await preferences.applyPreferenceSyncPage(binding, 2, 'batch-3', [
      {
        operationId: 'provider-create',
        revision: 1,
        preference: { key: `provider/${providerId}`, value: { name: 'Portable' } }
      }
    ])
    expect(database.db.select().from(userModelTable).get()).toMatchObject({ id, ...value, isEnabled: false })
    const applied = readPreferenceSyncState(database.db, binding)
    expect(applied.deferredModels).toEqual({})
    expect(applied.pending).toEqual({})
    expect(applied.cursor).toBe(3)

    database.db.update(userModelTable).set({ group: 'Local model group' }).where(eq(userModelTable.id, id)).run()
    await preferences.applyPreferenceSyncPage(binding, 3, 'legacy-name-change', [
      { operationId: 'model-renamed', revision: 2, preference: { key, value: { ...value, name: 'Legacy rename' } } }
    ])
    expect(database.db.select().from(userModelTable).get()).toMatchObject({
      name: 'Legacy rename',
      group: 'Local model group'
    })
  })

  it('publishes safe fields for newly created custom models and keeps local model activation', async () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const id = `${providerId}::sample`
    const key = `model/${id}` as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'batch-1', [
      {
        operationId: 'provider-create',
        revision: 1,
        preference: { key: `provider/${providerId}`, value: { name: 'Portable' } }
      }
    ])
    const release = modelService.bindModelSync(binding)
    try {
      modelService.create([{ dto: { providerId, modelId: 'sample', name: 'Sample', contextWindow: 16000 } }])
      modelService.bulkUpdate([{ providerId, modelId: 'sample', patch: { name: 'Renamed', isEnabled: false } }])
      expect(readPreferenceSyncState(database.db, binding).pending[key]).toEqual({
        baseRevision: 0,
        preference: {
          key,
          value: {
            name: 'Renamed',
            capabilities: [],
            supportsStreaming: true,
            contextWindow: 16000,
            maxInputTokens: null,
            maxOutputTokens: null
          }
        }
      })
      modelService.delete(providerId, 'sample')
      const removed = readPreferenceSyncState(database.db, binding)
      expect(removed.pending).toEqual({})
      expect(removed.models[key]).toBe('removed')
      await preferences.applyPreferenceSyncPage(binding, 1, 'batch-2', [
        {
          operationId: 'model-from-peer',
          revision: 1,
          preference: {
            key,
            value: {
              name: 'Another name',
              capabilities: [],
              supportsStreaming: true,
              contextWindow: null,
              maxInputTokens: null,
              maxOutputTokens: null
            }
          }
        }
      ])
      expect(database.db.select().from(userModelTable).get()).toMatchObject({
        name: 'Renamed',
        deletedAt: expect.any(Number)
      })
      expect(readPreferenceSyncState(database.db, binding).cursor).toBe(2)
    } finally {
      release()
    }
  })

  it('publishes explicit empty model inputs and preserves pending portable fields through a rename', async () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const key = `model/${providerId}::sample` as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'portable-provider', [
      {
        operationId: 'provider',
        revision: 1,
        preference: { key: `provider/${providerId}`, value: { name: 'Portable' } }
      }
    ])
    const release = modelService.bindModelSync(binding)
    try {
      modelService.create([
        {
          dto: {
            providerId,
            modelId: 'sample',
            name: 'Sample',
            group: 'Research',
            inputModalities: [],
            outputModalities: ['text'],
            customParameters: [{ name: 'local_hint', type: 'string', value: 'private' }],
            parameterSupport: { temperature: { supported: true } }
          }
        }
      ])
      modelService.bulkUpdate([
        { providerId, modelId: 'sample', patch: { name: 'Renamed', isHidden: true, notes: 'Local notes' } }
      ])
      expect(readPreferenceSyncState(database.db, binding).pending[key]).toEqual({
        baseRevision: 0,
        preference: {
          key,
          value: {
            name: 'Renamed',
            capabilities: [],
            supportsStreaming: true,
            contextWindow: null,
            maxInputTokens: null,
            maxOutputTokens: null,
            configuration: {
              group: 'Research',
              input: { modalities: [], explicit: true },
              outputModalities: ['text'],
              parameters: { temperature: { supported: true } },
              isHidden: true
            }
          }
        }
      })
    } finally {
      release()
    }
  })

  it('captures ordered model endpoints and explicit enable changes independently of model metadata', async () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const id = createUniqueModelId(providerId, 'owner/sample')
    const endpoints = ['openai-responses', 'openai-chat-completions'] as const
    await preferences.applyPreferenceSyncPage(binding, 0, 'provider-for-routing', [
      {
        operationId: 'route-provider',
        revision: 1,
        preference: { key: `provider/${providerId}`, value: { name: 'Portable' } }
      }
    ])
    const release = modelService.bindModelSync(binding)
    try {
      modelService.create([{ dto: { providerId, modelId: 'owner/sample', name: 'Sample' } }])
      modelService.update(providerId, 'owner/sample', { endpointTypes: [...endpoints], isEnabled: false })
      const routingKey = `model_setting/${id}/endpoints` as const
      const enabledKey = `model_setting/${id}/enabled` as const
      expect(readPreferenceSyncState(database.db, binding).pending).toMatchObject({
        [routingKey]: { baseRevision: 0, preference: { key: routingKey, value: endpoints } },
        [enabledKey]: { baseRevision: 0, preference: { key: enabledKey, value: false } }
      })
      const oldJournal = database.sqlite
        .prepare("SELECT value FROM app_state WHERE key = 'sync.preferences.v1'")
        .pluck()
        .get() as string
      expect(oldJournal).not.toContain('model_setting/')
    } finally {
      release()
    }
  })

  it('reviews remote model routing and enable changes without overwriting device configuration', async () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const id = createUniqueModelId(providerId, 'owner/sample')
    const providerKey = `provider/${providerId}` as const
    const modelKey = `model/${id}` as const
    const endpointKey = `model_setting/${id}/endpoints` as const
    const enabledKey = `model_setting/${id}/enabled` as const
    const endpoints = ['openai-responses', 'openai-chat-completions'] as const
    const release = modelService.bindModelSync(binding)
    const state = () => readPreferenceSyncState(database.db, binding)
    const modelRow = () => database.db.select().from(userModelTable).where(eq(userModelTable.id, id)).get()
    const apply = (operationId: string, revision: number, preference: PreferenceSyncChange['preference']) =>
      preferences.applyPreferenceSyncPage(binding, state().cursor, operationId, [{ operationId, revision, preference }])
    const useRemote = (version: string) => modelService.resolveSyncConflict(id, { choice: 'remote', version })
    try {
      await apply('settings-before-model', 1, { key: endpointKey, value: [...endpoints] })
      expect(modelService.getSyncConflict(id)).toBeNull()
      await apply('routing-provider', 1, { key: providerKey, value: { name: 'Shared' } })
      await apply('routing-model', 1, {
        key: modelKey,
        value: {
          name: 'Sample',
          capabilities: [],
          supportsStreaming: true,
          contextWindow: null,
          maxInputTokens: null,
          maxOutputTokens: null
        }
      })
      const initial = modelService.getSyncConflict(id)!
      expect(initial.changes).toEqual([
        {
          field: 'endpointTypes',
          local: null,
          remote: endpoints.join(', ')
        }
      ])
      expect(modelRow()).toMatchObject({ endpointTypes: null, isEnabled: false })

      await apply('endpoint-reset', 2, { key: endpointKey, value: null })
      expect(() => useRemote(initial.version)).toThrow()
      expect(modelService.getSyncConflict(id)).toBeNull()
      await apply('endpoint-reordered', 3, { key: endpointKey, value: [...endpoints].reverse() })
      await apply('request-enable', 1, { key: enabledKey, value: true })
      useRemote(modelService.getSyncConflict(id)!.version)
      expect(modelRow()).toMatchObject({ endpointTypes: [...endpoints].reverse(), isEnabled: false })
      const enable = modelService.getSyncConflict(id)!
      expect(enable).toMatchObject({ canUseRemote: false, changes: [{ field: 'isEnabled', remote: 'true' }] })
      expect(() => useRemote(enable.version)).toThrow()
      expect(modelRow()?.isEnabled).toBe(false)

      const apiKeys = [{ id: 'local', key: 'local-only', name: 'Local key', isEnabled: true }]
      database.db
        .update(userProviderTable)
        .set({
          isEnabled: true,
          apiKeys,
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://local.example.test/v1' } }
        })
        .where(eq(userProviderTable.providerId, providerId))
        .run()
      const enableWithConnection = modelService.getSyncConflict(id)!
      expect(enableWithConnection.canUseRemote).toBe(true)
      expect(() => useRemote(enable.version)).toThrow()
      useRemote(enableWithConnection.version)
      expect(modelRow()?.isEnabled).toBe(true)

      await apply('request-disable', 2, { key: enabledKey, value: false })
      expect(modelRow()?.isEnabled).toBe(true)
      useRemote(modelService.getSyncConflict(id)!.version)
      expect(modelRow()?.isEnabled).toBe(false)
      expect(database.db.select().from(userProviderTable).get()?.apiKeys).toEqual(apiKeys)
      expect(state()).toMatchObject({ pending: {}, modelSettingReviews: {} })
    } finally {
      release()
    }
  })

  it('keeps the local and remote endpoint orders until a concurrent model edit is resolved', async () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const id = createUniqueModelId(providerId, 'owner/sample')
    const providerKey = `provider/${providerId}` as const
    const modelKey = `model/${id}` as const
    const key = `model_setting/${id}/endpoints` as const
    const local = ['openai-chat-completions', 'openai-responses'] as const
    const remote = [...local].reverse()
    const release = modelService.bindModelSync(binding)
    try {
      await preferences.applyPreferenceSyncPage(binding, 0, 'model-and-provider', [
        { operationId: 'provider', revision: 1, preference: { key: providerKey, value: { name: 'Shared' } } },
        {
          operationId: 'model',
          revision: 1,
          preference: {
            key: modelKey,
            value: {
              name: 'Sample',
              capabilities: [],
              supportsStreaming: true,
              contextWindow: null,
              maxInputTokens: null,
              maxOutputTokens: null
            }
          }
        }
      ])
      modelService.update(providerId, 'owner/sample', { endpointTypes: [...local] })
      await preferences.applyPreferenceSyncPage(binding, 2, 'endpoint-conflict', [
        { operationId: 'peer-edit', revision: 1, preference: { key, value: remote } }
      ])
      expect(readPreferenceSyncState(database.db, binding).pending[key]).toBeUndefined()
      const review = modelService.getSyncConflict(id)!
      expect(review.changes).toEqual([{ field: 'endpointTypes', local: local.join(', '), remote: remote.join(', ') }])
      modelService.resolveSyncConflict(id, { choice: 'local', version: review.version })
      expect(readPreferenceSyncState(database.db, binding).pending[key]).toEqual({
        baseRevision: 1,
        preference: { key, value: local }
      })
      expect(database.db.select().from(userModelTable).get()?.endpointTypes).toEqual(local)
      expect(modelService.getSyncConflict(id)).toBeNull()
    } finally {
      release()
    }
  })

  it.each(['model', 'provider'] as const)(
    'discards queued and already-frozen settings immediately after a local %s purge',
    async (entity) => {
      const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
      const id = createUniqueModelId(providerId, 'owner/sample')
      const providerKey = `provider/${providerId}` as const
      const modelKey = `model/${id}` as const
      const modelEndpoints = `model_setting/${id}/endpoints` as const
      const modelEnabled = `model_setting/${id}/enabled` as const
      const providerEndpoint = `provider_endpoint/${providerId}/openai-chat-completions` as const
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      const state = () => readPreferenceSyncState(database.db, binding)
      const remove = (permanent?: true) =>
        entity === 'provider'
          ? providerService.delete(providerId, { permanent })
          : modelService.delete(providerId, 'owner/sample', { permanent })
      try {
        await preferences.applyPreferenceSyncPage(binding, 0, 'linked-config', [
          { operationId: 'provider', revision: 1, preference: { key: providerKey, value: { name: 'Shared' } } },
          {
            operationId: 'model',
            revision: 1,
            preference: {
              key: modelKey,
              value: {
                name: 'Sample',
                capabilities: [],
                supportsStreaming: true,
                contextWindow: null,
                maxInputTokens: null,
                maxOutputTokens: null
              }
            }
          }
        ])
        modelService.update(providerId, 'owner/sample', { endpointTypes: ['openai-responses'], isEnabled: true })
        await preferences.set('ui.theme_mode', ThemeMode.dark)
        const drafts = state()
        drafts.frozen = {
          ...drafts.pending[modelEndpoints]!,
          operationId: '95a8d217-f502-48a3-9cb4-558a91b2fbbf',
          body: 'frozen endpoint edit'
        }
        drafts.deferredBatches[providerEndpoint] = {
          preference: { key: providerEndpoint, value: 'https://portable.example.test' },
          baseRevision: 0,
          operationId: '66488c56-7c18-4949-9de6-c9b4abe0ea8d',
          body: 'frozen provider endpoint edit'
        }
        delete drafts.pending[modelEndpoints]
        writePreferenceSyncState(database.db, drafts)

        remove()
        expect(state().frozen?.preference.key).toBe(modelEndpoints)
        expect(state().pending[modelEnabled]).toBeDefined()
        remove(true)

        const purged = state()
        expect(purged.frozen).toBeNull()
        expect(purged.pending[modelEnabled]).toBeUndefined()
        expect(purged.pending['ui.theme_mode']?.preference.value).toBe(ThemeMode.dark)
        expect(Boolean(purged.deferredBatches[providerEndpoint])).toBe(entity === 'model')
        expect(purged.purgeFollowUps[entity === 'provider' ? providerKey : modelKey]).toBe(true)
        await preferences.applyPreferenceSyncPage(binding, 2, 'late-endpoint-receipt', [
          {
            operationId: drafts.frozen.operationId,
            revision: 1,
            preference: drafts.frozen.preference
          }
        ])
        expect(state().revisions[modelEndpoints]).toBe(1)
        expect(state().modelSettingReviews[modelEndpoints]).toBeUndefined()
      } finally {
        releaseModel()
        releaseProvider()
      }
    }
  )

  it.each(['model', 'provider'] as const)(
    'keeps the permanent %s deletion queued when its initial creation receipt has not arrived',
    async (entity) => {
      const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
      const id = createUniqueModelId(providerId, 'owner/sample')
      const providerKey = `provider/${providerId}` as const
      const modelKey = `model/${id}` as const
      const key = entity === 'provider' ? providerKey : modelKey
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      const state = () => readPreferenceSyncState(database.db, binding)
      const freeze = (operationId: string) => {
        const queued = state()
        const frozen = { ...queued.pending[key]!, operationId, body: 'previously sent' }
        queued.frozen = frozen
        delete queued.pending[key]
        writePreferenceSyncState(database.db, queued)
        return frozen
      }
      const remove = (permanent?: true) =>
        entity === 'provider'
          ? providerService.delete(providerId, { permanent })
          : modelService.delete(providerId, 'owner/sample', { permanent })
      try {
        if (entity === 'provider') {
          providerService.create({ providerId, name: 'New provider' })
        } else {
          await preferences.applyPreferenceSyncPage(binding, 0, 'provider', [
            { operationId: 'provider', revision: 1, preference: { key: providerKey, value: { name: 'Shared' } } }
          ])
          modelService.create([{ dto: { providerId, modelId: 'owner/sample', name: 'New model' } }])
        }
        const creation = freeze('b012aba5-8726-4ad7-8e28-862d320ab17b')
        remove()
        expect(state().pending[key]).toMatchObject({ baseRevision: 0, preference: { action: 'delete' } })
        remove(true)
        expect(state().frozen?.operationId).toBe(creation.operationId)
        expect(state().purgeFollowUps[key]).toBe(true)
        await preferences.applyPreferenceSyncPage(binding, state().cursor, 'creation-receipt', [
          { operationId: creation.operationId, revision: 1, preference: creation.preference }
        ])
        expect(state().pending[key]).toMatchObject({ baseRevision: 1, preference: { action: 'delete' } })
        const deletion = freeze('5039ec9f-d255-4cc1-8f0e-8a2ad3cc8cc0')
        await preferences.applyPreferenceSyncPage(binding, state().cursor, 'deletion-receipt', [
          {
            operationId: entity === 'provider' ? 'peer-archive' : deletion.operationId,
            revision: 2,
            preference: deletion.preference
          }
        ])
        expect(state().pending[key]).toMatchObject({ baseRevision: 2, preference: { action: 'purge' } })
        if (entity === 'provider') {
          expect(database.db.select().from(userProviderTable).get()).toBeUndefined()
        } else {
          expect(database.db.select().from(userModelTable).get()).toBeUndefined()
        }
      } finally {
        releaseModel()
        releaseProvider()
      }
    }
  )

  it('removes model endpoint reviews and offline enable drafts when a peer permanently deletes the model', async () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const id = createUniqueModelId(providerId, 'owner/sample')
    const modelKey = `model/${id}` as const
    const endpointKey = `model_setting/${id}/endpoints` as const
    const enabledKey = `model_setting/${id}/enabled` as const
    const release = modelService.bindModelSync(binding)
    const state = () => readPreferenceSyncState(database.db, binding)
    try {
      await preferences.applyPreferenceSyncPage(binding, 0, 'routing-model-setup', [
        {
          operationId: 'provider',
          revision: 1,
          preference: { key: `provider/${providerId}`, value: { name: 'Shared' } }
        },
        {
          operationId: 'model',
          revision: 1,
          preference: {
            key: modelKey,
            value: {
              name: 'Sample',
              capabilities: [],
              supportsStreaming: true,
              contextWindow: null,
              maxInputTokens: null,
              maxOutputTokens: null
            }
          }
        },
        { operationId: 'routing', revision: 1, preference: { key: endpointKey, value: ['openai-responses'] } }
      ])
      expect(modelService.getSyncConflict(id)?.changes[0]?.field).toBe('endpointTypes')
      modelService.update(providerId, 'owner/sample', { isEnabled: true })
      expect(state().pending[enabledKey]?.preference.value).toBe(true)
      await preferences.applyPreferenceSyncPage(binding, 3, 'routing-model-deleted', [
        { operationId: 'trash', revision: 2, preference: { key: modelKey, action: 'delete', value: null } }
      ])
      expect(modelService.getSyncConflict(id)).toBeNull()
      expect(state().modelSettingReviews[endpointKey]).toBeDefined()
      await preferences.applyPreferenceSyncPage(binding, 4, 'routing-model-erased', [
        { operationId: 'purge', revision: 3, preference: { key: modelKey, action: 'purge', value: null } },
        {
          operationId: 'late-configuration',
          revision: 2,
          preference: { key: endpointKey, value: ['openai-chat-completions'] }
        }
      ])
      expect(database.db.select().from(userModelTable).where(eq(userModelTable.id, id)).get()).toBeUndefined()
      expect(state().modelSettingReviews[endpointKey]).toBeUndefined()
      expect(state().pending[enabledKey]).toBeUndefined()
      expect(modelService.getSyncConflict(id)).toBeNull()
    } finally {
      release()
    }
  })

  it('clears an orphaned model review when its Provider is permanently deleted', async () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const providerKey = `provider/${providerId}` as const
    const endpointKey = `model_setting/${providerId}::owner/sample/endpoints` as const
    const state = () => readPreferenceSyncState(database.db, binding)
    const release = providerService.bindProviderSync(binding)
    try {
      await preferences.applyPreferenceSyncPage(binding, 0, 'provider-routing', [
        { operationId: 'provider', revision: 1, preference: { key: providerKey, value: { name: 'Shared' } } },
        { operationId: 'routing', revision: 1, preference: { key: endpointKey, value: ['openai-responses'] } }
      ])
      expect(state().modelSettingReviews[endpointKey]).toBeDefined()
      expect(database.db.select().from(userModelTable).all()).toEqual([])
      await preferences.applyPreferenceSyncPage(binding, 2, 'provider-erased', [
        { operationId: 'delete', revision: 2, preference: { key: providerKey, action: 'delete', value: null } },
        { operationId: 'purge', revision: 3, preference: { key: providerKey, action: 'purge', value: null } }
      ])
      expect(state().modelSettingReviews[endpointKey]).toBeUndefined()
      expect(database.db.select().from(userProviderTable).all()).toEqual([])
    } finally {
      release()
    }
  })

  it('preserves partial model configuration while waiting for the Provider and keeps device-local fields', async () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const id = `${providerId}::sample`
    const key = `model/${id}` as const
    const base = {
      name: 'Sample',
      capabilities: [],
      supportsStreaming: true,
      contextWindow: null,
      maxInputTokens: null,
      maxOutputTokens: null
    }
    await preferences.applyPreferenceSyncPage(binding, 0, 'first-model-settings', [
      {
        operationId: 'model-settings-1',
        revision: 1,
        preference: {
          key,
          value: { ...base, configuration: { input: { modalities: [], explicit: true }, group: 'Research' } }
        }
      }
    ])
    await preferences.applyPreferenceSyncPage(binding, 1, 'second-model-settings', [
      {
        operationId: 'model-settings-2',
        revision: 2,
        preference: { key, value: { ...base, configuration: { outputModalities: ['text'], isHidden: true } } }
      }
    ])
    await preferences.applyPreferenceSyncPage(binding, 2, 'provider-arrived', [
      {
        operationId: 'provider',
        revision: 1,
        preference: { key: `provider/${providerId}`, value: { name: 'Portable' } }
      },
      {
        operationId: 'model-settings-3',
        revision: 3,
        preference: { key, value: { ...base, configuration: { description: 'New model details' } } }
      }
    ])
    const modelRow = () => database.db.select().from(userModelTable).where(eq(userModelTable.id, id)).get()
    expect(modelRow()).toMatchObject({
      group: 'Research',
      description: 'New model details',
      inputModalities: [],
      inputModalitiesExplicit: true,
      outputModalities: ['text'],
      isHidden: true,
      isEnabled: false
    })
    const customParameters = [{ name: 'local_hint', type: 'string' as const, value: 'only here' }]
    database.db
      .update(userModelTable)
      .set({ notes: 'From this device', isEnabled: true, customParameters })
      .where(eq(userModelTable.id, id))
      .run()
    await preferences.applyPreferenceSyncPage(binding, 4, 'model-settings-clear', [
      {
        operationId: 'model-settings-4',
        revision: 4,
        preference: { key, value: { ...base, configuration: { group: null, isHidden: false } } }
      }
    ])
    expect(modelRow()).toMatchObject({
      group: null,
      inputModalities: [],
      inputModalitiesExplicit: true,
      outputModalities: ['text'],
      isHidden: false,
      isEnabled: true,
      notes: 'From this device',
      customParameters
    })
    await expect(
      preferences.applyPreferenceSyncPage(binding, 5, 'model-schema-downgrade', [
        { operationId: 'legacy-update', revision: 5, preference: { key, value: { ...base, name: 'Legacy edit' } } }
      ])
    ).rejects.toThrow('cannot downgrade a model record')
    expect(modelRow()?.name).toBe('Sample')
    expect(readPreferenceSyncState(database.db, binding).cursor).toBe(5)
  })

  describe('concurrent portable model edits', () => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const id = createUniqueModelId(providerId, 'concurrent')
    const key = `model/${id}` as const
    const base = {
      name: 'Sample',
      capabilities: [],
      supportsStreaming: true,
      contextWindow: null,
      maxInputTokens: null,
      maxOutputTokens: null
    }
    const row = () => database.db.select().from(userModelTable).where(eq(userModelTable.id, id)).get()
    const conflictEndpoint = modelHandlers['/model-sync-conflicts/:uniqueModelId*']
    const params = { uniqueModelId: id }
    const getReview = async () => {
      const response = await conflictEndpoint.GET({ params })
      return response && 'data' in response ? response.data : response
    }
    const getRecovery = (version: string) =>
      database.db
        .select()
        .from(appStateTable)
        .where(eq(appStateTable.key, `sync.model-conflict-recovery.v1.${version}`))
        .get()?.value
    let releaseModelSync: () => void

    beforeEach(async () => {
      await preferences.applyPreferenceSyncPage(binding, 0, 'model-setup', [
        {
          operationId: 'provider',
          revision: 1,
          preference: { key: `provider/${providerId}`, value: { name: 'Portable' } }
        },
        { operationId: 'model', revision: 1, preference: { key, value: base } }
      ])
      releaseModelSync = modelService.bindModelSync(binding)
    })

    afterEach(() => releaseModelSync())

    it('reconciles disjoint model fields without dropping either device edit', async () => {
      modelService.update(providerId, 'concurrent', { group: 'Local group', notes: 'Only here' })
      await preferences.applyPreferenceSyncPage(binding, 2, 'remote-description', [
        {
          operationId: 'remote-description',
          revision: 2,
          preference: { key, value: { ...base, configuration: { description: 'Remote description' } } }
        }
      ])

      expect(row()).toMatchObject({
        group: 'Local group',
        description: 'Remote description',
        notes: 'Only here'
      })
      const state = readPreferenceSyncState(database.db, binding)
      expect(state.conflicts[key]).toBeUndefined()
      expect(state.pending[key]).toEqual({
        baseRevision: 2,
        preference: { key, value: { ...base, configuration: { group: 'Local group' } } }
      })
    })

    it('preserves both edits in a model conflict across subsequent pull pages', async () => {
      modelService.update(providerId, 'concurrent', { group: 'Frozen group' })
      const before = readPreferenceSyncState(database.db, binding)
      before.frozen = {
        ...before.pending[key]!,
        operationId: '995b2864-3197-4757-943e-c73574984d96',
        body: '{}'
      }
      delete before.pending[key]
      writePreferenceSyncState(database.db, before)
      modelService.update(providerId, 'concurrent', { description: 'Newer local description' })

      await preferences.applyPreferenceSyncPage(binding, 2, 'conflicting-model-group', [
        {
          operationId: 'remote-group',
          revision: 2,
          preference: { key, value: { ...base, configuration: { group: 'Remote group' } } }
        }
      ])
      await preferences.applyPreferenceSyncPage(binding, 3, 'conflicting-model-description', [
        {
          operationId: 'remote-description',
          revision: 3,
          preference: { key, value: { ...base, configuration: { description: 'Newer local description' } } }
        },
        { operationId: 'unrelated-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.light } }
      ])

      const state = readPreferenceSyncState(database.db, binding)
      expect(state.conflicts[key]).toMatchObject({
        local: { value: { configuration: { group: 'Frozen group', description: 'Newer local description' } } },
        remote: { value: { configuration: { group: 'Remote group', description: 'Newer local description' } } }
      })
      expect(state.cursor).toBe(5)
      expect(state.frozen).toBeNull()
      expect(row()).toMatchObject({ group: 'Frozen group', description: 'Newer local description' })
      expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.light)
    })

    it('keeps a local delete and a conflicting remote model edit for review', async () => {
      modelService.update(providerId, 'concurrent', { group: 'Frozen group' })
      const before = readPreferenceSyncState(database.db, binding)
      before.frozen = {
        ...before.pending[key]!,
        operationId: '995b2864-3197-4757-943e-c73574984d96',
        body: '{}'
      }
      delete before.pending[key]
      writePreferenceSyncState(database.db, before)
      modelService.delete(providerId, 'concurrent')

      await preferences.applyPreferenceSyncPage(binding, 2, 'remote-description-after-removal', [
        {
          operationId: 'remote-description',
          revision: 2,
          preference: { key, value: { ...base, configuration: { description: 'Remote description' } } }
        }
      ])

      const state = readPreferenceSyncState(database.db, binding)
      expect(state.pending[key]).toBeUndefined()
      expect(state.frozen).toBeNull()
      expect(state.conflicts[key]).toMatchObject({
        local: { key, value: null, action: 'delete' },
        remote: { value: { configuration: { description: 'Remote description' } } }
      })
      expect(state.cursor).toBe(3)
      expect(row()).toMatchObject({ deletedAt: expect.any(Number) })
    })

    it('applies the reviewed remote fields and publishes the unaffected local edit', async () => {
      modelService.update(providerId, 'concurrent', {
        group: 'Local group',
        description: 'Independent local description',
        notes: 'Private note',
        isEnabled: true
      })
      await preferences.applyPreferenceSyncPage(binding, 2, 'remote-group', [
        {
          operationId: 'remote-group',
          revision: 2,
          preference: { key, value: { ...base, configuration: { group: 'Remote group' } } }
        }
      ])
      const review = await getReview()
      expect(review).toMatchObject({
        canResolve: true,
        changes: [{ field: 'group', local: 'Local group', remote: 'Remote group' }]
      })
      expect(JSON.stringify(review)).not.toContain('Private note')
      const decision = { params, body: { version: review!.version, choice: 'remote' as const } }
      database.sqlite.exec(`
        CREATE TEMP TRIGGER reject_model_recovery BEFORE INSERT ON app_state
        WHEN NEW.key LIKE 'sync.model-conflict-recovery.v1.%'
        BEGIN SELECT RAISE(ABORT, 'Recovery storage failed'); END
      `)
      try {
        await expect(conflictEndpoint.POST(decision)).rejects.toThrow('Recovery storage failed')
        expect(row()?.group).toBe('Local group')
        expect(await getReview()).toEqual(review)
      } finally {
        database.sqlite.exec('DROP TRIGGER reject_model_recovery')
      }
      await conflictEndpoint.POST(decision)

      expect(row()).toMatchObject({
        group: 'Remote group',
        description: 'Independent local description',
        notes: 'Private note',
        isEnabled: true
      })
      expect(await getReview()).toBeNull()
      const state = readPreferenceSyncState(database.db, binding)
      expect(state.cursor).toBe(3)
      expect(state.pending[key]).toEqual({
        baseRevision: 2,
        preference: { key, value: { ...base, configuration: { description: 'Independent local description' } } }
      })
      expect(getRecovery(review!.version)).toMatchObject({
        binding,
        local: { value: { configuration: { group: 'Local group' } } }
      })
    })

    it('rejects stale reviewed versions and publishes an explicitly kept local model with the current revision', async () => {
      modelService.update(providerId, 'concurrent', { group: 'Local group' })
      await preferences.applyPreferenceSyncPage(binding, 2, 'remote-group', [
        {
          operationId: 'remote-group',
          revision: 2,
          preference: { key, value: { ...base, configuration: { group: 'Remote group' } } }
        }
      ])
      const originalReview = await getReview()
      modelService.update(providerId, 'concurrent', { group: 'Latest local group' })
      await expect(
        conflictEndpoint.POST({
          params,
          body: { version: originalReview!.version, choice: 'remote' }
        })
      ).rejects.toThrow('reviewed model configuration has changed')

      const localReview = await getReview()
      await preferences.applyPreferenceSyncPage(binding, 3, 'remote-group-again', [
        {
          operationId: 'remote-group-again',
          revision: 3,
          preference: {
            key,
            value: { ...base, configuration: { group: 'Latest remote group', description: 'Remote description' } }
          }
        }
      ])
      await expect(
        conflictEndpoint.POST({
          params,
          body: { version: localReview!.version, choice: 'local' }
        })
      ).rejects.toThrow('reviewed model configuration has changed')
      expect(row()).toMatchObject({ group: 'Latest local group', description: null })
      const freshReview = await getReview()
      await conflictEndpoint.POST({ params, body: { version: freshReview!.version, choice: 'local' } })
      const state = readPreferenceSyncState(database.db, binding)
      expect(state.pending[key]).toEqual({
        baseRevision: 3,
        preference: { key, value: { ...base, configuration: { group: 'Latest local group', description: null } } }
      })
      expect(getRecovery(freshReview!.version)).toMatchObject({
        binding,
        remote: { value: { configuration: { group: 'Latest remote group', description: 'Remote description' } } }
      })
    })
  })

  it('captures a preset model override without uploading inherited model settings', () => {
    const id = createUniqueModelId('openai', 'gpt-4o')
    database.db
      .insert(userProviderTable)
      .values({
        providerId: 'openai',
        presetProviderId: 'openai',
        name: 'OpenAI',
        orderKey: 'a0'
      })
      .run()
    database.db
      .insert(userModelTable)
      .values({
        id,
        providerId: 'openai',
        modelId: 'gpt-4o',
        presetModelId: 'gpt-4o',
        contextWindow: 64000,
        orderKey: 'a0'
      })
      .run()
    const release = modelService.bindModelSync(binding)
    try {
      modelService.update('openai', 'gpt-4o', { name: 'My OpenAI model', notes: 'Device note', isEnabled: false })
      expect(Object.values(readPreferenceSyncState(database.db, binding).pending)).toEqual([
        {
          baseRevision: 0,
          preference: {
            key: `preset_model/gpt-4o/${id}`,
            value: { presetModelId: 'gpt-4o', overrides: { name: 'My OpenAI model' } }
          }
        }
      ])
      modelService.update('openai', 'gpt-4o', { contextWindow: null })
      const pending = readPreferenceSyncState(database.db, binding).pending[`preset_model/gpt-4o/${id}`]
      expect(pending).toMatchObject({
        preference: { value: { overrides: { name: 'My OpenAI model', contextWindow: null } } }
      })
      const record = syncPresetModel.parse(pending?.preference)
      expect(modelService.canPublishPresetModelSyncTx(database.db, record)).toBe(true)
      database.db.delete(userModelTable).where(eq(userModelTable.id, id)).run()
      database.db
        .insert(userModelTable)
        .values({
          id,
          providerId: 'openai',
          modelId: 'gpt-4o',
          presetModelId: 'gpt-4o',
          orderKey: 'a0'
        })
        .run()
      expect(modelService.canPublishPresetModelSyncTx(database.db, record)).toBe(false)
    } finally {
      release()
    }
  })

  it('defers a preset model override until the matching catalog identity is installed', async () => {
    const id = createUniqueModelId('openai', 'gpt-4o')
    const key = `preset_model/gpt-4o/${id}` as const
    database.db
      .insert(userProviderTable)
      .values({
        providerId: 'openai',
        presetProviderId: 'openai',
        name: 'OpenAI',
        orderKey: 'a0'
      })
      .run()
    database.db
      .insert(userModelTable)
      .values({
        id,
        providerId: 'openai',
        modelId: 'gpt-4o',
        presetModelId: null,
        name: 'Custom model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    await preferences.applyPreferenceSyncPage(binding, 0, 'model-override', [
      {
        operationId: 'model-override',
        revision: 1,
        preference: {
          key,
          value: { presetModelId: 'gpt-4o', overrides: { group: 'Portable group', inputModalities: [] } }
        }
      },
      { operationId: 'theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } }
    ])
    const row = () => database.db.select().from(userModelTable).where(eq(userModelTable.id, id)).get()
    expect(row()).toMatchObject({ name: 'Custom model', presetModelId: null, group: null })
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(readPreferenceSyncState(database.db, binding).deferredPresetModels[key]).toBeDefined()
    await preferences.applyPreferenceSyncPage(binding, 2, 'more-overrides', [
      {
        operationId: 'more-overrides',
        revision: 2,
        preference: {
          key,
          value: { presetModelId: 'gpt-4o', overrides: { supportsStreaming: false } }
        }
      }
    ])
    database.db
      .update(userModelTable)
      .set({
        presetModelId: 'gpt-4o',
        name: null,
        capabilities: null,
        supportsStreaming: null,
        contextWindow: 64000,
        isEnabled: false,
        notes: 'Device note'
      })
      .where(eq(userModelTable.id, id))
      .run()
    await preferences.applyPreferenceSyncPage(binding, 3, 'more-overrides', [])
    expect(row()).toMatchObject({
      name: null,
      group: 'Portable group',
      inputModalities: [],
      inputModalitiesExplicit: true,
      supportsStreaming: false,
      contextWindow: 64000,
      isEnabled: false,
      notes: 'Device note'
    })
    await preferences.applyPreferenceSyncPage(binding, 3, 'reset-input', [
      {
        operationId: 'reset-input',
        revision: 3,
        preference: {
          key,
          value: { presetModelId: 'gpt-4o', overrides: { inputModalities: null } }
        }
      }
    ])
    expect(row()).toMatchObject({ group: 'Portable group', inputModalities: null, inputModalitiesExplicit: false })
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.deferredPresetModels).toEqual({})
    expect(state.pending).toEqual({})
    expect(state.cursor).toBe(4)
  })

  it('reviews an unassociated local preset override and republishes the explicitly kept value', async () => {
    const id = createUniqueModelId('openai', 'gpt-4o')
    const key = `preset_model/gpt-4o/${id}` as const
    database.db
      .insert(userProviderTable)
      .values({
        providerId: 'openai',
        presetProviderId: 'openai',
        name: 'OpenAI',
        orderKey: 'a0'
      })
      .run()
    database.db
      .insert(userModelTable)
      .values({
        id,
        providerId: 'openai',
        modelId: 'gpt-4o',
        presetModelId: 'gpt-4o',
        group: 'Old local group',
        orderKey: 'a0'
      })
      .run()
    const release = modelService.bindModelSync(binding)
    try {
      await preferences.applyPreferenceSyncPage(binding, 0, 'remote-group', [
        {
          operationId: 'remote-group',
          revision: 1,
          preference: {
            key,
            value: { presetModelId: 'gpt-4o', overrides: { group: 'Remote group' } }
          }
        }
      ])
      const state = readPreferenceSyncState(database.db, binding)
      expect(state.conflicts[key]).toMatchObject({
        local: { value: { overrides: { group: 'Old local group' } } },
        remote: { value: { overrides: { group: 'Remote group' } } }
      })
      expect(state.pending).toEqual({})
      expect(state.cursor).toBe(1)
      expect(database.db.select().from(userModelTable).where(eq(userModelTable.id, id)).get()?.group).toBe(
        'Old local group'
      )
      const routes = modelHandlers['/model-sync-conflicts/:uniqueModelId*']
      const params = { uniqueModelId: id }
      const result = await routes.GET({ params })
      const review = result && 'data' in result ? result.data : result
      expect(review).toMatchObject({
        canResolve: true,
        changes: [{ field: 'group', local: 'Old local group', remote: 'Remote group' }]
      })
      await routes.POST({ params, body: { version: review!.version, choice: 'local' } })
      const confirmed = readPreferenceSyncState(database.db, binding)
      expect(confirmed.conflicts[key]).toBeUndefined()
      expect(confirmed.pending[key]).toMatchObject({
        baseRevision: 1,
        preference: { value: { presetModelId: 'gpt-4o', overrides: { group: 'Old local group' } } }
      })
      expect(
        database.db
          .select()
          .from(appStateTable)
          .where(eq(appStateTable.key, `sync.model-conflict-recovery.v1.${review!.version}`))
          .get()?.value
      ).toMatchObject({
        local: { value: { overrides: { group: 'Old local group' } } },
        remote: { value: { overrides: { group: 'Remote group' } } }
      })
    } finally {
      release()
    }
  })

  it('applies a reviewed preset catalog reset and retains independent local changes', async () => {
    const id = createUniqueModelId('openai', 'gpt-4o')
    const key = `preset_model/gpt-4o/${id}` as const
    const params = { uniqueModelId: id }
    const routes = modelHandlers['/model-sync-conflicts/:uniqueModelId*']
    const getReview = async () => {
      const result = await routes.GET({ params })
      return result && 'data' in result ? result.data : result
    }
    const row = () => database.db.select().from(userModelTable).where(eq(userModelTable.id, id)).get()
    database.db
      .insert(userProviderTable)
      .values({
        providerId: 'openai',
        presetProviderId: 'openai',
        name: 'OpenAI',
        orderKey: 'a0'
      })
      .run()
    database.db
      .insert(userModelTable)
      .values({
        id,
        providerId: 'openai',
        modelId: 'gpt-4o',
        presetModelId: 'gpt-4o',
        group: 'Local group',
        inputModalities: ['text'],
        inputModalitiesExplicit: true,
        notes: 'Local note',
        isEnabled: false,
        orderKey: 'a0'
      })
      .run()
    const release = modelService.bindModelSync(binding)
    try {
      await preferences.applyPreferenceSyncPage(binding, 0, 'preset-reset', [
        {
          operationId: 'preset-reset',
          revision: 1,
          preference: {
            key,
            value: { presetModelId: 'gpt-4o', overrides: { inputModalities: null } }
          }
        }
      ])
      const original = await getReview()
      expect(original).toMatchObject({
        canResolve: true,
        changes: [{ field: 'input', local: '[\n  "text"\n]', remote: null }]
      })
      modelService.update('openai', 'gpt-4o', { maxInputTokens: 64000 })
      await preferences.applyPreferenceSyncPage(binding, 1, 'preset-remote-group', [
        {
          operationId: 'preset-remote-group',
          revision: 2,
          preference: {
            key,
            value: { presetModelId: 'gpt-4o', overrides: { group: 'Updated remote group' } }
          }
        }
      ])
      await expect(routes.POST({ params, body: { version: original!.version, choice: 'remote' } })).rejects.toThrow(
        'reviewed model configuration has changed'
      )

      const current = await getReview()
      const request = { params, body: { version: current!.version, choice: 'remote' as const } }
      database.db.update(userModelTable).set({ presetModelId: 'other-model' }).where(eq(userModelTable.id, id)).run()
      await expect(routes.POST(request)).rejects.toThrow('reviewed model configuration has changed')
      expect(row()).toMatchObject({ group: 'Local group', inputModalities: ['text'], maxInputTokens: 64000 })
      database.db.update(userModelTable).set({ presetModelId: 'gpt-4o' }).where(eq(userModelTable.id, id)).run()
      await routes.POST(request)

      expect(await getReview()).toBeNull()
      expect(row()).toMatchObject({
        group: 'Updated remote group',
        inputModalities: null,
        inputModalitiesExplicit: false,
        maxInputTokens: 64000,
        notes: 'Local note',
        isEnabled: false
      })
      expect(readPreferenceSyncState(database.db, binding).pending[key]).toEqual({
        baseRevision: 2,
        preference: { key, value: { presetModelId: 'gpt-4o', overrides: { maxInputTokens: 64000 } } }
      })
    } finally {
      release()
    }
  })

  const defaultProvider = '1fd08f58-332d-4588-b546-433445dc3c77'
  const defaultModel = `${defaultProvider}::portable`
  const defaultKey = 'chat.default_model_id'
  const portableModel = {
    name: 'Portable',
    capabilities: [],
    supportsStreaming: true,
    contextWindow: null,
    maxInputTokens: null,
    maxOutputTokens: null
  }

  async function receiveDefaultDependencies(cursor: number) {
    await preferences.applyPreferenceSyncPage(binding, cursor, 'dependencies', [
      {
        operationId: 'provider-create',
        revision: 1,
        preference: { key: `provider/${defaultProvider}`, value: { name: 'Portable' } }
      },
      { operationId: 'model-create', revision: 1, preference: { key: `model/${defaultModel}`, value: portableModel } }
    ])
  }

  it.each(['fresh', 'legacy', 'already-linked'] as const)(
    'preserves only actual local model selections at enrollment or resume (%s)',
    async (mode) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
      try {
        new SeedRunner(database.db).runAll([new CherryAiDefaultModelSeeder()])
        clock.mockReturnValue(2_000)
        database.db
          .update(preferenceTable)
          .set({ value: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID })
          .where(eq(preferenceTable.key, 'feature.quick_assistant.model_id'))
          .run()
      } finally {
        clock.mockRestore()
      }
      await preferences._doStop()
      BaseService.resetInstances()
      preferences = new PreferenceService()
      await preferences._doInit()
      if (mode !== 'fresh') {
        database.sqlite.prepare("DELETE FROM app_state WHERE key LIKE 'seed:cherryaiDefaultModel.preference.%'").run()
      }
      preferences.bindPreferenceSync(binding, definitions, mode === 'already-linked' ? undefined : 'self-hosted')
      if (mode === 'already-linked') {
        const journal = readPreferenceSyncState(database.db, binding)
        journal.unassociatedPreferences[defaultKey] = { key: defaultKey, value: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID }
        journal.unassociatedPreferences['feature.quick_assistant.model_id'] = {
          key: 'feature.quick_assistant.model_id',
          value: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID
        }
        writePreferenceSyncState(database.db, journal)
      }
      await receiveDefaultDependencies(0)
      await preferences.applyPreferenceSyncPage(binding, 2, 'seed-defaults', [
        { operationId: 'chat-default', revision: 1, preference: { key: defaultKey, value: defaultModel } },
        {
          operationId: 'quick-default',
          revision: 1,
          preference: { key: 'feature.quick_assistant.model_id', value: defaultModel }
        }
      ])
      if (mode === 'already-linked') {
        expect(readPreferenceSyncState(database.db, binding).conflicts[defaultKey]).toBeDefined()
        preferences.bindPreferenceSync(binding, definitions, 'self-hosted')
      }
      const state = readPreferenceSyncState(database.db, binding)
      expect(state.deferredDefaults[defaultKey]).toEqual({ key: defaultKey, value: defaultModel })
      expect(state.conflicts[defaultKey]).toBeUndefined()
      expect(state.conflicts['feature.quick_assistant.model_id']?.local.value).toBe(CHERRYAI_DEFAULT_UNIQUE_MODEL_ID)
      expect(preferences.get(defaultKey)).toBe(CHERRYAI_DEFAULT_UNIQUE_MODEL_ID)
      enableDefaultLocally()
      await preferences.applyPreferenceSyncPage(binding, 4, 'seed-defaults', [])
      expect(preferences.get(defaultKey)).toBe(defaultModel)
      expect(preferences.get('feature.quick_assistant.model_id')).toBe(CHERRYAI_DEFAULT_UNIQUE_MODEL_ID)
    }
  )

  function enableDefaultLocally() {
    providerService.update(defaultProvider, {
      isEnabled: true,
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://example.invalid' } }
    })
    modelService.update(defaultProvider, 'portable', { isEnabled: true })
  }

  it('publishes a default preset selection with its catalog identity and can explicitly clear it', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'chat.default_model_id'
    const id = createUniqueModelId('openai', 'gpt-4o')
    database.db
      .insert(userProviderTable)
      .values({
        providerId: 'openai',
        presetProviderId: 'openai',
        name: 'OpenAI',
        orderKey: 'a0'
      })
      .run()
    database.db
      .insert(userModelTable)
      .values({
        id,
        providerId: 'openai',
        modelId: 'gpt-4o',
        presetModelId: 'gpt-4o',
        orderKey: 'a0'
      })
      .run()
    await preferences.set(key, id)
    expect(readPreferenceSyncState(database.db, binding).pending[key]).toEqual({
      preference: { key, value: { id, presetModelId: 'gpt-4o' } },
      baseRevision: 0
    })
    await preferences.set(key, null)
    expect(readPreferenceSyncState(database.db, binding).pending[key]?.preference.value).toBeNull()
  })

  it('holds a synced painting fallback until its exact provider has local authorization and a usable image model', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'feature.paintings.default_provider'
    const id = createUniqueModelId('openai', 'gpt-image-1')
    const saved = { key, value: 'openai' } as const
    const localKeys = [{ id: 'local-image-key', key: 'example-key', isEnabled: true }]
    database.db
      .insert(userProviderTable)
      .values({
        providerId: 'openai',
        presetProviderId: 'openai',
        name: 'OpenAI',
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()
    database.db
      .insert(userModelTable)
      .values({
        id,
        providerId: 'openai',
        modelId: 'gpt-image-1',
        presetModelId: 'gpt-image-1',
        isEnabled: false,
        orderKey: 'a0'
      })
      .run()
    await preferences.applyPreferenceSyncPage(binding, 0, 'fallback', [
      { operationId: 'painting-provider', revision: 1, preference: saved }
    ])
    expect(preferences.get(key)).toBe('zhipu')
    expect(readPreferenceSyncState(database.db, binding).deferredReferences).toMatchObject({ [key]: saved })

    database.db.update(userModelTable).set({ isEnabled: true }).where(eq(userModelTable.id, id)).run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'fallback', [])
    expect(preferences.get(key), 'a model without a local API key').toBe('zhipu')

    database.db.update(userModelTable).set({ isEnabled: false }).where(eq(userModelTable.id, id)).run()
    database.db
      .update(userProviderTable)
      .set({ apiKeys: localKeys })
      .where(eq(userProviderTable.providerId, 'openai'))
      .run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'fallback', [])
    expect(preferences.get(key), 'a credential without an enabled image model').toBe('zhipu')

    database.db.update(userModelTable).set({ isEnabled: true }).where(eq(userModelTable.id, id)).run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'fallback', [])
    expect(preferences.get(key)).toBe('openai')
    const journal = readPreferenceSyncState(database.db, binding)
    expect(journal.deferredReferences).toEqual({})
    expect(journal.pending).toEqual({})
    expect(providerService.getApiKeysForRuntime('openai')).toEqual(localKeys)
    expect(preferences.get('feature.paintings.default_model_id')).toBeNull()
  })

  it('does not use a same-ID local provider or its OAuth session for a synced painting fallback', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'feature.paintings.default_provider'
    const providerId = 'ed01f031-7dd1-4e59-b0d7-2807d8a39ab6'
    const id = createUniqueModelId(providerId, 'custom-image')
    const localKeys = [{ id: 'local-image-key', key: 'example-key', isEnabled: true }]
    database.db
      .insert(userProviderTable)
      .values({
        providerId,
        name: 'Local image provider',
        isEnabled: true,
        apiKeys: localKeys,
        endpointConfigs: { 'openai-image-generation': { baseUrl: 'https://images.example.test/v1' } },
        orderKey: 'a0'
      })
      .run()
    database.db
      .insert(userModelTable)
      .values({
        id,
        providerId,
        modelId: 'custom-image',
        name: 'Image generation',
        capabilities: ['image-generation'],
        supportsStreaming: false,
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()
    await preferences.applyPreferenceSyncPage(binding, 0, 'custom-fallback', [
      { operationId: 'custom-fallback', revision: 1, preference: { key, value: providerId } }
    ])
    expect(preferences.get(key), 'same-ID provider without confirmed ownership').toBe('zhipu')

    database.db
      .update(userProviderTable)
      .set({ authConfig: { type: 'oauth', clientId: 'fixture' } })
      .where(eq(userProviderTable.providerId, providerId))
      .run()
    const journal = readPreferenceSyncState(database.db, binding)
    journal.providers[`provider/${providerId}`] = 'linked'
    writePreferenceSyncState(database.db, journal)
    await preferences.applyPreferenceSyncPage(binding, 1, 'custom-fallback', [])
    expect(preferences.get(key), 'OAuth session on a linked provider').toBe('zhipu')

    database.db
      .update(userProviderTable)
      .set({ authConfig: { type: 'api-key' } })
      .where(eq(userProviderTable.providerId, providerId))
      .run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'custom-fallback', [])
    expect(preferences.get(key)).toBe(providerId)
    expect(providerService.getApiKeysForRuntime(providerId)).toEqual(localKeys)
  })

  it('waits for the exact drawing preset and the local provider credential before activating a default', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'feature.paintings.default_model_id'
    const id = createUniqueModelId('openai', 'gpt-image-1')
    database.db
      .insert(userProviderTable)
      .values({
        providerId: 'openai',
        presetProviderId: 'openai',
        name: 'OpenAI',
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()
    database.db
      .insert(userModelTable)
      .values({
        id,
        providerId: 'openai',
        modelId: 'gpt-image-1',
        presetModelId: 'gpt-4o',
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()
    const localKeys = [{ id: 'local-image-key', key: 'example-key', isEnabled: true }]
    const reference = { id, presetModelId: 'gpt-image-1' }
    database.db
      .update(userProviderTable)
      .set({ apiKeys: localKeys })
      .where(eq(userProviderTable.providerId, 'openai'))
      .run()
    await preferences.applyPreferenceSyncPage(binding, 0, 'default-image-model', [
      { operationId: 'default-image-model', revision: 1, preference: { key, value: reference } }
    ])
    expect(preferences.get(key)).toBeNull()
    expect(readPreferenceSyncState(database.db, binding).deferredDefaults[key]?.value).toEqual(reference)

    database.db.update(userModelTable).set({ presetModelId: 'gpt-image-1' }).where(eq(userModelTable.id, id)).run()
    database.db.update(userProviderTable).set({ apiKeys: [] }).where(eq(userProviderTable.providerId, 'openai')).run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'default-image-model', [])
    expect(preferences.get(key)).toBeNull()

    database.db
      .update(userProviderTable)
      .set({ apiKeys: localKeys })
      .where(eq(userProviderTable.providerId, 'openai'))
      .run()
    await preferences.applyPreferenceSyncPage(binding, 1, 'default-image-model', [])
    expect(preferences.get(key)).toBe(id)
    expect(readPreferenceSyncState(database.db, binding).deferredDefaults).toEqual({})
    expect(providerService.getApiKeysForRuntime('openai')).toEqual(localKeys)
  })

  it('activates a deferred default on an empty pull only after its exact dependencies are locally enabled', async () => {
    await preferences.set(defaultKey, 'local::previous')
    await preferences.applyPreferenceSyncPage(binding, 0, 'requested', [
      { operationId: 'default-reference', revision: 1, preference: { key: defaultKey, value: defaultModel } },
      { operationId: 'theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.light } }
    ])
    expect(preferences.get(defaultKey)).toBe('local::previous')
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.light)
    expect(readPreferenceSyncState(database.db, binding).deferredDefaults[defaultKey]?.value).toBe(defaultModel)
    await receiveDefaultDependencies(2)
    expect(preferences.get(defaultKey)).toBe('local::previous')

    modelService.update(defaultProvider, 'portable', { isEnabled: true })
    await preferences.applyPreferenceSyncPage(binding, 4, 'dependencies', [])
    expect(preferences.get(defaultKey)).toBe('local::previous')

    enableDefaultLocally()
    await preferences.applyPreferenceSyncPage(binding, 4, 'dependencies', [])
    expect(preferences.get(defaultKey)).toBe(defaultModel)
    const state = readPreferenceSyncState(database.db, binding)
    expect(state.cursor).toBe(4)
    expect(state.checkpoint).toBe('dependencies')
    expect(state.pending).toEqual({})
    expect(state.deferredDefaults).toEqual({})

    const painting = 'feature.paintings.default_model_id'
    await preferences.applyPreferenceSyncPage(binding, 4, 'painting', [
      { operationId: 'painting-reference', revision: 1, preference: { key: painting, value: defaultModel } }
    ])
    expect(preferences.get(painting)).toBeNull()
    expect(readPreferenceSyncState(database.db, binding).deferredDefaults[painting]?.value).toBe(defaultModel)
  })

  it('keeps the compression-model reference deferred until the provider endpoint and exact model are enabled locally', async () => {
    new PreferenceSeeder().run(database.db)
    const key = 'chat.context_settings.compress.model_id'
    await preferences.applyPreferenceSyncPage(binding, 0, 'compression-model', [
      { operationId: 'compression-model', revision: 1, preference: { key, value: defaultModel } }
    ])
    await receiveDefaultDependencies(1)
    expect(preferences.get(key)).toBeNull()

    enableDefaultLocally()
    await preferences.applyPreferenceSyncPage(binding, 3, 'dependencies', [])
    expect(preferences.get(key)).toBe(defaultModel)
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})
  })

  it('keeps a newer local selection and only publishes an explicit clear of a linked choice', async () => {
    await preferences.applyPreferenceSyncPage(binding, 0, 'requested', [
      { operationId: 'default-reference', revision: 1, preference: { key: defaultKey, value: defaultModel } }
    ])
    await preferences.set(defaultKey, 'device-only::newer')
    await receiveDefaultDependencies(1)
    enableDefaultLocally()
    await preferences.applyPreferenceSyncPage(binding, 3, 'dependencies', [])
    expect(preferences.get(defaultKey)).toBe('device-only::newer')
    expect(readPreferenceSyncState(database.db, binding).pending).toEqual({})

    await preferences.set(defaultKey, defaultModel)
    expect(readPreferenceSyncState(database.db, binding).pending[defaultKey]?.preference.value).toBe(defaultModel)
    await preferences.set(defaultKey, null)
    expect(readPreferenceSyncState(database.db, binding).pending[defaultKey]).toEqual({
      baseRevision: 1,
      preference: { key: defaultKey, value: null }
    })
  })

  describe('Provider and model lifecycle sync', () => {
    const providerRow = (id: string) =>
      database.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, id)).get()
    const modelRow = (id: string) => database.db.select().from(userModelTable).where(eq(userModelTable.id, id)).get()
    const syncState = () => readPreferenceSyncState(database.db, binding)
    const portableModel = (name: string, configuration?: { group?: string; description?: string }) => ({
      name,
      capabilities: [],
      supportsStreaming: true,
      contextWindow: null,
      maxInputTokens: null,
      maxOutputTokens: null,
      ...(configuration ? { configuration } : {})
    })
    const operationIds = new Map<string, string>()
    const resolveOperationId = (label: string) => {
      let id = operationIds.get(label)
      if (!id) {
        id = `30000000-0000-4000-8000-${String(operationIds.size + 1).padStart(12, '0')}`
        operationIds.set(label, id)
      }
      return id
    }
    const freezePending = (key: string, label: string) => {
      const state = syncState()
      const pending = state.pending[key as keyof typeof state.pending]
      if (!pending) throw new Error(`Missing pending sync edit for ${key}`)
      state.frozen = { ...pending, operationId: resolveOperationId(label), body: '{}' }
      delete state.pending[key as keyof typeof state.pending]
      writePreferenceSyncState(database.db, state)
    }
    const acknowledge = async (change: PreferenceSyncChange) => {
      const { cursor } = syncState()
      const operationId = resolveOperationId(change.operationId)
      await preferences.applyPreferenceSyncPage(binding, cursor, `ack-${change.operationId}`, [
        { ...change, operationId }
      ])
    }

    it('keeps ordinary provider deletion reversible and preserves local configuration through restore', async () => {
      const id = '20000000-0000-4000-8000-000000000001'
      const providerKey = `provider/${id}` as const
      const modelId = createUniqueModelId(id, 'kept-model')
      const modelKey = `model/${modelId}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'provider-lifecycle-setup', [
        { operationId: 'provider-setup', revision: 1, preference: { key: providerKey, value: { name: 'Portable' } } },
        { operationId: 'model-setup', revision: 1, preference: { key: modelKey, value: portableModel('kept-model') } }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        const localProvider = {
          apiKeys: [{ id: 'local-key', key: 'local-secret', label: 'Local', isEnabled: true }],
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://local.example.invalid/v1' } },
          defaultChatEndpoint: 'openai-chat-completions' as const,
          providerSettings: { extraHeaders: { 'X-Local-Header': 'local-value' } },
          isEnabled: true
        }
        database.db.update(userProviderTable).set(localProvider).where(eq(userProviderTable.providerId, id)).run()
        database.db
          .update(userModelTable)
          .set({ group: 'Local group', notes: 'Local note', isEnabled: true })
          .where(eq(userModelTable.id, modelId))
          .run()
        const beforeModel = modelRow(modelId)!

        providerService.delete(id)
        expect(providerRow(id)).toMatchObject({
          ...localProvider,
          deletedAt: expect.any(Number),
          deletedRevision: null,
          needsRebind: false,
          isEnabled: false
        })
        expect(modelRow(modelId)).toEqual(beforeModel)
        expect(syncState().pending[providerKey]).toEqual({
          baseRevision: 1,
          preference: { key: providerKey, value: null, action: 'delete' }
        })
        expect(syncState().deletedProviders[providerKey]).toBeUndefined()

        freezePending(providerKey, 'provider-delete-op')
        await acknowledge({
          operationId: 'provider-delete-op',
          revision: 2,
          preference: { key: providerKey, value: null, action: 'delete' }
        })
        let state = syncState()
        expect(state.deletedProviders[providerKey]).toBe(2)
        expect(state.pending[providerKey]).toBeUndefined()
        expect(state.frozen).toBeNull()
        expect(providerRow(id)).toMatchObject({ ...localProvider, deletedAt: expect.any(Number), isEnabled: false })
        expect(modelRow(modelId)).toEqual(beforeModel)

        expect(() => providerService.restore(id, { deletedRevision: 1 })).toThrow(/deletion revision changed/)
        providerService.restore(id, { deletedRevision: 2 })
        state = syncState()
        expect(state.pending[providerKey]).toEqual({
          baseRevision: 2,
          preference: { key: providerKey, value: null, action: 'restore', restoreRevision: 2 }
        })
        expect(providerRow(id)).toMatchObject({
          ...localProvider,
          deletedAt: null,
          deletedRevision: null,
          isEnabled: false,
          needsRebind: false
        })
        expect(modelRow(modelId)).toEqual(beforeModel)

        await expect(
          preferences.applyPreferenceSyncPage(binding, state.cursor, 'stale-provider-restore', [
            {
              operationId: 'stale-provider-restore',
              revision: 3,
              preference: { key: providerKey, value: null, action: 'restore', restoreRevision: 1 }
            }
          ])
        ).rejects.toThrow('does not match the current entity deletion')
        expect(syncState().cursor).toBe(state.cursor)

        freezePending(providerKey, 'provider-restore-op')
        await acknowledge({
          operationId: 'provider-restore-op',
          revision: 3,
          preference: { key: providerKey, value: null, action: 'restore', restoreRevision: 2 }
        })
        state = syncState()
        expect(state.deletedProviders[providerKey]).toBeUndefined()
        expect(state.needsRebindProviders[providerKey]).toBeUndefined()
        expect(state.pending[providerKey]).toBeUndefined()
        expect(state.revisions[providerKey]).toBe(3)
        expect(providerRow(id)).toMatchObject({ ...localProvider, deletedAt: null, isEnabled: false })
        expect(modelRow(modelId)).toEqual(beforeModel)
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it('queues provider purge after an unacknowledged delete and rejects stale restore after purge', async () => {
      const id = '20000000-0000-4000-8000-000000000002'
      const providerKey = `provider/${id}` as const
      const modelId = createUniqueModelId(id, 'dependent-model')
      const modelKey = `model/${modelId}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'provider-purge-setup', [
        { operationId: 'provider-setup', revision: 1, preference: { key: providerKey, value: { name: 'Portable' } } },
        {
          operationId: 'model-setup',
          revision: 1,
          preference: { key: modelKey, value: portableModel('dependent-model') }
        }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        providerService.delete(id)
        providerService.delete(id, { permanent: true })
        expect(providerRow(id)).toBeUndefined()
        expect(modelRow(modelId)).toBeUndefined()
        let state = syncState()
        expect(state.pending[providerKey]).toEqual({
          baseRevision: 1,
          preference: { key: providerKey, value: null, action: 'delete' }
        })
        expect(state.purgeFollowUps[providerKey]).toBe(true)
        expect(state.models[modelKey]).toBe('removed')

        freezePending(providerKey, 'provider-delete-op')
        await acknowledge({
          operationId: 'provider-delete-op',
          revision: 2,
          preference: { key: providerKey, value: null, action: 'delete' }
        })
        state = syncState()
        expect(state.deletedProviders[providerKey]).toBe(2)
        expect(state.purgeFollowUps[providerKey]).toBeUndefined()
        expect(state.pending[providerKey]).toEqual({
          baseRevision: 2,
          preference: { key: providerKey, value: null, action: 'purge' }
        })

        freezePending(providerKey, 'provider-purge-op')
        await acknowledge({
          operationId: 'provider-purge-op',
          revision: 3,
          preference: { key: providerKey, value: null, action: 'purge' }
        })
        state = syncState()
        expect(state.purgedProviders[providerKey]).toBe(3)
        expect(state.deletedProviders[providerKey]).toBeUndefined()
        expect(state.pending[providerKey]).toBeUndefined()
        expect(state.providers[providerKey]).toBe('removed')
        expect(state.models[modelKey]).toBe('removed')

        await expect(
          preferences.applyPreferenceSyncPage(binding, state.cursor, 'stale-provider-restore-after-purge', [
            {
              operationId: 'stale-provider-restore-after-purge',
              revision: 4,
              preference: { key: providerKey, value: null, action: 'restore', restoreRevision: 2 }
            }
          ])
        ).rejects.toThrow('permanently deleted')
        expect(syncState().cursor).toBe(state.cursor)
        expect(providerRow(id)).toBeUndefined()
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it('keeps ordinary model deletion reversible and preserves model configuration through restore', async () => {
      const id = '20000000-0000-4000-8000-000000000003'
      const providerKey = `provider/${id}` as const
      const modelId = createUniqueModelId(id, 'kept-model')
      const modelKey = `model/${modelId}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'model-lifecycle-setup', [
        { operationId: 'provider-setup', revision: 1, preference: { key: providerKey, value: { name: 'Portable' } } },
        { operationId: 'model-setup', revision: 1, preference: { key: modelKey, value: portableModel('kept-model') } }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        const localModel = {
          group: 'Local group',
          notes: 'Local note',
          contextWindow: 12345,
          maxOutputTokens: 678,
          isEnabled: true
        }
        database.db.update(userModelTable).set(localModel).where(eq(userModelTable.id, modelId)).run()

        modelService.delete(id, 'kept-model')
        expect(modelRow(modelId)).toMatchObject({
          ...localModel,
          deletedAt: expect.any(Number),
          deletedRevision: null,
          needsRebind: false,
          isEnabled: false
        })
        expect(syncState().pending[modelKey]).toEqual({
          baseRevision: 1,
          preference: { key: modelKey, value: null, action: 'delete' }
        })
        expect(syncState().deletedModels[modelKey]).toBeUndefined()

        freezePending(modelKey, 'model-delete-op')
        await acknowledge({
          operationId: 'model-delete-op',
          revision: 2,
          preference: { key: modelKey, value: null, action: 'delete' }
        })
        let state = syncState()
        expect(state.deletedModels[modelKey]).toBe(2)
        expect(state.pending[modelKey]).toBeUndefined()
        expect(state.frozen).toBeNull()
        expect(modelRow(modelId)).toMatchObject({ ...localModel, deletedAt: expect.any(Number), isEnabled: false })

        expect(() => modelService.restore(id, 'kept-model', { deletedRevision: 1 })).toThrow(
          /deletion revision changed/
        )
        modelService.restore(id, 'kept-model', { deletedRevision: 2 })
        state = syncState()
        expect(state.pending[modelKey]).toEqual({
          baseRevision: 2,
          preference: { key: modelKey, value: null, action: 'restore', restoreRevision: 2 }
        })
        expect(modelRow(modelId)).toMatchObject({
          ...localModel,
          deletedAt: null,
          deletedRevision: null,
          isEnabled: false,
          needsRebind: false
        })

        await expect(
          preferences.applyPreferenceSyncPage(binding, state.cursor, 'stale-model-restore', [
            {
              operationId: 'stale-model-restore',
              revision: 3,
              preference: { key: modelKey, value: null, action: 'restore', restoreRevision: 1 }
            }
          ])
        ).rejects.toThrow('does not match the current entity deletion')
        expect(syncState().cursor).toBe(state.cursor)

        freezePending(modelKey, 'model-restore-op')
        await acknowledge({
          operationId: 'model-restore-op',
          revision: 3,
          preference: { key: modelKey, value: null, action: 'restore', restoreRevision: 2 }
        })
        state = syncState()
        expect(state.deletedModels[modelKey]).toBeUndefined()
        expect(state.needsRebindModels[modelKey]).toBeUndefined()
        expect(state.pending[modelKey]).toBeUndefined()
        expect(state.revisions[modelKey]).toBe(3)
        expect(modelRow(modelId)).toMatchObject({ ...localModel, deletedAt: null, isEnabled: false })
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it('queues model purge after an unacknowledged delete and rejects stale restore after purge', async () => {
      const id = '20000000-0000-4000-8000-000000000004'
      const providerKey = `provider/${id}` as const
      const modelId = createUniqueModelId(id, 'purged-model')
      const modelKey = `model/${modelId}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'model-purge-setup', [
        { operationId: 'provider-setup', revision: 1, preference: { key: providerKey, value: { name: 'Portable' } } },
        {
          operationId: 'model-setup',
          revision: 1,
          preference: { key: modelKey, value: portableModel('purged-model') }
        }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        modelService.delete(id, 'purged-model')
        modelService.delete(id, 'purged-model', { permanent: true })
        expect(modelRow(modelId)).toBeUndefined()
        let state = syncState()
        expect(state.pending[modelKey]).toEqual({
          baseRevision: 1,
          preference: { key: modelKey, value: null, action: 'delete' }
        })
        expect(state.purgeFollowUps[modelKey]).toBe(true)
        expect(state.models[modelKey]).toBe('removed')

        freezePending(modelKey, 'model-delete-op')
        await acknowledge({
          operationId: 'model-delete-op',
          revision: 2,
          preference: { key: modelKey, value: null, action: 'delete' }
        })
        state = syncState()
        expect(state.deletedModels[modelKey]).toBe(2)
        expect(state.purgeFollowUps[modelKey]).toBeUndefined()
        expect(state.pending[modelKey]).toEqual({
          baseRevision: 2,
          preference: { key: modelKey, value: null, action: 'purge' }
        })

        freezePending(modelKey, 'model-purge-op')
        await acknowledge({
          operationId: 'model-purge-op',
          revision: 3,
          preference: { key: modelKey, value: null, action: 'purge' }
        })
        state = syncState()
        expect(state.purgedModels[modelKey]).toBe(3)
        expect(state.deletedModels[modelKey]).toBeUndefined()
        expect(state.pending[modelKey]).toBeUndefined()
        expect(state.models[modelKey]).toBe('removed')

        await expect(
          preferences.applyPreferenceSyncPage(binding, state.cursor, 'stale-model-restore-after-purge', [
            {
              operationId: 'stale-model-restore-after-purge',
              revision: 4,
              preference: { key: modelKey, value: null, action: 'restore', restoreRevision: 2 }
            }
          ])
        ).rejects.toThrow('permanently deleted')
        expect(syncState().cursor).toBe(state.cursor)
        expect(modelRow(modelId)).toBeUndefined()
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it('requires explicit local rebinding after remote restore before enabling a provider or model', async () => {
      const id = '20000000-0000-4000-8000-000000000005'
      const providerKey = `provider/${id}` as const
      const modelId = createUniqueModelId(id, 'rebind-model')
      const modelKey = `model/${modelId}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'rebind-setup', [
        { operationId: 'provider-setup', revision: 1, preference: { key: providerKey, value: { name: 'Portable' } } },
        {
          operationId: 'model-setup',
          revision: 1,
          preference: { key: modelKey, value: portableModel('rebind-model') }
        }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        await preferences.applyPreferenceSyncPage(binding, 2, 'remote-delete-both', [
          {
            operationId: 'remote-provider-delete',
            revision: 2,
            preference: { key: providerKey, value: null, action: 'delete' }
          },
          {
            operationId: 'remote-model-delete',
            revision: 2,
            preference: { key: modelKey, value: null, action: 'delete' }
          }
        ])
        expect(providerRow(id)).toMatchObject({ deletedRevision: 2, isEnabled: false })
        expect(modelRow(modelId)).toMatchObject({ deletedRevision: 2, isEnabled: false })

        await preferences.applyPreferenceSyncPage(binding, 4, 'remote-restore-both', [
          {
            operationId: 'remote-provider-restore',
            revision: 3,
            preference: { key: providerKey, value: null, action: 'restore', restoreRevision: 2 }
          },
          {
            operationId: 'remote-model-restore',
            revision: 3,
            preference: { key: modelKey, value: null, action: 'restore', restoreRevision: 2 }
          }
        ])
        let state = syncState()
        expect(state.deletedProviders[providerKey]).toBeUndefined()
        expect(state.deletedModels[modelKey]).toBeUndefined()
        expect(state.needsRebindProviders[providerKey]).toBe(true)
        expect(state.needsRebindModels[modelKey]).toBe(true)
        expect(providerRow(id)).toMatchObject({ deletedAt: null, needsRebind: true, isEnabled: false })
        expect(modelRow(modelId)).toMatchObject({ deletedAt: null, needsRebind: true, isEnabled: false })
        expect(isProviderCallable(providerRow(id)!)).toBe(false)

        expect(() => providerService.update(id, { isEnabled: true })).toThrow(
          /requires local credentials or an endpoint/
        )
        expect(() => providerService.update(id, { isEnabled: true, endpointConfigs: {} })).toThrow(
          /requires local credentials or an endpoint/
        )
        providerService.update(id, { endpointConfigs: { 'openai-chat-completions': { baseUrl: ' ' } } })
        expect(providerRow(id)).toMatchObject({ needsRebind: true, isEnabled: false })
        expect(syncState().needsRebindProviders[providerKey]).toBe(true)

        const localKey = { id: 'local-key', key: 'local-secret', label: 'Local', isEnabled: true }
        providerService.replaceApiKeys(id, [localKey])
        expect(syncState().needsRebindProviders[providerKey]).toBeUndefined()
        expect(providerRow(id)).toMatchObject({ apiKeys: [localKey], needsRebind: false, isEnabled: false })
        providerService.update(id, { isEnabled: true })
        expect(providerRow(id)).toMatchObject({ needsRebind: false, isEnabled: true })
        expect(isProviderCallable(providerRow(id)!)).toBe(true)

        expect(modelService.getByKey(id, 'rebind-model')).toMatchObject({ isEnabled: false, needsRebind: true })
        modelService.update(id, 'rebind-model', { isEnabled: true })
        state = syncState()
        expect(state.needsRebindModels[modelKey]).toBeUndefined()
        expect(modelRow(modelId)).toMatchObject({ needsRebind: false, isEnabled: true })
        expect(modelService.getByKey(id, 'rebind-model')).toMatchObject({ isEnabled: true })
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it('reviews and resolves provider lifecycle conflicts without dropping either draft', async () => {
      const conflictRoute = providerHandlers['/providers/:providerId/sync-conflict']
      const getReview = async (providerId: string) => {
        const result = await conflictRoute.GET({ params: { providerId } })
        return (result && 'data' in result ? result.data : result) as {
          version: string
          canResolve: boolean
          changes: Array<{ field: string; local: string | null; remote: string | null }>
        } | null
      }
      const p1 = '21000000-0000-4000-8000-000000000001'
      const p2 = '21000000-0000-4000-8000-000000000002'
      const p3 = '21000000-0000-4000-8000-000000000003'
      const p4 = '21000000-0000-4000-8000-000000000004'
      const k1 = `provider/${p1}` as const
      const k2 = `provider/${p2}` as const
      const k3 = `provider/${p3}` as const
      const k4 = `provider/${p4}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'provider-conflict-setup', [
        { operationId: 'conflict-provider-1', revision: 1, preference: { key: k1, value: { name: 'Initial 1' } } },
        { operationId: 'conflict-provider-2', revision: 1, preference: { key: k2, value: { name: 'Initial 2' } } },
        { operationId: 'conflict-provider-3', revision: 1, preference: { key: k3, value: { name: 'Initial 3' } } },
        { operationId: 'conflict-provider-4', revision: 1, preference: { key: k4, value: { name: 'Initial 4' } } }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      try {
        providerService.delete(p1)
        providerService.update(p2, { name: 'Local 2' })
        providerService.delete(p3)
        providerService.update(p4, { name: 'Local 4' })
        const { cursor } = syncState()
        await preferences.applyPreferenceSyncPage(binding, cursor, 'provider-conflict-remote', [
          {
            operationId: 'remote-conflict-provider-1',
            revision: 2,
            preference: { key: k1, value: { name: 'Remote 1' } }
          },
          {
            operationId: 'remote-conflict-provider-2',
            revision: 2,
            preference: { key: k2, value: null, action: 'delete' }
          },
          {
            operationId: 'remote-conflict-provider-3',
            revision: 2,
            preference: { key: k3, value: { name: 'Remote 3' } }
          },
          {
            operationId: 'remote-conflict-provider-4',
            revision: 2,
            preference: { key: k4, value: null, action: 'delete' }
          }
        ])

        const review1 = await getReview(p1)
        expect(review1).toMatchObject({
          canResolve: true,
          changes: [{ field: 'lifecycle', local: 'delete', remote: 'edited' }]
        })
        const review2 = await getReview(p2)
        expect(review2).toMatchObject({
          canResolve: true,
          changes: [
            { field: 'name', local: 'Local 2', remote: null },
            { field: 'lifecycle', local: 'edited', remote: 'delete' }
          ]
        })
        const review3 = await getReview(p3)
        expect(review3).toMatchObject({
          canResolve: true,
          changes: [{ field: 'lifecycle', local: 'delete', remote: 'edited' }]
        })
        const review4 = await getReview(p4)
        expect(review4).toMatchObject({
          canResolve: true,
          changes: [
            { field: 'name', local: 'Local 4', remote: null },
            { field: 'lifecycle', local: 'edited', remote: 'delete' }
          ]
        })

        await conflictRoute.POST({ params: { providerId: p1 }, body: { version: review1!.version, choice: 'remote' } })
        await conflictRoute.POST({ params: { providerId: p2 }, body: { version: review2!.version, choice: 'local' } })
        await conflictRoute.POST({ params: { providerId: p3 }, body: { version: review3!.version, choice: 'local' } })
        await conflictRoute.POST({ params: { providerId: p4 }, body: { version: review4!.version, choice: 'remote' } })

        let state = syncState()
        expect(providerRow(p1)).toMatchObject({
          name: 'Remote 1',
          deletedAt: null,
          deletedRevision: null,
          needsRebind: false,
          isEnabled: false
        })
        expect(state.pending[k1]).toBeUndefined()
        expect(state.conflicts[k1]).toBeUndefined()
        expect(state.deletedProviders[k1]).toBeUndefined()

        expect(providerRow(p3)).toMatchObject({
          name: 'Initial 3',
          deletedAt: expect.any(Number),
          isEnabled: false
        })
        expect(state.pending[k3]).toEqual({
          baseRevision: 2,
          preference: { key: k3, value: null, action: 'delete' }
        })
        expect(state.conflicts[k3]).toBeUndefined()

        expect(providerRow(p4)).toMatchObject({
          name: 'Local 4',
          deletedAt: expect.any(Number),
          isEnabled: false
        })
        expect(state.deletedProviders[k4]).toBe(2)
        expect(state.conflicts[k4]).toBeUndefined()

        expect(providerRow(p2)).toMatchObject({ name: 'Local 2', deletedAt: null, isEnabled: false })
        expect(state.deletedProviders[k2]).toBe(2)
        expect(state.pending[k2]).toEqual({
          baseRevision: 2,
          preference: { key: k2, value: null, action: 'restore', restoreRevision: 2 }
        })
        expect(state.restoreFollowUps[k2]).toEqual({ key: k2, value: { name: 'Local 2' } })
        expect(state.conflicts[k2]).toBeUndefined()

        freezePending(k2, 'provider-conflict-restore-op')
        await acknowledge({
          operationId: 'provider-conflict-restore-op',
          revision: 3,
          preference: { key: k2, value: null, action: 'restore', restoreRevision: 2 }
        })
        state = syncState()
        expect(state.pending[k2]).toEqual({
          baseRevision: 3,
          preference: { key: k2, value: { name: 'Local 2' } }
        })
        expect(state.restoreFollowUps[k2]).toBeUndefined()
        expect(state.deletedProviders[k2]).toBeUndefined()
        expect(state.needsRebindProviders[k2]).toBeUndefined()
        expect(state.revisions[k2]).toBe(3)
        expect(providerRow(p2)).toMatchObject({ name: 'Local 2', deletedAt: null, isEnabled: false })
      } finally {
        releaseProvider()
      }
    })

    it('reviews and resolves model lifecycle conflicts without dropping either draft', async () => {
      const conflictRoute = modelHandlers['/model-sync-conflicts/:uniqueModelId*']
      const getReview = async (uniqueModelId: ReturnType<typeof createUniqueModelId>) => {
        const result = await conflictRoute.GET({ params: { uniqueModelId } })
        return (result && 'data' in result ? result.data : result) as {
          version: string
          canResolve: boolean
          changes: Array<{ field: string; local: string | null; remote: string | null }>
        } | null
      }
      const providerId = '21000000-0000-4000-8000-000000000011'
      const providerKey = `provider/${providerId}` as const
      const m1 = createUniqueModelId(providerId, 'conflict-a')
      const m2 = createUniqueModelId(providerId, 'conflict-b')
      const k1 = `model/${m1}` as const
      const k2 = `model/${m2}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'model-conflict-setup', [
        {
          operationId: 'model-conflict-provider',
          revision: 1,
          preference: { key: providerKey, value: { name: 'Portable' } }
        },
        { operationId: 'model-conflict-a', revision: 1, preference: { key: k1, value: portableModel('conflict-a') } },
        { operationId: 'model-conflict-b', revision: 1, preference: { key: k2, value: portableModel('conflict-b') } }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        modelService.delete(providerId, 'conflict-a')
        modelService.update(providerId, 'conflict-b', { group: 'Local group' })
        const { cursor } = syncState()
        await preferences.applyPreferenceSyncPage(binding, cursor, 'model-conflict-remote', [
          {
            operationId: 'remote-conflict-model-a',
            revision: 2,
            preference: { key: k1, value: portableModel('Remote A') }
          },
          {
            operationId: 'remote-conflict-model-b',
            revision: 2,
            preference: { key: k2, value: null, action: 'delete' }
          }
        ])

        const review1 = await getReview(m1)
        expect(review1).toMatchObject({
          canResolve: true,
          changes: [{ field: 'lifecycle', local: 'delete', remote: 'edited' }]
        })
        const review2 = await getReview(m2)
        expect(review2).toMatchObject({
          canResolve: true,
          changes: [{ field: 'lifecycle', local: 'edited', remote: 'delete' }]
        })

        await conflictRoute.POST({
          params: { uniqueModelId: m1 },
          body: { version: review1!.version, choice: 'remote' }
        })
        await conflictRoute.POST({
          params: { uniqueModelId: m2 },
          body: { version: review2!.version, choice: 'local' }
        })

        let state = syncState()
        expect(modelRow(m1)).toMatchObject({
          name: 'Remote A',
          deletedAt: null,
          deletedRevision: null,
          needsRebind: false,
          isEnabled: false
        })
        expect(state.pending[k1]).toBeUndefined()
        expect(state.conflicts[k1]).toBeUndefined()
        expect(state.deletedModels[k1]).toBeUndefined()

        expect(modelRow(m2)).toMatchObject({
          name: 'conflict-b',
          group: 'Local group',
          deletedAt: null,
          isEnabled: false
        })
        expect(state.deletedModels[k2]).toBe(2)
        expect(state.pending[k2]).toEqual({
          baseRevision: 2,
          preference: { key: k2, value: null, action: 'restore', restoreRevision: 2 }
        })
        expect(state.restoreFollowUps[k2]).toMatchObject({
          key: k2,
          value: { name: 'conflict-b', configuration: { group: 'Local group' } }
        })
        expect(state.conflicts[k2]).toBeUndefined()

        freezePending(k2, 'model-conflict-restore-op')
        await acknowledge({
          operationId: 'model-conflict-restore-op',
          revision: 3,
          preference: { key: k2, value: null, action: 'restore', restoreRevision: 2 }
        })
        state = syncState()
        expect(state.pending[k2]).toMatchObject({
          baseRevision: 3,
          preference: {
            key: k2,
            value: { name: 'conflict-b', configuration: { group: 'Local group' } }
          }
        })
        expect(state.restoreFollowUps[k2]).toBeUndefined()
        expect(state.deletedModels[k2]).toBeUndefined()
        expect(state.needsRebindModels[k2]).toBeUndefined()
        expect(state.revisions[k2]).toBe(3)
        expect(modelRow(m2)).toMatchObject({ group: 'Local group', deletedAt: null, isEnabled: false })
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it('exposes provider purge conflicts as non-resolvable and keeps the conflict after the row is gone', async () => {
      const conflictRoute = providerHandlers['/providers/:providerId/sync-conflict']
      const getReview = async (providerId: string) => {
        const result = await conflictRoute.GET({ params: { providerId } })
        return (result && 'data' in result ? result.data : result) as {
          version: string
          canResolve: boolean
          changes: Array<{ field: string; local: string | null; remote: string | null }>
        } | null
      }
      const id = '21000000-0000-4000-8000-000000000021'
      const key = `provider/${id}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'provider-purge-conflict-setup', [
        { operationId: 'provider-purge-setup', revision: 1, preference: { key, value: { name: 'Initial' } } }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      try {
        providerService.update(id, { name: 'Local draft' })
        const { cursor } = syncState()
        await preferences.applyPreferenceSyncPage(binding, cursor, 'provider-purge-conflict-delete', [
          {
            operationId: 'remote-provider-purge-delete',
            revision: 2,
            preference: { key, value: null, action: 'delete' }
          }
        ])
        let state = syncState()
        expect(state.conflicts[key]).toBeDefined()
        expect(providerRow(id)).toMatchObject({ name: 'Local draft', deletedAt: null })

        const deleteCursor = state.cursor
        await preferences.applyPreferenceSyncPage(binding, deleteCursor, 'provider-purge-conflict-purge', [
          { operationId: 'remote-provider-purge', revision: 3, preference: { key, value: null, action: 'purge' } }
        ])
        state = syncState()
        expect(providerRow(id)).toBeUndefined()
        expect(state.purgedProviders[key]).toBe(3)
        expect(state.pending[key]).toBeUndefined()
        expect(state.conflicts[key]).toBeDefined()

        const review = await getReview(id)
        expect(review).toMatchObject({
          canResolve: false,
          changes: [
            { field: 'name', local: 'Local draft', remote: null },
            { field: 'lifecycle', local: 'edited', remote: 'purge' }
          ]
        })
        await expect(
          conflictRoute.POST({ params: { providerId: id }, body: { version: review!.version, choice: 'local' } })
        ).rejects.toThrow('The reviewed provider configuration has changed')
        expect(syncState().conflicts[key]).toBeDefined()
        expect(providerRow(id)).toBeUndefined()
      } finally {
        releaseProvider()
      }
    })

    it('exposes model purge conflicts as non-resolvable and keeps the conflict after the row is gone', async () => {
      const conflictRoute = modelHandlers['/model-sync-conflicts/:uniqueModelId*']
      const getReview = async (uniqueModelId: ReturnType<typeof createUniqueModelId>) => {
        const result = await conflictRoute.GET({ params: { uniqueModelId } })
        return (result && 'data' in result ? result.data : result) as {
          version: string
          canResolve: boolean
          changes: Array<{ field: string; local: string | null; remote: string | null }>
        } | null
      }
      const providerId = '21000000-0000-4000-8000-000000000022'
      const providerKey = `provider/${providerId}` as const
      const modelId = createUniqueModelId(providerId, 'purge-conflict')
      const key = `model/${modelId}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'model-purge-conflict-setup', [
        {
          operationId: 'model-purge-provider',
          revision: 1,
          preference: { key: providerKey, value: { name: 'Portable' } }
        },
        { operationId: 'model-purge-setup', revision: 1, preference: { key, value: portableModel('purge-conflict') } }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        modelService.update(providerId, 'purge-conflict', { group: 'Local group' })
        const { cursor } = syncState()
        await preferences.applyPreferenceSyncPage(binding, cursor, 'model-purge-conflict-delete', [
          { operationId: 'remote-model-purge-delete', revision: 2, preference: { key, value: null, action: 'delete' } }
        ])
        let state = syncState()
        expect(state.conflicts[key]).toBeDefined()
        expect(modelRow(modelId)).toMatchObject({ group: 'Local group', deletedAt: null })

        await preferences.applyPreferenceSyncPage(binding, state.cursor, 'model-purge-conflict-purge', [
          { operationId: 'remote-model-purge', revision: 3, preference: { key, value: null, action: 'purge' } }
        ])
        state = syncState()
        expect(modelRow(modelId)).toBeUndefined()
        expect(state.purgedModels[key]).toBe(3)
        expect(state.pending[key]).toBeUndefined()
        expect(state.conflicts[key]).toBeDefined()

        const review = await getReview(modelId)
        expect(review).toMatchObject({
          canResolve: false,
          changes: [{ field: 'lifecycle', local: 'edited', remote: 'purge' }]
        })
        await expect(
          conflictRoute.POST({
            params: { uniqueModelId: modelId },
            body: { version: review!.version, choice: 'local' }
          })
        ).rejects.toThrow('The reviewed model configuration has changed')
        expect(syncState().conflicts[key]).toBeDefined()
        expect(modelRow(modelId)).toBeUndefined()
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it('purges active provider models, pins, plugin state and sessions when remote purge wins over a pending restore', async () => {
      const providerId = '21000000-0000-4000-8000-000000000031'
      const providerKey = `provider/${providerId}` as const
      const draftModelId = createUniqueModelId(providerId, 'draft-model')
      const reboundModelId = createUniqueModelId(providerId, 'rebound-model')
      const draftKey = `model/${draftModelId}` as const
      const reboundKey = `model/${reboundModelId}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'remote-purge-setup', [
        {
          operationId: 'remote-purge-provider',
          revision: 1,
          preference: { key: providerKey, value: { name: 'Portable' } }
        },
        {
          operationId: 'remote-purge-draft-model',
          revision: 1,
          preference: { key: draftKey, value: portableModel('draft-model') }
        },
        {
          operationId: 'remote-purge-rebound-model',
          revision: 1,
          preference: { key: reboundKey, value: portableModel('rebound-model') }
        }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        modelService.update(providerId, 'draft-model', { group: 'Local group' })
        let state = syncState()
        await preferences.applyPreferenceSyncPage(binding, state.cursor, 'remote-purge-model-edit', [
          {
            operationId: 'remote-model-edit',
            revision: 2,
            preference: { key: draftKey, value: portableModel('draft-model', { group: 'Remote group' }) }
          }
        ])
        state = syncState()
        await preferences.applyPreferenceSyncPage(binding, state.cursor, 'remote-purge-model-delete', [
          {
            operationId: 'remote-rebound-delete',
            revision: 2,
            preference: { key: reboundKey, value: null, action: 'delete' }
          }
        ])
        state = syncState()
        await preferences.applyPreferenceSyncPage(binding, state.cursor, 'remote-purge-model-restore', [
          {
            operationId: 'remote-rebound-restore',
            revision: 3,
            preference: { key: reboundKey, value: null, action: 'restore', restoreRevision: 2 }
          }
        ])
        state = syncState()
        expect(state.conflicts[draftKey]).toBeDefined()
        expect(state.needsRebindModels[reboundKey]).toBe(true)
        expect(modelRow(draftModelId)).toMatchObject({ group: 'Local group', deletedAt: null })
        expect(modelRow(reboundModelId)).toMatchObject({ deletedAt: null, needsRebind: true, isEnabled: false })

        providerService.delete(providerId)
        freezePending(providerKey, 'remote-purge-local-delete')
        await acknowledge({
          operationId: 'remote-purge-local-delete',
          revision: 2,
          preference: { key: providerKey, value: null, action: 'delete' }
        })
        providerService.restore(providerId, { deletedRevision: 2 })
        state = syncState()
        expect(state.pending[providerKey]).toEqual({
          baseRevision: 2,
          preference: { key: providerKey, value: null, action: 'restore', restoreRevision: 2 }
        })
        expect(providerRow(providerId)).toMatchObject({ deletedAt: null, isEnabled: false })

        database.db
          .insert(fileEntryTable)
          .values({
            id: 'remote-purge-logo-file',
            origin: 'internal',
            name: 'logo',
            ext: 'png',
            size: 1,
            contentHash: 'logo-hash'
          })
          .run()
        database.db
          .insert(providerLogoFileRefTable)
          .values({ id: 'remote-purge-logo-ref', fileEntryId: 'remote-purge-logo-file', sourceId: providerId })
          .run()
        database.db.insert(pinTable).values({ entityType: 'model', entityId: draftModelId, orderKey: 'a0' }).run()
        database.db.insert(pluginTable).values({ id: 'plugin-a', source: 'builtin' }).run()
        database.db
          .insert(pluginEntityStateTable)
          .values({
            pluginId: 'plugin-a',
            entityType: 'model',
            entityId: draftModelId,
            namespace: 'state',
            key: 'lastUsed',
            valueJson: '1'
          })
          .run()
        database.db
          .insert(agentWorkspaceTable)
          .values({
            id: 'remote-purge-workspace',
            name: 'Workspace',
            path: '/tmp/remote-purge-workspace',
            orderKey: 'a0'
          })
          .run()
        database.db
          .insert(agentSessionTable)
          .values({
            id: 'remote-purge-session',
            name: 'Session',
            workspaceId: 'remote-purge-workspace',
            model: draftModelId,
            localModel: { kind: 'cherry', modelId: draftModelId },
            orderKey: 'a0'
          })
          .run()

        const purgeCursor = syncState().cursor
        await preferences.applyPreferenceSyncPage(binding, purgeCursor, 'remote-provider-purge', [
          {
            operationId: 'remote-provider-purge-op',
            revision: 3,
            preference: { key: providerKey, value: null, action: 'purge' }
          }
        ])
        state = syncState()
        expect(providerRow(providerId)).toBeUndefined()
        expect(modelRow(draftModelId)).toBeUndefined()
        expect(modelRow(reboundModelId)).toBeUndefined()
        expect(state.pending[providerKey]).toBeUndefined()
        expect(state.conflicts[providerKey]).toBeUndefined()
        expect(state.conflicts[draftKey]).toBeUndefined()
        expect(state.needsRebindModels[reboundKey]).toBeUndefined()
        expect(state.deletedProviders[providerKey]).toBeUndefined()
        expect(state.purgedProviders[providerKey]).toBe(3)
        expect(state.providers[providerKey]).toBe('removed')
        expect(state.models[draftKey]).toBe('removed')
        expect(state.models[reboundKey]).toBe('removed')
        expect(state.purgedModels[draftKey]).toBe(2)
        expect(state.purgedModels[reboundKey]).toBe(3)
        expect(database.db.select().from(pinTable).where(eq(pinTable.entityId, draftModelId)).get()).toBeUndefined()
        expect(
          database.db
            .select()
            .from(pluginEntityStateTable)
            .where(eq(pluginEntityStateTable.entityId, draftModelId))
            .get()
        ).toBeUndefined()
        expect(
          database.db
            .select()
            .from(providerLogoFileRefTable)
            .where(eq(providerLogoFileRefTable.sourceId, providerId))
            .get()
        ).toBeUndefined()
        expect(
          database.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'remote-purge-session')).get()
        ).toMatchObject({ model: null, localModel: null })
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it('leaves same-ID unbound provider and model data untouched by remote lifecycle records', async () => {
      const collisionProviderId = '21000000-0000-4000-8000-000000000041'
      const purgedProviderId = '21000000-0000-4000-8000-000000000042'
      const linkedProviderId = '21000000-0000-4000-8000-000000000043'
      const collisionKey = `provider/${collisionProviderId}` as const
      const purgedProviderKey = `provider/${purgedProviderId}` as const
      const linkedProviderKey = `provider/${linkedProviderId}` as const
      const sameModelId = createUniqueModelId(linkedProviderId, 'same-model')
      const purgedModelId = createUniqueModelId(linkedProviderId, 'purged-model')
      const sameModelKey = `model/${sameModelId}` as const
      const purgedModelKey = `model/${purgedModelId}` as const
      database.db
        .insert(userProviderTable)
        .values([
          {
            providerId: collisionProviderId,
            name: 'Local collision',
            orderKey: 'a0',
            isEnabled: true,
            apiKeys: [{ id: 'collision-key', key: 'collision-secret', isEnabled: true }],
            endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://collision.example.invalid/v1' } },
            providerSettings: { extraHeaders: { 'X-Collision': 'kept' } }
          },
          {
            providerId: purgedProviderId,
            name: 'Local purge collision',
            orderKey: 'a1',
            isEnabled: true,
            apiKeys: [{ id: 'purge-key', key: 'purge-secret', isEnabled: true }]
          }
        ])
        .run()
      database.db
        .insert(userModelTable)
        .values({
          id: createUniqueModelId(collisionProviderId, 'local-child'),
          providerId: collisionProviderId,
          modelId: 'local-child',
          name: 'Local child',
          capabilities: [],
          supportsStreaming: true,
          orderKey: 'a0',
          isEnabled: true,
          group: 'Local child group'
        })
        .run()

      await preferences.applyPreferenceSyncPage(binding, 0, 'unbound-provider-setup', [
        {
          operationId: 'unbound-provider-collision',
          revision: 1,
          preference: { key: collisionKey, value: { name: 'Remote collision' } }
        },
        {
          operationId: 'unbound-provider-purge',
          revision: 1,
          preference: { key: purgedProviderKey, value: { name: 'Remote purge collision' } }
        },
        {
          operationId: 'unbound-provider-linked',
          revision: 1,
          preference: { key: linkedProviderKey, value: { name: 'Remote linked' } }
        }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        database.db
          .insert(userModelTable)
          .values([
            {
              id: sameModelId,
              providerId: linkedProviderId,
              modelId: 'same-model',
              name: 'Local same model',
              capabilities: [],
              supportsStreaming: true,
              orderKey: 'a0',
              isEnabled: true,
              group: 'Local group'
            },
            {
              id: purgedModelId,
              providerId: linkedProviderId,
              modelId: 'purged-model',
              name: 'Local purged model',
              capabilities: [],
              supportsStreaming: true,
              orderKey: 'a1',
              isEnabled: true,
              group: 'Local purge group'
            }
          ])
          .run()
        const beforeCollisionProvider = providerRow(collisionProviderId)!
        const beforePurgedProvider = providerRow(purgedProviderId)!
        const beforeSameModel = modelRow(sameModelId)!
        const beforePurgedModel = modelRow(purgedModelId)!

        await preferences.applyPreferenceSyncPage(binding, syncState().cursor, 'unbound-model-setup', [
          {
            operationId: 'unbound-model-same',
            revision: 1,
            preference: { key: sameModelKey, value: portableModel('Remote same') }
          },
          {
            operationId: 'unbound-model-purged',
            revision: 1,
            preference: { key: purgedModelKey, value: portableModel('Remote purged') }
          }
        ])
        let state = syncState()
        expect(state.heldProviders[collisionKey]).toEqual({ key: collisionKey, value: { name: 'Remote collision' } })
        expect(state.heldProviders[purgedProviderKey]).toEqual({
          key: purgedProviderKey,
          value: { name: 'Remote purge collision' }
        })
        expect(state.heldModels[sameModelKey]).toMatchObject({ value: { name: 'Remote same' } })
        expect(state.heldModels[purgedModelKey]).toMatchObject({ value: { name: 'Remote purged' } })
        expect(providerRow(collisionProviderId)).toEqual(beforeCollisionProvider)
        expect(providerRow(purgedProviderId)).toEqual(beforePurgedProvider)
        expect(modelRow(sameModelId)).toEqual(beforeSameModel)
        expect(modelRow(purgedModelId)).toEqual(beforePurgedModel)

        await preferences.applyPreferenceSyncPage(binding, state.cursor, 'unbound-lifecycle-delete', [
          {
            operationId: 'unbound-delete-collision',
            revision: 2,
            preference: { key: collisionKey, value: null, action: 'delete' }
          },
          {
            operationId: 'unbound-delete-purged',
            revision: 2,
            preference: { key: purgedProviderKey, value: null, action: 'delete' }
          },
          {
            operationId: 'unbound-delete-same-model',
            revision: 2,
            preference: { key: sameModelKey, value: null, action: 'delete' }
          },
          {
            operationId: 'unbound-delete-purged-model',
            revision: 2,
            preference: { key: purgedModelKey, value: null, action: 'delete' }
          }
        ])
        state = syncState()
        await preferences.applyPreferenceSyncPage(binding, state.cursor, 'unbound-lifecycle-finalize', [
          {
            operationId: 'unbound-restore-collision',
            revision: 3,
            preference: { key: collisionKey, value: null, action: 'restore', restoreRevision: 2 }
          },
          {
            operationId: 'unbound-purge-provider',
            revision: 3,
            preference: { key: purgedProviderKey, value: null, action: 'purge' }
          },
          {
            operationId: 'unbound-restore-same-model',
            revision: 3,
            preference: { key: sameModelKey, value: null, action: 'restore', restoreRevision: 2 }
          },
          {
            operationId: 'unbound-purge-model',
            revision: 3,
            preference: { key: purgedModelKey, value: null, action: 'purge' }
          }
        ])
        state = syncState()
        expect(providerRow(collisionProviderId)).toEqual(beforeCollisionProvider)
        expect(providerRow(purgedProviderId)).toEqual(beforePurgedProvider)
        expect(modelRow(sameModelId)).toEqual(beforeSameModel)
        expect(modelRow(purgedModelId)).toEqual(beforePurgedModel)
        expect(
          database.db.select().from(userModelTable).where(eq(userModelTable.providerId, collisionProviderId)).all()
        ).toEqual([
          expect.objectContaining({
            name: 'Local child',
            group: 'Local child group',
            isEnabled: true,
            deletedAt: null
          })
        ])
        expect(state.providers[collisionKey]).toBeUndefined()
        expect(state.providers[purgedProviderKey]).toBeUndefined()
        expect(state.providers[linkedProviderKey]).toBe('linked')
        expect(state.models[sameModelKey]).toBeUndefined()
        expect(state.models[purgedModelKey]).toBeUndefined()
        expect(state.heldProviders[collisionKey]).toBeDefined()
        expect(state.heldProviders[purgedProviderKey]).toBeUndefined()
        expect(state.heldModels[sameModelKey]).toBeDefined()
        expect(state.heldModels[purgedModelKey]).toBeUndefined()
        expect(state.deletedProviders[collisionKey]).toBeUndefined()
        expect(state.deletedProviders[purgedProviderKey]).toBeUndefined()
        expect(state.purgedProviders[purgedProviderKey]).toBe(3)
        expect(state.needsRebindProviders[collisionKey]).toBe(true)
        expect(state.deletedModels[sameModelKey]).toBeUndefined()
        expect(state.deletedModels[purgedModelKey]).toBeUndefined()
        expect(state.purgedModels[purgedModelKey]).toBe(3)
        expect(state.needsRebindModels[sameModelKey]).toBe(true)
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it('does not attach a restored shared model to a private same-ID Provider', async () => {
      const id = '21000000-0000-4000-8000-000000000069'
      const providerKey = `provider/${id}` as const
      const uniqueId = createUniqueModelId(id, 'restored-child')
      const modelKey = `model/${uniqueId}` as const
      const value = portableModel('Shared child', { description: 'Confirmed remote description' })
      const apiKeys = [{ id: 'local-only', key: 'fixture-key', isEnabled: true }]
      database.db
        .insert(userProviderTable)
        .values({
          providerId: id,
          name: 'Private Provider',
          apiKeys,
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://private.example.invalid/v1' } },
          isEnabled: true,
          orderKey: 'a0'
        })
        .run()
      const privateProvider = providerRow(id)
      await preferences.applyPreferenceSyncPage(binding, 0, 'provider-collision', [
        {
          operationId: 'shared-provider',
          revision: 1,
          preference: { key: providerKey, value: { name: 'Shared Provider' } }
        },
        { operationId: 'child-created', revision: 1, preference: { key: modelKey, value } }
      ])
      await preferences.applyPreferenceSyncPage(binding, 2, 'child-deleted', [
        {
          operationId: 'child-deleted',
          revision: 2,
          schemaVersion: 14,
          preference: { key: modelKey, value: null, action: 'delete' }
        }
      ])
      await preferences.applyPreferenceSyncPage(binding, 3, 'child-restored', [
        {
          operationId: 'child-restored',
          revision: 3,
          schemaVersion: 14,
          preference: { key: modelKey, value: null, action: 'restore', restoreRevision: 2 }
        },
        { operationId: 'normal-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } }
      ])

      expect(providerRow(id)).toEqual(privateProvider)
      expect(modelRow(uniqueId)).toBeUndefined()
      expect(modelService.getSyncConflict(uniqueId)).toBeNull()
      expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
      const state = syncState()
      expect(state.models[modelKey]).toBeUndefined()
      expect(state.deferredModels[modelKey]).toMatchObject({ key: modelKey, value })
      expect(state.deferredModelRestores[modelKey]).toBe(2)
      expect(getPreferenceSyncWorkCounts(state).pendingApplicationCount).toBe(1)
      expect(state.revisions[modelKey]).toBe(3)
      expect(state.cursor).toBe(5)
      expect(state.pending).toEqual({})

      // The blocked restore remains pending across another pull.
      await preferences.applyPreferenceSyncPage(binding, 5, 'child-restored', [])
      expect(modelRow(uniqueId)).toBeUndefined()
      expect(syncState().deferredModelRestores[modelKey]).toBe(2)

      await preferences.applyPreferenceSyncPage(binding, 5, 'discard-deferred-restore', [
        {
          operationId: 'deleted-again',
          revision: 4,
          schemaVersion: 14,
          preference: { key: modelKey, value: null, action: 'delete' }
        }
      ])
      expect(syncState().deferredModelRestores[modelKey]).toBeUndefined()
      expect(syncState().deferredModels[modelKey]).toMatchObject({ key: modelKey, value })
      expect(getPreferenceSyncWorkCounts(syncState()).pendingApplicationCount).toBe(0)
      database.db
        .insert(appStateTable)
        .values({
          key: 'sync.deferred-model-restores.v1',
          value: { binding, restores: { [modelKey]: 2 } }
        })
        .run()
      expect(syncState().deferredModelRestores[modelKey]).toBeUndefined()
      await preferences.applyPreferenceSyncPage(binding, 6, 'purge-while-held', [
        {
          operationId: 'purged-while-held',
          revision: 5,
          schemaVersion: 14,
          preference: { key: modelKey, value: null, action: 'purge' }
        }
      ])
      expect(syncState().deferredModels[modelKey]).toBeUndefined()
      expect(syncState().purgedModels[modelKey]).toBe(5)
      expect(modelRow(uniqueId)).toBeUndefined()
      expect(providerRow(id)).toEqual(privateProvider)
    })

    it('retains the shared Provider name when creation, archive and restore arrive together', async () => {
      const sharedId = '21000000-0000-4000-8000-000000000071'
      const occupiedId = '21000000-0000-4000-8000-000000000072'
      const apiKeys = [{ id: 'local-only', key: 'fixture-key', isEnabled: true }]
      database.db
        .insert(userProviderTable)
        .values({ providerId: occupiedId, name: 'Private Provider', apiKeys, isEnabled: true, orderKey: 'a0' })
        .run()
      const changes = [sharedId, occupiedId].flatMap((id): PreferenceSyncChange[] => {
        const key = `provider/${id}` as const
        return [
          { operationId: id + '-create', revision: 1, preference: { key, value: { name: 'Shared Provider' } } },
          { operationId: id + '-archive', revision: 2, preference: { key, value: null, action: 'delete' } },
          {
            operationId: id + '-restore',
            revision: 3,
            preference: { key, value: null, action: 'restore', restoreRevision: 2 }
          }
        ]
      })
      await preferences.applyPreferenceSyncPage(binding, 0, 'provider-same-page-restore', changes)

      expect(providerRow(sharedId)).toMatchObject({
        name: 'Shared Provider',
        isEnabled: false,
        deletedAt: null,
        needsRebind: true
      })
      expect(providerRow(occupiedId)).toMatchObject({ name: 'Private Provider', apiKeys, isEnabled: true })
      expect(syncState().heldProviders[`provider/${occupiedId}`]?.value.name).toBe('Shared Provider')
      expect(syncState().pending).toEqual({})
    })

    it('keeps a private Provider and its model while editing the synchronized copies under their original shared IDs', async () => {
      const id = '21000000-0000-4000-8000-000000000077'
      const modelId = 'shared-upstream-id'
      const privateModel = createUniqueModelId(id, modelId)
      const providerKey = `provider/${id}` as const
      const modelKey = `model/${privateModel}` as const
      const keys = [{ id: 'local-only', key: 'fixture-key', isEnabled: true }]
      providerService.create({
        providerId: id,
        name: 'Private connection',
        apiKeys: keys,
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://private.example.invalid/v1' } }
      })
      modelService.create([{ dto: { providerId: id, modelId, name: 'Private model' } }])
      await preferences.set('chat.default_model_id', privateModel)
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        await preferences.applyPreferenceSyncPage(binding, 0, 'provider-identity-collision', [
          {
            operationId: 'shared-provider',
            revision: 1,
            preference: { key: providerKey, value: { name: 'Shared connection' } }
          },
          {
            operationId: 'shared-model',
            revision: 1,
            preference: { key: modelKey, value: portableModel('Shared model') }
          },
          {
            operationId: 'shared-address',
            revision: 1,
            preference: {
              key: `provider_endpoint/${id}/openai-chat-completions`,
              value: 'https://shared.example.invalid/v1'
            }
          }
        ])
        const review = providerService.getSyncConflict(id)!
        expect(review).toMatchObject({
          identityConflict: true,
          changes: [{ field: 'name', local: 'Private connection', remote: 'Shared connection' }]
        })
        providerService.update(id, { name: 'Updated private connection' })
        expect(() => providerService.keepBothSyncProviders(id, review.version)).toThrow(/reviewed provider/)

        const active = providerService.getSyncConflict(id)!
        providerService.resolveSyncConflict(id, { choice: 'both', version: active.version })
        const copyId = syncState().providerAliases[id]!
        for (const key of ['sync.preferences.v1', 'sync.preferences.with-definition-aliases.v1']) {
          expect(database.db.select().from(appStateTable).where(eq(appStateTable.key, key)).get()?.value).toMatchObject(
            {
              backupRestore: {},
              pending: {},
              cursor: 0
            }
          )
        }
        const copyModel = createUniqueModelId(copyId, modelId)
        expect(copyId).not.toBe(id)
        expect(providerRow(id)).toMatchObject({ apiKeys: keys, name: 'Updated private connection' })
        expect(providerRow(copyId)).toMatchObject({
          name: 'Shared connection',
          apiKeys: [],
          endpointConfigs: null,
          isEnabled: false
        })
        expect(modelRow(privateModel)?.name).toBe('Private model')
        expect(modelRow(copyModel)).toMatchObject({
          providerId: copyId,
          modelId,
          name: 'Shared model',
          isEnabled: false
        })
        expect(preferences.get('chat.default_model_id')).toBe(privateModel)
        expect(providerService.listEndpointReviews(id)).toEqual([])
        expect(providerService.listEndpointReviews(copyId)).toMatchObject([
          { baseUrl: 'https://shared.example.invalid/v1' }
        ])
        expect(syncState().pending).toEqual({})

        providerService.update(id, { name: 'Private after confirmation' })
        modelService.update(id, modelId, { name: 'Private after confirmation' })
        expect(syncState().pending).toEqual({})
        providerService.update(copyId, { name: 'Shared edited on this device' })
        modelService.update(copyId, modelId, { name: 'Shared model edited on this device' })
        expect(syncState().pending[providerKey]).toMatchObject({
          baseRevision: 1,
          preference: { key: providerKey, value: { name: 'Shared edited on this device' } }
        })
        expect(syncState().pending[modelKey]).toMatchObject({
          baseRevision: 1,
          preference: { key: modelKey, value: { name: 'Shared model edited on this device' } }
        })
        const providerEdit = syncState().pending[providerKey]!.preference
        const modelEdit = syncState().pending[modelKey]!.preference
        freezePending(providerKey, 'provider-alias-edit')
        await acknowledge({ operationId: 'provider-alias-edit', revision: 2, preference: providerEdit })
        freezePending(modelKey, 'model-alias-edit')
        await acknowledge({ operationId: 'model-alias-edit', revision: 2, preference: modelEdit })
        await preferences.applyPreferenceSyncPage(binding, syncState().cursor, 'archive-alias-parent', [
          {
            operationId: 'archive-alias-parent',
            revision: 3,
            preference: { key: providerKey, value: null, action: 'delete' }
          }
        ])
        expect(providerRow(id)).toMatchObject({ deletedAt: null, name: 'Private after confirmation', apiKeys: keys })
        expect(providerRow(copyId)?.deletedAt).toEqual(expect.any(Number))
        await preferences.applyPreferenceSyncPage(binding, syncState().cursor, 'restore-alias-parent', [
          {
            operationId: 'restore-alias-parent',
            revision: 4,
            preference: { key: providerKey, value: null, action: 'restore', restoreRevision: 3 }
          }
        ])
        expect(providerRow(copyId)).toMatchObject({ deletedAt: null, needsRebind: true, isEnabled: false })
        expect(modelRow(privateModel)?.name).toBe('Private after confirmation')
        expect(modelRow(copyModel)?.name).toBe('Shared model edited on this device')
        expect(syncState().pending).toEqual({})
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it.each(['local', 'remote'] as const)(
      'resolves models with the same upstream ID under a linked Provider, choosing %s and retaining the other configuration',
      async (choice) => {
        const providerId = '21000000-0000-4000-8000-000000000078'
        const modelId = 'same-upstream-model'
        const id = createUniqueModelId(providerId, modelId)
        const providerKey = `provider/${providerId}` as const
        const key = `model/${id}` as const
        await preferences.applyPreferenceSyncPage(binding, 0, 'model-identity-provider', [
          {
            operationId: 'remote-provider',
            revision: 1,
            preference: { key: providerKey, value: { name: 'Shared Provider' } }
          }
        ])
        modelService.create([{ dto: { providerId, modelId, name: 'Local config', description: 'Local description' } }])
        await preferences.set('chat.default_model_id', id)
        const release = modelService.bindModelSync(binding)
        try {
          await preferences.applyPreferenceSyncPage(binding, 1, 'initial-model-conflict', [
            {
              operationId: 'remote-model',
              revision: 1,
              preference: { key, value: portableModel('Shared config', { description: 'Shared description' }) }
            }
          ])
          const stale = modelService.getSyncConflict(id)!
          expect(stale).toMatchObject({
            identityConflict: true,
            changes: expect.arrayContaining([{ field: 'name', local: 'Local config', remote: 'Shared config' }])
          })
          modelService.update(providerId, modelId, { name: 'Latest local config' })
          expect(() => modelService.resolveSyncConflict(id, { choice, version: stale.version })).toThrow(
            /reviewed model/
          )
          expect(modelRow(id)?.name).toBe('Latest local config')
          expect(syncState().pending[key]).toBeUndefined()

          const review = modelService.getSyncConflict(id)!
          modelService.resolveSyncConflict(id, { choice, version: review.version })
          const expectedName = choice === 'local' ? 'Latest local config' : 'Shared config'
          const savedName = choice === 'local' ? 'Shared config' : 'Latest local config'
          expect(modelRow(id)).toMatchObject({ id, providerId, modelId, name: expectedName })
          expect(preferences.get('chat.default_model_id')).toBe(id)
          expect(syncState()).toMatchObject({ models: { [key]: 'linked' } })
          expect(syncState().heldModels[key]).toBeUndefined()
          if (choice === 'local') {
            const update = syncState().pending[key]!.preference
            expect(syncState().pending[key]).toMatchObject({
              baseRevision: 1,
              preference: { value: { name: expectedName } }
            })
            freezePending(key, 'confirm-model-identity-local')
            await acknowledge({ operationId: 'confirm-model-identity-local', revision: 2, preference: update })
          } else {
            expect(syncState().pending[key]).toBeUndefined()
          }
          const saved = modelService.getSyncConflict(id)!
          expect(saved).toMatchObject({
            savedConfiguration: true,
            changes: expect.arrayContaining([{ field: 'name', local: expectedName, remote: savedName }])
          })
          modelService.resolveSyncConflict(id, { choice: 'recover', version: saved.version })
          expect(modelRow(id)).toMatchObject({ id, providerId, modelId, name: savedName })
          expect(syncState().pending[key]?.preference.value).toMatchObject({ name: savedName })
          expect(preferences.get('chat.default_model_id')).toBe(id)
        } finally {
          release()
        }
      }
    )

    it.each(['restore', 'purge'] as const)(
      'can %s a private same-ID model without taking ownership of the remotely archived identity',
      async (choice) => {
        const providerId = '21000000-0000-4000-8000-000000000079'
        const modelId = 'private-before-sync'
        const id = createUniqueModelId(providerId, modelId)
        const key = `model/${id}` as const
        await preferences.applyPreferenceSyncPage(binding, 0, 'provider-for-model-identity', [
          {
            operationId: 'provider-for-model-identity',
            revision: 1,
            preference: { key: `provider/${providerId}`, value: { name: 'Shared Provider' } }
          }
        ])
        modelService.create([{ dto: { providerId, modelId, name: 'Private model' } }])
        modelService.delete(providerId, modelId)
        const release = modelService.bindModelSync(binding)
        try {
          await preferences.applyPreferenceSyncPage(binding, 1, 'shared-model-archived', [
            {
              operationId: 'different-shared-model',
              revision: 1,
              preference: { key, value: portableModel('Shared model') }
            },
            { operationId: 'archive-shared-model', revision: 2, preference: { key, value: null, action: 'delete' } }
          ])
          if (choice === 'restore') {
            await preferences.applyPreferenceSyncPage(binding, 3, 'shared-model-purged', [
              { operationId: 'purge-shared-model', revision: 3, preference: { key, value: null, action: 'purge' } }
            ])
            modelService.restore(providerId, modelId)
            expect(modelRow(id)).toMatchObject({ deletedAt: null, name: 'Private model' })
            expect(syncState().purgedModels[key]).toBe(3)
          } else {
            modelService.delete(providerId, modelId, { permanent: true })
            expect(modelRow(id)).toBeUndefined()
            expect(syncState().deletedModels[key]).toBe(2)
          }
          expect(syncState().models[key]).toBeUndefined()
          expect(syncState().pending[key]).toBeUndefined()
        } finally {
          release()
        }
      }
    )

    it('applies a restored Provider rename in the same page after restoring its local row', async () => {
      const id = '21000000-0000-4000-8000-000000000073'
      const key = `provider/${id}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'initial-provider-archive', [
        { operationId: 'provider-create', revision: 1, preference: { key, value: { name: 'Before archive' } } }
      ])
      await preferences.applyPreferenceSyncPage(binding, 1, 'provider-archived', [
        { operationId: 'provider-archive', revision: 2, preference: { key, value: null, action: 'delete' } }
      ])
      expect(providerRow(id)?.deletedAt).not.toBeNull()
      await preferences.applyPreferenceSyncPage(binding, 2, 'provider-restore-and-rename', [
        {
          operationId: 'provider-restore',
          revision: 3,
          preference: { key, value: null, action: 'restore', restoreRevision: 2 }
        },
        { operationId: 'provider-rename', revision: 4, preference: { key, value: { name: 'After restore' } } }
      ])
      expect(providerRow(id)).toMatchObject({
        name: 'After restore',
        isEnabled: false,
        deletedAt: null,
        needsRebind: true
      })
    })

    it.each([{ occupiedProvider: true }, { occupiedProvider: false }])(
      'withholds a definition model suggested by sync when a same-ID local identity is occupied (Provider: $occupiedProvider)',
      async ({ occupiedProvider }) => {
        const providerId = '21000000-0000-4000-8000-000000000074'
        const agentId = '21000000-0000-4000-8000-000000000075'
        const assistantId = '21000000-0000-4000-8000-000000000076'
        const modelId = 'same-model'
        const model = createUniqueModelId(providerId, modelId)
        const provider: PreferenceSyncChange = {
          operationId: 'same-id-provider',
          revision: 1,
          preference: { key: `provider/${providerId}`, value: { name: 'Shared Provider' } }
        }
        if (occupiedProvider) providerService.create({ providerId, name: 'Private Provider' })
        else await preferences.applyPreferenceSyncPage(binding, 0, 'linked-provider', [provider])
        providerService.update(providerId, {
          isEnabled: true,
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://private.example.invalid/v1' } }
        })
        modelService.create([{ dto: { providerId, modelId, name: 'Private model' } }])
        modelService.update(providerId, modelId, { isEnabled: true })
        const cursor = occupiedProvider ? 0 : 1
        await preferences.applyPreferenceSyncPage(binding, cursor, 'preview-before-model-identity', [
          {
            operationId: 'agent-with-model',
            revision: 1,
            preference: {
              key: `agent/${agentId}`,
              value: { type: 'pi-durable', name: 'Shared Agent', description: '', instructions: '', model }
            }
          },
          {
            operationId: 'assistant-with-model',
            revision: 1,
            preference: {
              key: `assistant/${assistantId}`,
              value: { name: 'Shared Assistant', description: '', prompt: '', modelId: model }
            }
          }
        ])

        const staleAgentReview = agentService.getAgentSyncReview(agentId)!
        const staleAssistantReview = assistantDataService.getAssistantSyncReview(assistantId)!
        expect(staleAgentReview).toMatchObject({ model: { id: model, available: true } })
        expect(staleAssistantReview).toMatchObject({ model: { id: model, available: true } })
        const remoteIdentity: PreferenceSyncChange = occupiedProvider
          ? provider
          : {
              operationId: 'same-id-model',
              revision: 1,
              preference: { key: `model/${model}`, value: portableModel('Different remote model') }
            }
        await preferences.applyPreferenceSyncPage(binding, cursor + 2, 'same-id-definition-model', [remoteIdentity])

        const agentReview = agentService.getAgentSyncReview(agentId)!
        const assistantReview = assistantDataService.getAssistantSyncReview(assistantId)!
        expect(agentReview).toMatchObject({ model: { id: model, available: false } })
        expect(assistantReview).toMatchObject({ model: { id: model, available: false } })
        expect(() => agentService.applyAgentSyncReview(agentId, staleAgentReview, { model })).toThrow(
          /reviewed definition/
        )
        expect(() =>
          assistantDataService.applyAssistantSyncReview(assistantId, staleAssistantReview, { model })
        ).toThrow(/reviewed definition/)
        expect(agentService.getAgent(agentId)?.model).toBeNull()
        expect(
          database.db.select().from(assistantTable).where(eq(assistantTable.id, assistantId)).get()?.modelId
        ).toBeNull()
        expect(modelRow(model)).toMatchObject({ name: 'Private model', isEnabled: true })
        expect(syncState().pending).toEqual({})
      }
    )

    it('replays a deferred restore when the shared Provider arrives and keeps the confirmed model metadata', async () => {
      const id = '21000000-0000-4000-8000-000000000070'
      const providerKey = `provider/${id}` as const
      const uniqueId = createUniqueModelId(id, 'deferred-model')
      const modelKey = `model/${uniqueId}` as const
      const value = portableModel('Real model name', { description: 'Remote notes', group: 'Shared group' })
      await preferences.applyPreferenceSyncPage(binding, 0, 'model-before-provider', [
        { operationId: 'first-model', revision: 1, preference: { key: modelKey, value } },
        {
          operationId: 'deleted-model',
          revision: 2,
          schemaVersion: 14,
          preference: { key: modelKey, value: null, action: 'delete' }
        },
        {
          operationId: 'restored-model',
          revision: 3,
          schemaVersion: 14,
          preference: { key: modelKey, value: null, action: 'restore', restoreRevision: 2 }
        }
      ])
      expect(modelRow(uniqueId)).toBeUndefined()

      await preferences.applyPreferenceSyncPage(binding, 3, 'provider-dependency', [
        {
          operationId: 'new-provider',
          revision: 1,
          preference: { key: providerKey, value: { name: 'Available Provider' } }
        }
      ])
      expect(modelRow(uniqueId)).toMatchObject({
        name: value.name,
        description: 'Remote notes',
        group: 'Shared group',
        deletedAt: null,
        isEnabled: false,
        needsRebind: true
      })
      expect(syncState()).toMatchObject({
        cursor: 4,
        models: { [modelKey]: 'linked' },
        deferredModelRestores: {},
        deferredModels: {},
        pending: {}
      })
    })

    it('preserves child model lifecycle work when ordinary provider deletion clears sharing metadata', async () => {
      const id = '20000000-0000-4000-8000-000000000009'
      const providerKey = `provider/${id}` as const
      const modelId = createUniqueModelId(id, 'child-lifecycle-model')
      const modelKey = `model/${modelId}` as const
      await preferences.applyPreferenceSyncPage(binding, 0, 'child-lifecycle-setup', [
        {
          operationId: 'child-provider-setup',
          revision: 1,
          preference: { key: providerKey, value: { name: 'Portable' } }
        },
        {
          operationId: 'child-model-setup',
          revision: 1,
          preference: { key: modelKey, value: portableModel('child-lifecycle-model') }
        }
      ])
      const releaseProvider = providerService.bindProviderSync(binding)
      const releaseModel = modelService.bindModelSync(binding)
      try {
        modelService.delete(id, 'child-lifecycle-model')
        const restoreFollowUp = {
          key: modelKey,
          value: portableModel('Child local draft', { group: 'Local draft' })
        }
        let state = syncState()
        state.restoreFollowUps[modelKey] = restoreFollowUp
        state.purgeFollowUps[modelKey] = true
        writePreferenceSyncState(database.db, state)

        providerService.delete(id)

        state = syncState()
        expect(state.pending[modelKey]).toEqual({
          baseRevision: 1,
          preference: { key: modelKey, value: null, action: 'delete' }
        })
        expect(state.restoreFollowUps[modelKey]).toEqual(restoreFollowUp)
        expect(state.purgeFollowUps[modelKey]).toBe(true)
        expect(state.pending[providerKey]).toEqual({
          baseRevision: 1,
          preference: { key: providerKey, value: null, action: 'delete' }
        })
      } finally {
        releaseProvider()
        releaseModel()
      }
    })

    it('clears the held provider-model sidecar once held records are released', () => {
      const providerId = '20000000-0000-4000-8000-00000000000a'
      const providerKey = `provider/${providerId}` as const
      const modelKey = `model/${createUniqueModelId(providerId, 'held-model')}` as const
      let state = syncState()
      state.heldProviders[providerKey] = { key: providerKey, value: { name: 'Held' } }
      state.heldModels[modelKey] = { key: modelKey, value: portableModel('Held child') }
      writePreferenceSyncState(database.db, state)

      const sidecar = () =>
        database.db.select().from(appStateTable).where(eq(appStateTable.key, 'sync.provider-model-holds.v1')).get()
      expect(sidecar()).toBeDefined()
      expect(syncState().heldProviders[providerKey]).toBeDefined()
      expect(syncState().heldModels[modelKey]).toBeDefined()

      state = syncState()
      delete state.heldProviders[providerKey]
      delete state.heldModels[modelKey]
      writePreferenceSyncState(database.db, state)

      expect(sidecar()).toBeUndefined()
      expect(syncState().heldProviders[providerKey]).toBeUndefined()
      expect(syncState().heldModels[modelKey]).toBeUndefined()
    })
  })
})
