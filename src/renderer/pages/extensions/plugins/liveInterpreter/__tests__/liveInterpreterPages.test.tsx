import { act, cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  captionIpc,
  segment,
  snapshot,
  SESSION,
  stateOf,
  storedPreferences
} from '@renderer/components/interpretation/__tests__/captionFixtures'
import i18n from '@renderer/i18n/resolver'
import { attachPluginI18nBridge, uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { type CaptionPlace, LIVE_INTERPRETER_PLUGIN_ID } from '@shared/ai/interpretation'
import { interpretationErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { openAt } from '../../__tests__/pluginPages'
import { getBuiltinUiPlugins } from '../../builtinUiPlugins'
import type { PlaceChange } from '../useCaptionPlace'

vi.mock(
  '@renderer/ipc',
  async () => (await import('@renderer/components/interpretation/__tests__/captionFixtures')).captionIpc.module
)
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')
vi.stubGlobal('api', { preference: storedPreferences.api })
vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useMutation: () => ({ trigger: vi.fn() }),
  useQuery: () => ({ data: [], refetch: vi.fn() }),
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

const { preferenceService } = await import('@data/PreferenceService')

const PAGE = `/app/marketplace/plugins/${LIVE_INTERPRETER_PLUGIN_ID}`
const RECOGNITION = `${PAGE}/recognition`
const CAPTIONS = `${PAGE}/captions`
const TRANSCRIPT = `${PAGE}/transcript`
const GENERAL = `${PAGE}/general`
const EN_ZH = { source: 'en', target: 'zh' }
const ZH_EN = { source: 'zh', target: 'en' }
const LOCAL = {
  id: 'local',
  name: 'Example Local',
  kind: 'local',
  languages: [ZH_EN, EN_ZH, { source: 'ja', target: 'zh' }],
  offline: true,
  status: 'ready'
}
const CLOUD = { ...LOCAL, id: 'cloud', name: 'Example', kind: 'cloud', service: 'Example Cloud', offline: false }
const SCREEN = { x: 0, y: 0, width: 1440, height: 900 }
const USUAL_PLACE: CaptionPlace = {
  workArea: SCREEN,
  anchor: { x: 259, y: 724, width: 922, height: 160 },
  width: null,
  moved: false
}

let enabled: boolean
let engines: object[]
let sequence = 1

const button = (name: string | RegExp) => screen.findByRole('button', { name })
const requestsTo = (name: string) => captionIpc.requestsTo(name)
const read = (key: Parameters<typeof storedPreferences.read>[0]) => storedPreferences.read(key)
const places = () => requestsTo('ai.interpretation.caption_window.set_place') as PlaceChange[]

async function session(phase: Parameters<typeof stateOf>[0], rest: object = {}) {
  await act(async () =>
    captionIpc.emit('ai.interpretation.session_event', {
      type: 'state',
      sequence: ++sequence,
      state: stateOf(phase, rest),
      clock: { elapsedMs: 0, running: true }
    })
  )
}

beforeAll(() => {
  // The pages load when someone opens them.
  configure({ asyncUtilTimeout: 5_000 })
  // jsdom has no layout: the small screen is half as wide as the real one.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: (entries: object[]) => void) {}
      observe() {
        this.callback([{ contentRect: { width: SCREEN.width / 2 } }])
      }
      unobserve() {}
      disconnect() {}
    }
  )
  // jsdom has no PointerEvent, so testing-library would drop the coordinates.
  vi.stubGlobal('PointerEvent', MouseEvent)
  // The sample captions stand still.
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.scrollIntoView = vi.fn()
})

let bridge: { dispose(): void }
let plugins: { dispose(): void }[]
beforeEach(async () => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
  await i18n.changeLanguage('en-US')
  enabled = true
  engines = [LOCAL, CLOUD]
  storedPreferences.values = {}
  preferenceService.clearCache()
  captionIpc.reset()
  captionIpc.answer('system.get_fonts', () => [])
  const item = () => ({
    id: LIVE_INTERPRETER_PLUGIN_ID,
    version: '0.0.1',
    builtin: true,
    source: 'builtin',
    display: { displayName: 'Live Interpretation' },
    installState: enabled ? 'installed-enabled' : 'installed-disabled',
    runtimeState: enabled ? 'active' : 'dormant',
    generation: 1,
    revision: 1,
    skills: [],
    mcpServers: []
  })
  captionIpc.answer('plugin.catalog', () => [item()])
  captionIpc.answer('plugin.get', item)
  captionIpc.answer('plugin.set_enabled', (input) => {
    enabled = (input as { enabled: boolean }).enabled
    return item()
  })
  captionIpc.answer('ai.interpretation.engine.list', () => engines)
  captionIpc.answer('ai.interpretation.session.get_snapshot', () => ({
    ...snapshot('running'),
    state: { phase: 'idle' }
  }))
  captionIpc.answer('ai.interpretation.caption_window.get_place', () => USUAL_PLACE)
  captionIpc.answer('ai.interpretation.caption_window.set_place', (input) => {
    const { box, width } = input as PlaceChange
    return { workArea: SCREEN, anchor: box ?? USUAL_PLACE.anchor, width, moved: box !== null }
  })
  bridge = attachPluginI18nBridge(uiPluginRegistry)
  plugins = getBuiltinUiPlugins().map((plugin) => uiPluginRegistry.registerPlugin(plugin, { enabled: false }))
})
afterEach(() => {
  cleanup()
  for (const plugin of plugins) plugin.dispose()
  bridge.dispose()
  vi.restoreAllMocks()
})

describe('while the plugin is off', () => {
  it('only says so and offers to switch it on', async () => {
    enabled = false
    openAt(PAGE)
    expect(await screen.findByText('Live Interpretation is off')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Captions' })).toBeNull()
    expect(requestsTo('ai.interpretation.engine.list')).toHaveLength(0)

    await userEvent.click(await button('Turn on'))
    expect(requestsTo('plugin.set_enabled')).toEqual([{ pluginId: LIVE_INTERPRETER_PLUGIN_ID, enabled: true }])
    expect(await button('Start')).toBeEnabled()
    expect(screen.queryByText('Live Interpretation is off')).toBeNull()
  })

  it('leads from the address of a topic to the page that says so', async () => {
    enabled = false
    const { address } = openAt(CAPTIONS)
    expect(await screen.findByText('Live Interpretation is off')).toBeVisible()
    expect(address()).toBe(PAGE)
  })
})

describe('the first page', () => {
  it('shows what is set and has no page for permissions that nobody asks for', async () => {
    openAt(PAGE)
    expect(await screen.findByRole('img', { name: 'Caption preview' })).toBeVisible()
    expect(await button('Engine Example Local On this computer')).toBeVisible()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Recognition and translation' })).toHaveAccessibleDescription(
        'On this computer · Chinese ⇄ English'
      )
    )
    expect(screen.getByRole('button', { name: 'Captions' })).toHaveAccessibleDescription(
      'Dark · Original and translation · 28'
    )
    expect(screen.queryByRole('button', { name: 'Permissions' })).toBeNull()
  })

  it('starts with the chosen engine and languages, and stops', async () => {
    storedPreferences.values = {
      'feature.interpretation.engine': 'cloud',
      'feature.interpretation.languages': { first: 'ja', second: 'zh', twoWay: false }
    }
    openAt(PAGE)
    // Where the sound goes is visible before the start.
    expect(await screen.findByText('Audio is sent to Example Cloud')).toBeVisible()
    await userEvent.click(await button('Start'))
    expect(requestsTo('ai.interpretation.session.start')).toEqual([
      { engineId: 'cloud', directions: [{ source: 'ja', target: 'zh' }] }
    ])

    await session('running')
    await userEvent.click(await button('Stop'))
    expect(requestsTo('ai.interpretation.session.stop')).toEqual([{ sessionId: SESSION }])
    await session('stopped')
    expect(await button('Start')).toBeEnabled()
  })

  it('says why a session did not start', async () => {
    captionIpc.answer('ai.interpretation.session.start', () => {
      throw new IpcError(interpretationErrorCodes.busy, 'busy')
    })
    openAt(PAGE)
    await userEvent.click(await button('Start'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Another recording or interpretation is still running.')
  })

  it.each([
    ['no engine is installed', [], 'No interpretation engine is installed.'],
    // Sound leaves this computer only after someone chose that.
    ['only a cloud engine exists', [CLOUD], 'No engine has been chosen.']
  ])('cannot start when %s', async (_case, installed, reason) => {
    engines = installed
    openAt(PAGE)
    expect(await screen.findByRole('alert')).toHaveTextContent(reason)
    expect(await button('Start')).toBeDisabled()
  })
})

describe('recognition and translation', () => {
  it('compares the engines and uses the chosen one', async () => {
    openAt(RECOGNITION)
    const local = await screen.findByRole('radio', { name: 'Example Local' })
    expect(local).toBeChecked()
    expect(local.closest('label')).toHaveTextContent(/Audio stays on this computer.*Works without a connection/)
    const cloud = screen.getByRole('radio', { name: 'Example' })
    expect(cloud.closest('label')).toHaveTextContent(/Audio is sent to Example Cloud.*Needs a connection/)

    await userEvent.click(cloud)
    await waitFor(() => expect(read('feature.interpretation.engine')).toBe('cloud'))
    expect(cloud).toBeChecked()
  })

  it('exchanges the languages and falls back to one way when only that is possible', async () => {
    openAt(RECOGNITION)
    await userEvent.click(await button('Swap languages'))
    await waitFor(() =>
      expect(read('feature.interpretation.languages')).toEqual({ first: 'en', second: 'zh', twoWay: true })
    )
    await userEvent.click(screen.getByRole('combobox', { name: 'First language: English' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Japanese' }))
    await waitFor(() =>
      expect(read('feature.interpretation.languages')).toEqual({ first: 'ja', second: 'zh', twoWay: false })
    )
    expect(screen.getByRole('radio', { name: 'Both ways' })).toBeDisabled()
  })

  it('changes a running session, and keeps the languages only if the session took them', async () => {
    openAt(RECOGNITION)
    await button('Swap languages')
    await session('running', { directions: [ZH_EN, EN_ZH] })
    captionIpc.answer('ai.interpretation.session.set_directions', () => {
      throw new IpcError(interpretationErrorCodes.language_unsupported, 'no')
    })
    await userEvent.click(await button('Swap languages'))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(read('feature.interpretation.languages')).toMatchObject({ first: 'zh', second: 'en' })

    captionIpc.answer('ai.interpretation.session.set_directions', () => undefined)
    await userEvent.click(await button('Swap languages'))
    expect(requestsTo('ai.interpretation.session.set_directions').at(-1)).toMatchObject({ directions: [EN_ZH, ZH_EN] })
    await waitFor(() => expect(read('feature.interpretation.languages')).toMatchObject({ first: 'en', second: 'zh' }))
  })
})

describe('captions', () => {
  const captions = () => button('Move the captions')
  const chosenSpot = () =>
    within(screen.getByRole('radiogroup', { name: 'Position' }))
      .getAllByRole<HTMLInputElement>('radio')
      .find(({ checked }) => checked)?.ariaLabel
  /** Moves the pointer on the small screen, which shows two pixels as one. */
  const drag = (target: Element, x: number, y: number) => {
    fireEvent.pointerDown(target, { button: 0, clientX: 300, clientY: 300 })
    fireEvent.pointerMove(target, { clientX: 300 + x, clientY: 300 + y })
  }

  it('saves the place once, when the captions are dropped, and pulls them into a corner', async () => {
    openAt(CAPTIONS)
    const box = await captions()
    drag(box, 120, -340)
    expect(places()).toHaveLength(0)
    expect(chosenSpot()).toBe('Top right')
    fireEvent.pointerUp(box)
    expect(places()).toEqual([{ box: { x: 502, y: 16, width: 922, height: 160 }, width: null }])
  })

  it('forgets a drag that Escape ends', async () => {
    openAt(CAPTIONS)
    const box = await captions()
    drag(box, 0, -340)
    fireEvent.keyDown(box, { key: 'Escape' })
    fireEvent.pointerUp(box)
    expect(chosenSpot()).toBe('Bottom center')
    expect(places()).toHaveLength(0)
  })

  it('moves with the arrow keys, further with Shift', async () => {
    openAt(CAPTIONS)
    ;(await captions()).focus()
    await userEvent.keyboard('{ArrowLeft}{Shift>}{ArrowUp}{/Shift}')
    expect(places().map(({ box }) => [box!.x, box!.y])).toEqual([
      [249, 724],
      [249, 684]
    ])
  })

  it('widens centred captions on both sides and others only where the handle is', async () => {
    openAt(CAPTIONS)
    await captions()
    const handle = () => document.querySelectorAll('[data-slot=caption-width-handle]')[1]
    drag(handle(), 36, 0)
    fireEvent.pointerUp(handle())
    // 72 pixels on each side: from 64 to 74 percent of the screen.
    expect(places().at(-1)).toEqual({ box: { x: 187, y: 724, width: 1066, height: 160 }, width: 74 })

    await userEvent.click(screen.getByRole('radio', { name: 'Bottom left' }))
    drag(handle(), -36, 0)
    fireEvent.pointerUp(handle())
    expect(places().at(-1)).toEqual({ box: { x: 16, y: 724, width: 994, height: 160 }, width: 69 })
  })

  it('counts every key press, also while an earlier one is still being saved', async () => {
    const answers: (() => void)[] = []
    openAt(CAPTIONS)
    const width = await screen.findByRole('slider', { name: 'Width' })
    captionIpc.answer('ai.interpretation.caption_window.set_place', (input) => {
      const { box, width } = input as PlaceChange
      const place = { ...USUAL_PLACE, anchor: box!, width, moved: true }
      return new Promise((resolve) => answers.push(() => resolve(place)))
    })
    width.focus()
    await userEvent.keyboard('{ArrowRight}{ArrowRight}')
    // The main process tells every window about the first change after the second one was made.
    const [first] = places()
    await act(async () =>
      captionIpc.emit('ai.interpretation.caption_window.place_changed', {
        ...USUAL_PLACE,
        anchor: first.box!,
        width: first.width,
        moved: true
      })
    )
    await userEvent.keyboard('{ArrowRight}')
    expect(places().map(({ width }) => width)).toEqual([65, 66, 67])
    await act(async () => answers.forEach((answer) => answer()))
    expect(width).toHaveAttribute('aria-valuetext', '67%')
    expect(chosenSpot()).toBe('Bottom center')
  })

  it('follows captions that were dragged on the screen itself', async () => {
    openAt(CAPTIONS)
    await captions()
    await act(async () =>
      captionIpc.emit('ai.interpretation.caption_window.place_changed', {
        ...USUAL_PLACE,
        anchor: { ...USUAL_PLACE.anchor, x: 16, y: 16 },
        moved: true
      })
    )
    expect(chosenSpot()).toBe('Top left')
  })

  it('offers the way back only for what was changed', async () => {
    openAt(CAPTIONS)
    await captions()
    expect(screen.queryByRole('button', { name: /^Reset to default/ })).toBeNull()

    screen.getByRole('slider', { name: 'Text size' }).focus()
    await userEvent.keyboard('{ArrowRight}')
    await waitFor(() => expect(read('feature.interpretation.caption.font_size')).toBe(29))
    await userEvent.click(screen.getByRole('radio', { name: 'Top left' }))
    await userEvent.click(await button('Reset to default: Text size'))
    await waitFor(() => expect(read('feature.interpretation.caption.font_size')).toBe(28))
    expect(screen.getByRole('slider', { name: 'Text size' })).toHaveFocus()

    await userEvent.click(await button('Reset to default: Position'))
    expect(places().at(-1)).toEqual({ box: null, width: null })
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Reset to default/ })).toBeNull())
  })
})

describe('font, colors and edge', () => {
  const swatches = (name: string) => within(screen.getByRole('group', { name }))
  const preset = (name: string) =>
    within(screen.getByRole('group', { name: 'Background' })).getByRole('radio', { name })
  const colors = () => [
    read('feature.interpretation.caption.translation_color'),
    read('feature.interpretation.caption.original_color'),
    read('feature.interpretation.caption.background_color')
  ]

  it('offers only fonts that this computer has and names the others', async () => {
    captionIpc.answer('system.get_fonts', () => ['Songti SC', '幼圆'])
    openAt(CAPTIONS)
    const font = async (name: string) =>
      within(await screen.findByRole('radiogroup', { name: 'Font' })).getByRole('radio', { name })
    expect(await screen.findByText('Not installed: Kai')).toBeVisible()
    expect(await font('Kai')).toBeDisabled()
    await userEvent.click(await font('Rounded'))
    expect(read('feature.interpretation.caption.font')).toBe('rounded')
    expect(await font('Serif')).toBeEnabled()
  })

  it('takes a color that is offered, and another preset brings its own colors back', async () => {
    openAt(CAPTIONS)
    await button('Move the captions')
    await userEvent.click(swatches('Translation color').getByRole('radio', { name: 'Yellow' }))
    await userEvent.click(swatches('Original color').getByRole('radio', { name: 'Blue' }))
    await userEvent.click(swatches('Background color').getByRole('radio', { name: 'Navy' }))
    expect(colors()).toEqual(['#ffe45c', '#bfe3ff', '#12324a'])
    // With colors of one's own, the preset in use leads back as well.
    expect(preset('Dark')).not.toBeChecked()

    await userEvent.click(await button('Reset to default: Original color'))
    expect(colors()).toEqual(['#ffe45c', '', '#12324a'])
    await userEvent.click(preset('Light'))
    expect(colors()).toEqual(['', '', ''])
  })

  it('saves a color from the picker once, also when the picker closes at once', async () => {
    openAt(CAPTIONS)
    const saved = vi.spyOn(storedPreferences.api, 'setMultiple')
    await userEvent.click(await button('Custom: Translation color'))
    const plane = await screen.findByRole('slider', { name: 'Color saturation and brightness' })
    plane.focus()
    await userEvent.keyboard('{Shift>}{ArrowDown}{ArrowDown}{ArrowDown}{/Shift}')
    expect(saved).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(read('feature.interpretation.caption.translation_color')).toBe('#b3b3b3'))
    expect(saved).toHaveBeenCalledTimes(1)
    expect(await button('Custom: Translation color')).toHaveAttribute('aria-pressed', 'true')
  })

  it('draws the chosen edge', async () => {
    openAt(CAPTIONS)
    const edges = within(await screen.findByRole('radiogroup', { name: 'Edge' }))
    await userEvent.click(edges.getByRole('radio', { name: 'Shadow' }))
    expect(read('feature.interpretation.caption.edge')).toBe('shadow')
    await userEvent.click(await button('Reset to default: Edge'))
    expect(read('feature.interpretation.caption.edge')).toBe('none')
  })
})

describe('transcript', () => {
  const said = (id: string, startMs: number, source: string, translation: string, speaker?: object) =>
    segment(id, 1, source, {
      startMs,
      final: true,
      translation: { lang: 'zh', settled: translation, tentative: '' },
      ...(speaker && { speaker: speaker as never })
    })
  const SEGMENTS = [
    said('a', 2_000, 'The lockers run all night.', '借阅柜整晚都开着。', { id: 'one' }),
    said('b', 6_000, 'Good.', '很好。', { id: 'one' }),
    said('c', 75_000, 'Who pays?', '谁付钱？', { id: 'two', name: 'Mira' })
  ]
  const GAP = { fromMs: 20_000, toMs: 32_000, reason: 'connection-lost' }

  it('keeps the last session to read and to copy', async () => {
    const user = userEvent.setup()
    captionIpc.answer('ai.interpretation.session.get_snapshot', () =>
      snapshot('stopped', { segments: SEGMENTS, gaps: [GAP as never], clock: { elapsedMs: 80_000, running: false } })
    )
    openAt(TRANSCRIPT)

    const list = within(await screen.findByRole('region', { name: 'Transcript' }))
    expect(list.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '00:02Speaker 1借阅柜整晚都开着。The lockers run all night.',
      '00:06很好。Good.',
      '00:20The connection was lost. 12 s have no captions.',
      '01:15Mira谁付钱？Who pays?'
    ])
    expect(screen.getByText('01:20 · 3 sentences')).toBeInTheDocument()

    await user.click(await button('Copy'))
    expect(await button('Copied')).toBeInTheDocument()
    expect(await navigator.clipboard.readText()).toBe(
      [
        '00:02 Speaker 1\nThe lockers run all night.\n借阅柜整晚都开着。',
        '00:06 Speaker 1\nGood.\n很好。',
        '00:20 The connection was lost. 12 s have no captions.',
        '01:15 Mira\nWho pays?\n谁付钱？'
      ].join('\n\n')
    )
  })

  it('grows with the running session and starts anew with the next one', async () => {
    captionIpc.answer('ai.interpretation.session.get_snapshot', () => snapshot('running'))
    openAt(TRANSCRIPT)
    expect(await screen.findByRole('region', { name: 'In progress' })).toHaveTextContent('Listening.')
    expect(screen.queryByRole('button', { name: 'Copy' })).not.toBeInTheDocument()

    const say = (revision: number, final: boolean) =>
      act(async () =>
        captionIpc.emit('ai.interpretation.session_event', {
          type: 'segment',
          sequence: ++sequence,
          segment: segment('a', revision, 'The lockers run', { final })
        })
      )
    // A sentence is listed once it is finished.
    await say(1, false)
    expect(screen.queryByText('The lockers run')).not.toBeInTheDocument()
    await say(2, true)
    expect(await screen.findByText('The lockers run')).toBeInTheDocument()
    expect(screen.getByText('1 sentence')).toBeInTheDocument()

    await session('starting')
    expect(screen.queryByText('The lockers run')).not.toBeInTheDocument()
  })
})

describe('general', () => {
  it('shows the shortcuts and leads to where each is set', async () => {
    storedPreferences.values = { 'shortcut.interpretation.toggle': { binding: ['Alt', 'L'], enabled: true } }
    openAt(GENERAL)
    const panel = within(await screen.findByRole('region', { name: 'Shortcuts' }))
    expect(await panel.findByRole('img')).toHaveAccessibleName(/L$/)
    expect(panel.getByText('Not set')).toBeInTheDocument()
    expect(
      panel.getByRole('link', { name: 'Pause or resume interpretation: Set shortcut' }).getAttribute('href')
    ).toContain('command=interpretation.pause')
  })
})
