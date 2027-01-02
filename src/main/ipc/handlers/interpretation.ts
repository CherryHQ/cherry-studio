import { application } from '@application'
import { interpretationIpcError } from '@main/ai/interpretation/InterpretationRuntimeError'
import type { InterpretationSessionService } from '@main/ai/interpretation/InterpretationSessionService'
import type { InterpretationMicrophoneService } from '@main/ai/interpretation/microphone/InterpretationMicrophoneService'
import { listSpokenVoices } from '@main/ai/interpretation/spokenTranslation/spokenVoices'
import type { interpretationRequestSchemas } from '@shared/ipc/schemas/interpretation'
import type { IpcHandlersFor } from '@shared/ipc/types'

async function callInterpretation<T>(operation: (service: InterpretationSessionService) => T | Promise<T>): Promise<T> {
  try {
    return await operation(application.get('InterpretationSessionService'))
  } catch (error) {
    throw interpretationIpcError(error)
  }
}

async function callMicrophone<T>(operation: (service: InterpretationMicrophoneService) => T | Promise<T>): Promise<T> {
  try {
    return await operation(application.get('InterpretationMicrophoneService'))
  } catch (error) {
    throw interpretationIpcError(error)
  }
}

export const interpretationHandlers: IpcHandlersFor<typeof interpretationRequestSchemas> = {
  'ai.interpretation.engine.list': () => callInterpretation((service) => service.listEngines()),
  'ai.interpretation.engine.list_models': () => callInterpretation((service) => service.listModels()),
  'ai.interpretation.session.start': (input) => callInterpretation((service) => service.start(input)),
  'ai.interpretation.session.set_directions': ({ sessionId, directions }) =>
    callInterpretation((service) => service.setDirections(sessionId, directions)),
  'ai.interpretation.session.pause': ({ sessionId }) => callInterpretation((service) => service.pause(sessionId)),
  'ai.interpretation.session.resume': ({ sessionId }) => callInterpretation((service) => service.resume(sessionId)),
  'ai.interpretation.session.stop': ({ sessionId }) => callInterpretation((service) => service.stop(sessionId)),
  'ai.interpretation.session.get_snapshot': () => callInterpretation((service) => service.getSnapshot()),
  'ai.interpretation.session.clear_transcript': ({ sessionId }) =>
    callInterpretation((service) => service.clearTranscript(sessionId)),
  'ai.interpretation.microphone.get_state': () => callMicrophone((service) => service.getState()),
  'ai.interpretation.microphone.open_settings': () => callMicrophone((service) => service.openSettings()),
  'ai.interpretation.caption_window.get_place': async () =>
    application.get('InterpretationCaptionWindowService').getPlace(),
  'ai.interpretation.caption_window.set_place': (place) =>
    application.get('InterpretationCaptionWindowService').setPlace(place),
  'ai.interpretation.caption_window.set_layout': async (layout, { senderId }) =>
    application.get('InterpretationCaptionWindowService').setLayout(senderId, layout),
  'ai.interpretation.caption_window.drag': async (step, { senderId }) =>
    application.get('InterpretationCaptionWindowService').drag(senderId, step),
  'ai.interpretation.caption_window.move_by': async (offset, { senderId }) =>
    application.get('InterpretationCaptionWindowService').moveBy(senderId, offset),
  'ai.interpretation.caption_window.pass_clicks': async (pass, { senderId }) =>
    application.get('InterpretationCaptionWindowService').passClicks(senderId, pass),
  'ai.interpretation.capture.attach': (_input, { senderId }) => callMicrophone((service) => service.attach(senderId)),
  'ai.interpretation.capture.report': (input, { senderId }) =>
    callMicrophone((service) => service.report(senderId, input)),
  'ai.interpretation.capture.write': (input, { senderId }) =>
    callMicrophone((service) => service.write(senderId, input)),
  'ai.interpretation.spoken.get_state': async () => application.get('SpokenTranslationService').getState(),
  'ai.interpretation.spoken.list_voices': async ({ language }) => {
    try {
      return await listSpokenVoices(language)
    } catch (error) {
      throw interpretationIpcError(error)
    }
  },
  'ai.interpretation.spoken.sample': async (input) => {
    try {
      return await application.get('SpokenTranslationService').sample(input)
    } catch (error) {
      throw interpretationIpcError(error)
    }
  },
  'ai.interpretation.spoken.report': async (input, { senderId }) =>
    application.get('SpokenTranslationService').report(senderId, input)
}
