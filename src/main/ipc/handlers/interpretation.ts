import { application } from '@application'
import { interpretationIpcError, InterpretationRuntimeError } from '@main/ai/interpretation/InterpretationRuntimeError'
import type { InterpretationSessionService } from '@main/ai/interpretation/InterpretationSessionService'
import type { InterpretationMicrophoneService } from '@main/ai/interpretation/microphone/InterpretationMicrophoneService'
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

/** Sessions only hear the microphone so far. Without an answer, the settings offer no other source. */
async function refuseSystemSound(): Promise<never> {
  throw interpretationIpcError(new InterpretationRuntimeError('system_sound_unsupported'))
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
  'ai.interpretation.system_sound.get_state': refuseSystemSound,
  'ai.interpretation.system_sound.open_settings': refuseSystemSound,
  'ai.interpretation.system_sound.begin_check': refuseSystemSound,
  'ai.interpretation.system_sound.finish_check': refuseSystemSound,
  'ai.interpretation.caption_window.open_session': () =>
    application.get('InterpretationCaptionWindowService').openSession(),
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
    callMicrophone((service) => service.write(senderId, input))
}
