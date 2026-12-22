import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { application } from '@application'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import { AGENT_SESSION_FILTERS } from '@shared/data/preference/preferenceTypes'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'

import { agentTable } from '../../schemas/agent'
import { agentSessionTable } from '../../schemas/agentSession'
import { agentSessionMessagePartTable, agentSessionMessageTable } from '../../schemas/agentSessionMessage'
import { agentWorkspaceTable } from '../../schemas/agentWorkspace'
import { assistantTable } from '../../schemas/assistant'
import { fileEntryTable } from '../../schemas/file'
import { groupTable } from '../../schemas/group'
import { messageTable } from '../../schemas/message'
import { preferenceTable } from '../../schemas/preference'
import { promptBindingTable, promptTable } from '../../schemas/prompt'
import { topicTable } from '../../schemas/topic'
import { translateHistoryTable } from '../../schemas/translateHistory'
import { translateLanguageTable } from '../../schemas/translateLanguage'
import { userModelTable } from '../../schemas/userModel'
import { userProviderTable } from '../../schemas/userProvider'
import {
  applyConfigurationTx,
  captureConfiguration,
  CONFIGURATION_PREFERENCE_KEYS,
  type ConfigurationPayload,
  validateConfigurationPayload
} from '../configurationBackup'

describe('configuration backup projection and merge', () => {
  const dbh = setupTestDatabase()
  const excluded = [
    'topic',
    'message',
    'agent_session',
    'agent_session_message',
    'agent_session_message_part',
    'job',
    'file_entry',
    'pin',
    'tag',
    'entity_tag',
    'knowledge_item',
    'translate_history',
    'browser_visit',
    'ai_usage_record'
  ]
  const snapshot = () =>
    Object.fromEntries(
      (
        dbh.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
          name: string
        }[]
      ).map(({ name }) => [name, dbh.sqlite.prepare(`SELECT * FROM "${name}"`).all()])
    )
  const apply = (payload: ConfigurationPayload) =>
    application.get('DbService').withWriteTx((tx) => applyConfigurationTx(tx, payload))

  function seed() {
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'provider', name: 'Source provider', orderKey: 'a0', createdAt: 10, updatedAt: 20 })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'provider::model',
        providerId: 'provider',
        modelId: 'model',
        name: 'Model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0',
        createdAt: 10,
        updatedAt: 20
      })
      .run()
    dbh.db
      .insert(groupTable)
      .values({
        id: 'group',
        entityType: 'assistant',
        name: 'Source group',
        orderKey: 'a1',
        createdAt: 10,
        updatedAt: 20
      })
      .run()
    dbh.db
      .insert(assistantTable)
      .values({
        id: 'assistant',
        name: 'Source assistant',
        emoji: '🌟',
        modelId: 'provider::model',
        groupId: 'group',
        settings: DEFAULT_ASSISTANT_SETTINGS,
        orderKey: 'a1',
        createdAt: 10,
        updatedAt: 20,
        deletedAt: 30
      })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent',
        type: 'claude-code',
        name: 'Source agent',
        instructions: 'Definition',
        model: 'provider::model',
        configuration: {
          avatar: '🌟',
          permission_mode: 'plan',
          env_vars: { SOURCE: 'yes' },
          slash_commands: ['private'],
          bootstrap_completed: true,
          scheduler_enabled: true,
          scheduler_cron: 'secret',
          heartbeat_enabled: true,
          heartbeat_interval: 5,
          builtin_role: 'doctor',
          unknown: 'private'
        },
        orderKey: 'a1',
        createdAt: 10,
        updatedAt: 20,
        deletedAt: 30
      })
      .run()
    dbh.db
      .insert(promptTable)
      .values({
        id: 'prompt',
        title: 'Reusable',
        content: 'Source snippet',
        visibility: 'restricted',
        orderKey: 'a1',
        createdAt: 10,
        updatedAt: 20
      })
      .run()
    dbh.db
      .insert(promptBindingTable)
      .values({
        promptId: 'prompt',
        targetType: 'agent',
        targetId: 'agent',
        orderKey: 'a1',
        createdAt: 10,
        updatedAt: 20
      })
      .run()
    dbh.db
      .insert(translateLanguageTable)
      .values({ langCode: 'custom', value: 'Custom language', emoji: '🌐', createdAt: 10, updatedAt: 20 })
      .run()
    return captureConfiguration(dbh.db, 'global')
  }

  function seedHistory() {
    dbh.db
      .insert(topicTable)
      .values({ id: 'topic', name: 'historysentinel', assistantId: 'assistant', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(messageTable)
      .values({
        id: 'root',
        topicId: 'topic',
        role: 'root',
        data: { parts: [] },
        status: 'success',
        modelId: 'provider::model'
      })
      .run()
    dbh.db
      .insert(messageTable)
      .values({
        id: 'message',
        parentId: 'root',
        topicId: 'topic',
        role: 'user',
        data: { parts: [{ type: 'text', text: 'historysentinel message' }] },
        status: 'success',
        modelId: 'provider::model',
        compactionSummary: 'historysentinel summary'
      })
      .run()
    dbh.db.insert(agentWorkspaceTable).values({ id: 'workspace', name: 'Local', path: '/local', orderKey: 'a0' }).run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'session',
        agentId: 'agent',
        workspaceId: 'workspace',
        name: 'historysentinel session',
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentSessionMessageTable)
      .values({ id: 'agent-root', sessionId: 'session', role: 'root', data: {}, status: 'success' })
      .run()
    dbh.db
      .insert(agentSessionMessageTable)
      .values({
        id: 'agent-message',
        parentId: 'agent-root',
        sessionId: 'session',
        role: 'user',
        data: {},
        searchableText: 'historysentinel agent',
        status: 'success',
        modelId: 'provider::model'
      })
      .run()
    dbh.db
      .insert(agentSessionMessagePartTable)
      .values({
        messageId: 'agent-message',
        sessionId: 'session',
        seq: 0,
        type: 'text',
        payload: { type: 'text', text: 'historysentinel agent' }
      })
      .run()
    dbh.db
      .insert(fileEntryTable)
      .values({ id: 'attachment', origin: 'internal', name: 'historysentinel attachment', size: 10 })
      .run()
    dbh.db
      .insert(translateHistoryTable)
      .values({
        id: 'translation',
        sourceText: 'historysentinel source',
        targetText: 'historysentinel target',
        sourceLanguage: 'custom'
      })
      .run()
  }

  it.each([
    {
      customParameters: [
        { name: 'label', type: 'string', value: 'test' },
        { name: 'seed', type: 'number', value: 42 },
        { name: 'enabled', type: 'boolean', value: false },
        { name: 'options', type: 'json', value: { nested: [1, null] } }
      ]
    },
    { customParameters: null }
  ] as const)('imports and replaces model parameters with $customParameters', ({ customParameters }) => {
    seed()
    dbh.db
      .update(userModelTable)
      .set({ customParameters: customParameters && [...customParameters] })
      .run()
    const payload = captureConfiguration(dbh.db, 'global')
    dbh.db.delete(assistantTable).run()
    dbh.db.delete(userModelTable).run()
    apply(payload)
    expect(dbh.db.select().from(userModelTable).get()?.customParameters).toEqual(customParameters)
    dbh.db
      .update(userModelTable)
      .set({ customParameters: [{ name: 'old', type: 'string', value: 'x' }] })
      .run()
    apply(payload)
    expect(dbh.db.select().from(userModelTable).get()?.customParameters).toEqual(customParameters)
  })

  const localKeys = Object.keys(DefaultPreferences.default).filter(
    (key) =>
      [
        'data.backup.local.',
        'data.backup.nutstore.',
        'data.backup.s3.',
        'data.backup.webdav.',
        'app.privacy.',
        'app.user.',
        'app.computer_use.',
        'feature.api_gateway.',
        'feature.remote_access.',
        'data.integration.',
        'app.proxy.'
      ].some((prefix) => key.startsWith(prefix)) ||
      [
        'app.browser.agent_control.enabled',
        'app.fetch.allow_private_network',
        'agent.skills.external_export.enabled',
        'data.trash.retention_days',
        'feature.voice.auto_read.enabled',
        'feature.voice.auto_read.disclosure_confirmed',
        'app.launch_on_boot',
        'feature.voice.input.device_id',
        'app.onboarding.provider_setup.status',
        'agent.workbench.hints',
        'chat.save.knowledge.last_base_id',
        'ui.sidebar_shortcut',
        'ui.sidebar.favorites',
        'feature.binary.install_settings',
        'data.export.markdown.path',
        'feature.notes.path',
        'feature.code_cli.workspace'
      ].includes(key)
  )

  it('rejects each destination-owned preference even when substituted for a portable key', () => {
    const payload = captureConfiguration(dbh.db, 'global')
    for (const key of localKeys) {
      payload.tables.preference[0].key = key
      expect(() => validateConfigurationPayload(payload), key).toThrow('BACKUP_CONFIGURATION_INVALID')
    }
  })

  it('materializes every supported preference, preserving explicit null, false, empty and nested values through restore', () => {
    const values = {
      'chat.default_model_id': null,
      'chat.code.collapsible': false,
      'chat.code.editor.theme_dark': '',
      'chat.input.toolbar.pinned_tools': [],
      'shortcut.topic.create': { binding: ['Ctrl', 'K'], enabled: false }
    }
    for (const [key, value] of Object.entries(values)) dbh.db.insert(preferenceTable).values({ key, value }).run()
    for (const key of [...localKeys, 'target.unknown']) {
      dbh.db.insert(preferenceTable).values({ key, value: 'source-only' }).run()
    }
    const payload = captureConfiguration(dbh.db, 'global')
    const exported = Object.fromEntries(payload.tables.preference.map(({ key, value }) => [key, value]))
    expect(new Set(CONFIGURATION_PREFERENCE_KEYS).size).toBe(CONFIGURATION_PREFERENCE_KEYS.length)
    expect(CONFIGURATION_PREFERENCE_KEYS.every((key) => Object.hasOwn(DefaultPreferences.default, key))).toBe(true)
    expect(CONFIGURATION_PREFERENCE_KEYS).toEqual(expect.arrayContaining(Object.keys(values)))
    expect(CONFIGURATION_PREFERENCE_KEYS.filter((key) => localKeys.includes(key))).toEqual([])
    expect(localKeys).toEqual(
      expect.arrayContaining([
        'data.backup.s3.auto_sync',
        'app.privacy.data_collection.enabled',
        'app.user.id',
        'app.computer_use.approved_apps',
        'app.launch_on_boot',
        'feature.api_gateway.enabled',
        'feature.remote_access.relay_enabled'
      ])
    )
    expect(Object.keys(exported).sort()).toEqual([...CONFIGURATION_PREFERENCE_KEYS].sort())
    dbh.db.update(preferenceTable).set({ value: 'local-only' }).run()
    expect(exported).toMatchObject(values)
    expect(exported['chat.code.editor.enabled']).toBe(DefaultPreferences.default['chat.code.editor.enabled'])
    expect(payload.tables.preference.every((row) => Object.keys(row).sort().join(',') === 'key,scope,value')).toBe(true)
    dbh.db.delete(preferenceTable).where(eq(preferenceTable.key, 'chat.default_model_id')).run()
    dbh.db
      .update(preferenceTable)
      .set({ value: { targetOnlyNested: true }, createdAt: 77 })
      .where(eq(preferenceTable.key, 'shortcut.topic.create'))
      .run()
    apply(payload)
    const restored = Object.fromEntries(
      dbh.db
        .select()
        .from(preferenceTable)
        .all()
        .map(({ key, value }) => [key, value])
    )
    expect(restored).toMatchObject(exported)
    expect(restored['target.unknown']).toBe('local-only')
    for (const key of localKeys) expect(restored[key], key).toBe('local-only')
    expect(
      dbh.db.select().from(preferenceTable).where(eq(preferenceTable.key, 'shortcut.topic.create')).get()?.createdAt
    ).toBe(77)
  })

  it('drops all operational agent keys and non-assistant groups at capture', () => {
    seed()
    dbh.db
      .insert(groupTable)
      .values({ id: 'session-group', entityType: 'session', name: 'Private', orderKey: 'a0' })
      .run()
    const payload = captureConfiguration(dbh.db, 'global')
    expect(payload.tables.agent[0].configuration).toEqual({
      avatar: '🌟',
      permission_mode: 'plan',
      env_vars: { SOURCE: 'yes' }
    })
    expect(payload.tables.group.map(({ id }) => id)).toEqual(['group'])
  })

  it('merges colliding definitions, preserves local status/setup and target-only rows, and imports new status', () => {
    const payload = seed()
    dbh.db.update(userProviderTable).set({ name: 'Target', createdAt: 77 }).run()
    dbh.db.update(userModelTable).set({ name: 'Target model', createdAt: 77 }).run()
    dbh.db.insert(userProviderTable).values({ providerId: 'local', name: 'Local provider', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({ id: 'local::local', providerId: 'local', modelId: 'local', presetModelId: 'preset', orderKey: 'a0' })
      .run()
    dbh.db.update(assistantTable).set({ name: 'Target', createdAt: 77, deletedAt: null }).run()
    dbh.db
      .update(agentTable)
      .set({
        name: 'Target',
        createdAt: 77,
        deletedAt: null,
        configuration: {
          avatar: 'old',
          language: 'en-US',
          env_vars: { LOCAL: 'no' },
          builtin_role: 'support',
          scheduler_enabled: true,
          heartbeat_enabled: true,
          privateExtension: 123
        }
      })
      .run()
    dbh.db
      .insert(agentTable)
      .values({ id: 'local-agent', type: 'pi', name: 'Local', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(promptBindingTable)
      .values({ promptId: 'prompt', targetType: 'agent', targetId: 'local-agent', orderKey: 'a0' })
      .run()
    dbh.db.update(groupTable).set({ name: 'Target group', orderKey: 'a0', createdAt: 77 }).run()
    dbh.db.update(promptTable).set({ content: 'Target snippet', orderKey: 'a0', createdAt: 77 }).run()
    dbh.db.update(promptBindingTable).set({ orderKey: 'a0', createdAt: 77 }).run()
    dbh.db.update(translateLanguageTable).set({ value: 'Target language', createdAt: 77 }).run()
    payload.tables.agent.push({ ...payload.tables.agent[0], id: 'new-agent' })
    payload.tables.assistant.push({ ...payload.tables.assistant[0], id: 'new-assistant' })
    apply(payload)
    expect(
      dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'provider')).get()
    ).toMatchObject({ name: 'Source provider', createdAt: 77, updatedAt: 20 })
    expect(dbh.db.select().from(userModelTable).where(eq(userModelTable.id, 'provider::model')).get()).toMatchObject({
      name: 'Model',
      createdAt: 77
    })
    expect(dbh.db.select().from(userModelTable).all()).toHaveLength(2)
    expect(dbh.db.select().from(assistantTable).get()).toMatchObject({
      name: 'Source assistant',
      createdAt: 77,
      deletedAt: null
    })
    expect(dbh.db.select().from(assistantTable).where(eq(assistantTable.id, 'new-assistant')).get()).toMatchObject({
      createdAt: 10,
      deletedAt: 30
    })
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'agent')).get()).toMatchObject({
      name: 'Source agent',
      createdAt: 77,
      deletedAt: null,
      configuration: {
        avatar: '🌟',
        permission_mode: 'plan',
        env_vars: { SOURCE: 'yes' },
        builtin_role: 'support',
        scheduler_enabled: true,
        heartbeat_enabled: true,
        privateExtension: 123
      }
    })
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'agent')).get()?.configuration).not.toHaveProperty(
      'language'
    )
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'new-agent')).get()).toMatchObject({
      createdAt: 10,
      deletedAt: 30,
      configuration: { avatar: '🌟' }
    })
    expect(
      dbh.db.select().from(agentTable).where(eq(agentTable.id, 'new-agent')).get()?.configuration
    ).not.toHaveProperty('builtin_role')
    expect(dbh.db.select().from(promptBindingTable).all()).toHaveLength(2)
    expect(
      dbh.db.select().from(promptBindingTable).where(eq(promptBindingTable.targetId, 'agent')).get()
    ).toMatchObject({ orderKey: 'a1', createdAt: 77, updatedAt: 20 })
    expect(dbh.db.select().from(promptTable).get()).toMatchObject({
      content: 'Source snippet',
      orderKey: 'a1',
      createdAt: 77
    })
    expect(dbh.db.select().from(groupTable).get()).toMatchObject({
      name: 'Source group',
      orderKey: 'a1',
      createdAt: 77
    })
    expect(dbh.db.select().from(translateLanguageTable).get()).toMatchObject({
      value: 'Custom language',
      createdAt: 77
    })
  })

  it('round-trips all six agent configuration fields and replaces credential arrays and nested provider settings as whole values', () => {
    seed()
    const configuration = {
      avatar: '🌟',
      permission_mode: 'auto',
      reasoning_effort: 'high',
      service_tier: 'flex',
      env_vars: { SOURCE: 'value' },
      language: ' English '
    }
    const apiKeys = [
      { id: 'key1', key: 'fixture-key', isEnabled: true },
      { id: 'key2', key: 'fixture-key2', isEnabled: false, label: '' }
    ]
    const providerSettings = { extraHeaders: { 'x-source': 'value' }, rateLimit: 0 }
    dbh.db
      .update(agentTable)
      .set({ configuration: { ...configuration, heartbeat_enabled: true } })
      .run()
    dbh.db.update(userProviderTable).set({ apiKeys, providerSettings }).run()
    const payload = captureConfiguration(dbh.db, 'global')
    expect(payload.tables.agent[0].configuration).toEqual(configuration)
    dbh.db.update(agentTable).set({ configuration: {} }).run()
    dbh.db
      .update(userProviderTable)
      .set({
        apiKeys: [{ id: 'local', key: 'local-fixture-key', isEnabled: true }],
        providerSettings: { extraHeaders: { 'x-local': 'remove' } }
      })
      .run()
    apply(payload)
    expect(dbh.db.select().from(agentTable).get()?.configuration).toEqual(configuration)
    expect(dbh.db.select().from(userProviderTable).get()).toMatchObject({ apiKeys, providerSettings })
    expect(dbh.db.select().from(userProviderTable).get()?.providerSettings?.extraHeaders).toEqual({
      'x-source': 'value'
    })
  })

  it.each(['agent', 'group'] as const)('rejects %s runtime/entity collisions before any write', (section) => {
    const payload = seed()
    if (section === 'agent') dbh.db.update(agentTable).set({ type: 'pi' }).run()
    else dbh.db.update(groupTable).set({ entityType: 'session' }).run()
    const before = snapshot()
    expect(() => apply(payload)).toThrow('BACKUP_CONFIGURATION_CONFLICT')
    expect(snapshot()).toEqual(before)
  })

  it('performs no insert/update/delete on excluded tables or history FTS, including FK cascades', () => {
    const payload = seed()
    seedHistory()
    const before = snapshot()
    const search = () =>
      ['message_fts', 'agent_session_message_fts'].map((name) =>
        dbh.sqlite.prepare(`SELECT rowid, searchable_text FROM ${name} WHERE ${name} MATCH 'historysentinel'`).all()
      )
    const fts = search()
    expect(fts.map((rows) => rows.length)).toEqual([1, 1])
    for (const table of excluded)
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        dbh.sqlite.exec(
          `CREATE TRIGGER guard_${table}_${event} BEFORE ${event} ON "${table}" BEGIN SELECT RAISE(ABORT, 'history write'); END`
        )
      }
    try {
      apply(payload)
      const after = snapshot()
      for (const table of excluded) expect(after[table], table).toEqual(before[table])
      expect(search()).toEqual(fts)
    } finally {
      for (const table of excluded)
        for (const event of ['INSERT', 'UPDATE', 'DELETE']) dbh.sqlite.exec(`DROP TRIGGER guard_${table}_${event}`)
    }
  })

  it('rolls back every earlier upsert when SQL fails in the last preference section', () => {
    const payload = seed()
    seedHistory()
    payload.tables.user_provider[0].name = 'Must roll back'
    const before = snapshot()
    dbh.sqlite.exec(
      "CREATE TRIGGER late_failure BEFORE INSERT ON preference BEGIN SELECT RAISE(ABORT, 'late SQL failure'); END"
    )
    try {
      expect(() => apply(payload)).toThrow()
      expect(snapshot()).toEqual(before)
    } finally {
      dbh.sqlite.exec('DROP TRIGGER late_failure')
    }
  })

  it.each([
    [
      'missing section',
      (p: ConfigurationPayload) => {
        Reflect.deleteProperty(p.tables, 'prompt')
      }
    ],
    [
      'extra field',
      (p: ConfigurationPayload) => {
        Object.assign(p.tables.assistant[0], { history: 'secret' })
      }
    ],
    [
      'duplicate identity',
      (p: ConfigurationPayload) => {
        p.tables.agent.push(p.tables.agent[0])
      }
    ],
    [
      'invalid model parameters',
      (p: ConfigurationPayload) => {
        Object.assign(p.tables.user_model[0], { customParameters: [{ name: 'seed', type: 'number', value: 'bad' }] })
      }
    ],
    [
      'invalid model identity',
      (p: ConfigurationPayload) => {
        p.tables.user_model[0].id = 'other'
      }
    ],
    [
      'missing reference',
      (p: ConfigurationPayload) => {
        p.tables.assistant[0].groupId = 'missing'
      }
    ],
    [
      'missing preference',
      (p: ConfigurationPayload) => {
        p.tables.preference.pop()
      }
    ],
    [
      'unknown preference',
      (p: ConfigurationPayload) => {
        p.tables.preference[0].key = 'unknown'
      }
    ],
    [
      'duplicate preference',
      (p: ConfigurationPayload) => {
        p.tables.preference.push(p.tables.preference[0])
      }
    ],
    [
      'operational configuration',
      (p: ConfigurationPayload) => {
        Object.assign(p.tables.agent[0].configuration, { scheduler_enabled: true })
      }
    ],
    [
      'invalid enum',
      (p: ConfigurationPayload) => {
        Object.assign(p.tables.agent[0].configuration, { permission_mode: 'invalid' })
      }
    ],
    [
      'nonfinite number',
      (p: ConfigurationPayload) => {
        p.tables.preference[0].value = Infinity
      }
    ]
  ])('rejects %s without altering the database', (_name, mutate) => {
    const payload = seed()
    const before = snapshot()
    mutate(payload)
    expect(() => validateConfigurationPayload(payload)).toThrow('BACKUP_CONFIGURATION_INVALID')
    expect(snapshot()).toEqual(before)
  })

  it('validates all 290 portable defaults when no preferences have been persisted', () => {
    const payload = captureConfiguration(dbh.db, 'global')
    expect(payload.tables.preference).toHaveLength(290)
    expect(validateConfigurationPayload(payload).tables.preference).toEqual(
      CONFIGURATION_PREFERENCE_KEYS.map((key) => ({ scope: 'default', key, value: DefaultPreferences.default[key] }))
    )
  })

  it.each([
    { hidden: ['active', 'idle', 'done'], panel: ['idle'] },
    { hidden: AGENT_SESSION_FILTERS, panel: AGENT_SESSION_FILTERS }
  ])('restores session filters for both lists with hidden filters $hidden', ({ hidden, panel }) => {
    const filters = [
      { key: 'agent.session.hidden_filters', value: hidden },
      { key: 'agent.session.panel_hidden_filters', value: panel }
    ]
    dbh.db.insert(preferenceTable).values(filters).run()
    const payload = validateConfigurationPayload(captureConfiguration(dbh.db, 'global'))
    dbh.db.delete(preferenceTable).run()
    apply(payload)
    for (const { key, value } of filters) {
      expect(dbh.db.select().from(preferenceTable).where(eq(preferenceTable.key, key)).get()?.value).toEqual(value)
    }
  })

  it.each(['Enter', 'Shift+Enter', 'Alt+Enter', 'Command+Enter', 'Ctrl+Enter'])(
    'preserves pre-2.0 composer shortcut %s through capture and restore',
    (value) => {
      const key = 'chat.input.send_message_shortcut'
      dbh.db.insert(preferenceTable).values({ key, value }).run()
      const payload = captureConfiguration(dbh.db, 'global')
      dbh.db.delete(preferenceTable).run()
      apply(payload)
      expect(dbh.db.select().from(preferenceTable).where(eq(preferenceTable.key, key)).get()?.value).toBe(value)
    }
  )

  it('exports portable CLI settings and restores only local directory fallback for shared and target-only tools', () => {
    const key = 'feature.code_cli.configs'
    const state = {
      current: 'p',
      terminal: 'term',
      providers: { p: { modelId: '', config: { verbose: true }, sortIndex: 2 } }
    }
    dbh.db
      .insert(preferenceTable)
      .values({ key, value: { cli: { ...state, directory: '/source', directoryHistory: ['/source'] } } })
      .run()
    const payload = captureConfiguration(dbh.db, 'global')
    const portable = { ...state, providers: { p: { ...state.providers.p, modelId: null } } }
    expect.soft(payload.tables.preference.find((row) => row.key === key)?.value).toEqual({ cli: portable })
    const local = { directory: '/local', directoryHistory: ['/previous'] }
    const other = { directory: '/other', directoryHistory: ['/older'] }
    dbh.db
      .update(preferenceTable)
      .set({ value: { cli: { providers: {}, current: null, ...local }, other: { ...state, ...other } } })
      .run()
    apply(payload)
    expect(dbh.db.select().from(preferenceTable).where(eq(preferenceTable.key, key)).get()?.value).toEqual({
      cli: { ...portable, ...local },
      other: { providers: {}, current: null, ...other }
    })
  })

  it.each([
    ['agent.session.hidden_filters', ['not-a-filter']],
    ['agent.session.panel_hidden_filters', ['not-a-filter']],
    ['ui.custom_css', {}],
    ['feature.translate.page.bidirectional_pair', {}],
    ['ui.theme_mode', 'invalid'],
    ['chat.retry.fallback_model_ids', [123]],
    ['chat.input.send_message_shortcut', 'Ctrl+X'],
    ['chat.input.newline_shortcut', {}],
    ['chat.input.steer_shortcut', 42],
    ['feature.code_cli.configs', { cli: { providers: {}, current: null, directory: '/private' } }],
    ['feature.code_cli.configs', { cli: { providers: {}, current: null, directoryHistory: ['/private'] } }]
  ] as const)('rejects malformed %s without changing SQLite', (key, value) => {
    const payload = seed()
    const before = dbh.sqlite.serialize()
    Object.assign(
      payload.tables.preference.find((row) => row.key === key)!,
      { value }
    )
    expect(() => validateConfigurationPayload(payload)).toThrow('BACKUP_CONFIGURATION_INVALID')
    expect(dbh.sqlite.serialize().equals(before)).toBe(true)
  })
})
