import type { TFunction } from 'i18next'
import { FileSearch, Mic, Paperclip, Pointer, Zap } from 'lucide-react'

import { type ComposerToolScope, type ToolComposerToolbarContribution, TopicType } from './types'

interface ComposerToolbarManifestDefinition {
  toolbar: ToolComposerToolbarContribution
  label: (t: TFunction) => string
  visibleInScopes: ComposerToolScope[]
}

export interface ComposerToolbarManifest extends ToolComposerToolbarContribution {
  label: string
}

export const ATTACHMENT_TOOLBAR_MANIFEST: ComposerToolbarManifestDefinition = {
  toolbar: {
    id: 'attachment',
    kind: 'dialog',
    order: 10,
    icon: <Paperclip />
  },
  label: (t) => t('chat.input.upload.attachment'),
  visibleInScopes: [TopicType.Chat, TopicType.Session, 'quick-assistant', 'painting']
}

export const DICTATION_TOOLBAR_MANIFEST: ComposerToolbarManifestDefinition = {
  toolbar: {
    id: 'dictation',
    kind: 'command',
    order: 60,
    icon: <Mic />,
    availableWithoutModel: true
  },
  label: (t) => t('chat.input.dictation.title'),
  visibleInScopes: []
}

export const KNOWLEDGE_BASE_TOOLBAR_MANIFEST: ComposerToolbarManifestDefinition = {
  toolbar: {
    id: 'knowledge-base',
    kind: 'panel',
    order: 40,
    icon: <FileSearch />
  },
  label: (t) => t('chat.input.knowledge_base'),
  visibleInScopes: [TopicType.Chat, TopicType.Session]
}

export const QUICK_PHRASES_TOOLBAR_MANIFEST: ComposerToolbarManifestDefinition = {
  toolbar: {
    id: 'quick-phrases',
    kind: 'panel',
    order: 70,
    icon: <Zap />
  },
  label: (t) => t('settings.prompts.title'),
  visibleInScopes: [TopicType.Chat, TopicType.Session, 'quick-assistant', 'painting']
}

export const PERMISSION_MODE_TOOLBAR_MANIFEST: ComposerToolbarManifestDefinition = {
  toolbar: {
    id: 'permission-mode',
    kind: 'group',
    order: 80,
    icon: <Pointer size={18} color="#00b96b" />,
    availableWithoutModel: true
  },
  label: (t) => t('agent.settings.permissionMode.title', 'Permission Mode'),
  visibleInScopes: [TopicType.Session]
}

const COMPOSER_TOOLBAR_MANIFESTS: ComposerToolbarManifestDefinition[] = [
  ATTACHMENT_TOOLBAR_MANIFEST,
  KNOWLEDGE_BASE_TOOLBAR_MANIFEST,
  DICTATION_TOOLBAR_MANIFEST,
  QUICK_PHRASES_TOOLBAR_MANIFEST,
  PERMISSION_MODE_TOOLBAR_MANIFEST
]

/**
 * Returns scope-only toolbar metadata without importing tool runtimes or
 * evaluating model-dependent conditions.
 */
export const getComposerToolbarManifestsForScope = (
  scope: ComposerToolScope,
  t: TFunction
): ComposerToolbarManifest[] =>
  COMPOSER_TOOLBAR_MANIFESTS.filter((manifest) => manifest.visibleInScopes.includes(scope))
    .map((manifest) => ({
      ...manifest.toolbar,
      label: manifest.label(t)
    }))
    .sort((left, right) => left.order - right.order)
