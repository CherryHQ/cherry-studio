import type { LocalTranslationModelFacts } from '@shared/ai/localTranslation'

/** The "Default Translation" templates of the Hy-MT3 model card. A Chinese prompt names the language in Chinese. */
export function translationPrompt(
  { languages }: LocalTranslationModelFacts,
  { text, from, to }: { text: string; from: string; to: string }
): string {
  const [english, chinese] = languages[to]
  return from === 'zh' || from === 'zh-Hant'
    ? `将以下文本翻译为${chinese}，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}`
    : `Translate the following text into ${english}. Note that you should only output the translated result without any additional explanation:\n\n${text}`
}
