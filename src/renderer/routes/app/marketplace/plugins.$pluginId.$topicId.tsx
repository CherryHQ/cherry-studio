import { createFileRoute } from '@tanstack/react-router'

// The parent route renders every page of a plugin, so its settings stay loaded between topics.
export const Route = createFileRoute('/app/marketplace/plugins/$pluginId/$topicId')({})
