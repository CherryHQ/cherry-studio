/**
 * API Module - Unified entry point
 *
 * This module exports all necessary components for the Data API system
 * Designed to be portable and reusable in different environments
 */

// Core components
export { ApiServer } from './core/ApiServer'

// Adapters
export { IpcAdapter } from './core/adapters/IpcAdapter'
// export { HttpAdapter } from './core/adapters/HttpAdapter' // Future implementation

// Handlers (new type-safe system)
export { apiHandlers } from './handlers/apiHandlers'

// Re-export types for convenience
