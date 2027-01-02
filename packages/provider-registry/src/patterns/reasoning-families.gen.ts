/**
 * GENERATED FILE — DO NOT EDIT.
 *
 * Compiled from `Creator.reasoningFamilies` declarations (creators/*.ts)
 * by scripts/generate-catalog.ts — edit the creator and run `pnpm generate`.
 * Array order is match priority (CREATORS order × declaration order).
 */
import type { ReasoningFamilyRule } from '../schemas/model'

export const REASONING_FAMILY_RULES: readonly ReasoningFamilyRule[] = [
  // alibaba
  { pattern: '^qwen3-(?=.*(?:coder|instruct))', toggle: false, template: true },
  { pattern: '^qwen3(?:-vl)?-.*thinking', toggle: false },
  { pattern: '^qwen3[.-]8-max-preview', toggle: false },
  { pattern: '^qwen3[.-]8-flash$', effort: ['low', 'medium', 'xhigh'], budget: { min: 0, max: 262144 }, toggle: true },
  { pattern: '^qwen3[.-]8-flash-next$', effort: ['low', 'medium', 'xhigh'] },
  { pattern: '^qwq|^qvq', toggle: false },
  { pattern: '^qwen4-35b-a3b$', effort: ['low', 'high', 'xhigh'], budget: { min: 1, max: 262144 }, toggle: true },
  { pattern: '^qwen', toggle: true, template: true },
  { pattern: 'qwen3-235b-a22b-thinking-2507$', budget: { min: 0, max: 81920 }, template: true },
  { pattern: 'qwen3-30b-a3b-thinking-2507$', budget: { min: 0, max: 81920 }, template: true },
  { pattern: 'qwen3-vl-235b-a22b-thinking$', budget: { min: 0, max: 81920 }, template: true },
  { pattern: 'qwen3-vl-30b-a3b-thinking$', budget: { min: 0, max: 81920 }, template: true },
  { pattern: 'qwen-plus-2025-07-14$', budget: { min: 0, max: 38912 }, template: true },
  { pattern: 'qwen-plus-2025-04-28$', budget: { min: 0, max: 38912 }, template: true },
  { pattern: 'qwen3-1[.-]7b$', budget: { min: 0, max: 30720 }, template: true },
  { pattern: 'qwen3-0[.-]6b$', budget: { min: 0, max: 30720 }, template: true },
  { pattern: 'qwen-plus.*$', budget: { min: 0, max: 81920 }, template: true },
  { pattern: 'qwen-turbo.*$', budget: { min: 0, max: 38912 }, template: true },
  { pattern: 'qwen-flash.*$', budget: { min: 0, max: 81920 }, template: true },
  { pattern: 'qwen3-max(-.*)?$', budget: { min: 0, max: 81920 }, template: true },
  { pattern: 'qwen-max-latest$', budget: { min: 0, max: 81920 }, template: true },
  { pattern: '^qwen3[.-][5-7](?!\\d)', budget: { min: 0, max: 81920 }, template: true },
  { pattern: 'qwen3-(?!max)(?!\\d+[.-]max).*$', budget: { min: 1024, max: 38912 }, template: true },
  { pattern: '^qwen4-max$' },
  { pattern: '^qwen3.*thinking' },
  { pattern: 'qwq|qvq' },
  { pattern: '^(?!.*(?:coder|asr|tts|reranker|embedding|instruct|thinking))qwen-?3[.-][5-9](?!\\d)' },
  {
    pattern:
      '^(?!.*(?:coder|asr|tts|reranker|embedding|instruct|thinking))(?:qwen3-max(?!-2025-09-23)|qwen-max-latest)(?:-|$)'
  },
  {
    pattern:
      '^(?!.*(?:coder|asr|tts|reranker|embedding|instruct|thinking))qwen(?:3[.-][5-9])?-(?:plus|flash|turbo)(?:-|$)'
  },
  { pattern: '^(?!.*(?:coder|asr|tts|reranker|embedding|instruct|thinking))qwen-?3-\\d' },
  { pattern: '^(?!.*(?:coder|instruct))qwen-?3-(?:vl|omni|next)' },
  // amazon
  { pattern: '^nova-2' },
  // anthropic
  {
    pattern: '^(?:(?:[\\w-]+\\.)?anthropic\\.)?claude-haiku-5[.-]5(?:$|[\\[ @:-])',
    effort: ['low', 'medium', 'high', 'xhigh', 'max'],
    toggle: true,
    wireDialect: 'effort'
  },
  {
    pattern: '^(?:(?:[\\w-]+\\.)?anthropic\\.)?claude-sonnet-5[.-]5(?:$|[\\[ @:-])',
    effort: ['low', 'medium', 'high', 'xhigh', 'max'],
    toggle: true,
    wireDialect: 'adaptive-between-tools'
  },
  {
    pattern: '^(?:(?:[\\w-]+\\.)?anthropic\\.)?claude-(?:opus-5[.-][56]|sonnet-5[.-]6)(?:$|[\\[ @:-])',
    effort: ['low', 'medium', 'high', 'xhigh', 'max'],
    toggle: false,
    wireDialect: 'adaptive-always'
  },
  {
    pattern: '^(?:(?:[\\w-]+\\.)?anthropic\\.)?claude-fable-5[.-]2(?:$|[\\[ @:-])',
    effort: ['low', 'medium', 'high', 'xhigh', 'max'],
    toggle: false,
    wireDialect: 'adaptive-always'
  },
  {
    pattern: '^(?:anthropic\\.)?claude-fable',
    effort: ['low', 'medium', 'high', 'max'],
    toggle: false,
    wireDialect: 'effort'
  },
  {
    pattern:
      '^(?:anthropic\\.)?claude-(?:(?:opus|sonnet|haiku)-(?:4[.-][6-9]|[5-9])(?!\\d)|(?:opus|sonnet|haiku)-latest)',
    effort: ['low', 'medium', 'high', 'max'],
    toggle: true,
    wireDialect: 'effort'
  },
  { pattern: '^(?:anthropic\\.)?claude', toggle: true, wireDialect: 'budget', template: true },
  {
    pattern: '(?:anthropic\\.)?claude-opus-4[.-]7(?:[@\\-:][\\w\\-:]+)?$',
    budget: { min: 1024, max: 128000 },
    template: true
  },
  {
    pattern: '(?:anthropic\\.)?claude-opus-4[.-]6(?:[@\\-:][\\w\\-:]+)?$',
    budget: { min: 1024, max: 128000 },
    template: true
  },
  {
    pattern: '(?:anthropic\\.)?claude-(:?sonnet|haiku)-4[.-]6.*(?:-v\\d+:\\d+)?$',
    budget: { min: 1024, max: 64000 },
    template: true
  },
  {
    pattern: '(?:anthropic\\.)?claude-(:?haiku|sonnet|opus)-4[.-]5.*(?:-v\\d+:\\d+)?$',
    budget: { min: 1024, max: 64000 },
    template: true
  },
  {
    pattern: '(?:anthropic\\.)?claude-opus-4[.-]1.*(?:-v\\d+:\\d+)?$',
    budget: { min: 1024, max: 32000 },
    template: true
  },
  {
    pattern: '(?:anthropic\\.)?claude-sonnet-4(?:[.-]0)?(?:[@-](?:\\d{4,}|[a-z][\\w-]*))?(?:-v\\d+:\\d+)?$',
    budget: { min: 1024, max: 64000 },
    template: true
  },
  {
    pattern: '(?:anthropic\\.)?claude-opus-4(?:[.-]0)?(?:[@-](?:\\d{4,}|[a-z][\\w-]*))?(?:-v\\d+:\\d+)?$',
    budget: { min: 1024, max: 32000 },
    template: true
  },
  {
    pattern: '(?:anthropic\\.)?claude-3[.-]7.*sonnet.*(?:-v\\d+:\\d+)?$',
    budget: { min: 1024, max: 64000 },
    template: true
  },
  { pattern: 'claude-3-7-sonnet|claude-3\\.7-sonnet' },
  { pattern: 'claude-(?:sonnet|opus|haiku)-4' },
  // baichuan
  { pattern: 'baichuan-m2$', budget: { min: 0, max: 30000 }, template: true },
  { pattern: 'baichuan-m3$', budget: { min: 0, max: 30000 }, template: true },
  { pattern: '^baichuan-m[23]$' },
  // bailing
  { pattern: 'ring-(?:1t|mini|flash)' },
  { pattern: '^ling-3[.-]0-flash' },
  // bytedance
  {
    pattern: 'doubao-seed-1-6-(?:lite-)?251015|doubao-seed-2[.-]\\d|doubao-seed-1[.-]8',
    effort: ['minimal', 'low', 'medium', 'high']
  },
  {
    pattern: 'doubao-(1-5-thinking-pro-m|seed-1[.-]6)(?!-(?:flash|thinking)(?:-|$))(?:-lite)?(?!-251015)(?:-\\d+)?$',
    effort: ['none', 'auto', 'high']
  },
  {
    pattern:
      'doubao-(?:1[.-]5-thinking-vision-pro|1[.-]5-thinking-pro-m|seed-1[.-][68](?:-flash)?(?!-thinking(?:-|$))|seed-code(?:-preview)?(?:-\\d+)?|seed-2[.-]\\d(?:-[\\w-]+)?)(?:-[\\w-]+)*',
    effort: ['none', 'high'],
    budget: { min: 0, max: 30720 }
  },
  {
    pattern:
      'doubao-(?:1[.-]5-thinking-vision-pro|1[.-]5-thinking-pro-m|seed-1[.-][68](?:-flash)?(?!-thinking(?:-|$))|seed-code(?:-preview)?(?:-\\d+)?|seed-2[.-]\\d(?:-[\\w-]+)?)(?:-[\\w-]+)*'
  },
  { pattern: 'seed-oss' },
  { pattern: '^seed-[12][.-]\\d' },
  // cognition
  { pattern: '^swe-2(?:-flash)?$', effort: ['medium', 'high', 'max'] },
  { pattern: '^swe-2[.-]1(?:-ultrafast)?$', effort: ['low', 'medium', 'high', 'xhigh', 'max'] },
  // cohere
  { pattern: '^command-a-plus' },
  { pattern: '^north-mini-code' },
  // deepseek
  { pattern: '^deepseek-v(?:[4-9]\\d*|[1-9]\\d{1,})(?:\\.\\d+)?', effort: ['none', 'low', 'high', 'max'] },
  { pattern: '^deepseek-flash', effort: ['none', 'low', 'high', 'max'] },
  { pattern: 'deepseek-(?:chat|v3(?:\\.\\d|-\\d))', toggle: true, template: true },
  { pattern: '(\\w+-)?deepseek-v3(?:\\.\\d|-\\d)(?:(\\.|-)(?!speciale$)\\w+)?$' },
  { pattern: 'deepseek-chat' },
  { pattern: 'deepseek-v(?:[4-9]\\d*|[1-9]\\d{1,})(?:\\.\\d+)?(?:-[\\w]+)*(?=$|[:/])' },
  { pattern: 'deepseek-v3\\.2-speciale' },
  // google
  { pattern: '^gemini-4(?:[.-]|$)', wireDialect: 'effort', template: true },
  { pattern: '^gemini-4-argon(?:$|[ @:-])', effort: ['low', 'medium', 'high'], toggle: false },
  { pattern: '^gemini-4-carbon(?:$|[ @:-])', effort: ['low', 'medium', 'high'], toggle: false },
  { pattern: '^gemini-4-hydrogen(?:$|[ @:-])', effort: ['low', 'medium', 'high', 'xhigh'], toggle: false },
  { pattern: '^gemini-4-neon(?:$|[ @:-])', effort: ['low', 'medium', 'high', 'xhigh'], toggle: false },
  {
    pattern: '^gemini-helium(?:$|[ @:-])',
    effort: ['minimal', 'low', 'medium', 'high'],
    toggle: false,
    wireDialect: 'effort'
  },
  { pattern: '^gemini-2', wireDialect: 'budget', template: true },
  { pattern: '^gemini-omni', wireDialect: 'budget', template: true },
  { pattern: '^gemini-robotics', wireDialect: 'budget', template: true },
  { pattern: '^gemini-(?:3|flash-latest|pro-latest|flash-lite-latest)', wireDialect: 'effort', template: true },
  { pattern: '^(?:gemini-nano-banana|nano-banana-pro)', wireDialect: 'effort', template: true },
  { pattern: '^gemma-?4', toggle: true },
  { pattern: '^gemini-nano-banana', effort: ['minimal', 'medium', 'high'] },
  { pattern: '^gemini-3(?:[.-]\\d+)?-flash|^gemini-flash-latest', effort: ['minimal', 'low', 'medium', 'high'] },
  { pattern: '^(?:gemini-3-pro|nano-banana-pro)', effort: ['low', 'high'] },
  { pattern: '^gemini-3\\.\\d+-pro|^gemini-pro-latest', effort: ['low', 'medium', 'high'] },
  { pattern: '^gemini-robotics', toggle: true },
  { pattern: '^gemini-[\\d.]+.*flash', toggle: true, template: true },
  { pattern: 'gemini-2[.-]5-flash-lite.*$', budget: { min: 512, max: 24576 }, template: true },
  { pattern: 'gemini-flash-lite-latest$', budget: { min: 512, max: 24576 }, template: true },
  { pattern: 'gemini-flash-latest$', budget: { min: 0, max: 24576 }, template: true },
  { pattern: 'gemini-pro-latest$', budget: { min: 128, max: 32768 }, template: true },
  { pattern: 'gemini-.*-flash.*$', budget: { min: 0, max: 24576 }, template: true },
  { pattern: 'gemini-.*-pro.*$', budget: { min: 128, max: 32768 }, template: true },
  { pattern: '^gemini.*thinking' },
  { pattern: 'gemini-3(?:[.-]\\d+)?-pro-image' },
  { pattern: '^gemini-3(?:[.-]\\d+)?-flash-tts' },
  {
    pattern:
      '^(?!.*(?:tts|gemini-2[.-]5-flash-image$)).*gemini-(?:2[.-]5.*(?:-latest)?|3(?:[.-]\\d+)?-(?:flash|pro)(?:-preview)?|flash-latest|pro-latest|flash-lite-latest)(?:-[\\w-]+)*$'
  },
  { pattern: '^gemini-omni-flash' },
  { pattern: '^gemini-robotics' },
  { pattern: 'gemma-?4' },
  // iflytek
  { pattern: '^xopdeepseekv3\\d', toggle: true },
  { pattern: '^xopdeepseekv[4-9]', effort: ['none', 'high', 'max'] },
  { pattern: '^xopkimik(?:2[5-9]\\d*|[3-9]\\d*)', toggle: true },
  { pattern: '^xopqwen3[5-9]\\d*', budget: { min: 0, max: 81920 } },
  { pattern: '^xopqwen3[5-9]\\d*', toggle: true },
  { pattern: '^xopglmv?(?:4[5-7]|5\\d*)', toggle: true },
  { pattern: '^xsparkx2', toggle: true },
  // inception
  { pattern: '^mercury-2' },
  // meituan
  { pattern: '^longcat-2[.-]0$', toggle: true },
  { pattern: '^longcat-2[.-]5$', toggle: true },
  // meta
  { pattern: '^muse-spark-open(?:-|$)', effort: ['low', 'medium', 'high', 'xhigh'], toggle: false },
  { pattern: '^muse-spark' },
  // minimax
  { pattern: '^minimax-m(?:4|3[.-]1-flash)$', effort: ['low', 'medium', 'high', 'xhigh', 'max'], toggle: false },
  { pattern: '^minimax-deepseek-flash$', effort: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], toggle: true },
  { pattern: 'minimax-m\\d' },
  // mistral
  { pattern: '^mistral-large-4(?:[-.]|$)', effort: ['low', 'medium', 'high'] },
  { pattern: '^mistral-small-2603', effort: ['none', 'high'] },
  { pattern: 'magistral' },
  { pattern: 'mistral-small-2603' },
  { pattern: '^mistral-(?:small|medium)(?!.*instruct)' },
  // moonshot
  { pattern: '^k3[.-]2-flash$', effort: ['low', 'high', 'max'], toggle: false },
  { pattern: '^kimi-k3[.-]1-pro(?:-highspeed)?$', effort: ['low', 'high', 'max'], toggle: false },
  { pattern: '^kimi-k2[.-]7-code', toggle: false },
  { pattern: '^kimi-k2[.-]8-preview$', effort: ['low', 'high', 'max'] },
  { pattern: '^kimi-k3$', effort: ['low', 'high', 'max'], toggle: true },
  { pattern: '^kimi-k3-fast$', effort: ['low', 'high', 'max'] },
  { pattern: '^kimi-k2[.-][5-9]\\d*', toggle: true },
  { pattern: 'kimi-k2[.-][5-9]\\d*(?!-preview)', budget: { min: 0, max: 30720 }, template: true },
  { pattern: '^kimi-k2-thinking(?:-turbo)?$|^kimi-k(?:2[.-][5-9]\\d*|[3-9]\\d*(?:[.-]\\d+)?)(?:-[\\w-]+)?$' },
  // nvidia
  { pattern: '(?:llama-3-1-)?nemotron-(?:\\d+(?:-\\d+)*-)?(?:nano|super|ultra|lightning)' },
  { pattern: '^muse-glimmer' },
  // openai
  { pattern: '^gpt-6[.-]3-astra(?:$|-)', effort: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { pattern: '^gpt-6[.-]2-(?:astra|sol)(?:$|-)', effort: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { pattern: '^gpt-6[.-]1-sol(?:$|-)', effort: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { pattern: '^gpt-6-astra', effort: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { pattern: '^(?:o\\d|gpt).*deep[-_]?research', effort: ['medium'] },
  { pattern: '^gpt-5[.-]1-codex-max', effort: ['medium', 'high', 'xhigh'] },
  { pattern: '^gpt-5[.-]1-codex', effort: ['medium', 'high'] },
  { pattern: '^gpt-5[.-]1(?!\\d)(?!.*chat)', effort: ['none', 'low', 'medium', 'high'] },
  { pattern: '^gpt-5-pro', effort: ['high'] },
  { pattern: '^gpt-5[.-]\\d+-pro', effort: ['medium', 'high', 'xhigh'] },
  { pattern: '^gpt-5-codex', effort: ['low', 'medium', 'high'] },
  { pattern: '^gpt-5[.-]\\d+-codex', effort: ['low', 'medium', 'high', 'xhigh'] },
  { pattern: '^gpt-5[.-]\\d+(?!.*chat)', effort: ['none', 'low', 'medium', 'high', 'xhigh'] },
  { pattern: '^gpt-5(?![.-]\\d)(?!.*chat)', effort: ['minimal', 'low', 'medium', 'high'] },
  { pattern: '^gpt-6', effort: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },
  { pattern: '^gpt-oss', effort: ['low', 'medium', 'high'] },
  { pattern: '^o1(?!-preview|-mini)|^o3|^o4', effort: ['low', 'medium', 'high'] },
  { pattern: '^o\\d+(?:-[\\w-]+)?$' },
  { pattern: '^(?!.*o1-(?:preview|mini)).*o1' },
  { pattern: '^(?!.*o3-mini).*o3' },
  { pattern: 'gpt-oss' },
  { pattern: '^(?!.*chat).*gpt-5' },
  { pattern: '^gpt-realtime-2' },
  // perplexity
  { pattern: '^sonar-reasoning|^sonar-deep-research', effort: ['low', 'medium', 'high'] },
  { pattern: 'sonar-deep-research' },
  // recursive
  { pattern: '^flint-v1[.-]0$', effort: ['low', 'medium', 'high'] },
  // reflection
  { pattern: '^beam$', effort: ['low', 'medium', 'high', 'xhigh', 'max'] },
  // sakana
  { pattern: '^fugu-(?:max|ultra(?:-v2)?)$', effort: ['high', 'xhigh', 'max'] },
  { pattern: '^namazu$', effort: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
  // stepfun
  { pattern: '^step-5$', effort: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { pattern: '^step-5-preview$', effort: ['low', 'medium', 'high'] },
  { pattern: 'step-3' },
  { pattern: 'step-r1-v-mini' },
  // tencent
  { pattern: '^hunyuan-a13b', toggle: true },
  { pattern: 'hunyuan-a13b', budget: { min: 0, max: 30720 }, template: true },
  { pattern: 'hunyuan-t1' },
  { pattern: 'hunyuan-a13b' },
  { pattern: '^hy[34]' },
  // thinkingmachines
  { pattern: '^inkling(?:-|$)' },
  // upstage
  { pattern: '^solar-pro-?[2-9]' },
  // vercel
  { pattern: '^muse-spark' },
  { pattern: '^interfaze' },
  { pattern: '^laguna-s' },
  // xai
  { pattern: '^grok-4\\.3(?!.*non-reasoning)', effort: ['none', 'low', 'medium', 'high'] },
  { pattern: '^grok-4[.-][67](?!.*non-reasoning)', effort: ['low', 'medium', 'high', 'xhigh'] },
  { pattern: '^grok-3-mini', effort: ['low', 'high'] },
  { pattern: '\\bgrok-(?:3-mini|4|4-fast)(?:-[\\w-]+)?\\b' },
  { pattern: 'grok-build' },
  // xiaomi
  {
    pattern: 'mimo-v2[.-]5(?:-pro)?(?!-)|mimo-v2[.-]6-(?:flash|pro|pro-ultraspeed)(?!-)|mimo-v2-(?:flash|pro|omni)',
    toggle: true
  },
  { pattern: 'mimo-v2[.-]5-pro-ultraspeed' },
  // zhipu
  { pattern: 'glm-5[.-][34](?:-|$)', effort: ['low', 'high', 'max'], toggle: false },
  { pattern: 'glm-?5|glm-4[.-][567]', toggle: true },
  { pattern: 'glm-zero-preview' },
  { pattern: 'glm-z1' }
]
