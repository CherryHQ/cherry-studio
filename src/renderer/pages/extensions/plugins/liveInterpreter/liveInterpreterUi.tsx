import { Captions, Languages, Mic, ScrollText, SlidersHorizontal, Sparkles, Volume2 } from 'lucide-react'
import { type ComponentType, lazy, Suspense } from 'react'

import { loggerService } from '@logger'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { ipcApi } from '@renderer/ipc'
import { appLaunchpadPageSlot, defineUiPlugin, type PluginTopicValuesProps } from '@renderer/utils/pluginUi'
import { LIVE_INTERPRETER_PLUGIN_ID } from '@shared/ai/interpretation'

import { isActive } from './interpreterSetup'

const logger = loggerService.withContext('LiveInterpreter')

/** The windows register the plugin when they start. Its pages load when someone opens them. */
function loaded<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  const Page = lazy(async () => ({ default: await load() }))
  return function LoadedPage(props: P) {
    return (
      <Suspense fallback={null}>
        <Page {...props} />
      </Suspense>
    )
  }
}

export const liveInterpreterUi = defineUiPlugin({
  id: LIVE_INTERPRETER_PLUGIN_ID,
  icon: Captions,
  settings: {
    titleKey: 'settings.plugins.names.cherry.live-interpreter',
    icon: Captions,
    component: loaded(() => import('./InterpreterFirstPage').then((page) => page.InterpreterFirstPage)),
    componentPlacement: 'top',
    topicValues: loaded<PluginTopicValuesProps>(() =>
      import('./InterpreterTopicValues').then((page) => page.InterpreterTopicValues)
    ),
    topics: [
      {
        id: 'recognition',
        titleKey: 'interpretation.settings.topic_recognition',
        icon: Languages,
        component: loaded(() => import('./RecognitionTopic').then((page) => page.RecognitionTopic))
      },
      {
        id: 'sound',
        titleKey: 'interpretation.settings.topic_sound',
        icon: Mic,
        component: loaded(() => import('./SoundTopic').then((page) => page.SoundTopic))
      },
      {
        id: 'captions',
        titleKey: 'interpretation.settings.topic_captions',
        icon: Captions,
        component: loaded(() => import('./CaptionsTopic').then((page) => page.CaptionsTopic))
      },
      {
        id: 'spoken',
        titleKey: 'interpretation.settings.topic_spoken',
        icon: Volume2,
        component: loaded(() => import('./SpokenTopic').then((page) => page.SpokenTopic))
      },
      {
        id: 'transcript',
        titleKey: 'interpretation.settings.topic_transcript',
        icon: ScrollText,
        component: loaded(() => import('./TranscriptTopic').then((page) => page.TranscriptTopic))
      },
      {
        id: 'minutes',
        titleKey: 'interpretation.minutes.title',
        icon: Sparkles,
        component: loaded(() => import('./minutes/MinutesTopic').then((page) => page.MinutesTopic))
      },
      {
        id: 'general',
        titleKey: 'interpretation.settings.topic_general',
        icon: SlidersHorizontal,
        component: loaded(() => import('./GeneralTopic').then((page) => page.GeneralTopic))
      }
    ],
    // It has no package, skill or server that the page could show.
    permissionsPage: false
  },
  setup(ctx) {
    ctx.slots.register(appLaunchpadPageSlot, {
      id: 'start',
      titleKey: 'settings.plugins.names.cherry.live-interpreter',
      icon: Captions,
      run: () => {
        ipcApi
          .request('ai.interpretation.caption_window.open_session')
          .catch((error: unknown) => logger.error('Failed to open an interpretation session', error as Error))
      },
      useRunning: () => {
        const state = useCaptionSession()?.state
        return !!state && isActive(state)
      }
    })
  }
})
