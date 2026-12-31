import { LanguagesPanel } from './InterpreterFirstPage'
import { useInterpreterSession, useInterpreterSetup } from './useInterpreterSetup'

export function RecognitionTopic() {
  const setup = useInterpreterSetup()
  const session = useInterpreterSession(setup)
  return <LanguagesPanel setup={setup} session={session} />
}
