// Local adapter barrel for @deepseek-ai/dsh-session imports required by dsh-session-persistence.
export * from './types.ts';
export { KNOWN_SESSION_EVENT_TYPES } from './known-event-types.ts';

/**
 * Minimal local adapter for adoptSessionEvent used by storage-contract.ts.
 * Returns the parsed event as-is without pulling in the full dsh-session service graph.
 */
export function adoptSessionEvent<T>(event: T): T {
  return event;
}
