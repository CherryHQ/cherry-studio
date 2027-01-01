import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, cleanup, configure, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  captionIpc,
  segment,
  SESSION,
  snapshot,
  STARTED_AT,
  storedPreferences
} from '@renderer/components/interpretation/__tests__/captionFixtures'
import { PopupHost } from '@renderer/components/PopupHost'
import i18n from '@renderer/i18n/resolver'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { attachPluginI18nBridge, uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { LIVE_INTERPRETER_PLUGIN_ID } from '@shared/ai/interpretation'
import type { KeptMinutes, MinutesReceiver, MinutesRefusalReason } from '@shared/ai/interpretationMinutes'
import { minutesErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { openAt } from '../../../__tests__/pluginPages'
import { getBuiltinUiPlugins } from '../../../builtinUiPlugins'

vi.mock(
  '@renderer/ipc',
  async () => (await import('@renderer/components/interpretation/__tests__/captionFixtures')).captionIpc.module
)
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')
// People confirm in the real dialog.
vi.mock('@renderer/services/popup', (importOriginal) => importOriginal())
vi.stubGlobal('api', { preference: storedPreferences.api })
vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useMutation: () => ({ trigger: vi.fn() }),
  // No model is chosen, so none is asked for.
  useQuery: (_path: string, options?: { enabled?: boolean }) => ({
    data: options?.enabled === false ? undefined : [],
    refetch: vi.fn()
  }),
  useDataChange: vi.fn(),
  useWriteCache: () => vi.fn(),
  useInvalidateCache: () => vi.fn()
}))
vi.mock('@renderer/hooks/agent/useAgent', () => ({ useAgents: () => ({ agents: [] }) }))
vi.mock('@renderer/hooks/useMcpServer', () => ({ useMcpServers: () => ({ mcpServers: [], addMcpServer: vi.fn() }) }))
vi.mock('@renderer/hooks/useSkillLauncher', () => ({
  SkillLauncherProvider: ({ children }: { children: ReactElement }) => children,
  useSkillLauncher: () => vi.fn()
}))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: vi.fn() }))

const { preferenceService } = await import('@data/PreferenceService')

const PAGE = `/app/marketplace/plugins/${LIVE_INTERPRETER_PLUGIN_ID}`
const CLOUD: MinutesReceiver = {
  id: 'cloud-receiver',
  modelName: 'Example Chat',
  serviceName: 'Example Cloud',
  address: 'api.example.com',
  place: 'service',
  confirmed: false
}
const AGREED = { ...CLOUD, confirmed: true }
const USUAL = { template: 'general', without: [], language: null, request: '' }
const SPEAKER_NUMBERS = { a: 1, b: 2 }
const said = (id: string, seconds: number, text: string, speakerId: keyof typeof SPEAKER_NUMBERS) =>
  segment(id, 1, text, {
    final: true,
    startMs: seconds * 1000,
    speaker: { id: speakerId, number: SPEAKER_NUMBERS[speakerId], match: 'manual' }
  })
const SENTENCES = [
  said('s1', 5, 'The lockers are installed.', 'a'),
  said('s2', 20, 'Can you send the plan on Friday?', 'a'),
  said('s3', 31, 'Yes, I will send it on Friday.', 'b'),
  said('s4', 47, 'The budget is still open.', 'a')
]
const from = (...ids: string[]) => ids.map((segmentId) => ({ segmentId, revision: 1 }))
const MINUTES = {
  sessionId: SESSION,
  template: 'general',
  language: 'en-US',
  title: ['Lockers'],
  missing: [],
  dropped: [{ sources: from('s4') }],
  sections: [
    { section: 'summary', points: [{ id: 'p1', text: ['All lockers are installed'], sources: from('s1') }] },
    {
      section: 'tasks',
      points: [
        {
          id: 'p2',
          text: [{ speakerId: 'b' }, ' sends the plan'],
          owner: [{ speakerId: 'b' }],
          due: 'Friday',
          sources: from('s2', 's3')
        },
        { id: 'p3', text: ['Settle the budget'], sources: from('s4') }
      ]
    },
    { section: 'questions', points: [] }
  ]
} as const
const keep = (version: object = {}, rest: object = {}) =>
  ({
    current: {
      minutes: MINUTES,
      options: USUAL,
      writer: { modelName: 'Example Chat', serviceName: 'Example Cloud', place: 'service' },
      writtenAt: 2,
      ...version
    },
    stored: true,
    ...rest
  }) as unknown as KeptMinutes

let receiver: MinutesReceiver
let refusal: MinutesRefusalReason | undefined
let kept: KeptMinutes | null
let run: object
let transcript: { segments: object[]; gaps: object[] }

const head = () => ({
  sessionId: SESSION,
  startedAt: STARTED_AT,
  durationMs: 60_000,
  engine: { id: 'local', name: 'Example Local', kind: 'local' },
  directions: [{ source: 'en', target: 'zh' }],
  segmentCount: transcript.segments.length,
  gapCount: transcript.gaps.length
})
const sent = (name: string) => captionIpc.requestsTo(`ai.interpretation.minutes.${name}`)
const button = (name: string | RegExp) => screen.findByRole('button', { name })
const changed = (change: () => void) =>
  act(async () => {
    change()
    captionIpc.emit('ai.interpretation.minutes.changed', undefined)
  })

/** Opens the only kept transcript. */
async function openSession() {
  render(<PopupHost />)
  openAt(`${PAGE}/transcript`)
  await userEvent.click(await button(/^Dec 31, 2026/))
  await screen.findByRole('tab', { name: 'Minutes' })
}
const openMinutes = async () => {
  await openSession()
  await userEvent.click(screen.getByRole('tab', { name: 'Minutes' }))
}
const confirm = async (title: string, name: string) => {
  const dialog = await screen.findByRole('dialog', { name: title })
  await userEvent.click(within(dialog).getByRole('button', { name }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
}

beforeAll(() => {
  configure({ asyncUtilTimeout: 5_000 })
  vi.stubGlobal('PointerEvent', MouseEvent)
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.scrollIntoView = vi.fn()
})

let bridge: { dispose(): void }
let plugins: { dispose(): void }[]
beforeEach(async () => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
  await i18n.changeLanguage('en-US')
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: Object.assign(new EventTarget(), { enumerateDevices: async () => [] })
  })
  MockUseCacheUtils.resetMocks()
  storedPreferences.values = { 'feature.interpretation.transcript.keep': 'on' }
  preferenceService.clearCache()
  receiver = CLOUD
  refusal = undefined
  kept = null
  run = { phase: 'idle' }
  transcript = { segments: SENTENCES, gaps: [] }
  captionIpc.reset()
  const item = {
    id: LIVE_INTERPRETER_PLUGIN_ID,
    version: '0.0.1',
    builtin: true,
    source: 'builtin',
    display: { displayName: 'Live Interpretation' },
    installState: 'installed-enabled',
    runtimeState: 'active',
    generation: 1,
    revision: 1,
    skills: [],
    mcpServers: []
  }
  captionIpc.answer('plugin.catalog', () => [item])
  captionIpc.answer('plugin.get', () => item)
  captionIpc.answer('ai.interpretation.engine.list', () => [])
  captionIpc.answer('ai.interpretation.engine.list_models', () => [])
  captionIpc.answer('ai.interpretation.microphone.get_state', () => ({ permission: 'granted', capture: 'off' }))
  captionIpc.answer('ai.interpretation.session.get_snapshot', () => ({
    ...snapshot('running'),
    state: { phase: 'idle' }
  }))
  captionIpc.answer('ai.interpretation.transcript.list', () => [head()])
  captionIpc.answer('ai.interpretation.transcript.read', () => ({ ...head(), ...transcript }))
  captionIpc.answer('ai.interpretation.minutes.get_receiver', () => {
    if (refusal) throw new IpcError(minutesErrorCodes[refusal])
    return receiver
  })
  captionIpc.answer('ai.interpretation.minutes.get_run', () => run)
  captionIpc.answer('ai.interpretation.minutes.read', () => kept)
  bridge = attachPluginI18nBridge(uiPluginRegistry)
  plugins = getBuiltinUiPlugins().map((plugin) => uiPluginRegistry.registerPlugin(plugin, { enabled: false }))
})
afterEach(() => {
  cleanup()
  for (const plugin of plugins) plugin.dispose()
  bridge.dispose()
  vi.restoreAllMocks()
})

describe('before anything is written', () => {
  it('opens the transcript, and sends nothing before the button that names the service', async () => {
    await openSession()
    expect(screen.getByRole('tab', { name: 'Transcript' })).toHaveAttribute('aria-selected', 'true')
    await userEvent.click(screen.getByRole('tab', { name: 'Minutes' }))

    expect(screen.getByText(/The transcript will go to Example Cloud, including the names/)).toBeVisible()
    expect(screen.getByText(/recognized on this computer, but a model in the cloud/)).toBeVisible()
    expect(sent('start')).toEqual([])

    await userEvent.click(await button('Send to Example Cloud and write minutes'))
    expect(sent('start')).toEqual([{ sessionId: SESSION, receiverId: 'cloud-receiver', confirm: true, options: USUAL }])
  })

  it('claims no new consent once there is one', async () => {
    receiver = AGREED
    await openMinutes()
    await userEvent.click(await button('Write minutes'))
    expect(sent('start')).toEqual([{ sessionId: SESSION, receiverId: 'cloud-receiver', options: USUAL }])
  })

  it.each([
    ['model_required', /No model is chosen for minutes yet/],
    ['model_disabled', /is turned off/],
    ['model_cannot_chat', /can't write text/]
  ] as const)('says what is missing and where to set it up: %s', async (reason, text) => {
    refusal = reason
    await openMinutes()
    expect(screen.getByText(text)).toBeVisible()
    expect(await button('Write minutes')).toBeDisabled()
    await userEvent.click(await button('Open Model Provider'))
    expect(openSettingsTab).toHaveBeenCalledWith('/settings/provider')
  })

  it('looks again at who gets the text when that has changed in the meantime', async () => {
    receiver = AGREED
    vi.spyOn(toast, 'error')
    captionIpc.answer('ai.interpretation.minutes.start', () => {
      receiver = { ...CLOUD, id: 'other', serviceName: 'Other Cloud' }
      throw new IpcError(minutesErrorCodes.receiver_changed)
    })
    await openMinutes()
    await userEvent.click(await button('Write minutes'))
    expect(await button('Send to Other Cloud and write minutes')).toBeEnabled()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('has changed'))
  })

  it('writes about a few sentences only if someone insists', async () => {
    receiver = AGREED
    transcript = { segments: SENTENCES.slice(0, 2), gaps: [] }
    await openMinutes()
    expect(screen.getByText('Too short for minutes (sentences: 2)')).toBeVisible()
    await userEvent.click(await button('Write them anyway'))
    await userEvent.click(await button('Write minutes'))
    expect(sent('start')).toEqual([expect.objectContaining({ allowShort: true })])
  })
})

describe('while minutes are written', () => {
  const writing = { sessionId: SESSION, options: USUAL, receiver: AGREED, phase: 'writing', part: 2, parts: 4 }

  it('says how far it is, and can be stopped', async () => {
    run = writing
    await openSession()
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Part 2 of 4. Example Chat. The transcript went to Example Cloud.')
    expect(within(status).getByRole('progressbar')).toHaveAttribute('value', '1')
    await userEvent.click(within(status).getByRole('button', { name: 'Cancel' }))
    expect(sent('cancel')).toHaveLength(1)
  })

  it('shows the minutes as soon as they are there', async () => {
    run = writing
    await openSession()
    await changed(() => {
      run = { ...writing, phase: 'done' }
      kept = keep()
    })
    expect(await screen.findByRole('article')).toHaveTextContent('All lockers are installed')
  })

  it('leaves someone alone who reads the transcript', async () => {
    await openSession()
    await changed(() => void (run = writing))
    expect(screen.getByRole('tab', { name: 'Transcript' })).toHaveAttribute('aria-selected', 'true')
  })

  it('is no business of another session', async () => {
    run = { ...writing, sessionId: 'another' }
    await openMinutes()
    expect(screen.queryByText(/Part 2 of 4/)).toBeNull()
    expect(await button('Send to Example Cloud and write minutes')).toBeEnabled()
  })
})

describe('when writing breaks off', () => {
  const failed = { sessionId: SESSION, options: USUAL, receiver: AGREED, phase: 'failed', reason: 'no_credit' }

  it('says why, and tries again only with the model that the person sees', async () => {
    run = failed
    await openSession()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Your account at Example Cloud has no credit left.')
    expect(alert).toHaveTextContent('never switches to another model by itself')
    await userEvent.click(await button('Send to Example Cloud and continue'))
    expect(sent('retry')).toEqual([{ receiverId: 'cloud-receiver', confirm: true }])
  })

  it('shows what was finished, names the stretch that is missing and writes only the rest', async () => {
    receiver = AGREED
    const missing = [{ fromMs: 40_000, toMs: 60_000, reason: 'offline' }]
    run = { ...failed, reason: 'offline', minutes: { ...MINUTES, missing } }
    await openSession()
    expect(await screen.findByRole('article')).toHaveTextContent('Not in the minutes: 00:40–01:00')
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    await userEvent.click(await button('Write the rest'))
    expect(sent('retry')).toEqual([{ receiverId: 'cloud-receiver' }])
  })

  it('keeps the minutes before readable, until the next failure once it is closed', async () => {
    run = failed
    kept = keep()
    await openSession()
    expect(await screen.findByRole('article')).toBeVisible()
    await userEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('article')).toBeVisible()
    // What had the focus is gone.
    expect(screen.getByRole('group', { name: 'Smart minutes' })).toHaveFocus()

    await changed(() => void (run = { ...failed, phase: 'writing', part: 1, parts: 1 }))
    await changed(() => void (run = failed))
    expect(await screen.findByRole('alert')).toBeVisible()
  })

  it('goes back to the choices after a cancellation that left nothing', async () => {
    run = { ...failed, phase: 'cancelled' }
    await openSession()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(await button('Send to Example Cloud and write minutes')).toBeEnabled()
  })
})

describe('minutes', () => {
  beforeEach(() => {
    receiver = AGREED
    kept = keep()
  })

  it('leads from a point to the sentence that it comes from, and back', async () => {
    await openSession()
    const source = within(await screen.findByRole('article')).getByRole('button', {
      name: 'Show what was said at 00:31'
    })
    await userEvent.click(source)

    expect(screen.getByRole('tab', { name: 'Transcript' })).toHaveAttribute('aria-selected', 'true')
    const transcript = within(screen.getByRole('region', { name: 'Transcript' }))
    const sentence = transcript.getByText('Yes, I will send it on Friday.').closest('li')
    expect(sentence).toHaveFocus()
    expect(transcript.getAllByRole('listitem').filter((item) => item.ariaCurrent === 'true')).toEqual([sentence])
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()

    await userEvent.click(await button('Back to the minutes'))
    expect(screen.getByRole('tab', { name: 'Minutes' })).toHaveAttribute('aria-selected', 'true')
    expect(source).toHaveFocus()
  })

  it('shows the sentences of points that were left out, and leads to them', async () => {
    await openSession()
    const dropped = within(await screen.findByRole('region', { name: 'Points left out: 1' }))
    expect(dropped.getByText('The budget is still open.')).toBeVisible()
    await userEvent.click(dropped.getByRole('button', { name: 'Show what was said at 00:47' }))
    const transcript = within(screen.getByRole('region', { name: 'Transcript' }))
    expect(transcript.getByText('The budget is still open.').closest('li')).toHaveFocus()
  })

  it('names what nobody said instead of filling it in', async () => {
    await openSession()
    const article = within(await screen.findByRole('article'))
    expect(article.getByRole('region', { name: 'Open questions' })).toHaveTextContent('Not mentioned')
    const tasks = article.getByRole('region', { name: 'Action items' })
    expect(tasks).toHaveTextContent('Speaker 2 sends the plan')
    expect(tasks).toHaveTextContent('Due: Friday')
    expect(within(tasks).getByRole('button', { name: 'No owner named' })).toBeVisible()
  })

  it('asks for a check where a sentence was changed after the minutes', async () => {
    transcript = { segments: [{ ...SENTENCES[0], revision: 2 }, ...SENTENCES.slice(1)], gaps: [] }
    await openSession()
    const article = within(await screen.findByRole('article'))
    expect(article.getByRole('region', { name: 'Summary' })).toHaveTextContent('Please check')
    expect(article.getByRole('region', { name: 'Action items' })).not.toHaveTextContent('Please check')
  })

  it('learns of a gap that arrives after the end', async () => {
    await openSession()
    expect(await screen.findByRole('article')).not.toHaveTextContent('Nothing was recorded')
    const untranslated = { fromMs: 20_000, toMs: 26_000, reason: 'not-translated' as const }
    transcript = { ...transcript, gaps: [untranslated, { fromMs: 50_000, toMs: 59_000, reason: 'audio-lost' }] }
    await act(async () => captionIpc.emit('ai.interpretation.transcript.changed', undefined))
    await waitFor(() => expect(screen.getByRole('article')).toHaveTextContent('Nothing was recorded at 00:50–00:59'))
  })

  it('says so while they are only in memory', async () => {
    kept = keep({}, { stored: false })
    await openSession()
    expect(await screen.findByRole('article')).toHaveTextContent('Not stored on this computer.')
  })

  it('changes a point by hand, in the version that the person sees', async () => {
    await openSession()
    await userEvent.click(await button('Edit'))
    const [, text] = screen.getAllByRole('textbox', { name: 'Text of this point' })
    expect(text).toHaveValue('Speaker 2 sends the plan')
    await userEvent.type(text, ' again')
    await userEvent.tab()
    const edit = { sessionId: SESSION, writtenAt: 2, pointId: 'p2' }
    // The speaker stays a reference, so that a name given later reaches the minutes.
    expect(sent('edit_point')).toEqual([{ ...edit, edit: { text: [{ speakerId: 'b' }, ' sends the plan again'] } }])

    const [due] = screen.getAllByRole('textbox', { name: 'Due date' })
    await userEvent.clear(due)
    await userEvent.tab()
    expect(sent('edit_point').at(-1)).toEqual({ ...edit, edit: { due: null } })

    await userEvent.click(await button('Delete this point: Settle the budget'))
    expect(sent('edit_point').at(-1)).toEqual({ ...edit, pointId: 'p3', edit: { deleted: true } })
  })

  it('takes a speaker or any name as the owner of a task', async () => {
    await openSession()
    await userEvent.click(await button('No owner named'))
    await userEvent.click(await button('Speaker 1'))
    expect(sent('edit_point').at(-1)).toMatchObject({ pointId: 'p3', edit: { owner: [{ speakerId: 'a' }] } })

    await userEvent.click(await button('No owner named'))
    await userEvent.type(await screen.findByRole('textbox', { name: 'Name' }), 'Example Person{Enter}')
    expect(sent('edit_point').at(-1)).toMatchObject({ pointId: 'p3', edit: { owner: ['Example Person'] } })
  })

  it('changes them in the person’s own words, one wish after another', async () => {
    kept = keep({ options: { ...USUAL, changes: ['Shorter'] } })
    await openSession()
    expect(await screen.findByRole('article')).toHaveTextContent('Changed as you asked: Shorter')
    await userEvent.type(screen.getByRole('textbox', { name: 'Say what to change' }), 'Put the plan first{Enter}')
    await waitFor(() =>
      expect(sent('start')).toEqual([
        expect.objectContaining({ options: { ...USUAL, changes: ['Shorter', 'Put the plan first'] } })
      ])
    )
  })

  it('asks before changes by hand are replaced, and can go back to them', async () => {
    kept = keep({ edited: true }, { previous: keep({ writtenAt: 1 }).current })
    await openSession()
    await userEvent.click(await button('Only action items'))
    expect(await screen.findByRole('dialog')).toHaveTextContent('This replaces what you changed by hand.')
    await confirm('Write these minutes again?', 'Cancel')
    expect(sent('start')).toEqual([])

    await userEvent.click(await button('Only action items'))
    await confirm('Write these minutes again?', 'Write minutes')
    const without = ['summary', 'topics', 'decisions', 'questions']
    await waitFor(() => expect(sent('start')).toEqual([expect.objectContaining({ options: { ...USUAL, without } })]))

    await userEvent.click(await button('Back to the previous version'))
    expect(sent('restore_previous')).toEqual([{ sessionId: SESSION }])
  })

  it('names the service before a wish sends the text to one that nobody agreed to', async () => {
    receiver = CLOUD
    await openSession()
    await userEvent.click(await button('Shorter'))
    expect(await screen.findByRole('dialog')).toHaveTextContent('The transcript will go to Example Cloud')
    expect(sent('start')).toEqual([])
    await confirm('Write these minutes again?', 'Send to Example Cloud and write minutes')
    await waitFor(() => expect(sent('start')).toEqual([expect.objectContaining({ confirm: true })]))
  })

  it('deletes them after asking, and not the transcript', async () => {
    await openSession()
    await userEvent.click(await button('Delete the minutes'))
    expect(sent('delete')).toEqual([])
    await confirm('Delete these minutes?', 'Delete')
    expect(sent('delete')).toEqual([{ sessionId: SESSION }])
    expect(captionIpc.requestsTo('ai.interpretation.transcript.delete')).toEqual([])
  })

  it('says that minutes go with their transcript', async () => {
    await openSession()
    await userEvent.click(screen.getByRole('tab', { name: 'Transcript' }))
    await userEvent.click(await button('Delete'))
    expect(await screen.findByRole('dialog')).toHaveTextContent('Its minutes are deleted, too.')
    await confirm('Delete this transcript?', 'Cancel')
  })

  it('passes them on in their own language, with every time and a request to check', async () => {
    kept = keep({ minutes: { ...MINUTES, language: 'zh-CN' } })
    const writeText = vi.fn(async (_text: string) => undefined)
    await openSession()
    const copy = await button('Copy')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await userEvent.click(copy)
    const [[text]] = writeText.mock.calls
    expect(text).toContain('# Lockers')
    expect(text).toContain('纪要由 Example Chat 生成，请核对')
    expect(text).toContain('## 摘要\n\nAll lockers are installed (00:05)')
    expect(text).toContain('- [ ] 说话人 2 sends the plan (00:20, 00:31) · 负责人：说话人 2 · 期限：Friday')
    expect(text).toContain('- [ ] Settle the budget (00:47) · 没说谁负责')
    expect(text).toContain('## 没定的问题\n\n没有提到')
  })

  it('offers to write minutes again that cannot be read', async () => {
    captionIpc.answer('ai.interpretation.minutes.read', () => {
      throw new IpcError(minutesErrorCodes.minutes_unreadable)
    })
    await openMinutes()
    expect(screen.getByText(/can't be read/)).toBeVisible()
    expect(await button('Write minutes')).toBeEnabled()
  })
})

describe('settings', () => {
  const openSettings = async () => {
    render(<PopupHost />)
    openAt(`${PAGE}/minutes`)
    return screen.findByRole('group', { name: 'Sections of the minutes' })
  }
  const stored = () => storedPreferences.read('feature.interpretation.minutes.options')

  it('leaves sections out, but never all of them', async () => {
    const sheet = within(await openSettings())
    for (const name of ['Topics', 'Decisions', 'Action items', 'Open questions']) {
      await userEvent.click(sheet.getByRole('checkbox', { name }))
    }
    expect(stored()).toMatchObject({ without: ['topics', 'decisions', 'tasks', 'questions'] })
    expect(sheet.getByRole('checkbox', { name: 'Summary' })).toBeDisabled()

    await userEvent.click(await button('Reset to default: Template'))
    expect(stored()).toMatchObject({ template: 'general', without: [] })
  })

  it('does not leave another template empty', async () => {
    storedPreferences.values['feature.interpretation.minutes.options'] = {
      ...USUAL,
      without: ['summary', 'topics', 'tasks', 'questions']
    } as never
    await openSettings()
    await userEvent.click(screen.getByRole('radio', { name: 'Interview' }))
    await waitFor(() => expect(stored()).toMatchObject({ template: 'interview', without: [] }))
  })

  it('keeps the person’s own request with the template for it', async () => {
    await openSettings()
    expect(screen.queryByRole('textbox', { name: 'Your request' })).toBeNull()
    await userEvent.click(screen.getByRole('radio', { name: 'Custom' }))
    await userEvent.type(await screen.findByRole('textbox', { name: 'Your request' }), 'Conclusions first')
    await userEvent.tab()
    await waitFor(() => expect(stored()).toMatchObject({ template: 'custom', request: 'Conclusions first' }))
  })

  it('writes without asking only after someone agreed to the service', async () => {
    await openSettings()
    const automatic = await screen.findByRole('switch', { name: 'Write minutes after every session' })
    await waitFor(() => expect(automatic).toBeEnabled())
    expect(automatic).not.toBeChecked()
    await userEvent.click(automatic)
    expect(await screen.findByRole('dialog')).toHaveTextContent('every session will go to Example Cloud')
    await confirm('Write minutes after every session?', 'Cancel')
    expect(sent('allow_automatic')).toEqual([])

    await userEvent.click(automatic)
    await confirm('Write minutes after every session?', 'Agree and turn on')
    expect(sent('allow_automatic')).toEqual([{ receiverId: 'cloud-receiver', confirm: true }])
  })

  it('can be turned off without a model, and says on the first page what is missing', async () => {
    refusal = 'model_disabled'
    storedPreferences.values['feature.interpretation.minutes.auto'] = true
    openAt(PAGE)
    expect(await button(/This model or its service is turned off/)).toBeVisible()
    cleanup()
    await openSettings()
    await userEvent.click(screen.getByRole('switch', { name: 'Write minutes after every session' }))
    await waitFor(() => expect(storedPreferences.read('feature.interpretation.minutes.auto')).toBe(false))
  })
})
