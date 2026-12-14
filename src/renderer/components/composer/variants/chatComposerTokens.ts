import { composerFileTokenId, composerKnowledgeBaseTokenId } from './shared/composerTokens'

export { fileToComposerToken, getComposerTokenIds, knowledgeBaseToComposerToken } from './shared/composerTokens'

export const chatComposerTokenId = {
  file: composerFileTokenId,
  knowledge: composerKnowledgeBaseTokenId
}
