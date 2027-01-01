import { application } from '@application'
import { interpretationIpcError, InterpretationRuntimeError } from '@main/ai/interpretation/InterpretationRuntimeError'
import type { InterpretationSessionService } from '@main/ai/interpretation/InterpretationSessionService'
import type { InterpretationMicrophoneService } from '@main/ai/interpretation/microphone/InterpretationMicrophoneService'
import type { InterpretationMicrophoneTestService } from '@main/ai/interpretation/microphone/InterpretationMicrophoneTestService'
import type { InterpretationMinutesService } from '@main/ai/interpretation/minutes/InterpretationMinutesService'
import { MinutesRefusedError } from '@main/ai/interpretation/minutes/MinutesRefusedError'
import { listSpokenVoices } from '@main/ai/interpretation/spokenTranslation/spokenVoices'
import type { InterpretationTranscriptService } from '@main/ai/interpretation/transcripts/InterpretationTranscriptService'
import { TranscriptReadError } from '@main/ai/interpretation/transcripts/TranscriptReadError'
import { minutesErrorCodes, transcriptErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'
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

async function callTranscripts<T>(operation: (service: InterpretationTranscriptService) => Promise<T>): Promise<T> {
  try {
    return await operation(application.get('InterpretationTranscriptService'))
  } catch (error) {
    if (error instanceof TranscriptReadError) {
      throw new IpcError(transcriptErrorCodes[error.reason], error.reason, { reason: error.reason })
    }
    // Anything else comes from the disk, and no engine has failed.
    throw error instanceof InterpretationRuntimeError ? interpretationIpcError(error) : error
  }
}

async function callMicrophoneTest<T>(
  operation: (service: InterpretationMicrophoneTestService) => T | Promise<T>
): Promise<T> {
  try {
    return await operation(application.get('InterpretationMicrophoneTestService'))
  } catch (error) {
    throw interpretationIpcError(error)
  }
}

async function callMinutes<T>(operation: (service: InterpretationMinutesService) => T | Promise<T>): Promise<T> {
  try {
    return await operation(application.get('InterpretationMinutesService'))
  } catch (error) {
    if (!(error instanceof MinutesRefusedError)) throw error
    throw new IpcError(minutesErrorCodes[error.reason], error.reason, { reason: error.reason })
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
  'ai.interpretation.transcript.list': () => callTranscripts((service) => service.list()),
  'ai.interpretation.transcript.read': ({ sessionId }) => callTranscripts((service) => service.read(sessionId)),
  'ai.interpretation.transcript.retry': () => callTranscripts((service) => service.retry()),
  'ai.interpretation.transcript.delete': ({ sessionId }) => callTranscripts((service) => service.delete(sessionId)),
  'ai.interpretation.transcript.delete_all': () => callTranscripts((service) => service.deleteAll()),
  'ai.interpretation.minutes.get_receiver': () => callMinutes((service) => service.getReceiver()),
  'ai.interpretation.minutes.get_run': () => callMinutes((service) => service.getState()),
  'ai.interpretation.minutes.read': ({ sessionId }) =>
    callMinutes(async (service) => (await service.readMinutes(sessionId)) ?? null),
  'ai.interpretation.minutes.start': (input) =>
    callMinutes(async (service) => {
      await service.start(input)
    }),
  'ai.interpretation.minutes.retry': (agreement) => callMinutes((service) => void service.retry(agreement)),
  'ai.interpretation.minutes.cancel': () => callMinutes((service) => service.cancel()),
  'ai.interpretation.minutes.edit_point': ({ sessionId, writtenAt, pointId, edit }) =>
    callMinutes((service) => service.editPoint(sessionId, writtenAt, pointId, edit)),
  'ai.interpretation.minutes.restore_previous': ({ sessionId }) =>
    callMinutes((service) => service.restorePrevious(sessionId)),
  'ai.interpretation.minutes.delete': ({ sessionId }) => callMinutes((service) => service.deleteMinutes(sessionId)),
  'ai.interpretation.minutes.allow_automatic': (agreement) =>
    callMinutes((service) => service.allowAutomatic(agreement)),
  'ai.interpretation.microphone.get_state': () => callMicrophone((service) => service.getState()),
  'ai.interpretation.microphone.open_settings': () => callMicrophone((service) => service.openSettings()),
  'ai.interpretation.microphone.begin_test': (_input, { senderId }) =>
    callMicrophoneTest((service) => service.begin(senderId)),
  'ai.interpretation.microphone.write_test': (input, { senderId }) =>
    callMicrophoneTest((service) => service.write(senderId, input)),
  'ai.interpretation.microphone.finish_test': (input, { senderId }) =>
    callMicrophoneTest((service) => service.finish(senderId, input)),
  'ai.interpretation.system_sound.get_state': () => callMicrophone((service) => service.getSystemSoundState()),
  'ai.interpretation.system_sound.open_settings': () => callMicrophone((service) => service.openSystemSoundSettings()),
  'ai.interpretation.system_sound.begin_check': (_input, { senderId }) =>
    callMicrophone((service) => service.beginSystemSoundCheck(senderId)),
  'ai.interpretation.system_sound.finish_check': (input, { senderId }) =>
    callMicrophone((service) => service.finishSystemSoundCheck(senderId, input)),
  'ai.interpretation.caption_window.open_session': () =>
    application.get('InterpretationCaptionWindowService').openSession(),
  'ai.interpretation.caption_window.get_place': async () =>
    application.get('InterpretationCaptionWindowService').getPlace(),
  'ai.interpretation.caption_window.set_place': (place) =>
    application.get('InterpretationCaptionWindowService').setPlace(place),
  'ai.interpretation.session.rename_speaker': ({ sessionId, speakerId, name }) =>
    callInterpretation((service) => service.renameSpeaker(sessionId, speakerId, name)),
  'ai.interpretation.caption_window.set_layout': async (layout, { senderId }) =>
    application.get('InterpretationCaptionWindowService').setLayout(senderId, layout),
  'ai.interpretation.caption_window.drag': async (step, { senderId }) =>
    application.get('InterpretationCaptionWindowService').drag(senderId, step),
  'ai.interpretation.caption_window.drag_side': (input, { senderId }) =>
    application.get('InterpretationCaptionWindowService').dragSide(senderId, input),
  'ai.interpretation.caption_window.move_by': async (offset, { senderId }) =>
    application.get('InterpretationCaptionWindowService').moveBy(senderId, offset),
  'ai.interpretation.caption_window.widen_by': (percent, { senderId }) =>
    application.get('InterpretationCaptionWindowService').widenBy(senderId, percent),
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
